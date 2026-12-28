"""
Shared fixtures cho toàn bộ bộ test Tầng 2 -> Tầng 6.
CHỈ THỊ CHO AI CODING: KHÔNG SỬA FILE NÀY ĐỂ LÀM PASS TEST.
Yêu cầu chạy trên PostgreSQL 16 + pgvector thật (container db nạp từ db/init.sql).
"""

from __future__ import annotations

import os
import shutil
import uuid
from datetime import date, datetime, time
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import asyncpg
import cv2
import numpy as np
import pytest
import pytest_asyncio
from pgvector.asyncpg import register_vector

VN_TZ = ZoneInfo("Asia/Ho_Chi_Minh")

# Mặc định kết nối tới container Postgres Local; có thể ghi đè bằng TEST_DATABASE_URL
TEST_DATABASE_URL = os.getenv(
    "TEST_DATABASE_URL",
    os.getenv("DATABASE_URL", "postgresql://postgres:postgres@localhost:5432/attendance_db"),
)

# 15 khóa mặc định chuẩn theo AI_SPEC.md mục 4.4
DEFAULT_SETTINGS: dict[str, Any] = {
    "match_threshold": 0.55,
    "duplicate_threshold": 0.60,
    "min_face_px": 70,
    "max_faces_per_frame": 3,
    "debounce_minutes": 3,
    "debounce_scope": "GLOBAL",
    "enroll_angles": {
        "frontal_yaw_deg": 15,
        "frontal_pitch_deg": 15,
        "yaw_min": 10,
        "yaw_max": 25,
        "pitch_up_min": 10,
        "pitch_up_max": 25,
        "pitch_down_min": 10,
        "pitch_down_max": 25,
        "deadzone_yaw": 8,
        "deadzone_pitch": 8,
    },
    "liveness_num_actions": 1,
    "liveness_timeout_sec": 8,
    "liveness_yaw_deg": 20,
    "liveness_pitch_up_deg": 12,
    "liveness_pitch_down_deg": 12,
    "spoof_real_threshold": 0.75,
    "spoof_fake_threshold": 0.45,
    "telegram_alerts": {
        "enabled": True,
        "spoof": True,
        "offline": True,
        "unknown": True,
        "liveness_fail": True,
        "unknown_alert_cooldown_sec": 30,
    },
    "daily_email_report": {
        "enabled": True,
        "send_time": "23:59",
        "recipients": [],
    },
}


# ---------------------------------------------------------------------------
# Helpers tạo ảnh & vector giả lập (không phụ thuộc file ngoài)
# ---------------------------------------------------------------------------
def make_bgr_frame(width: int = 640, height: int = 480, marker_val: int = 128) -> np.ndarray:
    """Tạo ảnh VGA BGR có giá trị pixel đánh dấu để truy vết chính xác frame nào được dùng."""
    img = np.full((height, width, 3), marker_val, dtype=np.uint8)
    # Vẽ nhiễu nhẹ ở góc trên trái để Laplacian variance > 0 nếu cần đo độ nét
    img[10:20, 10:20] = (marker_val + 40) % 255
    return img


def encode_jpeg(frame_bgr: np.ndarray) -> bytes:
    ok, buf = cv2.imencode(".jpg", frame_bgr, [int(cv2.IMWRITE_JPEG_QUALITY), 85])
    assert ok
    return buf.tobytes()


def make_unit_vector(seed: int, dim: int = 128) -> np.ndarray:
    rng = np.random.default_rng(seed)
    vec = rng.standard_normal(dim).astype(np.float32)
    return vec / np.linalg.norm(vec)


def vn_dt(d: date, hh: int, mm: int, ss: int = 0) -> datetime:
    return datetime(d.year, d.month, d.day, hh, mm, ss, tzinfo=VN_TZ)


