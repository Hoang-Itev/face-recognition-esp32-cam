"""
REST API đầy đủ (/api/v1/* + webhook /internal/events) và 2 service nghiệp vụ cốt lõi:
  - EnrollManager (phiên RAM 90s, Chuẩn 7 góc vs Tự do, chống trùng cứng 409, re-enroll 1 transaction)
  - AttendanceService (min_checkout_gap, Debounce GLOBAL/PER_CAMERA, đẩy WS/MQTT/Queue)
"""

from __future__ import annotations

import asyncio
import csv
import hmac
import io
import json
import logging
import mimetypes
import secrets
import time
import uuid
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable
from urllib.parse import unquote

import asyncpg
import bcrypt
import cv2
import jwt
import numpy as np
from fastapi import (
    APIRouter,
    Body,
    Depends,
    File,
    Header,
    HTTPException,
    Query,
    Request,
    Response,
    UploadFile,
    status,
)
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel

from app.ai_models import crop_face_with_scale
from app.ai_pipeline import compute_arrow_direction
from app.config import VN_TZ, get_config, get_default_settings
from app.db import (
    create_attendance_log,
    get_absent_employees,
    get_all_settings,
    get_daily_timesheets,
    get_device_by_code,
    is_debounced,
    search_duplicate_embedding,
    upsert_setting,
)
from app.schemas import (
    AttendanceValidityUpdate,
    DeviceCommandRequest,
    DeviceCreate,
    DeviceUpdate,
    EmployeeCreate,
    EmployeeUpdate,
    InternalEventPayload,
    LoginRequest,
    ManualAttendanceCreate,
    ShiftCreate,
    ShiftUpdate,
    ViolationReviewRequest,
)

from app.polyprotect import encrypt_int_list, generate_user_params, transform_embedding

logger = logging.getLogger(__name__)
router = APIRouter()
internal_router = APIRouter()
bearer_scheme = HTTPBearer(auto_error=False)

ENROLL_TIMEOUT_SEC = 90.0
ENROLL_STABLE_FRAMES = 3
ENROLL_TOTAL_IMAGES = 7
STANDARD_POSE_TARGETS: dict[str, int] = {
    "FRONTAL": 3,
    "LEFT": 1,
    "RIGHT": 1,
    "UP": 1,
    "DOWN": 1,
}
POSE_LABELS_VI: dict[str, str] = {
    "FRONTAL": "nhìn thẳng",
    "LEFT": "quay TRÁI",
    "RIGHT": "quay PHẢI",
    "UP": "ngẩng LÊN",
    "DOWN": "cúi XUỐNG",
    "FREE": "tự do",
}


# ---------------------------------------------------------------------------
# Helpers chung
# ---------------------------------------------------------------------------
def _encode_jpeg(frame_bgr: np.ndarray, quality: int = 90) -> bytes:
    ok, buf = cv2.imencode(".jpg", frame_bgr, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
    if not ok:
        raise RuntimeError("Không mã hóa được ảnh JPEG")
    return buf.tobytes()


def _decode_jpeg(raw: bytes) -> np.ndarray | None:
    if not raw:
        return None
    arr = np.frombuffer(raw, dtype=np.uint8)
    return cv2.imdecode(arr, cv2.IMREAD_COLOR)


def _l2_normalize(vec: np.ndarray) -> np.ndarray:
    arr = np.asarray(vec, dtype=np.float32).reshape(-1)
    norm = float(np.linalg.norm(arr))
    return arr / norm if norm > 1e-12 else arr


def _classify_enroll_pose(yaw: float, pitch: float, angles: dict[str, Any]) -> str | None:
    """
    Ưu tiên nhận diện vùng hướng UP/DOWN/LEFT/RIGHT trước FRONTAL để các mốc biên
    như pitch = ±15° (nằm giữa frontal_pitch_deg=15 và pitch_min..max=10..25)
    được gán đúng góc UP/DOWN.
    """
    yaw_min = float(angles.get("yaw_min", 10.0))
    yaw_max = float(angles.get("yaw_max", 25.0))
    up_min = float(angles.get("pitch_up_min", angles.get("pitch_min", 10.0)))
    up_max = float(angles.get("pitch_up_max", angles.get("pitch_max", 25.0)))
    down_min = float(angles.get("pitch_down_min", angles.get("pitch_min", 10.0)))
    down_max = float(angles.get("pitch_down_max", angles.get("pitch_max", 25.0)))
    frontal_yaw = float(angles.get("frontal_yaw_deg", 15.0))
    frontal_pitch = float(angles.get("frontal_pitch_deg", 15.0))

    if up_min <= pitch <= up_max and abs(yaw) <= frontal_yaw:
        return "UP"
    if -down_max <= pitch <= -down_min and abs(yaw) <= frontal_yaw:
        return "DOWN"
    if -yaw_max <= yaw <= -yaw_min and abs(pitch) <= frontal_pitch:
        return "LEFT"
    if yaw_min <= yaw <= yaw_max and abs(pitch) <= frontal_pitch:
        return "RIGHT"
    if abs(yaw) <= frontal_yaw and abs(pitch) <= frontal_pitch:
        return "FRONTAL"
    return None


def _safe_media_key(raw_path: str) -> str:
    """Chặn tuyệt đối Path Traversal (../, double URL encoding, null byte, absolute path)."""
    decoded = raw_path
    for _ in range(3):
        nxt = unquote(decoded)
        if nxt == decoded:
            break
        decoded = nxt
    if "\x00" in decoded or decoded.startswith("/") or decoded.startswith("\\") or ":" in decoded:
        raise HTTPException(status_code=400, detail="Đường dẫn media không hợp lệ")
    normalized = decoded.replace("\\", "/")
    parts = normalized.split("/")
    if any(p == ".." for p in parts):
        raise HTTPException(status_code=400, detail="Phát hiện đường dẫn vượt thư mục gốc")
    clean = "/".join(p for p in parts if p and p != ".")
    if not clean:
        raise HTTPException(status_code=400, detail="Thiếu tên file media")
    return clean


async def _resolve_device(pool: asyncpg.Pool, device_ref: str) -> dict[str, Any] | None:
    dev = await get_device_by_code(pool, device_ref)
    if dev is not None:
        return dev
    try:
        uid = uuid.UUID(device_ref)
    except ValueError:
        return None
    async with pool.acquire() as conn:
        row = await conn.fetchrow("SELECT * FROM devices WHERE id = $1;", uid)
    return dict(row) if row is not None else None


async def require_admin(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
) -> str:
    if credentials is None or credentials.scheme.lower() != "bearer":
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Thiếu Bearer JWT token",
        )
    cfg = get_config()
    try:
        payload = jwt.decode(credentials.credentials, cfg.jwt_secret, algorithms=["HS256"])
        username = str(payload.get("sub") or "")
        if not username:
            raise HTTPException(status_code=401, detail="Token không hợp lệ")
        return username
    except jwt.PyJWTError:
        raise HTTPException(status_code=401, detail="Token không hợp lệ hoặc đã hết hạn")


async def require_internal_secret(
    x_internal_secret: str | None = Header(default=None, alias="X-Internal-Secret"),
) -> None:
    cfg = get_config()
    if not x_internal_secret or not hmac.compare_digest(x_internal_secret, cfg.internal_secret):
        raise HTTPException(status_code=403, detail="Sai hoặc thiếu X-Internal-Secret")


def _serialize_row(row: dict[str, Any], storage: Any = None) -> dict[str, Any]:
    out = dict(row)
    if storage is not None:
        if out.get("avatar_s3_key"):
            out["avatar_url"] = storage.get_url(out["avatar_s3_key"])
        elif "avatar_s3_key" in out:
            out["avatar_url"] = None
        if out.get("s3_key"):
            out["image_url"] = storage.get_url(out["s3_key"])
    for key in ("active_challenges", "details"):
        if key in out and isinstance(out[key], str):
            try:
                out[key] = json.loads(out[key])
            except json.JSONDecodeError:
                pass
    return out


# ---------------------------------------------------------------------------
# Service 1: EnrollManager (quản lý phiên đăng ký khuôn mặt trong RAM 90s)
# ---------------------------------------------------------------------------
@dataclass
class _CapturedSample:
    pose_type: str
    embedding_128: np.ndarray
    crop_27x_bgr: np.ndarray
    yaw_deg: float
    pitch_deg: float


@dataclass
class _EnrollSession:
    employee_id: uuid.UUID
    device_id: str
    free_mode: bool
    started_at: float
    captured: list[_CapturedSample] = field(default_factory=list)
    counts: dict[str, int] = field(default_factory=dict)
    pending_pose: str | None = None
    pending_streak: int = 0



def _crop_face_thumbnail(frame_bgr, bbox, scale: float = 1.45):
    """Cat anh chan dung nhan vien gon trong anh goc (khong keo vien BORDER_REPLICATE)."""
    img_h, img_w = frame_bgr.shape[:2]
    x1, y1, x2, y2 = (float(v) for v in bbox)
    bw = max(1.0, x2 - x1)
    bh = max(1.0, y2 - y1)
    cx = (x1 + x2) / 2.0
    cy = y1 + bh * 0.48
    side = max(bw, bh) * scale

    half = side / 2.0
    nx1 = int(round(cx - half))
    ny1 = int(round(cy - half))
    nx2 = int(round(cx + half))
    ny2 = int(round(cy + half))

    if (nx2 - nx1) <= img_w:
        if nx1 < 0:
            nx2 -= nx1
            nx1 = 0
        elif nx2 > img_w:
            nx1 -= nx2 - img_w
            nx2 = img_w
    if (ny2 - ny1) <= img_h:
        if ny1 < 0:
            ny2 -= ny1
            ny1 = 0
        elif ny2 > img_h:
            ny1 -= ny2 - img_h
            ny2 = img_h

    nx1 = max(0, min(img_w - 1, nx1))
    ny1 = max(0, min(img_h - 1, ny1))
    nx2 = max(nx1 + 1, min(img_w, nx2))
    ny2 = max(ny1 + 1, min(img_h, ny2))
    return frame_bgr[ny1:ny2, nx1:nx2].copy()


