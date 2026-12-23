"""
Tầng 4: REST API, Bảo mật & Nghiệp vụ 7 Luồng.
Phủ 100% mã test A-01 -> A-09 theo TEST_SPEC.md.
Chạy 100% trên PostgreSQL 16 + pgvector thật và thư mục local_storage cô lập.

CONTRACT BẮT BUỘC CHO `backend/app/main.py`, `routes_api.py`, `config.py`:
1. `create_app(db_pool=None, mqtt_client=None, notify_client=None, storage_client=None,
               ai_models=None, clock_fn=None) -> FastAPI`:
   - Cho phép inject các dependency (pool thật từ fixture, fake MQTT/Notify/AI, đồng hồ giả lập)
     để test sạch 100% không phụ thuộc mạng ngoài hay file .onnx khi test nghiệp vụ API.
   - `app.state.enroll_manager`: quản lý phiên ENROLL trong RAM, có phương thức:
       `process_enroll_frame(device_id: str, frame_bgr: np.ndarray, now_ts: float | None = None) -> dict`
     và `cleanup_expired(now_ts: float | None = None) -> list[str]` (trả danh sách device_id hết hạn).
   - `app.state.attendance_service`: hàm xử lý 1 kết quả nhận diện vào DB (gọi chung từ WS & test):
       `await record_recognition(employee_id: UUID, device_id: str, match_score: float,
                                 crop_27x_bgr: np.ndarray, scanned_at: datetime | None = None,
                                 active_challenges: list[str] | None = None) -> dict`
     Trả về dict gồm `"status"` (`"RECORDED"` | `"MIN_CHECKOUT_GAP"` | `"DEBOUNCE"`), `"message"`, `"attendance_id"`.
2. Auth & Security:
   - `POST /api/v1/auth/login` nhận `{"username", "password"}` -> `{"access_token", "token_type": "bearer"}`.
   - Mọi `/api/v1/*` (trừ `/health`, `/auth/login`, `POST /devices/{id}/snapshot`) yêu cầu Bearer JWT.
   - `POST /internal/events` yêu cầu header `X-Internal-Secret` khớp `INTERNAL_SECRET` (sai/thiếu -> 403).
   - `POST /api/v1/devices/{device_id}/snapshot` xác thực `X-Device-Token` hoặc query `token` khớp hash trong DB.
3. Các endpoint nghiệp vụ cốt lõi:
   - ENROLL:
     * `POST /api/v1/employees/{id}/enroll/start` body `{"device_id", "free_mode": bool, "force": bool}`
       - 409 nếu camera đang chạy phiên ENROLL khác.
       - 409 (kèm `requires_confirmation: true`) nếu camera đang `ATTENDANCE` và `force=False`.
     * `POST /api/v1/employees/{id}/enroll/confirm` body `{"device_id"}`
       - 409 nếu trùng lặp chéo nhân viên khác active (`>= match_threshold`).
     * `POST /api/v1/employees/{id}/enroll/cancel` body `{"device_id"}`
     * `POST /api/v1/employees/{id}/enroll/upload` multipart `files` (1..7 ảnh).
   - Attendance & Violations:
     * `POST /api/v1/attendance/manual` body `{"employee_id", "work_date", "scanned_at", "event_type", "manual_note"}`
     * `GET /api/v1/attendance/export.csv` (trả `text/csv`, bắt đầu bằng UTF-8 BOM `\xef\xbb\xbf`)
     * `POST /api/v1/violations/{id}/review` body `{"action": "APPROVE_VALID"|"CONFIRM_VIOLATION"|"MANUAL_OVERRIDE"|"RESOLVED", "review_note": str, "checkout_time": str | None}`
   - Settings & Employees:
     * `PUT /api/v1/settings` body `{"settings": {key: value, ...}}` hoặc dict `{key: value}` trực tiếp.
     * `DELETE /api/v1/employees/{id}` xóa cứng DB + xóa sạch toàn bộ file ảnh liên quan trên Storage.
"""

from __future__ import annotations

import copy
from datetime import date, datetime
from pathlib import Path
from typing import Any

import bcrypt
import numpy as np
import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient

from app.cloud import LocalStorageAdapter
from app.main import create_app
from tests.conftest import (
    DEFAULT_SETTINGS,
    VN_TZ,
    encode_jpeg,
    make_bgr_frame,
    make_unit_vector,
    vn_dt,
)

MON_WORKDAY = date(2026, 1, 5)
ADMIN_USER = "admin"
ADMIN_PASS = "StrongPass123!"
INTERNAL_SECRET = "test-internal-secret-xyz"
RAW_DEVICE_TOKEN = "esp32-secret-token-001"


# ---------------------------------------------------------------------------
# Fake Adapters (MQTT, Notify, AI Models) cho test tầng API
# ---------------------------------------------------------------------------
class RecordingMQTT:
    def __init__(self):
        self.commands: list[dict[str, Any]] = []
        self.feedbacks: list[dict[str, Any]] = []

    async def send_command(self, device_id: str, action: str, **kwargs) -> str:
        cmd_id = f"cmd-{len(self.commands) + 1}"
        self.commands.append({"cmd_id": cmd_id, "device_id": device_id, "action": action, **kwargs})
        return cmd_id

    async def send_feedback(self, device_id: str, status: str, employee_name: str | None = None):
        self.feedbacks.append({"device_id": device_id, "status": status, "employee_name": employee_name})


