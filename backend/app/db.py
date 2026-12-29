"""
Database layer thuần asyncpg + pgvector (KHÔNG ORM).
Đáp ứng đầy đủ contract test_03_db_timesheet.py (search_best_embedding, get_absent_employees)
và hỗ trợ bảo vệ mẫu sinh trắc học PolyProtect (IEEE TIFS 2022) qua POLYPROTECT_ENABLED.
"""

from __future__ import annotations

import json
import uuid
from datetime import date, datetime, timedelta
from typing import Any

import asyncpg
import numpy as np
from pgvector.asyncpg import register_vector

from app.config import DEFAULT_SETTINGS, SPOOF_MODELS, VN_TZ, get_config, get_default_settings
from app.polyprotect import decrypt_int_list, match_1_to_n


def _to_vec_list(vec: list[float] | np.ndarray) -> list[float]:
    arr = np.asarray(vec, dtype=np.float32).reshape(-1)
    if arr.shape[0] != 128:
        raise ValueError(f"Vector khuôn mặt phải có đúng 128 chiều, nhận {arr.shape[0]}")
    return arr.tolist()


def _parse_jsonb(val: Any) -> Any:
    if isinstance(val, str):
        try:
            return json.loads(val)
        except json.JSONDecodeError:
            return val
    return val


async def _init_connection(conn: asyncpg.Connection) -> None:
    await register_vector(conn)


async def create_db_pool(
    database_url: str | None = None,
    min_size: int = 1,
    max_size: int = 10,
) -> asyncpg.Pool:
    dsn = database_url or get_config().database_url
    return await asyncpg.create_pool(
        dsn=dsn,
        min_size=min_size,
        max_size=max_size,
        init=_init_connection,
    )


async def close_db_pool(pool: asyncpg.Pool | None) -> None:
    if pool is not None:
        await pool.close()


# ---------------------------------------------------------------------------
# 1. Truy vấn nhận diện 1:N (tự động rẽ nhánh PolyProtect hoặc pgvector 128-D)
# ---------------------------------------------------------------------------
async def _load_active_protected_candidates(
    pool: asyncpg.Pool,
    exclude_employee_id: uuid.UUID | None = None,
) -> list[dict[str, Any]]:
    cfg = get_config()
    async with pool.acquire() as conn:
        if exclude_employee_id is None:
            rows = await conn.fetch(
                """
                SELECT
                    e.id AS employee_id,
                    e.employee_code,
                    e.full_name,
                    e.avatar_s3_key,
                    pk.param_m,
                    pk.param_overlap,
                    pk.coeffs_enc,
                    pk.exps_enc,
                    pfe.template
                FROM protected_face_embeddings pfe
                JOIN polyprotect_keys pk
                  ON pk.employee_id = pfe.employee_id
                 AND pk.key_version = pfe.key_version
                JOIN employees e ON e.id = pfe.employee_id
                WHERE e.is_active = TRUE;
                """
            )
        else:
            rows = await conn.fetch(
                """
                SELECT
                    e.id AS employee_id,
                    e.employee_code,
                    e.full_name,
                    e.avatar_s3_key,
                    pk.param_m,
                    pk.param_overlap,
                    pk.coeffs_enc,
                    pk.exps_enc,
                    pfe.template
                FROM protected_face_embeddings pfe
                JOIN polyprotect_keys pk
                  ON pk.employee_id = pfe.employee_id
                 AND pk.key_version = pfe.key_version
                JOIN employees e ON e.id = pfe.employee_id
                WHERE e.is_active = TRUE
                  AND e.id <> $1;
                """,
                exclude_employee_id,
            )

    key_cache: dict[uuid.UUID, tuple[list[int], list[int]]] = {}
    candidates: list[dict[str, Any]] = []
    for r in rows:
        eid = r["employee_id"]
        if eid not in key_cache:
            coeffs = decrypt_int_list(r["coeffs_enc"], cfg.polyprotect_master_key)
            exps = decrypt_int_list(r["exps_enc"], cfg.polyprotect_master_key)
            key_cache[eid] = (coeffs, exps)
        coeffs, exps = key_cache[eid]
        candidates.append(
            {
                "employee_id": eid,
                "employee_code": r["employee_code"],
                "full_name": r["full_name"],
                "avatar_s3_key": r["avatar_s3_key"],
                "param_m": int(r["param_m"]),
                "param_overlap": int(r["param_overlap"]),
                "coeffs": coeffs,
                "exps": exps,
                "template": r["template"],
            }
        )
    return candidates