def _pts_to_list(pts):
    if pts is None:
        return None
    try:
        return [[round(float(p[0]), 1), round(float(p[1]), 1)] for p in pts if len(p) >= 2]
    except Exception:
        return None


class EnrollManager:
    def __init__(
        self,
        ai_models_getter: Callable[[], Any],
        settings_getter: Callable[[], dict[str, Any]],
        clock_fn: Callable[[], float] | None = None,
        db_pool: asyncpg.Pool | None = None,
        mqtt_handler: Any = None,
        ws_manager: Any = None,
        timeout_sec: float = ENROLL_TIMEOUT_SEC,
    ) -> None:
        self._ai_models_getter = ai_models_getter
        self._settings_getter = settings_getter
        self._clock = clock_fn or time.monotonic
        self._db_pool = db_pool
        self._mqtt_handler = mqtt_handler
        self._ws_manager = ws_manager
        self.timeout_sec = float(timeout_sec)
        self._sessions: dict[str, _EnrollSession] = {}

    def get_session(self, device_id: str) -> _EnrollSession | None:
        return self._sessions.get(device_id)

    def start_session(self, device_id: str, employee_id: uuid.UUID, free_mode: bool) -> _EnrollSession:
        sess = _EnrollSession(
            employee_id=employee_id,
            device_id=device_id,
            free_mode=free_mode,
            started_at=float(self._clock()),
        )
        self._sessions[device_id] = sess
        return sess

    def drop_session(self, device_id: str) -> _EnrollSession | None:
        return self._sessions.pop(device_id, None)

    def _next_needed_pose(self, sess: _EnrollSession) -> str | None:
        if sess.free_mode:
            return "FREE" if len(sess.captured) < ENROLL_TOTAL_IMAGES else None
        for pose, target in STANDARD_POSE_TARGETS.items():
            if sess.counts.get(pose, 0) < target:
                return pose
        return None

    def process_enroll_frame(
        self,
        device_id: str,
        frame_bgr: np.ndarray,
        now_ts: float | None = None,
    ) -> dict[str, Any]:
        sess = self._sessions.get(device_id)
        if sess is None:
            return {"captured": False, "captured_count": 0, "error": "Không có phiên ENROLL"}

        if len(sess.captured) >= ENROLL_TOTAL_IMAGES:
            return {
                "captured": False,
                "captured_count": len(sess.captured),
                "target_count": ENROLL_TOTAL_IMAGES,
                "counts": dict(sess.counts),
                "is_complete": True,
                "instruction": "Đã đủ 7 ảnh. Bấm Xác nhận lưu.",
                "boxes": [],
            }

        ai = self._ai_models_getter()
        if ai is None:
            return {
                "captured": False,
                "captured_count": len(sess.captured),
                "error": "AI models chưa sẵn sàng",
                "boxes": [],
            }

        settings = self._settings_getter() or get_default_settings()
        enroll_angles = settings.get("enroll_angles") or {}
        min_face_px = int(settings.get("min_face_px", 70))

        raw_faces = ai.detect(frame_bgr)
        if len(raw_faces) == 0:
            sess.pending_pose = None
            sess.pending_streak = 0
            return {
                "captured": False,
                "captured_count": len(sess.captured),
                "target_count": ENROLL_TOTAL_IMAGES,
                "counts": dict(sess.counts),
                "warning": "NO_FACE",
                "instruction": "Không tìm thấy khuôn mặt trong khung hình",
                "boxes": [],
            }
        if len(raw_faces) >= 2:
            sess.pending_pose = None
            sess.pending_streak = 0
            return {
                "captured": False,
                "captured_count": len(sess.captured),
                "target_count": ENROLL_TOTAL_IMAGES,
                "counts": dict(sess.counts),
                "warning": "MULTIPLE_FACES",
                "instruction": "Chỉ cho phép đúng 1 khuôn mặt trong khung hình",
                "boxes": [{"bbox": tuple(int(v) for v in f["bbox"]), "state": "PAUSED"} for f in raw_faces],
            }

        bbox = tuple(int(round(float(v))) for v in raw_faces[0]["bbox"])
        if min(bbox[2] - bbox[0], bbox[3] - bbox[1]) < min_face_px:
            sess.pending_pose = None
            sess.pending_streak = 0
            return {
                "captured": False,
                "captured_count": len(sess.captured),
                "target_count": ENROLL_TOTAL_IMAGES,
                "counts": dict(sess.counts),
                "warning": "FACE_TOO_SMALL",
                "instruction": "Vui lòng đưa mặt lại gần camera hơn",
                "boxes": [{"bbox": bbox, "state": "TOO_SMALL"}],
            }

        lmk = ai.infer_landmarks(frame_bgr, bbox)
        yaw = float(lmk["yaw"])
        pitch = float(lmk["pitch"])
        arrow_dir = compute_arrow_direction(yaw, pitch, enroll_angles)
        kps5_list = _pts_to_list(lmk.get("kps5"))
        lmk_raw = None
        for _k in ("landmarks", "landmarks_106", "pts106", "kps106", "landmark_2d_106"):
            if lmk.get(_k) is not None:
                lmk_raw = lmk.get(_k)
                break
        lmk_list = _pts_to_list(lmk_raw)

        if sess.free_mode:
            pose_type = "FREE"
            needs_pose = True
        else:
            pose_type = _classify_enroll_pose(yaw, pitch, enroll_angles)
            needed_count = STANDARD_POSE_TARGETS.get(pose_type or "", 0)
            needs_pose = pose_type is not None and sess.counts.get(pose_type, 0) < needed_count

        captured = False
        if needs_pose and pose_type is not None:
            if sess.pending_pose == pose_type:
                sess.pending_streak += 1
            else:
                sess.pending_pose = pose_type
                sess.pending_streak = 1

            if sess.pending_streak >= ENROLL_STABLE_FRAMES:
                vec = _l2_normalize(ai.embed(frame_bgr, lmk["kps5"]))
                crop_27x = _crop_face_thumbnail(frame_bgr, bbox, scale=1.45)
                sess.captured.append(
                    _CapturedSample(
                        pose_type=pose_type,
                        embedding_128=vec,
                        crop_27x_bgr=crop_27x,
                        yaw_deg=yaw,
                        pitch_deg=pitch,
                    )
                )
                sess.counts[pose_type] = sess.counts.get(pose_type, 0) + 1
                sess.pending_pose = None
                sess.pending_streak = 0
                captured = True
        else:
            sess.pending_pose = None
            sess.pending_streak = 0

        nxt = self._next_needed_pose(sess)
        is_complete = len(sess.captured) >= ENROLL_TOTAL_IMAGES
        if is_complete:
            instruction = "Đã đủ 7 ảnh. Bấm Xác nhận lưu."
        elif sess.free_mode:
            instruction = f"Giữ mặt ổn định ({len(sess.captured)}/{ENROLL_TOTAL_IMAGES})"
        else:
            instruction = f"Vui lòng {POSE_LABELS_VI.get(nxt or 'FRONTAL', nxt)} ({len(sess.captured)}/{ENROLL_TOTAL_IMAGES})"

        return {
            "captured": captured,
            "pose_type": pose_type,
            "captured_count": len(sess.captured),
            "target_count": ENROLL_TOTAL_IMAGES,
            "counts": dict(sess.counts),
            "next_pose": nxt,
            "arrow_dir": arrow_dir,
            "yaw": yaw,
            "pitch": pitch,
            "kps5": kps5_list,
            "landmarks": lmk_list,
            "is_complete": is_complete,
            "instruction": instruction,
            "boxes": [
                {
                    "bbox": bbox,
                    "state": "ENROLL",
                    "arrow_dir": arrow_dir,
                    "instruction": instruction,
                    "yaw": yaw,
                    "pitch": pitch,
                    "kps5": kps5_list,
                    "landmarks": lmk_list,
                }
            ],
        }

    async def cleanup_expired(self, now_ts: float | None = None) -> list[str]:
        ts = float(now_ts) if now_ts is not None else float(self._clock())
        expired_devices = [
            dev_id
            for dev_id, sess in self._sessions.items()
            if (ts - sess.started_at) >= self.timeout_sec
        ]
        for dev_id in expired_devices:
            self._sessions.pop(dev_id, None)
            if self._ws_manager is not None:
                self._ws_manager.device_modes[dev_id] = "IDLE"
            if self._db_pool is not None:
                async with self._db_pool.acquire() as conn:
                    await conn.execute("UPDATE devices SET mode = 'IDLE' WHERE device_id = $1;", dev_id)
            if self._mqtt_handler is not None:
                await self._mqtt_handler.dispatch_command(dev_id, "SET_MODE", mode="IDLE")
        return expired_devices