class RecordingNotify:
    def __init__(self):
        self.telegram_messages: list[dict[str, Any]] = []
        self.emails: list[dict[str, Any]] = []

    async def send_telegram(self, event_type: str, text: str, image_bytes: bytes | None = None):
        self.telegram_messages.append({"event_type": event_type, "text": text, "has_image": image_bytes is not None})

    async def send_email(self, recipients: list[str], subject: str, body_html: str, body_text: str = ""):
        self.emails.append({"recipients": recipients, "subject": subject, "body_html": body_html})


class ScriptableAIForAPI:
    """Cho phép điều khiển số mặt, góc đầu (Yaw, Pitch) và vector 128-d theo marker màu của ảnh."""

    def __init__(self):
        self.marker_faces: dict[int, list[dict[str, Any]]] = {}
        self.marker_pose: dict[int, tuple[float, float, float]] = {}
        self.marker_vec: dict[int, np.ndarray] = {}
        self.default_bbox = (200, 140, 340, 280)

    def detect(self, frame_bgr: np.ndarray) -> list[dict[str, Any]]:
        marker = int(frame_bgr[0, 0, 0])
        if marker in self.marker_faces:
            return copy.deepcopy(self.marker_faces[marker])
        return [{"bbox": self.default_bbox, "score": 0.99}]

    def infer_landmarks(self, frame_bgr: np.ndarray, bbox: tuple[int, int, int, int]) -> dict[str, Any]:
        marker = int(frame_bgr[0, 0, 0])
        yaw, pitch, roll = self.marker_pose.get(marker, (0.0, 0.0, 0.0))
        x1, y1, x2, y2 = bbox
        cx, cy = (x1 + x2) / 2.0, (y1 + y2) / 2.0
        kps5 = np.array(
            [
                [cx - 15, cy - 10],
                [cx + 15, cy - 10],
                [cx, cy],
                [cx - 12, cy + 15],
                [cx + 12, cy + 15],
            ],
            dtype=np.float32,
        )
        return {"landmarks": np.zeros((106, 2), dtype=np.float32), "kps5": kps5, "yaw": yaw, "pitch": pitch, "roll": roll}

    def embed(self, frame_bgr: np.ndarray, kps5: np.ndarray) -> np.ndarray:
        marker = int(frame_bgr[0, 0, 0])
        if marker in self.marker_vec:
            return self.marker_vec[marker].copy()
        return make_unit_vector(seed=marker)


class FakeClock:
    def __init__(self, start: float = 1000.0):
        self.now = start

    def __call__(self) -> float:
        return self.now


@pytest_asyncio.fixture
async def api_env(db_pool, tmp_local_storage: Path, monkeypatch: pytest.MonkeyPatch):
    pw_hash = bcrypt.hashpw(ADMIN_PASS.encode(), bcrypt.gensalt()).decode()
    monkeypatch.setenv("ADMIN_USERNAME", ADMIN_USER)
    monkeypatch.setenv("ADMIN_PASSWORD_HASH", pw_hash)
    monkeypatch.setenv("JWT_SECRET", "unit-test-jwt-secret-key-32-bytes!!")
    monkeypatch.setenv("INTERNAL_SECRET", INTERNAL_SECRET)
    monkeypatch.setenv("STORAGE_BACKEND", "local")
    monkeypatch.setenv("LOCAL_STORAGE_DIR", str(tmp_local_storage))

    mqtt = RecordingMQTT()
    notify = RecordingNotify()
    storage = LocalStorageAdapter(base_dir=str(tmp_local_storage))
    ai = ScriptableAIForAPI()
    clock = FakeClock(1000.0)

    app = create_app(
        db_pool=db_pool,
        mqtt_client=mqtt,
        notify_client=notify,
        storage_client=storage,
        ai_models=ai,
        clock_fn=clock,
    )

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        resp = await client.post("/api/v1/auth/login", json={"username": ADMIN_USER, "password": ADMIN_PASS})
        assert resp.status_code == 200, f"Login admin thất bại: {resp.text}"
        token = resp.json()["access_token"]
        headers = {"Authorization": f"Bearer {token}"}
        yield {
            "app": app,
            "client": client,
            "headers": headers,
            "mqtt": mqtt,
            "notify": notify,
            "storage": storage,
            "storage_dir": tmp_local_storage,
            "ai": ai,
            "clock": clock,
        }


async def _seed_device_with_token(db_factory, device_id: str = "cam01", role: str = "AUTO", mode: str = "IDLE"):
    token_hash = bcrypt.hashpw(RAW_DEVICE_TOKEN.encode(), bcrypt.gensalt()).decode()
    return await db_factory.create_device(
        device_id=device_id,
        role=role,
        mode=mode,
        token_hash=token_hash,
        is_online=True,
    )