# ---------------------------------------------------------------------------
# Fixtures Database PostgreSQL thật (cô lập tuyệt đối giữa từng test)
# ---------------------------------------------------------------------------
@pytest_asyncio.fixture
async def db_pool():
    """Tạo asyncpg pool thật có đăng ký pgvector và dọn sạch bảng trước/sau mỗi test."""
    async def _init_conn(conn: asyncpg.Connection):
        await register_vector(conn)

    pool = await asyncpg.create_pool(
        dsn=TEST_DATABASE_URL,
        min_size=1,
        max_size=5,
        init=_init_conn,
    )
    await _reset_database_state(pool)
    try:
        yield pool
    finally:
        await _reset_database_state(pool)
        await pool.close()


async def _reset_database_state(pool: asyncpg.Pool) -> None:
    """Xóa toàn bộ dữ liệu phát sinh, giữ lại đúng 1 Ca Hành Chính mặc định & 15 settings gốc."""
    import json

    async with pool.acquire() as conn:
        await conn.execute(
            """
            TRUNCATE TABLE
                violations,
                attendance_logs,
                face_embeddings,
                employees,
                devices
            RESTART IDENTITY CASCADE;
            """
        )
        # Xóa các ca phụ (chỉ giữ lại ca mặc định gốc)
        await conn.execute("DELETE FROM shifts WHERE is_default = FALSE;")
        # Đảm bảo Ca Hành Chính mặc định tồn tại với thông số chuẩn
        default_shift = await conn.fetchrow("SELECT id FROM shifts WHERE is_default = TRUE;")
        if default_shift is None:
            await conn.execute(
                """
                INSERT INTO shifts (
                    name, start_time, end_time,
                    grace_late_minutes, grace_early_minutes,
                    ot_threshold_minutes, min_checkout_gap_minutes,
                    work_days, is_default
                ) VALUES (
                    'Ca Hành Chính', '08:00:00', '17:00:00',
                    10, 5, 30, 30,
                    '{1,2,3,4,5}', TRUE
                );
                """
            )
        else:
            await conn.execute(
                """
                UPDATE shifts
                SET name = 'Ca Hành Chính',
                    start_time = '08:00:00',
                    end_time = '17:00:00',
                    grace_late_minutes = 10,
                    grace_early_minutes = 5,
                    ot_threshold_minutes = 30,
                    min_checkout_gap_minutes = 30,
                    work_days = '{1,2,3,4,5}'
                WHERE id = $1;
                """,
                default_shift["id"],
            )

        # Hai khóa được thêm động khi chọn model trên trang Cài đặt.
        await conn.execute("DELETE FROM system_settings WHERE key IN ('spoof_model', 'spoof_profiles');")
        # Khôi phục các khóa system_settings về giá trị mặc định
        for key, val in DEFAULT_SETTINGS.items():
            await conn.execute(
                """
                INSERT INTO system_settings (key, value)
                VALUES ($1, $2::jsonb)
                ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
                """,
                key,
                json.dumps(val),
            )


@pytest_asyncio.fixture
async def default_shift_id(db_pool: asyncpg.Pool) -> int:
    async with db_pool.acquire() as conn:
        row = await conn.fetchrow("SELECT id FROM shifts WHERE is_default = TRUE;")
        assert row is not None, "db/init.sql thiếu ca mặc định 'Ca Hành Chính'"
        return int(row["id"])