# ---------------------------------------------------------------------------
# Service 2: AttendanceService (min_checkout_gap + Debounce + DB + Queue + WS)
# ---------------------------------------------------------------------------
class AttendanceService:
    def __init__(
        self,
        db_pool: asyncpg.Pool,
        storage: Any,
        queue: Any,
        ws_manager: Any,
    ) -> None:
        self.db_pool = db_pool
        self.storage = storage
        self.queue = queue
        self.ws_manager = ws_manager

    async def record_recognition(
        self,
        employee_id: uuid.UUID | str,
        device_id: str,
        match_score: float,
        crop_27x_bgr: np.ndarray | None,
        scanned_at: datetime | None = None,
        active_challenges: list[str] | None = None,
    ) -> dict[str, Any]:
        emp_uuid = uuid.UUID(str(employee_id))
        ts = scanned_at or datetime.now(VN_TZ)
        if ts.tzinfo is None:
            ts = ts.replace(tzinfo=VN_TZ)
        wd = ts.astimezone(VN_TZ).date()

        dev = await get_device_by_code(self.db_pool, device_id)
        dev_uuid = dev["id"] if dev is not None else None
        role = str(dev["role"]) if dev is not None else "AUTO"
        event_type = {"IN_ONLY": "CHECK_IN", "OUT_ONLY": "CHECK_OUT"}.get(role, "AUTO")

        async with self.db_pool.acquire() as conn:
            emp = await conn.fetchrow(
                """
                SELECT e.id, e.full_name, e.employee_code, s.min_checkout_gap_minutes
                FROM employees e
                JOIN shifts s ON s.id = e.shift_id
                WHERE e.id = $1;
                """,
                emp_uuid,
            )
            if emp is None:
                raise HTTPException(status_code=404, detail="Không tìm thấy nhân viên")

            # 1. Camera AUTO: chặn ghi nếu cách check_in đầu ngày < min_checkout_gap_minutes
            if event_type == "AUTO":
                first_in = await conn.fetchval(
                    """
                    SELECT MIN(scanned_at)
                    FROM attendance_logs
                    WHERE employee_id = $1
                      AND work_date = $2
                      AND is_valid = TRUE
                      AND event_type IN ('AUTO', 'CHECK_IN');
                    """,
                    emp_uuid,
                    wd,
                )
                if first_in is not None:
                    gap_sec = (ts - first_in).total_seconds()
                    min_gap_sec = int(emp["min_checkout_gap_minutes"]) * 60
                    if 0 <= gap_sec < min_gap_sec:
                        hhmm = first_in.astimezone(VN_TZ).strftime("%H:%M")
                        return {
                            "status": "MIN_CHECKOUT_GAP",
                            "message": f"Đã chấm vào lúc {hhmm} (chưa đủ thời gian chấm ra)",
                            "attendance_id": None,
                        }

        # 2. Debounce theo GLOBAL hoặc PER_CAMERA (bỏ qua lượt is_valid = FALSE)
        settings = await get_all_settings(self.db_pool)
        deb_min = int(settings.get("debounce_minutes", 3))
        deb_scope = str(settings.get("debounce_scope", "GLOBAL")).upper()

        if await is_debounced(self.db_pool, emp_uuid, dev_uuid, ts, deb_min, deb_scope):
            since_ts = ts - timedelta(minutes=deb_min)
            async with self.db_pool.acquire() as conn:
                if deb_scope == "PER_CAMERA" and dev_uuid is not None:
                    last_ts = await conn.fetchval(
                        """
                        SELECT MAX(scanned_at) FROM attendance_logs
                        WHERE employee_id = $1 AND device_id = $2
                          AND is_valid = TRUE AND scanned_at >= $3 AND scanned_at <= $4;
                        """,
                        emp_uuid,
                        dev_uuid,
                        since_ts,
                        ts,
                    )
                else:
                    last_ts = await conn.fetchval(
                        """
                        SELECT MAX(scanned_at) FROM attendance_logs
                        WHERE employee_id = $1
                          AND is_valid = TRUE AND scanned_at >= $2 AND scanned_at <= $3;
                        """,
                        emp_uuid,
                        since_ts,
                        ts,
                    )
            hhmm = (last_ts or ts).astimezone(VN_TZ).strftime("%H:%M")
            return {
                "status": "DEBOUNCE",
                "message": f"Đã chấm công lúc {hhmm}",
                "attendance_id": None,
            }

        # 3. Upload ảnh 2.7x -> ghi DB -> đẩy Queue & WS Dashboard
        s3_key = None
        if crop_27x_bgr is not None and crop_27x_bgr.size > 0:
            jpeg_bytes = await asyncio.to_thread(_encode_jpeg, crop_27x_bgr)
            s3_key = f"attendance/{wd.isoformat()}/{emp_uuid}_{uuid.uuid4().hex}.jpg"
            await asyncio.to_thread(self.storage.put_bytes, s3_key, jpeg_bytes, "image/jpeg")

        log_row = await create_attendance_log(
            self.db_pool,
            employee_id=emp_uuid,
            device_uuid=dev_uuid,
            scanned_at=ts,
            event_type=event_type,
            match_score=float(match_score),
            active_liveness_passed=True,
            active_challenges=active_challenges or [],
            s3_key=s3_key,
            spoof_status="PENDING",
            is_valid=True,
            is_manual=False,
        )

        if self.queue is not None and s3_key:
            try:
                job_payload = {
                    "attendance_id": str(log_row["id"]),
                    "employee_id": str(emp_uuid),
                    "s3_key": s3_key,
                    "device_id": device_id,
                    "enqueued_perf_ts": time.perf_counter(),
                    "enqueued_wall_ms": time.time() * 1000.0,
                }
                await asyncio.to_thread(self.queue.send_spoof_job, job_payload)
            except Exception as exc:
                logger.warning("Lỗi enqueue spoof job: %s", exc)

        await self.ws_manager.broadcast_dashboard(
            "ATTENDANCE_RECORDED",
            {
                "attendance_id": str(log_row["id"]),
                "employee_id": str(emp_uuid),
                "employee_code": emp["employee_code"],
                "full_name": emp["full_name"],
                "device_id": device_id,
                "event_type": event_type,
                "match_score": round(float(match_score), 4),
                "scanned_at": ts.astimezone(VN_TZ).isoformat(),
            },
        )
        return {
            "status": "RECORDED",
            "message": f"Đã chấm công cho {emp['full_name']}",
            "attendance_id": log_row["id"],
        }


# ---------------------------------------------------------------------------
# 1. Public & Auth Endpoints
# ---------------------------------------------------------------------------
@router.get("/health")
async def health_check(request: Request):
    cfg = get_config()
    db_ok = False
    pool: asyncpg.Pool | None = request.app.state.db_pool
    if pool is not None:
        try:
            async with pool.acquire() as conn:
                await conn.fetchval("SELECT 1;")
            db_ok = True
        except Exception:
            db_ok = False
    return {
        "polyprotect_enabled": cfg.polyprotect_enabled,
        "polyprotect_m": cfg.polyprotect_m,
        "polyprotect_overlap": cfg.polyprotect_overlap,
        
        "status": "ok" if db_ok else "degraded",
        "db_ok": db_ok,
        "spoof_model": cfg.spoof_model,
        "storage_backend": cfg.storage_backend,
        "queue_backend": cfg.queue_backend,
        "mqtt_backend": cfg.mqtt_backend,
        "notify_backend": cfg.notify_backend,
    }


@router.post("/auth/login")
async def login(body: LoginRequest):
    cfg = get_config()
    user_ok = hmac.compare_digest(body.username, cfg.admin_username)
    pass_ok = False
    if user_ok and cfg.admin_password_hash:
        pass_ok = await asyncio.to_thread(
            bcrypt.checkpw,
            body.password.encode("utf-8"),
            cfg.admin_password_hash.encode("utf-8"),
        )
    if not (user_ok and pass_ok):
        raise HTTPException(status_code=401, detail="Sai tên đăng nhập hoặc mật khẩu")

    now_utc = datetime.now(timezone.utc)
    expires_in = cfg.jwt_expire_hours * 3600
    token = jwt.encode(
        {
            "sub": cfg.admin_username,
            "iat": int(now_utc.timestamp()),
            "exp": int((now_utc + timedelta(seconds=expires_in)).timestamp()),
        },
        cfg.jwt_secret,
        algorithm="HS256",
    )
    return {
        "access_token": token,
        "token_type": "bearer",
        "expires_in": expires_in,
        "username": cfg.admin_username,
    }


@internal_router.post("/internal/events")
async def receive_internal_event(
    body: InternalEventPayload,
    request: Request,
    _: None = Depends(require_internal_secret),
):
    data = body.payload if body.payload else body.data
    await request.app.state.ws_manager.broadcast_dashboard(body.event_type, data)
    return {"ok": True}


# ---------------------------------------------------------------------------
# 2. Dashboard Summary (Tab 1)
# ---------------------------------------------------------------------------
@router.get("/dashboard/summary")
async def dashboard_summary(
    request: Request,
    target_date: date | None = None,
    _: str = Depends(require_admin),
):
    pool: asyncpg.Pool = request.app.state.db_pool
    wd = target_date or datetime.now(VN_TZ).date()
    timesheets = await get_daily_timesheets(pool, wd)
    absents = await get_absent_employees(pool, wd)
    async with pool.acquire() as conn:
        open_violations = await conn.fetchval(
            "SELECT COUNT(*) FROM violations WHERE status = 'OPEN';"
        )
        devices = await conn.fetch(
            "SELECT device_id, name, mode, is_online, avg_fps, avg_latency_ms, last_seen_at FROM devices ORDER BY device_id;"
        )
        recent_logs = await conn.fetch(
            """
            SELECT al.id, al.employee_id, e.full_name, e.employee_code,
                   al.scanned_at, al.event_type, al.spoof_status, al.is_valid
            FROM attendance_logs al
            JOIN employees e ON e.id = al.employee_id
            ORDER BY al.scanned_at DESC
            LIMIT 15;
            """
        )
        weekly = await conn.fetch(
            """
            SELECT work_date,
                   COUNT(*) AS present_count,
                   COUNT(*) FILTER (WHERE late_minutes > 0) AS late_count
            FROM v_daily_timesheets
            WHERE work_date >= ($1::date - 6) AND work_date <= $1::date
            GROUP BY work_date
            ORDER BY work_date ASC;
            """,
            wd,
        )
    return {
        "work_date": wd.isoformat(),
        "present_count": len(timesheets),
        "late_count": sum(1 for r in timesheets if (r.get("late_minutes") or 0) > 0),
        "absent_count": len(absents),
        "open_violations_count": int(open_violations or 0),
        "devices": [dict(d) for d in devices],
        "recent_logs": [dict(r) for r in recent_logs],
        "weekly_chart": [dict(w) for w in weekly],
    }