# ===========================================================================
# A-01: Bảo mật JWT & Webhook nội bộ
# ===========================================================================
@pytest.mark.asyncio
async def test_A01_jwt_auth_and_internal_events_secret(api_env):
    client: AsyncClient = api_env["client"]

    # Không token & token sai trên các endpoint quản trị -> 401
    for path in ["/api/v1/employees", "/api/v1/devices", "/api/v1/settings", "/api/v1/violations"]:
        r_no = await client.get(path)
        assert r_no.status_code == 401
        r_bad = await client.get(path, headers={"Authorization": "Bearer invalid.jwt.token"})
        assert r_bad.status_code == 401

    # Sai mật khẩu login -> 401
    r_login_bad = await client.post("/api/v1/auth/login", json={"username": ADMIN_USER, "password": "wrong"})
    assert r_login_bad.status_code == 401

    # POST /internal/events thiếu hoặc sai X-Internal-Secret -> 403
    payload = {"event_type": "SPOOF_UPDATED", "payload": {"attendance_id": "abc"}}
    r_no_sec = await client.post("/internal/events", json=payload)
    assert r_no_sec.status_code == 403
    r_bad_sec = await client.post("/internal/events", json=payload, headers={"X-Internal-Secret": "wrong"})
    assert r_bad_sec.status_code == 403

    # Đúng secret -> 200
    r_ok = await client.post("/internal/events", json=payload, headers={"X-Internal-Secret": INTERNAL_SECRET})
    assert r_ok.status_code == 200


# ===========================================================================
# A-02: Bảo mật device_token, SNAPSHOT RAM-only & Media Local (chống Path Traversal)
# ===========================================================================
@pytest.mark.asyncio
async def test_A02_device_token_ram_snapshot_and_media_path_traversal(api_env, db_pool, db_factory):
    client: AsyncClient = api_env["client"]
    headers = api_env["headers"]
    storage_dir: Path = api_env["storage_dir"]
    await _seed_device_with_token(db_factory, device_id="cam_snap", mode="IDLE")

    jpeg_bytes = encode_jpeg(make_bgr_frame(marker_val=77))

    # Sai device_token -> 401
    r_bad_tok = await client.post(
        "/api/v1/devices/cam_snap/snapshot",
        content=jpeg_bytes,
        headers={"X-Device-Token": "wrong-token", "Content-Type": "image/jpeg"},
    )
    assert r_bad_tok.status_code == 401

    # Đúng device_token -> 200; ảnh CHỈ lưu RAM (0 file trong local_storage, 0 dòng DB mới)
    r_ok = await client.post(
        "/api/v1/devices/cam_snap/snapshot",
        content=jpeg_bytes,
        headers={"X-Device-Token": RAW_DEVICE_TOKEN, "Content-Type": "image/jpeg"},
    )
    assert r_ok.status_code == 200
    assert list(storage_dir.rglob("*")) == [], "SNAPSHOT chỉ được giữ trong RAM, không ghi file ra local_storage"

    # Admin lấy lại ảnh snapshot qua GET (có JWT) -> nhận đúng JPEG
    r_get = await client.get("/api/v1/devices/cam_snap/snapshot", headers=headers)
    assert r_get.status_code == 200
    assert r_get.content == jpeg_bytes

    # Media Local: không JWT -> 401; có JWT kèm path traversal -> 400/403
    sample_file = storage_dir / "attendance" / "test.jpg"
    sample_file.parent.mkdir(parents=True, exist_ok=True)
    sample_file.write_bytes(jpeg_bytes)

    assert (await client.get("/api/v1/media/attendance/test.jpg")).status_code == 401
    r_trav1 = await client.get("/api/v1/media/../../.env", headers=headers)
    assert r_trav1.status_code in {400, 403, 404}
    r_trav2 = await client.get("/api/v1/media/..%2F..%2F.env", headers=headers)
    assert r_trav2.status_code in {400, 403}

    r_media_ok = await client.get("/api/v1/media/attendance/test.jpg", headers=headers)
    assert r_media_ok.status_code == 200
    assert r_media_ok.content == jpeg_bytes


