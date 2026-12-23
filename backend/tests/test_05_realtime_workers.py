"""
Tầng 5: WebSocket Realtime, MQTT Control Plane & 2 Workers (worker_spoof, worker_scheduler).
Phủ 100% mã test W-01 -> W-05 theo TEST_SPEC.md.

CONTRACT BẮT BUỘC CHO `backend/app/routes_ws.py`, `workers.py`, `main.py`:
1. WebSocket Binary Framing:
   - `/ws/camera/{device_id}?token=<raw_device_token>`:
     * ESP32 -> Server: struct.pack("<II", frame_seq, t_capture_ms) + jpeg_bytes
     * Server -> ESP32: JSON text {"frame_seq": int, "t_server_ms": float, "status": str}
     * Hàng đợi Latest-Frame-Only (kích thước 1): thả frame cũ khi AI đang bận.
   - `/ws/kiosk/{device_id}?token=<jwt>`:
     * Lazy Relay: không serialize/gửi JPEG khi chưa có client kết nối.
     * Server -> Web: struct.pack("<I", len(json_bytes)) + json_bytes + jpeg_bytes
       (JSON gồm frame_seq, mode, preview_submode, fps, latency_ms, boxes).
     * Web -> Server: {"type": "ping", "client_ts": float} -> Server trả {"type": "pong", "client_ts": float}.
     * Web -> Server: {"type": "set_preview_submode", "submode": "RECOG_TEST"|"SPOOF_TEST"}.
   - `/ws/dashboard?token=<jwt>`:
     * Server -> Web: JSON {"event_type": ..., "payload": {...}}.
2. Workers (`backend/app/workers.py`):
   - `await process_spoof_batch(pool, storage, spoof_model, notify_client, event_publisher, max_batch=10) -> int`:
     * Quét tối đa `max_batch` dòng `spoof_status = 'PENDING'`, chạy `spoof_model.infer(img_bgr)`.
     * Xử lý đủ 3 vùng điểm (`>= spoof_real_threshold`, `[spoof_fake_threshold, spoof_real_threshold)`, `< spoof_fake_threshold`).
     * Khi lỗi tải ảnh/suy luận: tăng `spoof_retry_count`; đạt 3 lần -> chuyển `NEED_REVIEW` + tạo violation `NEED_REVIEW`.
   - `await run_missing_checkout_scan(pool, work_date: date) -> int` (Job 23:55 idempotent).
   - `await run_daily_email_report(pool, notify_client, work_date: date) -> bool` (Job 23:59 gửi cả ngày trống).
3. MQTT Control Plane (`app.state.mqtt_handler`):
   - `await handle_status(device_id: str, payload: dict, now_dt: datetime | None = None)`
   - `await handle_telemetry(device_id: str, payload: dict)`
   - `await handle_ack(device_id: str, payload: dict) -> float | None` (trả về `T_IoT_cmd` theo ms).
"""

from __future__ import annotations

import asyncio
import json
import struct
import time
from datetime import date, datetime
from pathlib import Path
from typing import Any

import bcrypt
import pytest
from starlette.testclient import TestClient

from app.cloud import LocalStorageAdapter
from app.main import create_app
from app.workers import process_spoof_batch, run_daily_email_report, run_missing_checkout_scan
from tests.conftest import VN_TZ, encode_jpeg, make_bgr_frame, vn_dt

MON_WORKDAY = date(2026, 1, 5)
ADMIN_USER = "admin"
ADMIN_PASS = "StrongPass123!"
INTERNAL_SECRET = "ws-test-internal-secret"
RAW_DEVICE_TOKEN = "esp32-ws-token-999"


class SlowMockPipeline:
    """Giả lập pipeline tốn 200ms/frame để kiểm chứng Latest-Frame-Only và Lazy Relay."""

    def __init__(self, delay_sec: float = 0.2):
        self.delay_sec = delay_sec
        self.processed_seqs: list[int] = []

    def process_frame(self, frame_bgr, mode="ATTENDANCE", preview_submode="RECOG_TEST", device_id="cam01", now_ts=None):
        time.sleep(self.delay_sec)
        seq_hint = int(frame_bgr[0, 0, 0])
        self.processed_seqs.append(seq_hint)
        return {
            "boxes": [
                {
                    "track_id": 1,
                    "bbox": [100, 100, 220, 220],
                    "state": "WAIT_FRONTAL",
                    "arrow_dir": "STRAIGHT",
                    "instruction": "Nhìn thẳng",
                    "preview_submode": preview_submode,
                }
            ],
            "recognitions": [],
            "violations": [],
        }