# ---------------------------------------------------------------------------
# 3. Employees & Enrollment (Tab 5)
# ---------------------------------------------------------------------------
@router.get("/employees")
async def list_employees(request: Request, _: str = Depends(require_admin)):
    pool: asyncpg.Pool = request.app.state.db_pool
    storage = request.app.state.storage
    async with pool.acquire() as conn:
        rows = await conn.fetch(
            """
            SELECT e.*, s.name AS shift_name
            FROM employees e
            JOIN shifts s ON s.id = e.shift_id
            ORDER BY e.employee_code ASC;
            """
        )
    return [_serialize_row(dict(r), storage) for r in rows]


@router.get("/employees/{employee_id}")
async def get_employee(employee_id: uuid.UUID, request: Request, _: str = Depends(require_admin)):
    pool: asyncpg.Pool = request.app.state.db_pool
    async with pool.acquire() as conn:
        row = await conn.fetchrow("SELECT * FROM employees WHERE id = $1;", employee_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy nhân viên")
    return _serialize_row(dict(row), request.app.state.storage)


@router.post("/employees", status_code=201)
async def create_employee(body: EmployeeCreate, request: Request, _: str = Depends(require_admin)):
    pool: asyncpg.Pool = request.app.state.db_pool
    async with pool.acquire() as conn:
        shift_id = body.shift_id
        if shift_id is None:
            shift_id = await conn.fetchval("SELECT id FROM shifts WHERE is_default = TRUE LIMIT 1;")
            if shift_id is None:
                raise HTTPException(status_code=400, detail="Hệ thống chưa có ca làm việc mặc định")
        try:
            row = await conn.fetchrow(
                """
                INSERT INTO employees (employee_code, full_name, department, email, phone, shift_id, is_active)
                VALUES ($1, $2, $3, $4, $5, $6, $7)
                RETURNING *;
                """,
                body.employee_code,
                body.full_name,
                body.department,
                body.email,
                body.phone,
                shift_id,
                body.is_active,
            )
        except asyncpg.UniqueViolationError:
            raise HTTPException(status_code=409, detail="Mã nhân viên đã tồn tại")
    return _serialize_row(dict(row), request.app.state.storage)


@router.put("/employees/{employee_id}")
async def update_employee(
    employee_id: uuid.UUID,
    body: EmployeeUpdate,
    request: Request,
    _: str = Depends(require_admin),
):
    pool: asyncpg.Pool = request.app.state.db_pool
    updates = body.model_dump(exclude_unset=True)
    if not updates:
        raise HTTPException(status_code=400, detail="Không có trường cần cập nhật")
    cols = []
    vals: list[Any] = [employee_id]
    for i, (k, v) in enumerate(updates.items(), start=2):
        cols.append(f"{k} = ${i}")
        vals.append(v)
    async with pool.acquire() as conn:
        row = await conn.fetchrow(
            f"UPDATE employees SET {', '.join(cols)} WHERE id = $1 RETURNING *;",
            *vals,
        )
    if row is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy nhân viên")
    return _serialize_row(dict(row), request.app.state.storage)


@router.delete("/employees/{employee_id}")
async def delete_employee(employee_id: uuid.UUID, request: Request, _: str = Depends(require_admin)):
    pool: asyncpg.Pool = request.app.state.db_pool
    storage = request.app.state.storage
    async with pool.acquire() as conn:
        emp = await conn.fetchrow("SELECT id, avatar_s3_key FROM employees WHERE id = $1;", employee_id)
        if emp is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy nhân viên")
        keys_to_delete: set[str] = set()
        if emp["avatar_s3_key"]:
            keys_to_delete.add(emp["avatar_s3_key"])
        for tbl in ("face_embeddings", "protected_face_embeddings", "attendance_logs", "violations"):
            rows = await conn.fetch(
                f"SELECT s3_key FROM {tbl} WHERE employee_id = $1 AND s3_key IS NOT NULL;",
                employee_id,
            )
            for r in rows:
                keys_to_delete.add(r["s3_key"])
        await conn.execute("DELETE FROM employees WHERE id = $1;", employee_id)

    for key in keys_to_delete:
        try:
            await asyncio.to_thread(storage.delete_object, key)
        except Exception as exc:
            logger.warning("Không xóa được file %s: %s", key, exc)
    return {"deleted": True, "removed_files": len(keys_to_delete)}


@router.get("/employees/{employee_id}/embeddings")
async def list_employee_embeddings(
    employee_id: uuid.UUID,
    request: Request,
    _: str = Depends(require_admin),
):
    pool: asyncpg.Pool = request.app.state.db_pool
    storage = request.app.state.storage
    tbl = "protected_face_embeddings" if get_config().polyprotect_enabled else "face_embeddings"
    async with pool.acquire() as conn:
        rows = await conn.fetch(
            f"""
            SELECT id, employee_id, pose_type, s3_key, yaw_deg, pitch_deg, created_at
            FROM {tbl}
            WHERE employee_id = $1
            ORDER BY created_at ASC;
            """,
            employee_id,
        )
    return [_serialize_row(dict(r), storage) for r in rows]

@router.post("/employees/{employee_id}/revoke-template")
async def revoke_employee_template(
    employee_id: uuid.UUID,
    request: Request,
    _: str = Depends(require_admin),
):
    """Hủy khóa (C_u, E_u) & toàn bộ mẫu bảo vệ cũ để cấp lại mẫu mới khi nghi ngờ lộ DB."""
    pool: asyncpg.Pool = request.app.state.db_pool
    storage = request.app.state.storage
    async with pool.acquire() as conn:
        emp = await conn.fetchval("SELECT id FROM employees WHERE id = $1;", employee_id)
        if emp is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy nhân viên")

        keys_to_delete: set[str] = set()
        for tbl in ("face_embeddings", "protected_face_embeddings"):
            rows = await conn.fetch(
                f"SELECT s3_key FROM {tbl} WHERE employee_id = $1 AND s3_key IS NOT NULL;",
                employee_id,
            )
            keys_to_delete.update(r["s3_key"] for r in rows)

        async with conn.transaction():
            await conn.execute("DELETE FROM face_embeddings WHERE employee_id = $1;", employee_id)
            await conn.execute("DELETE FROM protected_face_embeddings WHERE employee_id = $1;", employee_id)
            await conn.execute("DELETE FROM polyprotect_keys WHERE employee_id = $1;", employee_id)
            await conn.execute(
                "UPDATE employees SET is_enrolled = FALSE, enrolled_count = 0 WHERE id = $1;",
                employee_id,
            )

    for key in keys_to_delete:
        try:
            await asyncio.to_thread(storage.delete_object, key)
        except Exception as exc:
            logger.warning("Không xóa được ảnh cũ %s: %s", key, exc)

    return {"status": "REVOKED", "employee_id": str(employee_id), "removed_files": len(keys_to_delete)}

class _EnrollStartBody(BaseModel):
    device_id: str
    free_mode: bool = False
    force: bool = False


class _EnrollDeviceBody(BaseModel):
    device_id: str


async def _commit_enroll_samples(
    pool: asyncpg.Pool,
    storage: Any,
    employee_id: uuid.UUID,
    samples: list[_CapturedSample],
    match_threshold: float,
) -> dict[str, Any]:
    """Anti-Duplicate chặn cứng (409) + Thay thế toàn bộ embeddings trong 1 transaction."""
    for s in samples:
        dup = await search_duplicate_embedding(pool, s.embedding_128, exclude_employee_id=employee_id)
        if dup is not None and float(dup["score"]) >= match_threshold:
            dup_avatar = storage.get_url(dup["avatar_s3_key"]) if dup.get("avatar_s3_key") else None
            raise HTTPException(
                status_code=409,
                detail={
                    "message": f"Khuôn mặt trùng với nhân viên {dup['full_name']} ({dup['employee_code']})",
                    "duplicate_employee_id": str(dup["employee_id"]),
                    "duplicate_employee_code": dup["employee_code"],
                    "duplicate_full_name": dup["full_name"],
                    "duplicate_avatar_url": dup_avatar,
                    "score": round(float(dup["score"]), 4),
                    "threshold": match_threshold,
                },
            )

    new_keys: list[str] = []
    old_keys: list[str] = []
    try:
        uploaded_entries: list[tuple[_CapturedSample, str]] = []
        for s in samples:
            jpeg_bytes = await asyncio.to_thread(_encode_jpeg, s.crop_27x_bgr)
            key = f"enroll/{employee_id}/{uuid.uuid4().hex}.jpg"
            await asyncio.to_thread(storage.put_bytes, key, jpeg_bytes, "image/jpeg")
            new_keys.append(key)
            uploaded_entries.append((s, key))

        # Avatar cắt 2.7x từ tấm FRONTAL đầu tiên (fallback tấm đầu tiên nếu free_mode)
        avatar_sample = next((s for s in samples if s.pose_type == "FRONTAL"), samples[0])
        avatar_bytes = await asyncio.to_thread(_encode_jpeg, avatar_sample.crop_27x_bgr)
        avatar_key = f"avatars/{employee_id}/{uuid.uuid4().hex}.jpg"
        await asyncio.to_thread(storage.put_bytes, avatar_key, avatar_bytes, "image/jpeg")
        new_keys.append(avatar_key)

        cfg = get_config()
        async with pool.acquire() as conn:
            async with conn.transaction():
                old_avatar = await conn.fetchval(
                    "SELECT avatar_s3_key FROM employees WHERE id = $1;", employee_id
                )
                if old_avatar:
                    old_keys.append(old_avatar)
                for emb_tbl in ("face_embeddings", "protected_face_embeddings"):
                    old_embs = await conn.fetch(
                        f"SELECT s3_key FROM {emb_tbl} WHERE employee_id = $1;", employee_id
                    )
                    old_keys.extend(r["s3_key"] for r in old_embs if r["s3_key"])

                await conn.execute("DELETE FROM face_embeddings WHERE employee_id = $1;", employee_id)
                await conn.execute(
                    "DELETE FROM protected_face_embeddings WHERE employee_id = $1;", employee_id
                )

                if cfg.polyprotect_enabled:
                    prev_ver = await conn.fetchval(
                        "SELECT key_version FROM polyprotect_keys WHERE employee_id = $1;",
                        employee_id,
                    )
                    new_ver = int(prev_ver or 0) + 1
                    coeffs, exps = generate_user_params(m=cfg.polyprotect_m)
                    coeffs_enc = encrypt_int_list(coeffs, cfg.polyprotect_master_key)
                    exps_enc = encrypt_int_list(exps, cfg.polyprotect_master_key)

                    await conn.execute(
                        """
                        INSERT INTO polyprotect_keys (
                            employee_id, key_version, param_m, param_overlap, coeffs_enc, exps_enc
                        ) VALUES ($1, $2, $3, $4, $5, $6)
                        ON CONFLICT (employee_id) DO UPDATE
                            SET key_version = EXCLUDED.key_version,
                                param_m = EXCLUDED.param_m,
                                param_overlap = EXCLUDED.param_overlap,
                                coeffs_enc = EXCLUDED.coeffs_enc,
                                exps_enc = EXCLUDED.exps_enc,
                                updated_at = NOW();
                        """,
                        employee_id,
                        new_ver,
                        cfg.polyprotect_m,
                        cfg.polyprotect_overlap,
                        coeffs_enc,
                        exps_enc,
                    )
                    for s, key in uploaded_entries:
                        tpl = transform_embedding(
                            s.embedding_128, coeffs, exps, overlap=cfg.polyprotect_overlap
                        )
                        await conn.execute(
                            """
                            INSERT INTO protected_face_embeddings (
                                employee_id, key_version, template, pose_type, s3_key, yaw_deg, pitch_deg
                            ) VALUES ($1, $2, $3, $4, $5, $6, $7);
                            """,
                            employee_id,
                            new_ver,
                            tpl.tolist(),
                            s.pose_type,
                            key,
                            s.yaw_deg,
                            s.pitch_deg,
                        )
                else:
                    for s, key in uploaded_entries:
                        await conn.execute(
                            """
                            INSERT INTO face_embeddings (employee_id, embedding, pose_type, s3_key, yaw_deg, pitch_deg)
                            VALUES ($1, $2, $3, $4, $5, $6);
                            """,
                            employee_id,
                            s.embedding_128.tolist(),
                            s.pose_type,
                            key,
                            s.yaw_deg,
                            s.pitch_deg,
                        )

                await conn.execute(
                    """
                    UPDATE employees
                    SET is_enrolled = TRUE,
                        enrolled_count = $2,
                        avatar_s3_key = $3
                    WHERE id = $1;
                    """,
                    employee_id,
                    len(uploaded_entries),
                    avatar_key,
                )
    except HTTPException:
        raise
    except Exception:
        for k in new_keys:
            try:
                await asyncio.to_thread(storage.delete_object, k)
            except Exception:
                pass
        raise

    for old_k in old_keys:
        if old_k not in new_keys:
            try:
                await asyncio.to_thread(storage.delete_object, old_k)
            except Exception as exc:
                logger.warning("Không xóa được ảnh enroll cũ %s: %s", old_k, exc)

    return {
        "enrolled_count": len(samples),
        "avatar_s3_key": avatar_key,
        "avatar_url": storage.get_url(avatar_key),
    }


@router.post("/employees/{employee_id}/enroll/start")
async def enroll_start(
    employee_id: uuid.UUID,
    body: _EnrollStartBody,
    request: Request,
    _: str = Depends(require_admin),
):
    pool: asyncpg.Pool = request.app.state.db_pool
    enroll_mgr: EnrollManager = request.app.state.enroll_manager
    mqtt_handler = request.app.state.mqtt_handler
    ws_manager = request.app.state.ws_manager

    async with pool.acquire() as conn:
        emp = await conn.fetchval("SELECT id FROM employees WHERE id = $1;", employee_id)
    if emp is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy nhân viên")

    dev = await get_device_by_code(pool, body.device_id)
    if dev is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy thiết bị")

    if enroll_mgr.get_session(body.device_id) is not None:
        raise HTTPException(status_code=409, detail="Camera đang chạy phiên đăng ký khác")

    if dev["mode"] == "ATTENDANCE" and not body.force:
        raise HTTPException(
            status_code=409,
            detail={
                "message": "Camera đang chạy chế độ ATTENDANCE. Xác nhận chuyển sang ENROLL?",
                "requires_confirmation": True,
            },
        )

    request.app.state.settings_cache = await get_all_settings(pool)
    enroll_mgr.start_session(body.device_id, employee_id, body.free_mode)
    ws_manager.device_modes[body.device_id] = "ENROLL"
    async with pool.acquire() as conn:
        await conn.execute("UPDATE devices SET mode = 'ENROLL' WHERE id = $1;", dev["id"])
    await mqtt_handler.dispatch_command(body.device_id, "SET_MODE", mode="ENROLL")
    return {
        "status": "STARTED",
        "device_id": body.device_id,
        "employee_id": str(employee_id),
        "free_mode": body.free_mode,
        "timeout_sec": enroll_mgr.timeout_sec,
    }


@router.post("/employees/{employee_id}/enroll/confirm")
async def enroll_confirm(
    employee_id: uuid.UUID,
    body: _EnrollDeviceBody,
    request: Request,
    _: str = Depends(require_admin),
):
    pool: asyncpg.Pool = request.app.state.db_pool
    enroll_mgr: EnrollManager = request.app.state.enroll_manager
    storage = request.app.state.storage
    mqtt_handler = request.app.state.mqtt_handler
    ws_manager = request.app.state.ws_manager

    sess = enroll_mgr.get_session(body.device_id)
    if sess is None or sess.employee_id != employee_id:
        raise HTTPException(status_code=404, detail="Phiên ENROLL không tồn tại hoặc đã hết hạn")

    if len(sess.captured) < ENROLL_TOTAL_IMAGES:
        raise HTTPException(
            status_code=400,
            detail=f"Chưa đủ {ENROLL_TOTAL_IMAGES} ảnh (hiện có {len(sess.captured)})",
        )

    settings = await get_all_settings(pool)
    match_th = float(settings.get("match_threshold", 0.55))
    result = await _commit_enroll_samples(pool, storage, employee_id, sess.captured, match_th)

    enroll_mgr.drop_session(body.device_id)
    ws_manager.device_modes[body.device_id] = "IDLE"
    async with pool.acquire() as conn:
        await conn.execute("UPDATE devices SET mode = 'IDLE' WHERE device_id = $1;", body.device_id)
    await mqtt_handler.dispatch_command(body.device_id, "SET_MODE", mode="IDLE")
    return {"status": "SAVED", "employee_id": str(employee_id), **result}


@router.post("/employees/{employee_id}/enroll/cancel")
async def enroll_cancel(
    employee_id: uuid.UUID,
    body: _EnrollDeviceBody,
    request: Request,
    _: str = Depends(require_admin),
):
    pool: asyncpg.Pool = request.app.state.db_pool
    enroll_mgr: EnrollManager = request.app.state.enroll_manager
    mqtt_handler = request.app.state.mqtt_handler
    ws_manager = request.app.state.ws_manager

    sess = enroll_mgr.get_session(body.device_id)
    if sess is not None and sess.employee_id == employee_id:
        enroll_mgr.drop_session(body.device_id)
    ws_manager.device_modes[body.device_id] = "IDLE"
    async with pool.acquire() as conn:
        await conn.execute("UPDATE devices SET mode = 'IDLE' WHERE device_id = $1;", body.device_id)
    await mqtt_handler.dispatch_command(body.device_id, "SET_MODE", mode="IDLE")
    return {"status": "CANCELLED", "device_id": body.device_id}


@router.post("/employees/{employee_id}/enroll/upload")
async def enroll_upload(
    employee_id: uuid.UUID,
    request: Request,
    files: list[UploadFile] = File(...),
    _: str = Depends(require_admin),
):
    pool: asyncpg.Pool = request.app.state.db_pool
    storage = request.app.state.storage
    ai = request.app.state.ai_models

    if not (1 <= len(files) <= ENROLL_TOTAL_IMAGES):
        raise HTTPException(status_code=400, detail="Chỉ cho phép upload từ 1 đến 7 ảnh")

    async with pool.acquire() as conn:
        emp = await conn.fetchval("SELECT id FROM employees WHERE id = $1;", employee_id)
    if emp is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy nhân viên")

    if ai is None:
        raise HTTPException(status_code=503, detail="AI models chưa sẵn sàng")

    settings = await get_all_settings(pool)
    angles = settings.get("enroll_angles") or {}
    match_th = float(settings.get("match_threshold", 0.55))

    samples: list[_CapturedSample] = []
    for f in files:
        raw = await f.read()
        frame_bgr = await asyncio.to_thread(_decode_jpeg, raw)
        if frame_bgr is None:
            raise HTTPException(status_code=400, detail=f"File '{f.filename}' không phải ảnh hợp lệ")
        faces = await asyncio.to_thread(ai.detect, frame_bgr)
        if len(faces) == 0:
            raise HTTPException(status_code=400, detail=f"Ảnh '{f.filename}' không phát hiện khuôn mặt")
        if len(faces) >= 2:
            raise HTTPException(
                status_code=400,
                detail=f"Ảnh '{f.filename}' có {len(faces)} khuôn mặt, chỉ cho phép đúng 1",
            )
        bbox = tuple(int(round(float(v))) for v in faces[0]["bbox"])
        lmk = await asyncio.to_thread(ai.infer_landmarks, frame_bgr, bbox)
        vec = _l2_normalize(await asyncio.to_thread(ai.embed, frame_bgr, lmk["kps5"]))
        yaw = float(lmk["yaw"])
        pitch = float(lmk["pitch"])
        pose_type = _classify_enroll_pose(yaw, pitch, angles) or "FREE"
        crop_27x = _crop_face_thumbnail(frame_bgr, bbox, scale=1.45)
        samples.append(
            _CapturedSample(
                pose_type=pose_type,
                embedding_128=vec,
                crop_27x_bgr=crop_27x,
                yaw_deg=yaw,
                pitch_deg=pitch,
            )
        )

    result = await _commit_enroll_samples(pool, storage, employee_id, samples, match_th)
    return {"status": "SAVED", "employee_id": str(employee_id), **result}


# ---------------------------------------------------------------------------
# 4. Devices & RAM-only Snapshot (Tab 7)
# ---------------------------------------------------------------------------
@router.get("/devices")
async def list_devices(request: Request, _: str = Depends(require_admin)):
    pool: asyncpg.Pool = request.app.state.db_pool
    async with pool.acquire() as conn:
        rows = await conn.fetch(
            """
            SELECT id, device_id, name, location, role, mode, is_online, flash_level,
                   wifi_rssi, free_heap_kb, avg_fps, avg_latency_ms, last_seen_at,
                   created_at, updated_at
            FROM devices
            ORDER BY device_id ASC;
            """
        )
    return [dict(r) for r in rows]


@router.get("/devices/{device_ref}")
async def get_device(device_ref: str, request: Request, _: str = Depends(require_admin)):
    dev = await _resolve_device(request.app.state.db_pool, device_ref)
    if dev is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy thiết bị")
    dev.pop("device_token", None)
    return dev


@router.post("/devices", status_code=201)
async def create_device(body: DeviceCreate, request: Request, _: str = Depends(require_admin)):
    pool: asyncpg.Pool = request.app.state.db_pool
    raw_token = secrets.token_urlsafe(24)
    token_hash = (await asyncio.to_thread(bcrypt.hashpw, raw_token.encode(), bcrypt.gensalt())).decode()
    async with pool.acquire() as conn:
        try:
            row = await conn.fetchrow(
                """
                INSERT INTO devices (device_id, name, location, device_token, role, mode, is_online)
                VALUES ($1, $2, $3, $4, $5, 'IDLE', FALSE)
                RETURNING id, device_id, name, location, role, mode, is_online, flash_level,
                          wifi_rssi, free_heap_kb, avg_fps, avg_latency_ms, last_seen_at,
                          created_at, updated_at;
                """,
                body.device_id,
                body.name,
                body.location,
                token_hash,
                body.role,
            )
        except asyncpg.UniqueViolationError:
            raise HTTPException(status_code=409, detail="device_id đã tồn tại")
    out = dict(row)
    out["device_token_plain"] = raw_token
    return out


@router.put("/devices/{device_ref}")
async def update_device(
    device_ref: str,
    body: DeviceUpdate,
    request: Request,
    _: str = Depends(require_admin),
):
    pool: asyncpg.Pool = request.app.state.db_pool
    dev = await _resolve_device(pool, device_ref)
    if dev is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy thiết bị")
    updates = body.model_dump(exclude_unset=True)
    if not updates:
        raise HTTPException(status_code=400, detail="Không có trường cần cập nhật")
    cols = [f"{k} = ${i}" for i, k in enumerate(updates.keys(), start=2)]
    vals = [dev["id"], *updates.values()]
    async with pool.acquire() as conn:
        row = await conn.fetchrow(
            f"""
            UPDATE devices SET {', '.join(cols)}
            WHERE id = $1
            RETURNING id, device_id, name, location, role, mode, is_online, flash_level,
                      wifi_rssi, free_heap_kb, avg_fps, avg_latency_ms, last_seen_at,
                      created_at, updated_at;
            """,
            *vals,
        )
    return dict(row)


@router.delete("/devices/{device_ref}")
async def delete_device(device_ref: str, request: Request, _: str = Depends(require_admin)):
    pool: asyncpg.Pool = request.app.state.db_pool
    dev = await _resolve_device(pool, device_ref)
    if dev is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy thiết bị")
    async with pool.acquire() as conn:
        await conn.execute("DELETE FROM devices WHERE id = $1;", dev["id"])
    request.app.state.snapshots.pop(dev["device_id"], None)
    request.app.state.ws_manager.device_modes.pop(dev["device_id"], None)
    return {"deleted": True}


@router.post("/devices/{device_ref}/rotate-token")
async def rotate_device_token(device_ref: str, request: Request, _: str = Depends(require_admin)):
    pool: asyncpg.Pool = request.app.state.db_pool
    dev = await _resolve_device(pool, device_ref)
    if dev is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy thiết bị")
    raw_token = secrets.token_urlsafe(24)
    token_hash = (await asyncio.to_thread(bcrypt.hashpw, raw_token.encode(), bcrypt.gensalt())).decode()
    async with pool.acquire() as conn:
        await conn.execute("UPDATE devices SET device_token = $2 WHERE id = $1;", dev["id"], token_hash)
    return {"device_id": dev["device_id"], "device_token_plain": raw_token}


@router.post("/devices/{device_ref}/command")
async def send_device_command(
    device_ref: str,
    body: DeviceCommandRequest,
    request: Request,
    _: str = Depends(require_admin),
):
    pool: asyncpg.Pool = request.app.state.db_pool
    dev = await _resolve_device(pool, device_ref)
    if dev is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy thiết bị")
    code = dev["device_id"]
    mqtt_handler = request.app.state.mqtt_handler
    ws_manager = request.app.state.ws_manager

    kwargs: dict[str, Any] = {}
    action = "SET_FLASH" if body.action == "FLASH" else body.action
    if body.mode is not None:
        kwargs["mode"] = body.mode
        ws_manager.device_modes[code] = body.mode
        async with pool.acquire() as conn:
            await conn.execute("UPDATE devices SET mode = $2 WHERE id = $1;", dev["id"], body.mode)
    if body.preview_submode is not None:
        ws_manager.preview_submodes[code] = body.preview_submode
    if body.flash_level is not None:
        kwargs["flash_level"] = body.flash_level
        async with pool.acquire() as conn:
            await conn.execute(
                "UPDATE devices SET flash_level = $2 WHERE id = $1;", dev["id"], body.flash_level
            )

    cmd_id = await mqtt_handler.dispatch_command(code, action, **kwargs)
    return {"cmd_id": cmd_id, "device_id": code, "action": action, **kwargs}


@router.post("/devices/{device_id}/snapshot")
async def upload_device_snapshot(
    device_id: str,
    request: Request,
    x_device_token: str | None = Header(default=None, alias="X-Device-Token"),
    token: str | None = Query(default=None),
):
    """Chỉ xác thực bằng device_token; lưu ảnh thuần trong RAM (0 file disk, 0 dòng DB)."""
    raw_token = x_device_token or token
    if not raw_token:
        raise HTTPException(status_code=401, detail="Thiếu device_token")
    dev = await get_device_by_code(request.app.state.db_pool, device_id)
    if dev is None:
        raise HTTPException(status_code=401, detail="Thiết bị hoặc token không hợp lệ")
    ok = await asyncio.to_thread(
        bcrypt.checkpw,
        raw_token.encode("utf-8"),
        str(dev["device_token"]).encode("utf-8"),
    )
    if not ok:
        raise HTTPException(status_code=401, detail="device_token không hợp lệ")

    raw_bytes = await request.body()
    if not raw_bytes:
        raise HTTPException(status_code=400, detail="Body ảnh rỗng")
    request.app.state.snapshots[device_id] = raw_bytes
    return {"ok": True, "size_bytes": len(raw_bytes)}


@router.get("/devices/{device_id}/snapshot")
async def get_device_snapshot(
    device_id: str,
    request: Request,
    _: str = Depends(require_admin),
):
    raw_bytes = request.app.state.snapshots.get(device_id)
    if not raw_bytes:
        raise HTTPException(status_code=404, detail="Chưa có ảnh snapshot tạm trong RAM")
    return Response(content=raw_bytes, media_type="image/jpeg")


@router.get("/devices/{device_ref}/history-offline")
async def device_offline_history(
    device_ref: str,
    request: Request,
    _: str = Depends(require_admin),
):
    pool: asyncpg.Pool = request.app.state.db_pool
    dev = await _resolve_device(pool, device_ref)
    if dev is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy thiết bị")
    async with pool.acquire() as conn:
        rows = await conn.fetch(
            """
            SELECT * FROM violations
            WHERE device_id = $1 AND type = 'CAMERA_OFFLINE'
            ORDER BY created_at DESC
            LIMIT 100;
            """,
            dev["id"],
        )
    return [_serialize_row(dict(r)) for r in rows]


# ---------------------------------------------------------------------------
# 5. Attendance, Timesheets, Absent, Manual & CSV Export (Tab 3)
# ---------------------------------------------------------------------------
@router.get("/attendance/logs")
async def list_attendance_logs(
    request: Request,
    from_date: date | None = None,
    to_date: date | None = None,
    employee_id: uuid.UUID | None = None,
    _: str = Depends(require_admin),
):
    pool: asyncpg.Pool = request.app.state.db_pool
    conds = ["1=1"]
    vals: list[Any] = []
    if from_date:
        vals.append(from_date)
        conds.append(f"al.work_date >= ${len(vals)}")
    if to_date:
        vals.append(to_date)
        conds.append(f"al.work_date <= ${len(vals)}")
    if employee_id:
        vals.append(employee_id)
        conds.append(f"al.employee_id = ${len(vals)}")
    async with pool.acquire() as conn:
        rows = await conn.fetch(
            f"""
            SELECT al.*, e.employee_code, e.full_name, d.device_id AS device_code
            FROM attendance_logs al
            JOIN employees e ON e.id = al.employee_id
            LEFT JOIN devices d ON d.id = al.device_id
            WHERE {' AND '.join(conds)}
            ORDER BY al.scanned_at DESC
            LIMIT 500;
            """,
            *vals,
        )
    return [_serialize_row(dict(r), request.app.state.storage) for r in rows]


@router.get("/attendance/timesheets")
async def list_timesheets(
    request: Request,
    work_date: date | None = None,
    from_date: date | None = None,
    to_date: date | None = None,
    department: str | None = None,
    _: str = Depends(require_admin),
):
    pool: asyncpg.Pool = request.app.state.db_pool
    if from_date and to_date:
        async with pool.acquire() as conn:
            if department:
                rows = await conn.fetch(
                    """
                    SELECT * FROM v_daily_timesheets
                    WHERE work_date BETWEEN $1 AND $2 AND department = $3
                    ORDER BY work_date DESC, employee_code ASC;
                    """,
                    from_date,
                    to_date,
                    department,
                )
            else:
                rows = await conn.fetch(
                    """
                    SELECT * FROM v_daily_timesheets
                    WHERE work_date BETWEEN $1 AND $2
                    ORDER BY work_date DESC, employee_code ASC;
                    """,
                    from_date,
                    to_date,
                )
        return [dict(r) for r in rows]

    wd = work_date or from_date or datetime.now(VN_TZ).date()
    return await get_daily_timesheets(pool, wd, department=department)


@router.get("/attendance/absent")
async def list_absent(
    request: Request,
    work_date: date | None = None,
    _: str = Depends(require_admin),
):
    wd = work_date or datetime.now(VN_TZ).date()
    return await get_absent_employees(request.app.state.db_pool, wd)


@router.post("/attendance/manual", status_code=201)
async def create_manual_attendance(
    body: ManualAttendanceCreate,
    request: Request,
    admin_user: str = Depends(require_admin),
):
    if not body.manual_note or not body.manual_note.strip():
        raise HTTPException(status_code=400, detail="manual_note bắt buộc phải có nội dung")
    pool: asyncpg.Pool = request.app.state.db_pool
    ts = body.scanned_at
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=VN_TZ)
    wd = body.work_date or ts.astimezone(VN_TZ).date()

    async with pool.acquire() as conn:
        emp = await conn.fetchval("SELECT id FROM employees WHERE id = $1;", body.employee_id)
        if emp is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy nhân viên")
        row = await conn.fetchrow(
            """
            INSERT INTO attendance_logs (
                employee_id, scanned_at, work_date, event_type,
                active_liveness_passed, spoof_status, is_valid,
                is_manual, manual_by, manual_note
            ) VALUES ($1, $2, $3, $4, FALSE, 'SKIPPED', TRUE, TRUE, $5, $6)
            RETURNING *;
            """,
            body.employee_id,
            ts,
            wd,
            body.event_type,
            admin_user,
            body.manual_note,
        )
    return _serialize_row(dict(row))