# ===========================================================================
# A-03: ENROLL qua ESP32 — Chuẩn 7 ảnh, Tự do & Tranh chấp camera
# ===========================================================================
@pytest.mark.asyncio
async def test_A03_enroll_standard_7_poses_free_mode_and_conflict(api_env, db_pool, db_factory):
    client: AsyncClient = api_env["client"]
    headers = api_env["headers"]
    mqtt: RecordingMQTT = api_env["mqtt"]
    ai: ScriptableAIForAPI = api_env["ai"]
    enroll_mgr = api_env["app"].state.enroll_manager

    await _seed_device_with_token(db_factory, device_id="cam_enr", mode="ATTENDANCE")
    emp1 = await db_factory.create_employee(full_name="NV Standard", is_enrolled=False, enrolled_count=0)
    emp2 = await db_factory.create_employee(full_name="NV FreeMode", is_enrolled=False, enrolled_count=0)

    # (a) Camera đang ATTENDANCE chưa gửi force=True -> yêu cầu xác nhận (409)
    r_warn = await client.post(
        f"/api/v1/employees/{emp1}/enroll/start",
        json={"device_id": "cam_enr", "free_mode": False, "force": False},
        headers=headers,
    )
    assert r_warn.status_code == 409

    # Gửi force=True -> bắt đầu phiên ENROLL, phát lệnh MQTT SET_MODE=ENROLL
    r_start = await client.post(
        f"/api/v1/employees/{emp1}/enroll/start",
        json={"device_id": "cam_enr", "free_mode": False, "force": True},
        headers=headers,
    )
    assert r_start.status_code == 200
    assert any(c["action"] == "SET_MODE" and c.get("mode") == "ENROLL" for c in mqtt.commands)

    # Camera đang có phiên ENROLL -> emp2 mở phiên cùng camera bị chặn cứng 409
    r_busy = await client.post(
        f"/api/v1/employees/{emp2}/enroll/start",
        json={"device_id": "cam_enr", "free_mode": False, "force": True},
        headers=headers,
    )
    assert r_busy.status_code == 409

    # (b) Khung hình có 2 khuôn mặt -> tạm dừng, không chụp
    ai.marker_faces[250] = [
        {"bbox": (50, 100, 170, 220), "score": 0.99},
        {"bbox": (300, 100, 420, 220), "score": 0.99},
    ]
    res_2faces = enroll_mgr.process_enroll_frame("cam_enr", make_bgr_frame(marker_val=250))
    assert res_2faces.get("captured") is False
    assert res_2faces.get("captured_count", 0) == 0

    # (c) Chế độ Chuẩn 7 ảnh: 3 FRONTAL + 1 LEFT + 1 RIGHT + 1 UP + 1 DOWN
    standard_poses = [
        (11, (0.0, 0.0, 0.0)),      # FRONTAL 1
        (12, (2.0, -1.0, 0.0)),     # FRONTAL 2
        (13, (-2.0, 1.0, 0.0)),     # FRONTAL 3
        (14, (-16.0, 0.0, 0.0)),    # LEFT
        (15, (16.0, 0.0, 0.0)),     # RIGHT
        (16, (0.0, 15.0, 0.0)),     # UP
        (17, (0.0, -15.0, 0.0)),    # DOWN
    ]
    base_vec = make_unit_vector(seed=501)
    for marker, pose in standard_poses:
        ai.marker_pose[marker] = pose
        ai.marker_vec[marker] = base_vec
        # Gửi 3 frame giữ ổn định cho mỗi góc
        for _ in range(3):
            enroll_mgr.process_enroll_frame("cam_enr", make_bgr_frame(marker_val=marker))

    # Bấm Xác nhận lưu -> lưu đúng 7 vector đơn (0 CENTROID), tạo avatar_s3_key, đưa cam về IDLE
    r_conf = await client.post(
        f"/api/v1/employees/{emp1}/enroll/confirm",
        json={"device_id": "cam_enr"},
        headers=headers,
    )
    assert r_conf.status_code == 200

    async with db_pool.acquire() as conn:
        embs = await conn.fetch("SELECT pose_type, s3_key FROM face_embeddings WHERE employee_id = $1;", emp1)
        emp_row = await conn.fetchrow(
            "SELECT is_enrolled, enrolled_count, avatar_s3_key FROM employees WHERE id = $1;", emp1
        )
    assert len(embs) == 7
    assert all(r["pose_type"] != "CENTROID" for r in embs)
    assert emp_row["is_enrolled"] is True
    assert emp_row["enrolled_count"] == 7
    assert emp_row["avatar_s3_key"] is not None
    assert mqtt.commands[-1]["action"] == "SET_MODE" and mqtt.commands[-1].get("mode") == "IDLE"

    # (d) Chế độ Tự do: 7 ảnh góc bất kỳ (toàn bộ nhìn thẳng) vẫn lưu thành công
    r_free = await client.post(
        f"/api/v1/employees/{emp2}/enroll/start",
        json={"device_id": "cam_enr", "free_mode": True, "force": True},
        headers=headers,
    )
    assert r_free.status_code == 200
    vec_emp2 = make_unit_vector(seed=777)
    for i in range(7):
        m = 30 + i
        ai.marker_pose[m] = (0.0, 0.0, 0.0)
        ai.marker_vec[m] = vec_emp2
        for _ in range(3):
            enroll_mgr.process_enroll_frame("cam_enr", make_bgr_frame(marker_val=m))

    r_conf2 = await client.post(
        f"/api/v1/employees/{emp2}/enroll/confirm",
        json={"device_id": "cam_enr"},
        headers=headers,
    )
    assert r_conf2.status_code == 200
    async with db_pool.acquire() as conn:
        cnt2 = await conn.fetchval("SELECT COUNT(*) FROM face_embeddings WHERE employee_id = $1;", emp2)
    assert cnt2 == 7