# ===========================================================================
# W-01: ws_camera — Binary Framing & Latest-Frame-Only (không dồn trễ 10x200ms)
# ===========================================================================
@pytest.mark.asyncio
async def test_W01_ws_camera_binary_framing_and_latest_frame_only(db_pool, db_factory, tmp_local_storage, monkeypatch):
    pw_hash = bcrypt.hashpw(ADMIN_PASS.encode(), bcrypt.gensalt()).decode()
    monkeypatch.setenv("ADMIN_USERNAME", ADMIN_USER)
    monkeypatch.setenv("ADMIN_PASSWORD_HASH", pw_hash)
    monkeypatch.setenv("JWT_SECRET", "unit-test-jwt-secret-key-32-bytes!!")
    monkeypatch.setenv("INTERNAL_SECRET", INTERNAL_SECRET)

    tok_hash = bcrypt.hashpw(RAW_DEVICE_TOKEN.encode(), bcrypt.gensalt()).decode()
    await db_factory.create_device(device_id="cam_ws1", mode="ATTENDANCE", token_hash=tok_hash)

    slow_pipe = SlowMockPipeline(delay_sec=0.2)
    app = create_app(db_pool=db_pool, pipeline_factory=lambda _dev: slow_pipe)

    t0 = time.perf_counter()
    acks = []
    with TestClient(app) as client:
        with client.websocket_connect(f"/ws/camera/cam_ws1?token={RAW_DEVICE_TOKEN}") as ws:
            # Bắn dồn 10 frame (frame_seq = 1..10) trong ~100ms
            for seq in range(1, 11):
                jpeg = encode_jpeg(make_bgr_frame(marker_val=seq))
                packet = struct.pack("<II", seq, seq * 10) + jpeg
                ws.send_bytes(packet)
                time.sleep(0.01)

            # Đọc ack cho đến khi nhận được frame_seq = 10
            deadline = time.perf_counter() + 1.4
            while time.perf_counter() < deadline:
                msg = ws.receive_json()
                acks.append(msg)
                if msg["frame_seq"] == 10:
                    break

    elapsed = time.perf_counter() - t0
    ack_seqs = [a["frame_seq"] for a in acks]
    assert 10 in ack_seqs, f"Server phải xử lý và trả frame_seq=10, nhận: {ack_seqs}"
    assert len(ack_seqs) < 10, f"Server phải drop các frame giữa, không xử lý đủ 10 frame: {ack_seqs}"
    assert elapsed < 1.5, f"Tổng thời gian bị dồn trễ ({elapsed:.2f}s), vi phạm Latest-Frame-Only"