@router.patch("/attendance/logs/{log_id}/validity")
async def update_log_validity(
    log_id: uuid.UUID,
    body: AttendanceValidityUpdate,
    request: Request,
    admin_user: str = Depends(require_admin),
):
    pool: asyncpg.Pool = request.app.state.db_pool
    async with pool.acquire() as conn:
        target = await conn.fetchrow("SELECT * FROM attendance_logs WHERE id = $1;", log_id)
        if target is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy bản ghi chấm công")

        # Chặn hủy Check-in nếu trong cùng ngày vẫn còn lượt Check-out hợp lệ
        if target["is_valid"] and not body.is_valid and target["event_type"] != "CHECK_OUT":
            same_day_valid = await conn.fetch(
                """
                SELECT id, event_type, scanned_at
                FROM attendance_logs
                WHERE employee_id = $1
                  AND work_date = $2
                  AND is_valid = TRUE
                ORDER BY scanned_at ASC, id ASC;
                """,
                target["employee_id"],
                target["work_date"],
            )
            has_blocking_checkout = False
            if target["event_type"] == "CHECK_IN":
                has_blocking_checkout = any(
                    r["id"] != target["id"]
                    and (
                        r["event_type"] == "CHECK_OUT"
                        or (r["event_type"] == "AUTO" and r["scanned_at"] > target["scanned_at"])
                    )
                    for r in same_day_valid
                )
            else:
                # event_type == 'AUTO': lần lẻ (index 0, 2, ...) là Check-in -> không được hủy nếu còn lượt sau nó
                idx = next((i for i, r in enumerate(same_day_valid) if r["id"] == target["id"]), -1)
                has_blocking_checkout = idx >= 0 and (idx % 2 == 0) and (idx < len(same_day_valid) - 1)

            if has_blocking_checkout:
                raise HTTPException(
                    status_code=400,
                    detail="Không thể hủy Check-in khi vẫn còn lượt Check-out hợp lệ trong ngày. Vui lòng hủy Check-out trước.",
                )

        row = await conn.fetchrow(
            """
            UPDATE attendance_logs
            SET is_valid = $2,
                manual_by = $3,
                manual_note = COALESCE($4, manual_note)
            WHERE id = $1
            RETURNING *;
            """,
            log_id,
            body.is_valid,
            admin_user,
            body.manual_note,
        )

    await request.app.state.ws_manager.broadcast_dashboard(
        "ATTENDANCE_UPDATED",
        {
            "attendance_id": str(row["id"]),
            "employee_id": str(row["employee_id"]),
            "work_date": row["work_date"].isoformat(),
            "is_valid": bool(row["is_valid"]),
        },
    )
    return _serialize_row(dict(row))