# ===========================================================================
# A-04: Anti-Duplicate Chặn cứng (409) & Re-enroll 1 Transaction (dọn ảnh cũ)
# ===========================================================================
@pytest.mark.asyncio
async def test_A04_anti_duplicate_hard_block_and_atomic_reenroll(api_env, db_pool, db_factory):
    client: AsyncClient = api_env["client"]
    headers = api_env["headers"]
    ai: ScriptableAIForAPI = api_env["ai"]
    storage_dir: Path = api_env["storage_dir"]
    enroll_mgr = api_env["app"].state.enroll_manager

    await _seed_device_with_token(db_factory, device_id="cam_dup", mode="IDLE")
    emp_existing = await db_factory.create_employee(full_name="Nguyen Van Goc", is_enrolled=True, enrolled_count=7)
    emp_new = await db_factory.create_employee(full_name="Ke Gia Mao", is_enrolled=False, enrolled_count=0)

    vec_existing = make_unit_vector(seed=888)
    old_keys = []
    for i in range(7):
        k = f"enroll/{emp_existing}/old_{i}.jpg"
        p = storage_dir / k
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(encode_jpeg(make_bgr_frame(marker_val=20)))
        await db_factory.add_embedding(emp_existing, vec_existing, pose_type="FRONTAL", s3_key=k)
        old_keys.append(p)

    # (a) Đăng ký emp_new dùng vector trùng hệt emp_existing -> chặn cứng 409 kèm thông tin NV kia
    await client.post(
        f"/api/v1/employees/{emp_new}/enroll/start",
        json={"device_id": "cam_dup", "free_mode": True, "force": True},
        headers=headers,
    )
    for i in range(7):
        m = 40 + i
        ai.marker_pose[m] = (0.0, 0.0, 0.0)
        ai.marker_vec[m] = vec_existing
        for _ in range(3):
            enroll_mgr.process_enroll_frame("cam_dup", make_bgr_frame(marker_val=m))

    r_dup = await client.post(
        f"/api/v1/employees/{emp_new}/enroll/confirm",
        json={"device_id": "cam_dup"},
        headers=headers,
    )
    assert r_dup.status_code == 409, "Phải chặn cứng 409 khi trùng khuôn mặt nhân viên active khác"
    assert "Nguyen Van Goc" in r_dup.text

    # Hủy phiên trùng
    await client.post(f"/api/v1/employees/{emp_new}/enroll/cancel", json={"device_id": "cam_dup"}, headers=headers)

    # (b) Re-enroll chính emp_existing: hủy giữa chừng -> 7 vector cũ & file cũ còn nguyên
    await client.post(
        f"/api/v1/employees/{emp_existing}/enroll/start",
        json={"device_id": "cam_dup", "free_mode": True, "force": True},
        headers=headers,
    )
    await client.post(
        f"/api/v1/employees/{emp_existing}/enroll/cancel",
        json={"device_id": "cam_dup"},
        headers=headers,
    )
    async with db_pool.acquire() as conn:
        assert await conn.fetchval("SELECT COUNT(*) FROM face_embeddings WHERE employee_id = $1;", emp_existing) == 7
    assert all(p.exists() for p in old_keys)

    # Re-enroll và Xác nhận lưu -> không bị tự coi là trùng với chính mình; thay thế sạch bộ cũ + xóa ảnh cũ
    await client.post(
        f"/api/v1/employees/{emp_existing}/enroll/start",
        json={"device_id": "cam_dup", "free_mode": True, "force": True},
        headers=headers,
    )
    vec_refreshed = make_unit_vector(seed=889)
    for i in range(7):
        m = 60 + i
        ai.marker_pose[m] = (0.0, 0.0, 0.0)
        ai.marker_vec[m] = vec_refreshed
        for _ in range(3):
            enroll_mgr.process_enroll_frame("cam_dup", make_bgr_frame(marker_val=m))

    r_re_ok = await client.post(
        f"/api/v1/employees/{emp_existing}/enroll/confirm",
        json={"device_id": "cam_dup"},
        headers=headers,
    )
    assert r_re_ok.status_code == 200
    async with db_pool.acquire() as conn:
        assert await conn.fetchval("SELECT COUNT(*) FROM face_embeddings WHERE employee_id = $1;", emp_existing) == 7
    assert all(not p.exists() for p in old_keys), "Ảnh đăng ký cũ phải được dọn sạch khỏi Storage sau Re-enroll"


# ===========================================================================
# A-05: Upload ảnh từ máy tính (1-7 ảnh)
# ===========================================================================
@pytest.mark.asyncio
async def test_A05_enroll_upload_images_validation_and_success(api_env, db_pool, db_factory):
    client: AsyncClient = api_env["client"]
    headers = api_env["headers"]
    ai: ScriptableAIForAPI = api_env["ai"]

    emp_other = await db_factory.create_employee(full_name="Other Staff", is_enrolled=True, enrolled_count=1)
    vec_other = make_unit_vector(seed=901)
    await db_factory.add_embedding(emp_other, vec_other)

    emp = await db_factory.create_employee(full_name="Upload Staff", is_enrolled=False, enrolled_count=0)

    # (a) Ảnh 0 khuôn mặt -> từ chối 400/422
    ai.marker_faces[210] = []
    r_no_face = await client.post(
        f"/api/v1/employees/{emp}/enroll/upload",
        files=[("files", ("noface.jpg", encode_jpeg(make_bgr_frame(marker_val=210)), "image/jpeg"))],
        headers=headers,
    )
    assert r_no_face.status_code in {400, 422}

    # (b) Ảnh 2 khuôn mặt -> từ chối 400/422
    ai.marker_faces[211] = [{"bbox": (10, 10, 120, 120), "score": 0.99}, {"bbox": (200, 10, 310, 120), "score": 0.99}]
    r_two_face = await client.post(
        f"/api/v1/employees/{emp}/enroll/upload",
        files=[("files", ("two.jpg", encode_jpeg(make_bgr_frame(marker_val=211)), "image/jpeg"))],
        headers=headers,
    )
    assert r_two_face.status_code in {400, 422}

    # (c) Ảnh trùng nhân viên khác -> chặn cứng 409
    ai.marker_vec[212] = vec_other
    r_dup = await client.post(
        f"/api/v1/employees/{emp}/enroll/upload",
        files=[("files", ("dup.jpg", encode_jpeg(make_bgr_frame(marker_val=212)), "image/jpeg"))],
        headers=headers,
    )
    assert r_dup.status_code == 409

    # (d) Upload 3 ảnh hợp lệ -> trích đủ 3 vector, lưu avatar_s3_key, is_enrolled = TRUE
    vec_ok = make_unit_vector(seed=902)
    files_ok = []
    for i in range(3):
        m = 220 + i
        ai.marker_vec[m] = vec_ok
        ai.marker_pose[m] = (0.0, 0.0, 0.0)
        files_ok.append(("files", (f"ok_{i}.jpg", encode_jpeg(make_bgr_frame(marker_val=m)), "image/jpeg")))

    r_ok = await client.post(f"/api/v1/employees/{emp}/enroll/upload", files=files_ok, headers=headers)
    assert r_ok.status_code == 200

    async with db_pool.acquire() as conn:
        cnt = await conn.fetchval("SELECT COUNT(*) FROM face_embeddings WHERE employee_id = $1;", emp)
        row = await conn.fetchrow("SELECT is_enrolled, enrolled_count, avatar_s3_key FROM employees WHERE id = $1;", emp)
    assert cnt == 3
    assert row["is_enrolled"] is True
    assert row["enrolled_count"] == 3
    assert row["avatar_s3_key"] is not None