async def search_preview_embedding(pool: asyncpg.Pool, query_vec: np.ndarray) -> dict[str, Any] | None:
    """One query per face, same as top-1. Never include keys or templates in the response."""
    ranking: list[dict[str, Any]] = []
    if get_config().polyprotect_enabled:
        hit = match_1_to_n(query_vec, await _load_active_protected_candidates(pool), ranking=ranking)
        if hit is None:
            return None
        return {**hit, "ranking": ranking}

    rows = await pool.fetch("""
        SELECT e.id AS employee_id, e.full_name,
               MAX(1 - (fe.embedding <=> $1))::FLOAT8 AS score
        FROM face_embeddings fe JOIN employees e ON e.id = fe.employee_id
        WHERE e.is_active = TRUE
        GROUP BY e.id, e.full_name
        ORDER BY score DESC NULLS LAST, e.id LIMIT 3
    """, _to_vec_list(query_vec))
    if not rows:
        return None
    ranking = [{"employee_id": str(r["employee_id"]), "name": r["full_name"],
                "score": round(float(r["score"]), 5)} for r in rows]
    return {**dict(rows[0]), "ranking": ranking}


async def search_best_embedding(
    pool: asyncpg.Pool,
    query_vec: list[float] | np.ndarray,
) -> dict[str, Any] | None:
    """
    Tìm mẫu khuôn mặt có Cosine Similarity lớn nhất với `query_vec`
    thuộc nhân viên đang hoạt động (`employees.is_active = TRUE`).
    Trả về `{"employee_id": UUID, "full_name": str, "score": float}` hoặc `None`.
    """
    if get_config().polyprotect_enabled:
        candidates = await _load_active_protected_candidates(pool)
        hit = match_1_to_n(query_vec, candidates)
        if hit is None:
            return None
        return {
            "employee_id": hit["employee_id"],
            "full_name": hit["full_name"],
            "score": float(hit["score"]),
        }

    vec_list = _to_vec_list(query_vec)
    async with pool.acquire() as conn:
        row = await conn.fetchrow(
            """
            SELECT
                e.id AS employee_id,
                e.full_name,
                (1 - (fe.embedding <=> $1))::FLOAT8 AS score
            FROM face_embeddings fe
            JOIN employees e ON e.id = fe.employee_id
            WHERE e.is_active = TRUE
            ORDER BY fe.embedding <=> $1 ASC
            LIMIT 1;
            """,
            vec_list,
        )
    if row is None:
        return None
    return {
        "employee_id": row["employee_id"],
        "full_name": row["full_name"],
        "score": float(row["score"]),
    }


async def search_duplicate_embedding(
    pool: asyncpg.Pool,
    query_vec: list[float] | np.ndarray,
    exclude_employee_id: uuid.UUID | None = None,
) -> dict[str, Any] | None:
    """Kiểm tra trùng lặp chéo với nhân viên khác đang hoạt động (is_active = TRUE)."""
    if get_config().polyprotect_enabled:
        candidates = await _load_active_protected_candidates(
            pool, exclude_employee_id=exclude_employee_id
        )
        return match_1_to_n(query_vec, candidates)

    vec_list = _to_vec_list(query_vec)
    async with pool.acquire() as conn:
        if exclude_employee_id is None:
            row = await conn.fetchrow(
                """
                SELECT
                    e.id AS employee_id,
                    e.employee_code,
                    e.full_name,
                    e.avatar_s3_key,
                    (1 - (fe.embedding <=> $1))::FLOAT8 AS score
                FROM face_embeddings fe
                JOIN employees e ON e.id = fe.employee_id
                WHERE e.is_active = TRUE
                ORDER BY fe.embedding <=> $1 ASC
                LIMIT 1;
                """,
                vec_list,
            )
        else:
            row = await conn.fetchrow(
                """
                SELECT
                    e.id AS employee_id,
                    e.employee_code,
                    e.full_name,
                    e.avatar_s3_key,
                    (1 - (fe.embedding <=> $1))::FLOAT8 AS score
                FROM face_embeddings fe
                JOIN employees e ON e.id = fe.employee_id
                WHERE e.is_active = TRUE
                  AND e.id <> $2
                ORDER BY fe.embedding <=> $1 ASC
                LIMIT 1;
                """,
                vec_list,
                exclude_employee_id,
            )
    if row is None:
        return None
    return {
        "employee_id": row["employee_id"],
        "employee_code": row["employee_code"],
        "full_name": row["full_name"],
        "avatar_s3_key": row["avatar_s3_key"],
        "score": float(row["score"]),
    }