@router.get("/attendance/export.csv")
async def export_timesheets_csv(
    request: Request,
    from_date: date | None = None,
    to_date: date | None = None,
    _: str = Depends(require_admin),
):
    pool: asyncpg.Pool = request.app.state.db_pool
    today = datetime.now(VN_TZ).date()
    f_date = from_date or today
    t_date = to_date or f_date
    async with pool.acquire() as conn:
        rows = await conn.fetch(
            """
            SELECT * FROM v_daily_timesheets
            WHERE work_date BETWEEN $1 AND $2
            ORDER BY work_date ASC, employee_code ASC;
            """,
            f_date,
            t_date,
        )

    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(
        [
            "Ngày",
            "Mã NV",
            "Họ tên",
            "Phòng ban",
            "Ca làm việc",
            "Giờ vào",
            "Giờ ra",
            "Đi trễ (phút)",
            "Về sớm (phút)",
            "Tăng ca (phút)",
            "Tổng giờ làm (phút)",
            "Trạng thái",
            "Có chỉnh tay",
        ]
    )
    for r in rows:
        ci = r["check_in_at"].astimezone(VN_TZ).strftime("%H:%M:%S") if r["check_in_at"] else ""
        co = r["check_out_at"].astimezone(VN_TZ).strftime("%H:%M:%S") if r["check_out_at"] else ""
        writer.writerow(
            [
                r["work_date"].isoformat(),
                r["employee_code"],
                r["full_name"],
                r["department"] or "",
                r["shift_name"],
                ci,
                co,
                r["late_minutes"],
                r["early_leave_minutes"],
                r["overtime_minutes"],
                r["work_minutes"],
                r["status"],
                "Có" if r["has_manual_entry"] else "Không",
            ]
        )

    csv_bytes = b"\xef\xbb\xbf" + buf.getvalue().encode("utf-8")
    return Response(
        content=csv_bytes,
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="timesheets_{f_date}_{t_date}.csv"'},
    )