# ===========================================================================
# A-06: Hết hạn phiên ENROLL (90 giây)
# ===========================================================================
@pytest.mark.asyncio
async def test_A06_enroll_session_expires_after_90s(api_env, db_pool, db_factory):
    client: AsyncClient = api_env["client"]
    headers = api_env["headers"]
    mqtt: RecordingMQTT = api_env["mqtt"]
    clock: FakeClock = api_env["clock"]
    enroll_mgr = api_env["app"].state.enroll_manager

    await _seed_device_with_token(db_factory, device_id="cam_exp", mode="IDLE")
    emp = await db_factory.create_employee(full_name="Expire Test", is_enrolled=False, enrolled_count=0)

    clock.now = 1000.0
    r_start = await client.post(
        f"/api/v1/employees/{emp}/enroll/start",
        json={"device_id": "cam_exp", "free_mode": True, "force": True},
        headers=headers,
    )
    assert r_start.status_code == 200

    # Tua đồng hồ vượt 90 giây -> dọn phiên, gửi MQTT về IDLE, không lưu rác DB
    clock.now = 1095.0
    expired = await enroll_mgr.cleanup_expired(now_ts=clock.now)
    assert "cam_exp" in expired
    assert mqtt.commands[-1]["action"] == "SET_MODE" and mqtt.commands[-1].get("mode") == "IDLE"

    r_confirm = await client.post(
        f"/api/v1/employees/{emp}/enroll/confirm",
        json={"device_id": "cam_exp"},
        headers=headers,
    )
    assert r_confirm.status_code in {400, 404, 410}
    async with db_pool.acquire() as conn:
        assert await conn.fetchval("SELECT COUNT(*) FROM face_embeddings WHERE employee_id = $1;", emp) == 0


# ===========================================================================
# A-07: Chặn ghi dưới min_checkout_gap & Debounce (GLOBAL vs PER_CAMERA)
# ===========================================================================
@pytest.mark.asyncio
async def test_A07_min_checkout_gap_and_debounce_scopes(api_env, db_pool, db_factory):
    client: AsyncClient = api_env["client"]
    headers = api_env["headers"]
    att_svc = api_env["app"].state.attendance_service

    await _seed_device_with_token(db_factory, device_id="cam_auto_1", role="AUTO", mode="ATTENDANCE")
    await _seed_device_with_token(db_factory, device_id="cam_in_1", role="IN_ONLY", mode="ATTENDANCE")
    await _seed_device_with_token(db_factory, device_id="cam_out_2", role="OUT_ONLY", mode="ATTENDANCE")

    emp_auto = await db_factory.create_employee(full_name="Auto Gap Test")
    emp_deb = await db_factory.create_employee(full_name="Debounce Scope Test")
    crop = make_bgr_frame(160, 160, marker_val=90)

    # (a) Camera AUTO: chấm vào 08:00, quét lại 08:10 (< 30p) -> KHÔNG ghi DB
    r1 = await att_svc.record_recognition(emp_auto, "cam_auto_1", 0.85, crop, scanned_at=vn_dt(MON_WORKDAY, 8, 0))
    assert r1["status"] == "RECORDED"

    r2 = await att_svc.record_recognition(emp_auto, "cam_auto_1", 0.85, crop, scanned_at=vn_dt(MON_WORKDAY, 8, 10))
    assert r2["status"] == "MIN_CHECKOUT_GAP"
    assert "08:00" in r2["message"]
    async with db_pool.acquire() as conn:
        assert await conn.fetchval("SELECT COUNT(*) FROM attendance_logs WHERE employee_id = $1;", emp_auto) == 1

    # (b) Debounce 3p: GLOBAL chặn sang cam khác; PER_CAMERA cho phép cam khác
    await client.put("/api/v1/settings", json={"debounce_scope": "GLOBAL", "debounce_minutes": 3}, headers=headers)
    d1 = await att_svc.record_recognition(emp_deb, "cam_in_1", 0.85, crop, scanned_at=vn_dt(MON_WORKDAY, 9, 0))
    assert d1["status"] == "RECORDED"

    d2_blocked = await att_svc.record_recognition(emp_deb, "cam_out_2", 0.85, crop, scanned_at=vn_dt(MON_WORKDAY, 9, 1))
    assert d2_blocked["status"] == "DEBOUNCE"

    await client.put("/api/v1/settings", json={"debounce_scope": "PER_CAMERA"}, headers=headers)
    d3_allowed = await att_svc.record_recognition(emp_deb, "cam_out_2", 0.85, crop, scanned_at=vn_dt(MON_WORKDAY, 9, 1, 30))
    assert d3_allowed["status"] == "RECORDED"

    # (c) Nếu lượt vừa ghi bị đổi is_valid = FALSE (do Spoof) -> KHÔNG bị chặn Debounce
    async with db_pool.acquire() as conn:
        await conn.execute("UPDATE attendance_logs SET is_valid = FALSE WHERE id = $1;", d3_allowed["attendance_id"])
    d4_retry = await att_svc.record_recognition(emp_deb, "cam_out_2", 0.85, crop, scanned_at=vn_dt(MON_WORKDAY, 9, 2))
    assert d4_retry["status"] == "RECORDED"


