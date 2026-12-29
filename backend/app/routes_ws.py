"""
WebSocket Realtime (3 kênh) & MQTT Control Plane Handler:
  - /ws/camera/{device_id}?token=<raw_device_token>
  - /ws/kiosk/{device_id}?token=<jwt>   (Lazy Relay + [4B len LE][JSON][JPEG] + ping/pong)
  - /ws/dashboard?token=<jwt>
  - MQTTHandler: LWT 24/7, tự đóng RESOLVED khi ONLINE lại, đồng bộ telemetry sau reboot, đo T_IoT_cmd.
"""

from __future__ import annotations

import asyncio
from app import enroll_check
from app.telegram_delivery import caption, queued
import inspect
import json
import logging
import math
import struct
import time
import uuid
from datetime import datetime
from typing import Any

import asyncpg
import bcrypt
import cv2
import jwt
import numpy as np
from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from app.config import VN_TZ, get_config
from app.db import create_violation, get_all_settings, get_device_by_code

logger = logging.getLogger(__name__)
router = APIRouter()

VALID_MODES = {"IDLE", "LIVE_PREVIEW", "ENROLL", "ATTENDANCE"}
VALID_SUBMODES = {"RECOG_TEST", "SPOOF_TEST"}


def _json_default(obj: Any) -> Any:
    if isinstance(obj, uuid.UUID):
        return str(obj)
    if isinstance(obj, (datetime,)):
        return obj.isoformat()
    if isinstance(obj, np.integer):
        return int(obj)
    if isinstance(obj, np.floating):
        return float(obj)
    if isinstance(obj, np.ndarray):
        return obj.tolist()
    return str(obj)


def _decode_jpeg(jpeg_bytes: bytes) -> np.ndarray | None:
    arr = np.frombuffer(jpeg_bytes, dtype=np.uint8)
    return cv2.imdecode(arr, cv2.IMREAD_COLOR)