# ---------------------------------------------------------------------------
# 2. Truy vấn vắng mặt động (KHÔNG chèn dòng giả vào attendance_logs)
# ---------------------------------------------------------------------------
async def get_absent_employees(pool: asyncpg.Pool, work_date: date) -> list[dict[str, Any]]:
    """
    Trả về nhân viên `is_active = TRUE AND is_enrolled = TRUE`, có ngày `work_date`
    thuộc `shifts.work_days` (ISODOW 1..7) nhưng chưa có dòng trong `v_daily_timesheets`.
    """
    async with pool.acquire() as conn:
        rows = await conn.fetch(
            """
            SELECT
                e.id AS employee_id,
                e.employee_code,
                e.full_name,
                e.department,
                e.shift_id,
                s.name AS shift_name
            FROM employees e
            JOIN shifts s ON s.id = e.shift_id
            WHERE e.is_active = TRUE
              AND e.is_enrolled = TRUE
              AND EXTRACT(ISODOW FROM $1::DATE)::SMALLINT = ANY(s.work_days)
              AND NOT EXISTS (
                  SELECT 1
                  FROM v_daily_timesheets v
                  WHERE v.employee_id = e.id
                    AND v.work_date = $1::DATE
              )
            ORDER BY e.employee_code ASC;
            """,
            work_date,
        )
    return [dict(r) for r in rows]


# ---------------------------------------------------------------------------
# 3. Cài đặt hệ thống động (system_settings)
# ---------------------------------------------------------------------------
async def get_all_settings(pool: asyncpg.Pool) -> dict[str, Any]:
    merged = get_default_settings()
    rows = await pool.fetch("SELECT key, value FROM system_settings;")
    for row in rows:
        merged[row["key"]] = _parse_jsonb(row["value"])

    # Earlier deployments seeded an unused duplicate threshold of 0.60.
    merged["duplicate_threshold"] = min(merged["match_threshold"], merged["duplicate_threshold"])
    # DB cũ chỉ có hai ngưỡng chung. Giữ nguyên chúng cho model đang dùng.
    profiles = merged.setdefault("spoof_profiles", {})
    for name in SPOOF_MODELS:
        if name == merged["spoof_model"] or name not in profiles:
            source = merged if name == merged["spoof_model"] else DEFAULT_SETTINGS
            profiles[name] = {"fake": source["spoof_fake_threshold"],
                              "real": source["spoof_real_threshold"]}
    return merged


async def save_settings(pool: asyncpg.Pool, updates: dict[str, Any]) -> None:
    # Một giao dịch cho cả model và ngưỡng. Worker chỉ đọc được trọn bộ cũ hoặc mới.
    async with pool.acquire() as conn, conn.transaction():
        await conn.executemany(
            """
            INSERT INTO system_settings (key, value) VALUES ($1, $2::jsonb)
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
            """,
            [(key, json.dumps(value, allow_nan=False)) for key, value in updates.items()],
        )


async def get_setting(pool: asyncpg.Pool, key: str, default: Any = None) -> Any:
    async with pool.acquire() as conn:
        val = await conn.fetchval("SELECT value FROM system_settings WHERE key = $1;", key)
    if val is None:
        return default
    return _parse_jsonb(val)


async def upsert_setting(
    pool: asyncpg.Pool,
    key: str,
    value: Any,
    description: str | None = None,
) -> None:
    payload = json.dumps(value)
    async with pool.acquire() as conn:
        if description is not None:
            await conn.execute(
                """
                INSERT INTO system_settings (key, value, description)
                VALUES ($1, $2::jsonb, $3)
                ON CONFLICT (key) DO UPDATE
                    SET value = EXCLUDED.value,
                        description = EXCLUDED.description,
                        updated_at = NOW();
                """,
                key,
                payload,
                description,
            )
        else:
            await conn.execute(
                """
                INSERT INTO system_settings (key, value)
                VALUES ($1, $2::jsonb)
                ON CONFLICT (key) DO UPDATE
                    SET value = EXCLUDED.value,
                        updated_at = NOW();
                """,
                key,
                payload,
            )


# ---------------------------------------------------------------------------
# 4. Chấm công, Debounce & Vi phạm (dùng cho GĐ 3)
# ---------------------------------------------------------------------------
async def is_debounced(
    pool: asyncpg.Pool,
    employee_id: uuid.UUID,
    device_uuid: uuid.UUID | None,
    scanned_at: datetime,
    debounce_minutes: int,
    debounce_scope: str = "GLOBAL",
) -> bool:
    if debounce_minutes <= 0:
        return False
    since_ts = scanned_at - timedelta(minutes=int(debounce_minutes))
    async with pool.acquire() as conn:
        if debounce_scope == "PER_CAMERA" and device_uuid is not None:
            exists = await conn.fetchval(
                """
                SELECT EXISTS (
                    SELECT 1 FROM attendance_logs
                    WHERE employee_id = $1
                      AND device_id = $2
                      AND is_valid = TRUE
                      AND scanned_at >= $3
                      AND scanned_at <= $4
                );
                """,
                employee_id,
                device_uuid,
                since_ts,
                scanned_at,
            )
        else:
            exists = await conn.fetchval(
                """
                SELECT EXISTS (
                    SELECT 1 FROM attendance_logs
                    WHERE employee_id = $1
                      AND is_valid = TRUE
                      AND scanned_at >= $2
                      AND scanned_at <= $3
                );
                """,
                employee_id,
                since_ts,
                scanned_at,
            )
    return bool(exists)