# ===========================================================================
# A-08: Ma trận Duyệt Vi phạm (Tab 4 — 6 loại) & Chấm công tay (Tab 3)
# ===========================================================================
@pytest.mark.asyncio
async def test_A08_violation_review_matrix_and_manual_attendance(api_env, db_pool, db_factory):
    client: AsyncClient = api_env["client"]
    headers = api_env["headers"]

    emp = await db_factory.create_employee(full_name="Review Target")
    cam_uuid = await db_factory.create_device(device_id="cam_rev")

    # Tạo bản ghi phục vụ từng loại vi phạm
    log_spoof = await db_factory.add_attendance(
        emp, vn_dt(MON_WORKDAY, 8, 0), MON_WORKDAY, device_uuid=cam_uuid, spoof_status="SPOOF_DETECTED", is_valid=False
    )
    log_review = await db_factory.add_attendance(
        emp, vn_dt(MON_WORKDAY, 8, 2), MON_WORKDAY, device_uuid=cam_uuid, spoof_status="NEED_REVIEW", is_valid=True
    )
    await db_factory.add_attendance(
        emp, vn_dt(date(2026, 1, 6), 8, 0), date(2026, 1, 6), device_uuid=cam_uuid, is_valid=True
    )

    async with db_pool.acquire() as conn:
        v_spoof = await conn.fetchval(
            "INSERT INTO violations (type, employee_id, attendance_log_id, work_date) VALUES ('SPOOF_ATTEMPT', $1, $2, $3) RETURNING id;",
            emp, log_spoof, MON_WORKDAY,
        )
        v_need = await conn.fetchval(
            "INSERT INTO violations (type, employee_id, attendance_log_id, work_date) VALUES ('NEED_REVIEW', $1, $2, $3) RETURNING id;",
            emp, log_review, MON_WORKDAY,
        )
        v_miss = await conn.fetchval(
            "INSERT INTO violations (type, employee_id, work_date) VALUES ('MISSING_CHECKOUT', $1, $2) RETURNING id;",
            emp, date(2026, 1, 6),
        )
        v_unknown = await conn.fetchval(
            "INSERT INTO violations (type, device_id, work_date) VALUES ('UNKNOWN_FACE', $1, $2) RETURNING id;",
            cam_uuid, MON_WORKDAY,
        )

    # 1. SPOOF_ATTEMPT -> APPROVE_VALID khôi phục is_valid = TRUE
    r1 = await client.post(
        f"/api/v1/violations/{v_spoof}/review",
        json={"action": "APPROVE_VALID", "review_note": "Ánh sáng chói, người thật"},
        headers=headers,
    )
    assert r1.status_code == 200

    # 2. NEED_REVIEW -> CONFIRM_VIOLATION đổi is_valid = FALSE
    r2 = await client.post(
        f"/api/v1/violations/{v_need}/review",
        json={"action": "CONFIRM_VIOLATION", "review_note": "Đưa điện thoại vào cam"},
        headers=headers,
    )
    assert r2.status_code == 200

    # 3. MISSING_CHECKOUT -> MANUAL_OVERRIDE chèn dòng CHECK_OUT & chuyển RESOLVED
    r3 = await client.post(
        f"/api/v1/violations/{v_miss}/review",
        json={"action": "MANUAL_OVERRIDE", "review_note": "Đã xác nhận với trưởng nhóm", "checkout_time": "17:05"},
        headers=headers,
    )
    assert r3.status_code == 200

    # 4. UNKNOWN_FACE -> chặn thao tác sai loại với 400; chỉ cho RESOLVED
    r4_bad = await client.post(
        f"/api/v1/violations/{v_unknown}/review",
        json={"action": "APPROVE_VALID", "review_note": "Sai hành động"},
        headers=headers,
    )
    assert r4_bad.status_code == 400
    r4_ok = await client.post(
        f"/api/v1/violations/{v_unknown}/review",
        json={"action": "RESOLVED", "review_note": "Khách giao hàng"},
        headers=headers,
    )
    assert r4_ok.status_code == 200

    async with db_pool.acquire() as conn:
        assert await conn.fetchval("SELECT is_valid FROM attendance_logs WHERE id = $1;", log_spoof) is True
        assert await conn.fetchval("SELECT is_valid FROM attendance_logs WHERE id = $1;", log_review) is False
        assert await conn.fetchval("SELECT status FROM violations WHERE id = $1;", v_miss) == "RESOLVED"
        ts_day2 = await conn.fetchrow(
            "SELECT check_out_at, has_manual_entry FROM v_daily_timesheets WHERE employee_id = $1 AND work_date = $2;",
            emp, date(2026, 1, 6),
        )
        assert ts_day2["check_out_at"] is not None and ts_day2["has_manual_entry"] is True

    # 5. Tab 3: POST /api/v1/attendance/manual chèn cả CHECK_IN & CHECK_OUT, bắt buộc manual_note
    r_man_bad = await client.post(
        "/api/v1/attendance/manual",
        json={
            "employee_id": str(emp),
            "work_date": "2026-01-07",
            "scanned_at": vn_dt(date(2026, 1, 7), 8, 0).isoformat(),
            "event_type": "CHECK_IN",
            "manual_note": "",
        },
        headers=headers,
    )
    assert r_man_bad.status_code in {400, 422}

    for ev, hh in [("CHECK_IN", 8), ("CHECK_OUT", 17)]:
        r_man = await client.post(
            "/api/v1/attendance/manual",
            json={
                "employee_id": str(emp),
                "work_date": "2026-01-07",
                "scanned_at": vn_dt(date(2026, 1, 7), hh, 0).isoformat(),
                "event_type": ev,
                "manual_note": "Mất điện toàn văn phòng",
            },
            headers=headers,
        )
        assert r_man.status_code in {200, 201}

    async with db_pool.acquire() as conn:
        ts_day3 = await conn.fetchrow(
            "SELECT work_minutes, has_manual_entry FROM v_daily_timesheets WHERE employee_id = $1 AND work_date = $2;",
            emp, date(2026, 1, 7),
        )
    assert ts_day3["work_minutes"] == 540 and ts_day3["has_manual_entry"] is True