# ===========================================================================
# W-02: ws_kiosk — Lazy Relay, Sync Binary Framing [4-byte len LE][JSON][JPEG] & Ping/Pong
# ===========================================================================
@pytest.mark.asyncio
async def test_W02_ws_kiosk_lazy_relay_sync_framing_and_ping_pong(db_pool, db_factory, monkeypatch):
    pw_hash = bcrypt.hashpw(ADMIN_PASS.encode(), bcrypt.gensalt()).decode()
    monkeypatch.setenv("ADMIN_USERNAME", ADMIN_USER)
    monkeypatch.setenv("ADMIN_PASSWORD_HASH", pw_hash)
    monkeypatch.setenv("JWT_SECRET", "unit-test-jwt-secret-key-32-bytes!!")
    monkeypatch.setenv("INTERNAL_SECRET", INTERNAL_SECRET)

    tok_hash = bcrypt.hashpw(RAW_DEVICE_TOKEN.encode(), bcrypt.gensalt()).decode()
    await db_factory.create_device(device_id="cam_kiosk", mode="LIVE_PREVIEW", token_hash=tok_hash)

    fast_pipe = SlowMockPipeline(delay_sec=0.01)
    app = create_app(db_pool=db_pool, pipeline_factory=lambda _dev: fast_pipe)

    with TestClient(app) as client:
        login = client.post("/api/v1/auth/login", json={"username": ADMIN_USER, "password": ADMIN_PASS})
        jwt_tok = login.json()["access_token"]

        # 1. Lazy Relay: khi 0 client ws_kiosk -> bộ đếm relay JPEG phải bằng 0
        with client.websocket_connect(f"/ws/camera/cam_kiosk?token={RAW_DEVICE_TOKEN}") as ws_cam:
            ws_cam.send_bytes(struct.pack("<II", 1, 100) + encode_jpeg(make_bgr_frame(marker_val=5)))
            _ = ws_cam.receive_json()
            assert getattr(app.state.ws_manager, "kiosk_relayed_frames", 0) == 0, (
                "Không có client ws_kiosk thì KHÔNG được serialize/relay JPEG"
            )

            # 2. Mở client ws_kiosk -> kiểm tra ping/pong + đổi submode + nhận binary framing đồng bộ
            with client.websocket_connect(f"/ws/kiosk/cam_kiosk?token={jwt_tok}") as ws_kiosk:
                ws_kiosk.send_json({"type": "ping", "client_ts": 12345.67})
                pong = ws_kiosk.receive_json()
                assert pong["type"] == "pong" and abs(pong["client_ts"] - 12345.67) < 1e-4

                ws_kiosk.send_json({"type": "set_preview_submode", "submode": "SPOOF_TEST"})

                jpeg_in = encode_jpeg(make_bgr_frame(marker_val=42))
                ws_cam.send_bytes(struct.pack("<II", 2, 200) + jpeg_in)
                _ = ws_cam.receive_json()

                raw_pkt = ws_kiosk.receive_bytes()
                (json_len,) = struct.unpack("<I", raw_pkt[:4])
                overlay = json.loads(raw_pkt[4 : 4 + json_len].decode("utf-8"))
                jpeg_out = raw_pkt[4 + json_len :]

                assert overlay["frame_seq"] == 2
                assert "boxes" in overlay and "fps" in overlay and "latency_ms" in overlay
                assert jpeg_out.startswith(b"\xff\xd8") and len(jpeg_out) > 100


# ===========================================================================
# W-03: worker_spoof — 3 vùng điểm (REAL / NEED_REVIEW / SPOOF_DETECTED) & Retry 3 lần
# ===========================================================================
@pytest.mark.asyncio
async def test_W03_worker_spoof_three_score_zones_and_retry_limit(db_pool, db_factory, tmp_local_storage: Path):
    storage = LocalStorageAdapter(base_dir=str(tmp_local_storage))
    emp = await db_factory.create_employee(full_name="Spoof Test Staff")
    cam_uuid = await db_factory.create_device(device_id="cam_sp")

    # Lưu 3 ảnh thật và 1 ảnh cố tình bị thiếu/lỗi để test retry
    keys = {}
    for label in ("real", "review", "fake"):
        k = f"attendance/{label}.jpg"
        p = tmp_local_storage / k
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(encode_jpeg(make_bgr_frame(marker_val={"real": 10, "review": 20, "fake": 30}[label])))
        keys[label] = k

    log_real = await db_factory.add_attendance(
        emp, vn_dt(MON_WORKDAY, 8, 0), MON_WORKDAY, device_uuid=cam_uuid, s3_key=keys["real"], spoof_status="PENDING"
    )
    log_review = await db_factory.add_attendance(
        emp, vn_dt(MON_WORKDAY, 9, 0), MON_WORKDAY, device_uuid=cam_uuid, s3_key=keys["review"], spoof_status="PENDING"
    )
    log_fake = await db_factory.add_attendance(
        emp, vn_dt(MON_WORKDAY, 10, 0), MON_WORKDAY, device_uuid=cam_uuid, s3_key=keys["fake"], spoof_status="PENDING"
    )
    log_err = await db_factory.add_attendance(
        emp, vn_dt(MON_WORKDAY, 11, 0), MON_WORKDAY, device_uuid=cam_uuid, s3_key="attendance/missing_file.jpg", spoof_status="PENDING"
    )

    class MockSpoofByMarker:
        def infer(self, img_bgr) -> float:
            marker = int(img_bgr[0, 0, 0])
            return {10: 0.85, 20: 0.60, 30: 0.20}[marker]

    sent_telegram = []
    published_events = []

    class FakeNotify:
        async def send_telegram(self, event_type: str, text: str, image_bytes: bytes | None = None):
            sent_telegram.append({"event_type": event_type, "text": text, "has_image": image_bytes is not None})

    async def fake_publish_event(event_type: str, payload: dict[str, Any]):
        published_events.append({"event_type": event_type, "payload": payload})

    # Chạy 3 vòng để log_err chạm đúng ngưỡng 3 lần retry
    for _ in range(3):
        await process_spoof_batch(
            db_pool, storage, MockSpoofByMarker(), FakeNotify(), fake_publish_event, max_batch=10
        )

    async with db_pool.acquire() as conn:
        r_real = await conn.fetchrow("SELECT spoof_status, is_valid FROM attendance_logs WHERE id = $1;", log_real)
        r_rev = await conn.fetchrow("SELECT spoof_status, is_valid FROM attendance_logs WHERE id = $1;", log_review)
        r_fake = await conn.fetchrow("SELECT spoof_status, is_valid FROM attendance_logs WHERE id = $1;", log_fake)
        r_err = await conn.fetchrow(
            "SELECT spoof_status, spoof_retry_count, is_valid FROM attendance_logs WHERE id = $1;", log_err
        )
        v_types = await conn.fetch("SELECT attendance_log_id, type FROM violations;")

    assert r_real["spoof_status"] == "REAL" and r_real["is_valid"] is True
    assert r_rev["spoof_status"] == "NEED_REVIEW" and r_rev["is_valid"] is True
    assert r_fake["spoof_status"] == "SPOOF_DETECTED" and r_fake["is_valid"] is False
    assert r_err["spoof_retry_count"] == 3 and r_err["spoof_status"] == "NEED_REVIEW"

    vio_map = {r["attendance_log_id"]: r["type"] for r in v_types}
    assert vio_map.get(log_review) == "NEED_REVIEW"
    assert vio_map.get(log_fake) == "SPOOF_ATTEMPT"
    assert vio_map.get(log_err) == "NEED_REVIEW"

    assert any(t["event_type"] == "SPOOF_ATTEMPT" for t in sent_telegram)
    assert any(e["event_type"] == "SPOOF_UPDATED" for e in published_events)


