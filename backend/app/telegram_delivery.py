"""A small durable Telegram outbox embedded in the existing violation JSONB."""
import asyncio
import logging
import time

from app.config import VN_TZ

log = logging.getLogger(__name__)
TITLES = {
    "SPOOF_ATTEMPT": "Nghi ngờ giả mạo khuôn mặt",
    "UNKNOWN_FACE": "Không nhận ra khuôn mặt",
    "ACTIVE_LIVENESS_FAILED": "Hết thời gian xác thực khuôn mặt",
    "CAMERA_OFFLINE": "Camera mất kết nối",
}


def queued(client, enabled):
    # Only explicitly opted-in events are queued. Never resend historical alerts.
    return {"telegram_due": 0} if enabled and getattr(client, "defer_telegram", False) is True else {}


def caption(kind, camera, ts, person=None):
    lines = [TITLES[kind]]
    if person:
        lines.append(f"Hồ sơ liên quan: {person}")
    lines.append(f"Camera: {camera}")
    lines.append(ts.astimezone(VN_TZ).strftime("%H:%M:%S ngày %d/%m/%Y"))
    if kind == "SPOOF_ATTEMPT":
        lines.append("Vui lòng đối chiếu ảnh trong mục Cảnh báo.")
    return "\n".join(lines)


async def deliver_one(pool, storage, client):
    # Lease a single job in one statement. Do not hold a connection during network I/O.
    row = await pool.fetchrow("""
        WITH candidate AS (
          SELECT id FROM violations
          WHERE NOT notified_telegram AND details ? 'telegram_due'
            AND (details->>'telegram_due')::bigint <= $1
          ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
        )
        UPDATE violations v
        SET details = v.details || jsonb_build_object('telegram_due', $1::bigint + 180)
        FROM candidate c WHERE v.id=c.id
        RETURNING v.id, v.type, v.s3_key, v.created_at, v.details->>'device_code' AS camera,
          COALESCE((v.details->>'telegram_attempts')::int, 0) AS attempts,
          (SELECT full_name || ' (' || employee_code || ')' FROM employees WHERE id=v.employee_id) AS person,
          (SELECT scanned_at FROM attendance_logs WHERE id=v.attendance_log_id) AS scanned
    """, int(time.time()))
    if not row:
        return False
    sent = False
    try:
        image = await asyncio.to_thread(storage.get_bytes, row["s3_key"]) if row["s3_key"] else None
        text = caption(row["type"], row["camera"] or "Chưa xác định",
                       row["scanned"] or row["created_at"], row["person"])
        sent = bool(await client.send_telegram(row["type"], text, image_bytes=image))
    except Exception as exc:
        log.warning("Telegram %s: %s", row["id"], type(exc).__name__)
    attempt = row["attempts"] + 1
    due = None if sent or attempt >= 3 else int(time.time()) + (10 if attempt == 1 else 60)
    await pool.execute("""
        UPDATE violations SET notified_telegram=$2,
          details = (details - 'telegram_due') || jsonb_build_object('telegram_attempts', $3::int)
                    || jsonb_strip_nulls(jsonb_build_object('telegram_due', $4::bigint))
        WHERE id=$1 AND NOT notified_telegram
    """, row["id"], sent, attempt, due)
    return True


async def run_delivery(pool, storage, client):
    while True:
        try:
            if not await deliver_one(pool, storage, client):
                await asyncio.sleep(3)
        except Exception:
            log.exception("Lỗi xử lý thông báo Telegram")
            await asyncio.sleep(10)