def _encode_jpeg(frame_bgr: np.ndarray, quality: int = 96) -> bytes:
    ok, buf = cv2.imencode(".jpg", frame_bgr, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
    if not ok:
        raise RuntimeError("Lỗi encode JPEG")
    return buf.tobytes()


def _verify_jwt_token(token: str | None) -> str | None:
    if not token:
        return None
    cfg = get_config()
    try:
        payload = jwt.decode(token, cfg.jwt_secret, algorithms=["HS256"])
        return str(payload.get("sub") or "")
    except jwt.PyJWTError:
        return None


async def _verify_device_token(pool: asyncpg.Pool, device_id: str, raw_token: str | None) -> dict[str, Any] | None:
    if not raw_token:
        return None
    dev = await get_device_by_code(pool, device_id)
    if dev is None:
        return None
    hashed = str(dev.get("device_token") or "")
    if not hashed:
        return None
    ok = await asyncio.to_thread(
        bcrypt.checkpw,
        raw_token.encode("utf-8"),
        hashed.encode("utf-8"),
    )
    return dev if ok else None


async def _send_telegram_compat(
    notify_client: Any,
    event_type: str,
    text: str,
    image_bytes: bytes | None = None,
) -> bool:
    if notify_client is None:
        return False
    if hasattr(notify_client, "send_telegram"):
        res = notify_client.send_telegram(event_type, text, image_bytes=image_bytes)
        out = await res if inspect.isawaitable(res) else res
        return True if out is None else bool(out)
    if hasattr(notify_client, "send_alert"):
        res = notify_client.send_alert(event_type, text, image_bytes=image_bytes)
        out = await res if inspect.isawaitable(res) else res
        return True if out is None else bool(out)
    return False


# ---------------------------------------------------------------------------
# Quản lý kết nối WebSocket (Lazy Relay + Dashboard Broadcast)
# ---------------------------------------------------------------------------
class WSManager:
    def __init__(self) -> None:
        self._kiosk_clients: dict[str, set[WebSocket]] = {}
        self._dashboard_clients: set[WebSocket] = set()
        self.preview_submodes: dict[str, str] = {}
        self.device_modes: dict[str, str] = {}
        self.mode_epoch: dict[str, int] = {}
        self.kiosk_relayed_frames: int = 0
        self.kiosk_owners: dict[str, str] = {}
        self.mode_locks: dict[str, asyncio.Lock] = {}

    def observe_mode(self, device_id: str, mode: str) -> None:
        # IDLE sends no frames. Remember even a short pause between identical modes.
        if self.device_modes.get(device_id) != mode:
            self.mode_epoch[device_id] = self.mode_epoch.get(device_id, 0) + 1
            self.device_modes[device_id] = mode

    def has_kiosk_clients(self, device_id: str) -> bool:
        return bool(self._kiosk_clients.get(device_id))

    async def connect_kiosk(self, device_id: str, ws: WebSocket) -> None:
        await ws.accept()
        self._kiosk_clients.setdefault(device_id, set()).add(ws)

    def disconnect_kiosk(self, device_id: str, ws: WebSocket) -> None:
        conns = self._kiosk_clients.get(device_id)
        if conns:
            conns.discard(ws)
            if not conns:
                self._kiosk_clients.pop(device_id, None)

    async def connect_dashboard(self, ws: WebSocket) -> None:
        await ws.accept()
        self._dashboard_clients.add(ws)

    def disconnect_dashboard(self, ws: WebSocket) -> None:
        self._dashboard_clients.discard(ws)

    async def broadcast_dashboard(self, event_type: str, payload: dict[str, Any]) -> None:
        if not self._dashboard_clients:
            return
        message = json.dumps({"event_type": event_type, "payload": payload}, default=_json_default)
        dead: list[WebSocket] = []
        for ws in list(self._dashboard_clients):
            try:
                await ws.send_text(message)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self._dashboard_clients.discard(ws)

    async def broadcast_kiosk_frame(
        self,
        device_id: str,
        overlay: dict[str, Any],
        jpeg_bytes: bytes,
    ) -> bool:
        """Lazy Relay: không serialize JSON / không đóng gói JPEG nếu chưa có client xem."""
        conns = self._kiosk_clients.get(device_id)
        if not conns:
            return False

        json_bytes = json.dumps(overlay, ensure_ascii=False, default=_json_default).encode("utf-8")
        packet = struct.pack("<I", len(json_bytes)) + json_bytes + jpeg_bytes
        dead: list[WebSocket] = []
        for ws in list(conns):
            try:
                await ws.send_bytes(packet)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.disconnect_kiosk(device_id, ws)

        self.kiosk_relayed_frames += 1
        return True


# ---------------------------------------------------------------------------
# Hàng đợi Latest-Frame-Only (kích thước đúng 1 ô)
# ---------------------------------------------------------------------------
class _LatestFrameSlot:
    def __init__(self) -> None:
        self._item: tuple[int, int, bytes, float] | None = None
        self._event = asyncio.Event()
        self._closed = False

    def put(self, item: tuple[int, int, bytes, float]) -> None:
        # Ghi đè frame cũ ngay lập tức (drop frame giữa khi AI đang bận)
        self._item = item
        self._event.set()

    def close(self) -> None:
        self._closed = True
        self._event.set()

    async def get(self) -> tuple[int, int, bytes, float] | None:
        while self._item is None and not self._closed:
            await self._event.wait()
        if self._item is None:
            return None
        item = self._item
        self._item = None
        self._event.clear()
        return item


# ---------------------------------------------------------------------------
# MQTT Control Plane Handler (LWT 24/7, Auto-Resolve, Telemetry, ACK)
# ---------------------------------------------------------------------------
class MQTTHandler:
    def __init__(
        self,
        db_pool: asyncpg.Pool | None,
        mqtt_client: Any,
        notify_client: Any,
        ws_manager: WSManager,
    ) -> None:
        self.db_pool = db_pool
        self.mqtt_client = mqtt_client
        self.notify_client = notify_client
        self.ws_manager = ws_manager
        self.pending_commands: dict[str, float] = {}
        self.stop_waiters: dict[tuple[str, str], asyncio.Future] = {}

    async def wait_for_stop(self, device_id: str, cmd_id: str) -> bool:
        key = (device_id, cmd_id)
        waiter = self.stop_waiters[key] = asyncio.get_running_loop().create_future()
        try:
            return await asyncio.wait_for(waiter, timeout=2.0)
        except asyncio.TimeoutError:
            return False
        finally:
            self.stop_waiters.pop(key, None)

    async def dispatch_command(self, device_id: str, action: str, **kwargs: Any) -> str:
        t_pub = time.perf_counter()
        if self.mqtt_client is not None and hasattr(self.mqtt_client, "send_command"):
            res = self.mqtt_client.send_command(device_id, action, **kwargs)
            cmd_id = await res if inspect.isawaitable(res) else str(res)
        elif self.mqtt_client is not None and hasattr(self.mqtt_client, "publish"):
            cmd_id = f"cmd-{uuid.uuid4().hex[:12]}"
            self.mqtt_client.publish(
                f"devices/{device_id}/command",
                {"cmd_id": cmd_id, "action": action, **kwargs},
                qos=1,
            )
        else:
            cmd_id = f"cmd-{uuid.uuid4().hex[:12]}"
            logger.debug("MQTT chưa kết nối, giả lập lệnh %s -> %s (%s)", device_id, action, kwargs)
        self.pending_commands[cmd_id] = t_pub
        return cmd_id

    async def send_feedback(
        self,
        device_id: str,
        status: str,
        employee_name: str | None = None,
    ) -> None:
        if self.mqtt_client is None:
            return
        try:
            if hasattr(self.mqtt_client, "send_feedback"):
                res = self.mqtt_client.send_feedback(device_id, status, employee_name=employee_name)
                if inspect.isawaitable(res):
                    await res
            elif hasattr(self.mqtt_client, "publish"):
                payload: dict[str, Any] = {"status": status}
                if employee_name is not None:
                    payload["employee_name"] = employee_name
                self.mqtt_client.publish(f"devices/{device_id}/feedback", payload, qos=1)
        except Exception as exc:
            logger.warning("Lỗi gửi MQTT feedback tới %s: %s", device_id, exc)

    async def handle_status(
        self,
        device_id: str,
        payload: dict[str, Any],
        now_dt: datetime | None = None,
    ) -> None:
        if self.db_pool is None:
            return
        status_str = str(payload.get("status", "")).upper()
        ts = now_dt or datetime.now(VN_TZ)
        wd = ts.astimezone(VN_TZ).date()

        dev = await get_device_by_code(self.db_pool, device_id)
        if dev is None:
            logger.warning("handle_status: không tìm thấy thiết bị %s", device_id)
            return

        if status_str == "OFFLINE":
            async with self.db_pool.acquire() as conn:
                await conn.execute(
                    "UPDATE devices SET is_online = FALSE, last_seen_at = $2 WHERE id = $1;",
                    dev["id"],
                    ts,
                )
                existing_open = await conn.fetchval(
                    """
                    SELECT id FROM violations
                    WHERE device_id = $1 AND type = 'CAMERA_OFFLINE' AND status = 'OPEN'
                    LIMIT 1;
                    """,
                    dev["id"],
                )

            vio_id = existing_open
            if existing_open is None:
                settings = await get_all_settings(self.db_pool)
                tg_cfg = settings.get("telegram_alerts") or {}
                notified = False
                enabled = tg_cfg.get("enabled", True) and tg_cfg.get("offline", True)
                job = queued(self.notify_client, enabled)
                if enabled and not job:
                    msg = caption("CAMERA_OFFLINE", device_id, ts)
                    notified = await _send_telegram_compat(self.notify_client, "CAMERA_OFFLINE", msg)

                vio = await create_violation(
                    self.db_pool,
                    violation_type="CAMERA_OFFLINE",
                    severity="HIGH",
                    device_uuid=dev["id"],
                    work_date=wd,
                    details={
                        "device_code": device_id,
                        "device_name": dev["name"],
                        **job,
                        "offline_at": ts.astimezone(VN_TZ).isoformat(),
                    },
                    notified_telegram=notified,
                )
                vio_id = vio["id"]
                await self.ws_manager.broadcast_dashboard(
                    "VIOLATION_CREATED",
                    {"id": str(vio_id), "type": "CAMERA_OFFLINE", "device_id": device_id},
                )

            await self.ws_manager.broadcast_dashboard(
                "DEVICE_STATUS",
                {
                    "device_id": device_id,
                    "is_online": False,
                    "mode": dev["mode"],
                    "last_seen_at": ts.astimezone(VN_TZ).isoformat(),
                },
            )

        elif status_str == "ONLINE":
            async with self.db_pool.acquire() as conn:
                await conn.execute(
                    "UPDATE devices SET is_online = TRUE, last_seen_at = $2 WHERE id = $1;",
                    dev["id"],
                    ts,
                )
                await conn.execute(
                    """
                    UPDATE violations
                    SET status = 'RESOLVED',
                        reviewed_by = 'system',
                        reviewed_at = $2,
                        review_note = 'Camera đã online trở lại'
                    WHERE device_id = $1
                      AND type = 'CAMERA_OFFLINE'
                      AND status = 'OPEN';
                    """,
                    dev["id"],
                    ts,
                )
            await self.ws_manager.broadcast_dashboard(
                "DEVICE_STATUS",
                {
                    "device_id": device_id,
                    "is_online": True,
                    "mode": dev["mode"],
                    "last_seen_at": ts.astimezone(VN_TZ).isoformat(),
                },
            )

    async def handle_telemetry(self, device_id: str, payload: dict[str, Any]) -> None:
        if self.db_pool is None:
            return
        mode = payload.get("mode")
        if mode is not None:
            mode = str(mode).upper()
            if mode not in VALID_MODES:
                mode = None
        if mode is not None:
            self.ws_manager.observe_mode(device_id, mode)

        wifi_rssi = payload.get("wifi_rssi")
        free_heap_kb = payload.get("free_heap_kb")
        flash_level = payload.get("flash_level")
        avg_fps = payload.get("avg_fps", payload.get("capture_fps"))
        avg_latency_ms = payload.get("avg_latency_ms", payload.get("rtt_p50_ms"))

        async with self.db_pool.acquire() as conn:
            row = await conn.fetchrow(
                """
                UPDATE devices
                SET is_online = TRUE,
                    last_seen_at = NOW(),
                    mode = COALESCE($2, mode),
                    wifi_rssi = COALESCE($3, wifi_rssi),
                    free_heap_kb = COALESCE($4, free_heap_kb),
                    flash_level = COALESCE($5, flash_level),
                    avg_fps = COALESCE($6, avg_fps),
                    avg_latency_ms = COALESCE($7, avg_latency_ms)
                WHERE device_id = $1
                RETURNING mode, is_online, wifi_rssi, free_heap_kb, flash_level, avg_fps, avg_latency_ms;
                """,
                device_id,
                mode,
                int(wifi_rssi) if wifi_rssi is not None else None,
                int(free_heap_kb) if free_heap_kb is not None else None,
                int(flash_level) if flash_level is not None else None,
                float(avg_fps) if avg_fps is not None else None,
                float(avg_latency_ms) if avg_latency_ms is not None else None,
            )

        if row is not None:
            await self.ws_manager.broadcast_dashboard(
                "DEVICE_STATUS",
                {"device_id": device_id, **dict(row)},
            )

    async def handle_ack(self, device_id: str, payload: dict[str, Any]) -> float | None:
        cmd_id = payload.get("cmd_id")
        waiter = self.stop_waiters.get((device_id, str(cmd_id)))
        if waiter is not None and not waiter.done():
            waiter.set_result(bool(payload.get("ok") and payload.get("mode") == "IDLE"))
        t_pub = self.pending_commands.pop(str(cmd_id), None) if cmd_id is not None else None
        t_iot_cmd_ms = (time.perf_counter() - t_pub) * 1000.0 if t_pub is not None else None

        if self.db_pool is not None and payload.get("ok"):
            mode = payload.get("mode")
            if mode is not None and str(mode).upper() in VALID_MODES:
                m_up = str(mode).upper()
                self.ws_manager.observe_mode(device_id, m_up)
                async with self.db_pool.acquire() as conn:
                    await conn.execute("UPDATE devices SET mode = $2 WHERE device_id = $1;", device_id, m_up)
                await self.ws_manager.broadcast_dashboard(
                    "DEVICE_STATUS", {"device_id": device_id, "mode": m_up}
                )
            if payload.get("flash_level") is not None:
                async with self.db_pool.acquire() as conn:
                    await conn.execute(
                        "UPDATE devices SET flash_level = $2 WHERE device_id = $1;",
                        device_id,
                        max(0, min(255, int(payload["flash_level"]))),
                    )

        if t_iot_cmd_ms is not None:
            logger.info("MQTT ACK device=%s cmd_id=%s T_IoT_cmd=%.2f ms", device_id, cmd_id, t_iot_cmd_ms)
        return t_iot_cmd_ms


# ---------------------------------------------------------------------------
# WebSocket Endpoints
# ---------------------------------------------------------------------------
@router.websocket("/ws/camera/{device_id}")
async def ws_camera(ws: WebSocket, device_id: str) -> None:
    app = ws.app
    pool: asyncpg.Pool = app.state.db_pool
    ws_manager: WSManager = app.state.ws_manager
    storage = app.state.storage
    notify = app.state.notify
    mqtt_handler: MQTTHandler = app.state.mqtt_handler
    enroll_mgr = app.state.enroll_manager
    att_service = app.state.attendance_service

    raw_token = ws.query_params.get("token") or ws.headers.get("X-Device-Token")
    dev = await _verify_device_token(pool, device_id, raw_token)
    if dev is None:
        await ws.close(code=4001)
        return

    await ws.accept()
    ws_manager.device_modes.setdefault(device_id, str(dev.get("mode") or "IDLE"))
    async with pool.acquire() as conn:
        await conn.execute(
            "UPDATE devices SET is_online = TRUE, last_seen_at = NOW() WHERE id = $1;",
            dev["id"],
        )

    slot = _LatestFrameSlot()
    fps_window_ts: list[float] = []
    done_info_by_tid: dict[Any, dict[str, Any]] = {}

    async def _processor() -> None:
        previous_mode = None
        last_frame_time = 0.0
        while True:
            item = await slot.get()
            if item is None:
                break
            frame_seq, _t_cap_ms, jpeg_bytes, t_recv = item
            t_start = time.perf_counter()
            status_str = "OK"

            try:
                epoch = ws_manager.mode_epoch.get(device_id, 0)
                frame_bgr = await asyncio.to_thread(_decode_jpeg, jpeg_bytes)
                if epoch != ws_manager.mode_epoch.get(device_id, 0):
                    continue
                if frame_bgr is None:
                    await ws.send_json(
                        {"frame_seq": frame_seq, "t_server_ms": 0.0, "status": "BAD_JPEG"}
                    )
                    continue

                mode = ws_manager.device_modes.get(device_id, str(dev.get("mode") or "IDLE"))
                submode = ws_manager.preview_submodes.get(device_id, "RECOG_TEST")
                overlay: dict[str, Any] = {
                    "frame_seq": frame_seq,
                    "mode": mode,
                    "preview_submode": submode,
                    "boxes": [],
                }

                if mode == "IDLE":
                    continue  # ignore any in-flight image after stop
                changed = previous_mode != (mode, epoch) or t_recv - last_frame_time > 4
                previous_mode, last_frame_time = (mode, epoch), t_recv
                if changed:
                    done_info_by_tid.clear()
                    pipeline = app.state.pipelines.get(device_id)
                    if pipeline is not None and hasattr(pipeline, "reset_device"):
                        pipeline.reset_device(device_id)
                    if mode == "LIVE_PREVIEW" and ws_manager.has_kiosk_clients(device_id):
                        # Paint the first JPEG without waiting for the database match.
                        await ws_manager.broadcast_kiosk_frame(device_id, {**overlay, "preparing": True}, jpeg_bytes)
                if mode == "ENROLL":
                    enroll_res = await asyncio.to_thread(
                        enroll_mgr.process_enroll_frame, device_id, frame_bgr
                    )
                    session = enroll_mgr.get_session(device_id)
                    if session and enroll_res.get("is_complete"):
                        await enroll_check.observe(enroll_mgr,session,frame_bgr)
                        enroll_res["trial"] = session.trial.public()
                    overlay["enroll_guide"] = enroll_res
                    overlay["boxes"] = enroll_res.get("boxes", [])
                    status_str = "ENROLL_CAPTURED" if enroll_res.get("captured") else "ENROLL"

                elif mode in ("ATTENDANCE", "LIVE_PREVIEW"):
                    pipeline = app.state.get_pipeline(device_id)
                    if pipeline is not None:
                        pipe_kwargs: dict[str, Any] = {
                            "mode": mode,
                            "preview_submode": submode,
                            "device_id": device_id,
                        }
                        try:
                            sig = inspect.signature(pipeline.process_frame)
                            if "include_landmarks_in_spoof" in sig.parameters or any(
                                p.kind == inspect.Parameter.VAR_KEYWORD
                                for p in sig.parameters.values()
                            ):
                                pipe_kwargs["include_landmarks_in_spoof"] = (
                                    ws_manager.has_kiosk_clients(device_id)
                                )
                        except (TypeError, ValueError):
                            pass

                        result = await asyncio.to_thread(
                            pipeline.process_frame,
                            frame_bgr,
                            **pipe_kwargs,
                        )
                        if mode != ws_manager.device_modes.get(device_id) or epoch != ws_manager.mode_epoch.get(device_id, 0):
                            continue
                        boxes = result.get("boxes", [])
                        if mode == "LIVE_PREVIEW" and device_id in enroll_mgr.previews:
                            for box in boxes:
                                # Re-enrollment must ignore the employee's own templates.
                                owner = enroll_mgr.previews[device_id].employee_id
                                other = next((r for r in box.pop("ranking", []) if str(r["employee_id"]) != str(owner)), None)
                                clash = other and other["score"] >= app.state.settings_cache["duplicate_threshold"]
                                box["employee_id"] = other["employee_id"] if clash else None
                                box["employee_name"] = other["name"] if clash else None
                        overlay["face_count"] = result.get("face_count", len(boxes))

                        if mode == "ATTENDANCE":
                            for rec in result.get("recognitions", []):
                                att_res = await att_service.record_recognition(
                                    employee_id=rec["employee_id"],
                                    device_id=device_id,
                                    match_score=float(rec["match_score"]),
                                    gap=rec.get("gap"),
                                    crop_27x_bgr=rec.get("crop_27x_bgr"),
                                    active_challenges=rec.get("active_challenges") or [],
                                )
                                done_info_by_tid[rec.get("track_id")] = {
                                    "message": att_res.get("message", ""),
                                    "attendance_status": att_res.get("status", ""),
                                    "gap": rec.get("gap"),
                                    "log_id": str(att_res.get("attendance_id") or ""),

                                }
                                if att_res["status"] == "RECORDED":
                                    await mqtt_handler.send_feedback(
                                        device_id, "SUCCESS", employee_name=rec.get("employee_name")
                                    )
                                elif att_res["status"] in ("DEBOUNCE","MIN_CHECKOUT_GAP"):
                                    await mqtt_handler.send_feedback(
                                        device_id, "DEBOUNCE", employee_name=rec.get("employee_name")
                                    )

                            for vio in result.get("violations", []):
                                crop = vio.get("crop_27x_bgr")
                                s3_key = None
                                raw_crop_bytes = None
                                if crop is not None and crop.size > 0:
                                    raw_crop_bytes = await asyncio.to_thread(_encode_jpeg, crop)
                                    s3_key = f"violations/{vio['type'].lower()}_{uuid.uuid4().hex}.jpg"
                                    await asyncio.to_thread(storage.put_bytes, s3_key, raw_crop_bytes, "image/jpeg")

                                now_vn = datetime.now(VN_TZ)
                                job = queued(notify, vio.get("should_notify_telegram"))
                                vio_row = await create_violation(
                                    pool,
                                    violation_type=vio["type"],
                                    severity="MEDIUM" if vio["type"] == "ACTIVE_LIVENESS_FAILED" else "HIGH",
                                    device_uuid=dev["id"],
                                    work_date=now_vn.date(),
                                    s3_key=s3_key,
                                    details={**(vio.get("details") or {}), "device_code": device_id, **job},
                                    notified_telegram=False,
                                )
                                if vio.get("should_notify_telegram") and not job:
                                    sent = await _send_telegram_compat(
                                        notify,
                                        vio["type"],
                                        caption(vio["type"], device_id, now_vn),
                                        image_bytes=raw_crop_bytes,
                                    )
                                    if sent:
                                        async with pool.acquire() as conn:
                                            await conn.execute(
                                                "UPDATE violations SET notified_telegram = TRUE WHERE id = $1;",
                                                vio_row["id"],
                                            )
                                await ws_manager.broadcast_dashboard(
                                    "VIOLATION_CREATED",
                                    {"id": str(vio_row["id"]), "type": vio["type"], "device_id": device_id},
                                )
                                fb = "UNKNOWN" if vio["type"] == "UNKNOWN_FACE" else "LIVENESS_FAIL"
                                await mqtt_handler.send_feedback(device_id, fb)

                            active_tids = {b.get("track_id") for b in boxes}
                            for stale_tid in list(done_info_by_tid.keys()):
                                if stale_tid not in active_tids:
                                    done_info_by_tid.pop(stale_tid, None)

                            for b in boxes:
                                tid = b.get("track_id")
                                if tid in done_info_by_tid:
                                    b.update(done_info_by_tid[tid])
                                    if b["attendance_status"] in ("WAITING","UNLINKED"):
                                        b["instruction"] = b["message"]
                                        b["outcome"] = b["attendance_status"]
                                elif (
                                    b.get("state") == "LIVENESS_CHALLENGE"
                                    and b.get("remaining_sec") is not None
                                ):
                                    secs_left = max(1, math.ceil(float(b["remaining_sec"])))
                                    b["instruction"] = f"{b.get('instruction', '')} ({secs_left}s)"

                        overlay["boxes"] = boxes
                        status_str = "PROCESSED"
                    else:
                        status_str = "NO_PIPELINE"
                else:
                    status_str = "IDLE"

                t_now = time.perf_counter()
                latency_ms = (t_now - t_recv) * 1000.0
                t_server_ms = (t_now - t_start) * 1000.0
                fps_window_ts.append(t_now)
                while len(fps_window_ts) > 1 and (t_now - fps_window_ts[0]) > 2.0:
                    fps_window_ts.pop(0)
                fps = (
                    (len(fps_window_ts) - 1) / (fps_window_ts[-1] - fps_window_ts[0])
                    if len(fps_window_ts) >= 2 and (fps_window_ts[-1] - fps_window_ts[0]) > 1e-6
                    else 0.0
                )
                overlay["fps"] = round(fps, 2)
                overlay["latency_ms"] = round(latency_ms, 2)

                # Relay về ws_kiosk TRƯỚC khi gửi ack để client đồng bộ ngay khi ack về
                await ws_manager.broadcast_kiosk_frame(device_id, overlay, jpeg_bytes)
                await ws.send_json(
                    {
                        "frame_seq": frame_seq,
                        "t_server_ms": round(t_server_ms, 2),
                        "status": status_str,
                    }
                )
            except WebSocketDisconnect:
                break
            except Exception as exc:
                logger.exception("Lỗi xử lý frame ws_camera device=%s seq=%s: %s", device_id, frame_seq, exc)
                try:
                    await ws.send_json({"frame_seq": frame_seq, "t_server_ms": 0.0, "status": "ERROR"})
                except Exception:
                    break

    proc_task = asyncio.create_task(_processor())
    try:
        while True:
            packet = await ws.receive_bytes()
            if len(packet) < 8:
                continue
            frame_seq, t_capture_ms = struct.unpack("<II", packet[:8])
            jpeg_bytes = packet[8:]
            slot.put((frame_seq, t_capture_ms, jpeg_bytes, time.perf_counter()))
    except WebSocketDisconnect:
        pass
    finally:
        slot.close()
        try:
            await asyncio.wait_for(proc_task, timeout=2.0)
        except Exception:
            proc_task.cancel()


@router.websocket("/ws/kiosk/{device_id}")
async def ws_kiosk(ws: WebSocket, device_id: str) -> None:
    token = ws.query_params.get("token")
    if not token:
        auth = ws.headers.get("Authorization", "")
        if auth.lower().startswith("bearer "):
            token = auth[7:].strip()
    if _verify_jwt_token(token) is None:
        await ws.close(code=4001)
        return

    ws_manager: WSManager = ws.app.state.ws_manager
    await ws_manager.connect_kiosk(device_id, ws)
    try:
        while True:
            raw = await ws.receive_text()
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                continue
            msg_type = msg.get("type")
            if msg_type == "ping":
                await ws.send_json({"type": "pong", "client_ts": msg.get("client_ts")})
            elif msg_type == "set_preview_submode":
                submode = str(msg.get("submode", "")).upper()
                if (submode in VALID_SUBMODES and ws_manager.device_modes.get(device_id) == "LIVE_PREVIEW"
                        and device_id not in ws.app.state.enroll_manager.previews):
                    ws_manager.preview_submodes[device_id] = submode
                    pipeline = ws.app.state.pipelines.get(device_id)
                    if pipeline is not None and hasattr(pipeline, "reset_device"):
                        pipeline.reset_device(device_id)
    except WebSocketDisconnect:
        pass
    finally:
        ws_manager.disconnect_kiosk(device_id, ws)
        # If tab close lost its keepalive POST, give grid/single WS handoffs
        # and normal reconnects time to reattach before releasing this owner.
        session = ws.query_params.get("kiosk_session")
        if session and ws_manager.kiosk_owners.get(device_id) == session:
            await asyncio.sleep(4)
            async with ws_manager.mode_locks.setdefault(device_id, asyncio.Lock()):
                if any(client.query_params.get("kiosk_session") == session
                       for client in ws_manager._kiosk_clients.get(device_id, ())):
                    return
                mgr = ws.app.state.enroll_manager
                if (ws_manager.kiosk_owners.get(device_id) == session
                        and not mgr.get_session(device_id) and device_id not in mgr.previews):
                    await mgr.set_mode(device_id, "IDLE")


@router.websocket("/ws/dashboard")
async def ws_dashboard(ws: WebSocket) -> None:
    token = ws.query_params.get("token")
    if not token:
        auth = ws.headers.get("Authorization", "")
        if auth.lower().startswith("bearer "):
            token = auth[7:].strip()
    if _verify_jwt_token(token) is None:
        await ws.close(code=4001)
        return

    ws_manager: WSManager = ws.app.state.ws_manager
    await ws_manager.connect_dashboard(ws)
    try:
        while True:
            await ws.receive_text()
    except WebSocketDisconnect:
        pass
    finally:
        ws_manager.disconnect_dashboard(ws)