# ===========================================================================
# W-04: worker_scheduler — Quét 23:55 (idempotent) & Email 23:59 (kể cả ngày trống)
# ===========================================================================
@pytest.mark.asyncio
async def test_W04_worker_scheduler_missing_checkout_and_daily_email(db_pool, db_factory):
    emp_miss = await db_factory.create_employee(full_name="Quen Ra")
    emp_done = await db_factory.create_employee(full_name="Du Cong")

    await db_factory.add_attendance(emp_miss, vn_dt(MON_WORKDAY, 8, 0), MON_WORKDAY)
    await db_factory.add_attendance(emp_done, vn_dt(MON_WORKDAY, 8, 0), MON_WORKDAY)
    await db_factory.add_attendance(emp_done, vn_dt(MON_WORKDAY, 17, 0), MON_WORKDAY)

    # Quét lần 1 -> tạo đúng 1 MISSING_CHECKOUT cho emp_miss
    created1 = await run_missing_checkout_scan(db_pool, MON_WORKDAY)
    assert created1 == 1

    # Quét lần 2 cùng ngày -> idempotent, KHÔNG tạo trùng
    created2 = await run_missing_checkout_scan(db_pool, MON_WORKDAY)
    assert created2 == 0
    async with db_pool.acquire() as conn:
        cnt = await conn.fetchval(
            "SELECT COUNT(*) FROM violations WHERE type = 'MISSING_CHECKOUT' AND work_date = $1;", MON_WORKDAY
        )
    assert cnt == 1

    # Cấu hình danh sách người nhận email báo cáo ngày
    async with db_pool.acquire() as conn:
        await conn.execute(
            """
            UPDATE system_settings
            SET value = '{"enabled": true, "send_time": "23:59", "recipients": ["hr@company.vn"]}'::jsonb
            WHERE key = 'daily_email_report';
            """
        )

    sent_emails = []

    class FakeEmailNotify:
        async def send_email(self, recipients: list[str], subject: str, body_html: str, body_text: str = ""):
            sent_emails.append({"recipients": recipients, "subject": subject, "body_html": body_html})

    # (a) Ngày có dữ liệu
    ok_data = await run_daily_email_report(db_pool, FakeEmailNotify(), MON_WORKDAY)
    assert ok_data is True
    # (b) Ngày trống 0 lượt chấm -> vẫn phải gửi thành công
    ok_empty = await run_daily_email_report(db_pool, FakeEmailNotify(), date(2026, 1, 8))
    assert ok_empty is True
    assert len(sent_emails) == 2
    assert sent_emails[0]["recipients"] == ["hr@company.vn"]