# ---------------------------------------------------------------------------
# 6. Violations & Ma trận Duyệt 6 loại (Tab 4)
# ---------------------------------------------------------------------------
@router.get("/violations")
async def list_violations(
    request: Request,
    status_filter: str | None = Query(default=None, alias="status"),
    type_filter: str | None = Query(default=None, alias="type"),
    _: str = Depends(require_admin),
):
    pool: asyncpg.Pool = request.app.state.db_pool
    storage = request.app.state.storage
    conds = ["1=1"]
    vals: list[Any] = []
    if status_filter:
        vals.append(status_filter)
        conds.append(f"v.status = ${len(vals)}")
    if type_filter:
        vals.append(type_filter)
        conds.append(f"v.type = ${len(vals)}")
    async with pool.acquire() as conn:
        rows = await conn.fetch(
            f"""
            SELECT v.*,
                   e.employee_code, e.full_name, e.avatar_s3_key,
                   d.device_id AS device_code,
                   al.match_score, al.spoof_score, al.spoof_status, al.is_valid AS log_is_valid
            FROM violations v
            LEFT JOIN employees e ON e.id = v.employee_id
            LEFT JOIN devices d ON d.id = v.device_id
            LEFT JOIN attendance_logs al ON al.id = v.attendance_log_id
            WHERE {' AND '.join(conds)}
            ORDER BY v.created_at DESC
            LIMIT 500;
            """,
            *vals,
        )
    return [_serialize_row(dict(r), storage) for r in rows]