async def create_attendance_log(
    pool: asyncpg.Pool,
    *,
    employee_id: uuid.UUID,
    device_uuid: uuid.UUID | None = None,
    scanned_at: datetime | None = None,
    event_type: str = "AUTO",
    match_score: float | None = None,
    active_liveness_passed: bool = False,
    active_challenges: list[str] | None = None,
    s3_key: str | None = None,
    spoof_status: str = "PENDING",
    is_valid: bool = True,
    is_manual: bool = False,
    manual_by: str | None = None,
    manual_note: str | None = None,
    binding: uuid.UUID | None = None,
    gap: float | None = None,
) -> dict[str, Any]:
    ts = scanned_at or datetime.now(VN_TZ)
    wd = ts.astimezone(VN_TZ).date()
    challenges_json = json.dumps(active_challenges or [])
    async with pool.acquire() as conn, conn.transaction():
        if binding:
            linked = await conn.fetchval("""
                SELECT binding FROM employee_chat WHERE employee_id=$1 AND binding=$2 AND linked
                FOR UPDATE""", employee_id,binding)
            if not linked:
                raise ValueError("Liên kết Telegram đã thay đổi.")
        row = await conn.fetchrow(
            """
            INSERT INTO attendance_logs (
                employee_id, device_id, scanned_at, work_date, event_type,
                match_score, active_liveness_passed, active_challenges,
                s3_key, spoof_status, is_valid, is_manual, manual_by, manual_note
            ) VALUES (
                $1, $2, $3, $4, $5,
                $6, $7, $8::jsonb,
                $9, $10, $11, $12, $13, $14
            )
            RETURNING *;
            """,
            employee_id,
            device_uuid,
            ts,
            wd,
            event_type,
            match_score,
            active_liveness_passed,
            challenges_json,
            s3_key,
            spoof_status,
            is_valid,
            is_manual,
            manual_by,
            manual_note,
        )
        if binding:
            await conn.execute("""
                INSERT INTO scan_receipts(log_id,binding,gap,status,expires)
                VALUES($1,$2,$3,$4,now()+$5::interval)""",
                row["id"],binding,gap,"NOTICE" if is_valid else "WAITING",
                timedelta(days=1) if is_valid else timedelta(seconds=90))
    data = dict(row)
    data["active_challenges"] = _parse_jsonb(data.get("active_challenges")) or []
    return data


async def create_violation(
    pool: asyncpg.Pool,
    *,
    violation_type: str,
    severity: str = "MEDIUM",
    employee_id: uuid.UUID | None = None,
    device_uuid: uuid.UUID | None = None,
    attendance_log_id: uuid.UUID | None = None,
    work_date: date | None = None,
    s3_key: str | None = None,
    details: dict[str, Any] | None = None,
    notified_telegram: bool = False,
) -> dict[str, Any]:
    wd = work_date or datetime.now(VN_TZ).date()
    details_json = json.dumps(details or {})
    async with pool.acquire() as conn:
        row = await conn.fetchrow(
            """
            INSERT INTO violations (
                type, severity, status, employee_id, device_id,
                attendance_log_id, work_date, s3_key, details, notified_telegram
            ) VALUES ($1, $2, 'OPEN', $3, $4, $5, $6, $7, $8::jsonb, $9)
            RETURNING *;
            """,
            violation_type,
            severity,
            employee_id,
            device_uuid,
            attendance_log_id,
            wd,
            s3_key,
            details_json,
            notified_telegram,
        )
    data = dict(row)
    data["details"] = _parse_jsonb(data.get("details")) or {}
    return data


async def get_device_by_code(pool: asyncpg.Pool, device_id: str) -> dict[str, Any] | None:
    async with pool.acquire() as conn:
        row = await conn.fetchrow("SELECT * FROM devices WHERE device_id = $1;", device_id)
    return dict(row) if row is not None else None


async def get_daily_timesheets(
    pool: asyncpg.Pool,
    work_date: date,
    department: str | None = None,
) -> list[dict[str, Any]]:
    async with pool.acquire() as conn:
        if department:
            rows = await conn.fetch(
                """
                SELECT * FROM v_daily_timesheets
                WHERE work_date = $1 AND department = $2
                ORDER BY employee_code ASC;
                """,
                work_date,
                department,
            )
        else:
            rows = await conn.fetch(
                """
                SELECT * FROM v_daily_timesheets
                WHERE work_date = $1
                ORDER BY employee_code ASC;
                """,
                work_date,
            )
    return [dict(r) for r in rows]