# ---------------------------------------------------------------------------
# Factory helpers ghi thẳng Postgres cho Tầng 3, 4, 5
# ---------------------------------------------------------------------------
@pytest_asyncio.fixture
async def db_factory(db_pool: asyncpg.Pool, default_shift_id: int):
    class DBFactory:
        async def create_shift(
            self,
            name: str,
            start_t: time = time(8, 0),
            end_t: time = time(17, 0),
            grace_late: int = 10,
            grace_early: int = 5,
            ot_threshold: int = 30,
            min_gap: int = 30,
            work_days: list[int] | None = None,
            is_default: bool = False,
        ) -> int:
            days = work_days if work_days is not None else [1, 2, 3, 4, 5]
            async with db_pool.acquire() as conn:
                row = await conn.fetchrow(
                    """
                    INSERT INTO shifts (
                        name, start_time, end_time,
                        grace_late_minutes, grace_early_minutes,
                        ot_threshold_minutes, min_checkout_gap_minutes,
                        work_days, is_default
                    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                    RETURNING id;
                    """,
                    name, start_t, end_t, grace_late, grace_early, ot_threshold, min_gap, days, is_default,
                )
                return int(row["id"])

        async def create_employee(
            self,
            code: str | None = None,
            full_name: str = "Nguyen Van A",
            department: str = "Engineering",
            shift_id: int | None = None,
            is_enrolled: bool = True,
            enrolled_count: int = 7,
            is_active: bool = True,
            avatar_s3_key: str | None = None,
        ) -> uuid.UUID:
            emp_code = code or f"NV{uuid.uuid4().hex[:6].upper()}"
            sid = shift_id or default_shift_id
            async with db_pool.acquire() as conn:
                row = await conn.fetchrow(
                    """
                    INSERT INTO employees (
                        employee_code, full_name, department, shift_id,
                        avatar_s3_key, is_enrolled, enrolled_count, is_active
                    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                    RETURNING id;
                    """,
                    emp_code, full_name, department, sid, avatar_s3_key, is_enrolled, enrolled_count, is_active,
                )
                return row["id"]

        async def add_embedding(
            self,
            employee_id: uuid.UUID,
            vec: np.ndarray,
            pose_type: str = "FRONTAL",
            s3_key: str | None = None,
            yaw_deg: float = 0.0,
            pitch_deg: float = 0.0,
        ) -> uuid.UUID:
            key = s3_key or f"enroll/{employee_id}/{uuid.uuid4().hex}.jpg"
            async with db_pool.acquire() as conn:
                row = await conn.fetchrow(
                    """
                    INSERT INTO face_embeddings (
                        employee_id, embedding, pose_type, s3_key, yaw_deg, pitch_deg
                    ) VALUES ($1, $2, $3, $4, $5, $6)
                    RETURNING id;
                    """,
                    employee_id, vec.tolist(), pose_type, key, yaw_deg, pitch_deg,
                )
                return row["id"]

        async def create_device(
            self,
            device_id: str = "cam01",
            name: str = "Cổng Chính",
            role: str = "AUTO",
            mode: str = "IDLE",
            token_hash: str = "hashed_token_placeholder",
            is_online: bool = True,
        ) -> uuid.UUID:
            async with db_pool.acquire() as conn:
                row = await conn.fetchrow(
                    """
                    INSERT INTO devices (
                        device_id, name, location, device_token, role, mode, is_online
                    ) VALUES ($1, $2, 'Tầng 1', $3, $4, $5, $6)
                    RETURNING id;
                    """,
                    device_id, name, token_hash, role, mode, is_online,
                )
                return row["id"]

        async def add_attendance(
            self,
            employee_id: uuid.UUID,
            scanned_at: datetime,
            work_date: date | None = None,
            device_uuid: uuid.UUID | None = None,
            event_type: str = "AUTO",
            match_score: float = 0.82,
            s3_key: str | None = "attendance/sample.jpg",
            spoof_status: str = "REAL",
            is_valid: bool = True,
            is_manual: bool = False,
            manual_by: str | None = None,
            manual_note: str | None = None,
        ) -> uuid.UUID:
            wd = work_date or scanned_at.astimezone(VN_TZ).date()
            async with db_pool.acquire() as conn:
                row = await conn.fetchrow(
                    """
                    INSERT INTO attendance_logs (
                        employee_id, device_id, scanned_at, work_date, event_type,
                        match_score, active_liveness_passed, s3_key,
                        spoof_status, is_valid, is_manual, manual_by, manual_note
                    ) VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7, $8, $9, $10, $11, $12)
                    RETURNING id;
                    """,
                    employee_id, device_uuid, scanned_at, wd, event_type,
                    match_score, s3_key, spoof_status, is_valid, is_manual, manual_by, manual_note,
                )
                return row["id"]

    return DBFactory()


@pytest.fixture
def tmp_local_storage(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Cô lập thư mục local_storage cho từng test để không đụng file thật."""
    storage_dir = tmp_path / "local_storage"
    storage_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("STORAGE_BACKEND", "local")
    monkeypatch.setenv("LOCAL_STORAGE_DIR", str(storage_dir))
    yield storage_dir
    if storage_dir.exists():
        shutil.rmtree(storage_dir, ignore_errors=True)