# ===========================================================================
# A-09: Xóa cứng NV dọn Storage, Settings tức thì & Xuất CSV UTF-8 BOM
# ===========================================================================
@pytest.mark.asyncio
async def test_A09_hard_delete_storage_cleanup_live_settings_and_csv_bom(api_env, db_pool, db_factory):
    client: AsyncClient = api_env["client"]
    headers = api_env["headers"]
    storage_dir: Path = api_env["storage_dir"]

    # (a) Xóa cứng NV dọn sạch DB + file ảnh trên local_storage
    emp_del = await db_factory.create_employee(
        full_name="Delete Me", avatar_s3_key="avatars/del_me.jpg"
    )
    f_avatar = storage_dir / "avatars/del_me.jpg"
    f_emb = storage_dir / "enroll/del_me_1.jpg"
    f_att = storage_dir / "attendance/del_me_log.jpg"
    for fp in (f_avatar, f_emb, f_att):
        fp.parent.mkdir(parents=True, exist_ok=True)
        fp.write_bytes(b"fake-jpeg")

    await db_factory.add_embedding(emp_del, make_unit_vector(seed=1), s3_key="enroll/del_me_1.jpg")
    await db_factory.add_attendance(emp_del, vn_dt(MON_WORKDAY, 8, 0), MON_WORKDAY, s3_key="attendance/del_me_log.jpg")

    r_del = await client.delete(f"/api/v1/employees/{emp_del}", headers=headers)
    assert r_del.status_code in {200, 204}
    assert not f_avatar.exists() and not f_emb.exists() and not f_att.exists()

    # (b) Cập nhật settings có hiệu lực ngay không cần restart
    r_put = await client.put(
        "/api/v1/settings",
        json={"match_threshold": 0.68, "liveness_num_actions": 2, "debounce_scope": "PER_CAMERA"},
        headers=headers,
    )
    assert r_put.status_code == 200
    r_get_set = await client.get("/api/v1/settings", headers=headers)
    data = r_get_set.json()
    assert float(data["match_threshold"]) == 0.68
    assert int(data["liveness_num_actions"]) == 2
    assert data["debounce_scope"] == "PER_CAMERA"

    # (c) Xuất CSV có UTF-8 BOM & khớp v_daily_timesheets
    emp_csv = await db_factory.create_employee(full_name="Nguyễn Thị Hương")
    await db_factory.add_attendance(emp_csv, vn_dt(MON_WORKDAY, 8, 0), MON_WORKDAY)
    await db_factory.add_attendance(emp_csv, vn_dt(MON_WORKDAY, 17, 0), MON_WORKDAY)

    r_csv = await client.get(
        f"/api/v1/attendance/export.csv?from_date={MON_WORKDAY}&to_date={MON_WORKDAY}",
        headers=headers,
    )
    assert r_csv.status_code == 200
    assert r_csv.content.startswith(b"\xef\xbb\xbf"), "CSV xuất cho Excel bắt buộc có UTF-8 BOM"
    csv_text = r_csv.content.decode("utf-8-sig")
    assert "Nguyễn Thị Hương" in csv_text
    assert "540" in csv_text