# ===========================================================================
# W-05: MQTT Control Plane — LWT 24/7, Tự đóng RESOLVED, Reboot IDLE & Đo T_IoT_cmd
# ===========================================================================
@pytest.mark.asyncio
async def test_W05_mqtt_control_plane_lwt_247_autoresolve_reboot_and_ack(db_pool, db_factory):
    await db_factory.create_device(device_id="cam_mqtt", mode="ATTENDANCE", is_online=True)

    sent_telegram = []
    published_ws = []

    class FakeNotify:
        async def send_telegram(self, event_type: str, text: str, image_bytes: bytes | None = None):
            sent_telegram.append({"event_type": event_type, "text": text})

    class FakeMQTT:
        def __init__(self):
            self.sent: list[dict[str, Any]] = []

        async def send_command(self, device_id: str, action: str, **kwargs) -> str:
            cmd_id = f"cmd-{len(self.sent) + 1}"
            self.sent.append({"cmd_id": cmd_id, "device_id": device_id, "action": action, **kwargs})
            return cmd_id

    app = create_app(db_pool=db_pool, mqtt_client=FakeMQTT(), notify_client=FakeNotify())
    handler = app.state.mqtt_handler

    # Gắn spy sự kiện dashboard
    orig_broadcast = app.state.ws_manager.broadcast_dashboard

    async def spy_broadcast(event_type: str, payload: dict[str, Any]):
        published_ws.append({"event_type": event_type, "payload": payload})
        await orig_broadcast(event_type, payload)

    app.state.ws_manager.broadcast_dashboard = spy_broadcast

    # (a) LWT OFFLINE lúc 02:00 sáng (24/7, không giới hạn giờ hành chính) -> tạo CAMERA_OFFLINE ngay + Telegram ngay
    await handler.handle_status("cam_mqtt", {"status": "OFFLINE"}, now_dt=vn_dt(MON_WORKDAY, 2, 0, 0))
    async with db_pool.acquire() as conn:
        is_on = await conn.fetchval("SELECT is_online FROM devices WHERE device_id = 'cam_mqtt';")
        vio = await conn.fetchrow(
            """
            SELECT v.id, v.status FROM violations v
            JOIN devices d ON d.id = v.device_id
            WHERE d.device_id = 'cam_mqtt' AND v.type = 'CAMERA_OFFLINE';
            """
        )
    assert is_on is False
    assert vio is not None and vio["status"] == "OPEN"
    assert any(t["event_type"] == "CAMERA_OFFLINE" for t in sent_telegram)
    assert any(e["event_type"] == "DEVICE_STATUS" for e in published_ws)

    # (b) ONLINE trở lại -> is_online = TRUE & TỰ ĐỘNG ĐÓNG CAMERA_OFFLINE sang RESOLVED
    await handler.handle_status("cam_mqtt", {"status": "ONLINE"}, now_dt=vn_dt(MON_WORKDAY, 2, 5, 0))
    async with db_pool.acquire() as conn:
        is_on2 = await conn.fetchval("SELECT is_online FROM devices WHERE device_id = 'cam_mqtt';")
        vio_status2 = await conn.fetchval("SELECT status FROM violations WHERE id = $1;", vio["id"])
    assert is_on2 is True
    assert vio_status2 == "RESOLVED", "Khi camera ONLINE trở lại phải tự đóng CAMERA_OFFLINE sang RESOLVED"

    # (c) Telemetry sau reboot báo mode = IDLE -> DB tự đồng bộ từ ATTENDANCE về IDLE
    await handler.handle_telemetry(
        "cam_mqtt",
        {"mode": "IDLE", "wifi_rssi": -62, "free_heap_kb": 180, "flash_level": 0, "uptime_sec": 3},
    )
    async with db_pool.acquire() as conn:
        dev_row = await conn.fetchrow("SELECT mode, wifi_rssi, free_heap_kb FROM devices WHERE device_id = 'cam_mqtt';")
    assert dev_row["mode"] == "IDLE"
    assert dev_row["wifi_rssi"] == -62

    # (d) Gửi lệnh SET_FLASH -> nhận ack khớp cmd_id -> đo được T_IoT_cmd > 0
    cmd_id = await handler.dispatch_command("cam_mqtt", "SET_FLASH", flash_level=128)
    await asyncio.sleep(0.02)
    t_iot_cmd_ms = await handler.handle_ack("cam_mqtt", {"cmd_id": cmd_id, "ok": True, "flash_level": 128})
    assert t_iot_cmd_ms is not None and t_iot_cmd_ms >= 15.0