@router.post("/violations/{violation_id}/review")
async def review_violation(
    violation_id: uuid.UUID,
    body: ViolationReviewRequest,
    request: Request,
    admin_user: str = Depends(require_admin),
):
    pool: asyncpg.Pool = request.app.state.db_pool
    action = body.action.strip().upper()
    if action == "RESOLVE":
        action = "RESOLVED"

    async with pool.acquire() as conn:
        vio = await conn.fetchrow("SELECT * FROM violations WHERE id = $1;", violation_id)
        if vio is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy vi phạm")

        vtype = vio["type"]
        new_status: str

        async with conn.transaction():
            if vtype in ("SPOOF_ATTEMPT", "NEED_REVIEW"):
                if action == "APPROVE_VALID":
                    new_status = "APPROVED_VALID"
                    if vio["attendance_log_id"] is not None:
                        await conn.execute(
                            "UPDATE attendance_logs SET is_valid = TRUE WHERE id = $1;",
                            vio["attendance_log_id"],
                        )
                elif action == "CONFIRM_VIOLATION":
                    new_status = "CONFIRMED_VIOLATION"
                    if vio["attendance_log_id"] is not None:
                        await conn.execute(
                            "UPDATE attendance_logs SET is_valid = FALSE WHERE id = $1;",
                            vio["attendance_log_id"],
                        )
                else:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Hành động '{action}' không hợp lệ cho vi phạm {vtype}",
                    )

            elif vtype == "MISSING_CHECKOUT":
                if action in ("MANUAL_OVERRIDE", "ADD_CHECKOUT"):
                    if not body.checkout_time:
                        raise HTTPException(status_code=400, detail="Thiếu checkout_time cho MANUAL_OVERRIDE")
                    raw_t = body.checkout_time.strip()
                    wd: date = vio["work_date"]
                    if "T" in raw_t or "-" in raw_t:
                        out_dt = datetime.fromisoformat(raw_t)
                        if out_dt.tzinfo is None:
                            out_dt = out_dt.replace(tzinfo=VN_TZ)
                    else:
                        parts = raw_t.split(":")
                        hh, mm = int(parts[0]), int(parts[1])
                        ss = int(parts[2]) if len(parts) >= 3 else 0
                        out_dt = datetime(wd.year, wd.month, wd.day, hh, mm, ss, tzinfo=VN_TZ)

                    await conn.execute(
                        """
                        INSERT INTO attendance_logs (
                            employee_id, scanned_at, work_date, event_type,
                            active_liveness_passed, spoof_status, is_valid,
                            is_manual, manual_by, manual_note
                        ) VALUES ($1, $2, $3, 'CHECK_OUT', FALSE, 'SKIPPED', TRUE, TRUE, $4, $5);
                        """,
                        vio["employee_id"],
                        out_dt,
                        wd,
                        admin_user,
                        body.review_note or "Bổ sung giờ ra từ Tab Vi phạm",
                    )
                    new_status = "RESOLVED"
                elif action == "CONFIRM_VIOLATION":
                    new_status = "CONFIRMED_VIOLATION"
                elif action == "RESOLVED":
                    new_status = "RESOLVED"
                else:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Hành động '{action}' không hợp lệ cho vi phạm {vtype}",
                    )

            elif vtype in ("ACTIVE_LIVENESS_FAILED", "UNKNOWN_FACE", "CAMERA_OFFLINE"):
                if action == "RESOLVED":
                    new_status = "RESOLVED"
                elif action == "CONFIRM_VIOLATION" and vtype in ("ACTIVE_LIVENESS_FAILED", "UNKNOWN_FACE"):
                    new_status = "CONFIRMED_VIOLATION"
                else:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Vi phạm {vtype} chỉ chấp nhận hành động 'RESOLVED'",
                    )

            updated = await conn.fetchrow(
                """
                UPDATE violations
                SET status = $2,
                    reviewed_by = $3,
                    reviewed_at = NOW(),
                    review_note = $4
                WHERE id = $1
                RETURNING *;
                """,
                violation_id,
                new_status,
                admin_user,
                body.review_note,
            )

    return _serialize_row(dict(updated))


# ---------------------------------------------------------------------------
# 7. Shifts (Tab 6)
# ---------------------------------------------------------------------------
@router.get("/shifts")
async def list_shifts(request: Request, _: str = Depends(require_admin)):
    pool: asyncpg.Pool = request.app.state.db_pool
    async with pool.acquire() as conn:
        rows = await conn.fetch("SELECT * FROM shifts ORDER BY is_default DESC, id ASC;")
    return [dict(r) for r in rows]


@router.post("/shifts", status_code=201)
async def create_shift(body: ShiftCreate, request: Request, _: str = Depends(require_admin)):
    pool: asyncpg.Pool = request.app.state.db_pool
    async with pool.acquire() as conn:
        try:
            async with conn.transaction():
                if body.is_default:
                    await conn.execute("UPDATE shifts SET is_default = FALSE WHERE is_default = TRUE;")
                row = await conn.fetchrow(
                    """
                    INSERT INTO shifts (
                        name, start_time, end_time,
                        grace_late_minutes, grace_early_minutes,
                        ot_threshold_minutes, min_checkout_gap_minutes,
                        work_days, is_default
                    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                    RETURNING *;
                    """,
                    body.name,
                    body.start_time,
                    body.end_time,
                    body.grace_late_minutes,
                    body.grace_early_minutes,
                    body.ot_threshold_minutes,
                    body.min_checkout_gap_minutes,
                    body.work_days,
                    body.is_default,
                )
        except asyncpg.UniqueViolationError:
            raise HTTPException(status_code=409, detail="Tên ca làm việc đã tồn tại")
        except asyncpg.CheckViolationError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
    return dict(row)


@router.put("/shifts/{shift_id}")
async def update_shift(
    shift_id: int,
    body: ShiftUpdate,
    request: Request,
    _: str = Depends(require_admin),
):
    pool: asyncpg.Pool = request.app.state.db_pool
    updates = body.model_dump(exclude_unset=True)
    if not updates:
        raise HTTPException(status_code=400, detail="Không có trường cần cập nhật")

    async with pool.acquire() as conn:
        existing = await conn.fetchrow("SELECT * FROM shifts WHERE id = $1;", shift_id)
        if existing is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy ca làm việc")
        new_start = updates.get("start_time", existing["start_time"])
        new_end = updates.get("end_time", existing["end_time"])
        if new_end <= new_start:
            raise HTTPException(status_code=400, detail="end_time phải lớn hơn start_time")

        try:
            async with conn.transaction():
                if updates.get("is_default") is True:
                    await conn.execute(
                        "UPDATE shifts SET is_default = FALSE WHERE is_default = TRUE AND id <> $1;",
                        shift_id,
                    )
                cols = [f"{k} = ${i}" for i, k in enumerate(updates.keys(), start=2)]
                row = await conn.fetchrow(
                    f"UPDATE shifts SET {', '.join(cols)} WHERE id = $1 RETURNING *;",
                    shift_id,
                    *updates.values(),
                )
        except asyncpg.UniqueViolationError:
            raise HTTPException(status_code=409, detail="Tên ca làm việc đã tồn tại")
    return dict(row)


@router.delete("/shifts/{shift_id}")
async def delete_shift(shift_id: int, request: Request, _: str = Depends(require_admin)):
    pool: asyncpg.Pool = request.app.state.db_pool
    async with pool.acquire() as conn:
        try:
            res = await conn.execute("DELETE FROM shifts WHERE id = $1;", shift_id)
        except (asyncpg.RaiseError, asyncpg.ForeignKeyViolationError) as exc:
            raise HTTPException(status_code=409, detail=str(exc))
    if res == "DELETE 0":
        raise HTTPException(status_code=404, detail="Không tìm thấy ca làm việc")
    return {"deleted": True}


# ---------------------------------------------------------------------------
# 8. Settings (Tab 8 — cập nhật tức thì không cần restart)
# ---------------------------------------------------------------------------
@router.get("/settings")
async def get_settings(request: Request, _: str = Depends(require_admin)):
    settings = await get_all_settings(request.app.state.db_pool)
    request.app.state.settings_cache = settings
    return settings


@router.put("/settings")
async def put_settings(
    request: Request,
    body: dict[str, Any] = Body(...),
    _: str = Depends(require_admin),
):
    if set(body.keys()) == {"settings"} and isinstance(body["settings"], dict):
        updates = body["settings"]
    elif set(body.keys()) == {"updates"} and isinstance(body["updates"], dict):
        updates = body["updates"]
    else:
        updates = body

    if not updates:
        raise HTTPException(status_code=400, detail="Không có cấu hình nào để cập nhật")

    if "liveness_num_actions" in updates and updates["liveness_num_actions"] not in (0, 1, 2):
        raise HTTPException(status_code=400, detail="liveness_num_actions chỉ nhận 0, 1 hoặc 2")
    if "debounce_scope" in updates and updates["debounce_scope"] not in ("GLOBAL", "PER_CAMERA"):
        raise HTTPException(status_code=400, detail="debounce_scope chỉ nhận GLOBAL hoặc PER_CAMERA")

    pool: asyncpg.Pool = request.app.state.db_pool
    for key, val in updates.items():
        await upsert_setting(pool, str(key), val)

    merged = await get_all_settings(pool)
    request.app.state.settings_cache = merged
    return merged


# ---------------------------------------------------------------------------
# 9. Media Local (JWT + chống Path Traversal)
# ---------------------------------------------------------------------------
@router.get("/media/{file_path:path}")
async def get_media_file(
    file_path: str,
    request: Request,
    _: str = Depends(require_admin),
):
    clean_key = _safe_media_key(file_path)
    storage = request.app.state.storage
    try:
        data = await asyncio.to_thread(storage.get_bytes, clean_key)
    except ValueError:
        raise HTTPException(status_code=400, detail="Đường dẫn media không hợp lệ")
    if data is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy file media")
    media_type, _ = mimetypes.guess_type(clean_key)
    return Response(content=data, media_type=media_type or "application/octet-stream")