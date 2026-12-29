"""
2 worker nền độc lập khỏi tiến trình FastAPI WebSocket:
  - worker_spoof: quét attendance_logs PENDING (Local) hoặc SQS Long Polling 20s (AWS),
    chạy model hậu kiểm theo 3 vùng điểm (REAL / NEED_REVIEW / SPOOF_DETECTED), retry tối đa
    3 lần, bắn Telegram, gọi POST /internal/events đẩy SPOOF_UPDATED lên Dashboard và đo
    T_async_spoof = T_sqs_wait + T_s3_dl + T_minifas + T_db_update.
  - worker_scheduler: job 23:55 quét MISSING_CHECKOUT (idempotent) & job 23:59 gửi
    email báo cáo cuối ngày (gửi cả ngày trống 0 lượt chấm).

Chạy CLI:
  python -m app.workers spoof
  python -m app.workers scheduler
"""

from __future__ import annotations

import asyncio
from app.telegram_delivery import caption, queued
import csv
import html
import inspect
import json
import logging
import os
import signal
import sys
import time
import uuid
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any, Awaitable, Callable

import asyncpg
import cv2
import httpx
import numpy as np

from app.ai_models import SpoofModels
from app.cloud import get_notifier, get_queue, get_storage
from app.config import VN_TZ, get_config
from app.db import (
    close_db_pool,
    create_db_pool,
    create_violation,
    get_absent_employees,
    get_all_settings,
    get_daily_timesheets,
)

logger = logging.getLogger(__name__)

EventPublisher = Callable[[str, dict[str, Any]], Awaitable[Any] | Any]
MAX_SPOOF_RETRIES = 3

_SPOOF_METRIC_BUFFER: list[dict[str, Any]] = []
_SPOOF_METRIC_FLUSH_SIZE = max(1, int(os.getenv("SPOOF_METRICS_FLUSH_SIZE", "1")))


def _flush_spoof_metrics(force: bool = False) -> None:
    csv_path = os.getenv("SPOOF_METRICS_CSV", "").strip()
    if not csv_path or not _SPOOF_METRIC_BUFFER:
        return
    if not force and len(_SPOOF_METRIC_BUFFER) < _SPOOF_METRIC_FLUSH_SIZE:
        return
    path = Path(csv_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    write_header = not path.exists() or path.stat().st_size == 0
    fieldnames = [
        "timestamp_iso",
        "attendance_id",
        "queue_backend",
        "spoof_status",
        "spoof_score",
        "t_sqs_wait_ms",
        "t_s3_dl_ms",
        "t_minifas_ms",
        "t_db_update_ms",
        "t_async_spoof_ms",
    ]
    with path.open("a", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        if write_header:
            writer.writeheader()
        writer.writerows(_SPOOF_METRIC_BUFFER)
    _SPOOF_METRIC_BUFFER.clear()


async def _emit_event(
    event_publisher: EventPublisher | None,
    event_type: str,
    payload: dict[str, Any],
) -> None:
    if event_publisher is None:
        return
    res = event_publisher(event_type, payload)
    if inspect.isawaitable(res):
        await res


async def _notify_telegram(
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


async def _notify_email(
    notify_client: Any,
    recipients: list[str],
    subject: str,
    body_html: str,
    body_text: str = "",
) -> bool:
    if notify_client is None or not hasattr(notify_client, "send_email"):
        return False
    sig = inspect.signature(notify_client.send_email)
    if len(sig.parameters) >= 4:
        res = notify_client.send_email(recipients, subject, body_html, body_text)
    else:
        res = notify_client.send_email(recipients, subject, body_html)
    out = await res if inspect.isawaitable(res) else res
    return True if out is None else bool(out)


def _decode_jpeg(raw_bytes: bytes) -> np.ndarray:
    arr = np.frombuffer(raw_bytes, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None or img.size == 0:
        raise ValueError("Không decode được ảnh JPEG bằng chứng")
    return img


async def _process_single_spoof_row(
    pool: asyncpg.Pool,
    storage: Any,
    spoof_model: Any,
    notify_client: Any,
    event_publisher: EventPublisher | None,
    row: Any,
    *,
    real_th: float,
    fake_th: float,
    tg_spoof_enabled: bool,
    t_sqs_wait_ms: float | None = None,
    queue_backend: str = "local",
) -> bool:
    """
    Xử lý 1 dòng attendance_logs PENDING.
    Trả về True nếu đã chốt trạng thái cuối (có thể xóa khỏi SQS),
    False nếu lỗi tạm thời và cần thử lại (chưa vượt MAX_SPOOF_RETRIES).
    """
    log_id = row["id"]
    t_row_start = time.perf_counter()
    try:
        s3_key = row["s3_key"]
        if not s3_key:
            raise FileNotFoundError(f"attendance_log {log_id} không có s3_key")

        t_dl0 = time.perf_counter()
        raw_bytes = await asyncio.to_thread(storage.get_bytes, s3_key)
        t_s3_dl_ms = (time.perf_counter() - t_dl0) * 1000.0
        if not raw_bytes:
            raise FileNotFoundError(f"Không tìm thấy ảnh trên Storage: {s3_key}")

        t_ai0 = time.perf_counter()
        img_bgr = await asyncio.to_thread(_decode_jpeg, raw_bytes)
        score = float(await asyncio.to_thread(spoof_model.infer, img_bgr))
        t_minifas_ms = (time.perf_counter() - t_ai0) * 1000.0

        if score >= real_th:
            new_status = "REAL"
            new_valid = True
            vio_type = None
            severity = "LOW"
        elif score >= fake_th:
            new_status = "NEED_REVIEW"
            new_valid = True
            vio_type = "NEED_REVIEW"
            severity = "MEDIUM"
        else:
            new_status = "SPOOF_DETECTED"
            new_valid = False
            vio_type = "SPOOF_ATTEMPT"
            severity = "HIGH"

        t_db0 = time.perf_counter()
        async with pool.acquire() as conn:
            updated = await conn.fetchrow(
                """
                UPDATE attendance_logs
                SET spoof_status = $2,
                    spoof_score = $3,
                    is_valid = is_valid AND $4,
                    spoof_checked_at = NOW()
                WHERE id = $1 AND spoof_status = 'PENDING'
                RETURNING is_valid;
                """,
                log_id,
                new_status,
                score,
                new_valid,
            )
        if not updated:
            return True
        new_valid = updated["is_valid"]
        t_db_update_ms = (time.perf_counter() - t_db0) * 1000.0
        t_worker_ms = (time.perf_counter() - t_row_start) * 1000.0
        wait_ms = float(t_sqs_wait_ms) if t_sqs_wait_ms is not None else 0.0
        t_async_spoof_ms = wait_ms + t_s3_dl_ms + t_minifas_ms + t_db_update_ms

        _SPOOF_METRIC_BUFFER.append(
            {
                "timestamp_iso": datetime.now(VN_TZ).isoformat(),
                "attendance_id": str(log_id),
                "queue_backend": queue_backend,
                "spoof_status": new_status,
                "spoof_score": round(score, 4),
                "t_sqs_wait_ms": round(wait_ms, 2),
                "t_s3_dl_ms": round(t_s3_dl_ms, 2),
                "t_minifas_ms": round(t_minifas_ms, 2),
                "t_db_update_ms": round(t_db_update_ms, 2),
                "t_async_spoof_ms": round(t_async_spoof_ms, 2),
            }
        )
        _flush_spoof_metrics()

        vio_id = None
        if vio_type is not None:
            notified = False
            enabled = vio_type == "SPOOF_ATTEMPT" and tg_spoof_enabled
            job = queued(notify_client, enabled)
            if enabled and not job:
                person = f"{row['full_name']} ({row['employee_code']})"
                msg = caption(vio_type, row["device_code"], row["scanned_at"], person)
                notified = await _notify_telegram(notify_client, vio_type, msg, image_bytes=raw_bytes)

            vio = await create_violation(
                pool,
                violation_type=vio_type,
                severity=severity,
                employee_id=row["employee_id"],
                device_uuid=row["device_id"],
                attendance_log_id=log_id,
                work_date=row["work_date"],
                s3_key=s3_key,
                details={
                    **job,
                    "spoof_score": round(score, 4),
                    "match_score": float(row["match_score"]) if row["match_score"] is not None else None,
                    "real_threshold": real_th,
                    "fake_threshold": fake_th,
                    "device_code": row["device_code"],
                    "duration_ms": round(t_worker_ms, 2),
                    "t_sqs_wait_ms": round(wait_ms, 2),
                    "t_s3_dl_ms": round(t_s3_dl_ms, 2),
                    "t_minifas_ms": round(t_minifas_ms, 2),
                    "t_db_update_ms": round(t_db_update_ms, 2),
                    "t_async_spoof_ms": round(t_async_spoof_ms, 2),
                },
                notified_telegram=notified,
            )
            vio_id = str(vio["id"])

        await _emit_event(
            event_publisher,
            "SPOOF_UPDATED",
            {
                "attendance_id": str(log_id),
                "employee_id": str(row["employee_id"]),
                "spoof_status": new_status,
                "spoof_score": round(score, 4),
                "is_valid": new_valid,
                "violation_id": vio_id,
                "violation_type": vio_type,
                "t_async_spoof_ms": round(t_async_spoof_ms, 2),
            },
        )
        if vio_id is not None:
            await _emit_event(
                event_publisher,
                "VIOLATION_CREATED",
                {"id": vio_id, "type": vio_type, "severity": severity, "employee_id": str(row["employee_id"])},
            )
        return True

    except Exception as exc:
        new_retry = int(row["spoof_retry_count"] or 0) + 1
        logger.warning("Lỗi hậu kiểm spoof log_id=%s (lần %d/%d): %s", log_id, new_retry, MAX_SPOOF_RETRIES, exc)

        if new_retry >= MAX_SPOOF_RETRIES:
            async with pool.acquire() as conn:
                still_valid = await conn.fetchval(
                    """
                    UPDATE attendance_logs
                    SET spoof_retry_count = $2,
                        spoof_status = 'NEED_REVIEW',
                        spoof_checked_at = NOW()
                    WHERE id = $1 AND spoof_status = 'PENDING' RETURNING is_valid;
                    """,
                    log_id,
                    new_retry,
                )
            if still_valid is None:
                return True
            vio = await create_violation(
                pool,
                violation_type="NEED_REVIEW",
                severity="MEDIUM",
                employee_id=row["employee_id"],
                device_uuid=row["device_id"],
                attendance_log_id=log_id,
                work_date=row["work_date"],
                s3_key=row["s3_key"],
                details={
                    "reason": "SPOOF_CHECK_MAX_RETRY",
                    "retry_count": new_retry,
                    "error": str(exc),
                },
                notified_telegram=False,
            )
            await _emit_event(
                event_publisher,
                "SPOOF_UPDATED",
                {
                    "attendance_id": str(log_id),
                    "employee_id": str(row["employee_id"]),
                    "spoof_status": "NEED_REVIEW",
                    "is_valid": still_valid,
                    "retry_count": new_retry,
                    "violation_id": str(vio["id"]),
                    "violation_type": "NEED_REVIEW",
                },
            )
            
            await _emit_event(
                event_publisher,
                "VIOLATION_CREATED",
                {
                    "id": str(vio["id"]),
                    "type": "NEED_REVIEW",
                    "severity": "MEDIUM",
                    "employee_id": str(row["employee_id"]),
                },
            )
            
            return True

        async with pool.acquire() as conn:
            await conn.execute(
                "UPDATE attendance_logs SET spoof_retry_count = $2 WHERE id = $1;",
                log_id,
                new_retry,
            )
        return False


async def process_spoof_batch(
    pool: asyncpg.Pool,
    storage: Any,
    spoof_model: Any,
    notify_client: Any,
    event_publisher: EventPublisher | None,
    max_batch: int = 10,
) -> int:
    """
    Xử lý tối đa `max_batch` dòng `attendance_logs` đang ở trạng thái `PENDING` (Local DB poll).
    Trả về số dòng đã xử lý trong lô.
    """
    settings = await get_all_settings(pool)
    real_th = float(settings.get("spoof_real_threshold", 0.75))
    fake_th = float(settings.get("spoof_fake_threshold", 0.45))
    tg_cfg = settings.get("telegram_alerts") or {}
    tg_spoof_enabled = bool(tg_cfg.get("enabled", True) and tg_cfg.get("spoof", True))

    async with pool.acquire() as conn:
        rows = await conn.fetch(
            """
            SELECT
                al.id,
                al.employee_id,
                al.device_id,
                al.s3_key,
                al.work_date,
                al.scanned_at,
                al.match_score,
                al.spoof_retry_count,
                e.full_name,
                e.employee_code,
                d.device_id AS device_code
            FROM attendance_logs al
            LEFT JOIN employees e ON e.id = al.employee_id
            LEFT JOIN devices d ON d.id = al.device_id
            WHERE al.spoof_status = 'PENDING'
            ORDER BY al.created_at ASC
            LIMIT $1;
            """,
            int(max_batch),
        )

    if rows and isinstance(spoof_model, SpoofModels):
        spoof_model = await asyncio.to_thread(spoof_model.get, settings["spoof_model"])
    processed = 0
    for row in rows:
        await _process_single_spoof_row(
            pool,
            storage,
            spoof_model,
            notify_client,
            event_publisher,
            row,
            real_th=real_th,
            fake_th=fake_th,
            tg_spoof_enabled=tg_spoof_enabled,
            t_sqs_wait_ms=0.0,
            queue_backend="local",
        )
        processed += 1

    return processed


async def process_sqs_batch(
    pool: asyncpg.Pool,
    queue: Any,
    storage: Any,
    spoof_model: Any,
    notify_client: Any,
    event_publisher: EventPublisher | None,
    max_messages: int = 10,
    wait_seconds: int = 20,
) -> int:
    """
    Kéo tối đa 10 message từ Amazon SQS (Long Polling 20s), tính T_sqs_wait trên cùng
    đồng hồ đơn điệu EC2 (hoặc fallback SentTimestamp), chạy model hậu kiểm và xóa tin SQS.
    """
    messages = await asyncio.to_thread(
        queue.receive_spoof_jobs,
        max_messages=max_messages,
        wait_seconds=wait_seconds,
    )
    if not messages:
        return 0

    t_recv_perf = time.perf_counter()
    t_recv_wall_ms = time.time() * 1000.0

    settings = await get_all_settings(pool)
    real_th = float(settings.get("spoof_real_threshold", 0.75))
    fake_th = float(settings.get("spoof_fake_threshold", 0.45))
    tg_cfg = settings.get("telegram_alerts") or {}
    tg_spoof_enabled = bool(tg_cfg.get("enabled", True) and tg_cfg.get("spoof", True))

    if isinstance(spoof_model, SpoofModels):
        spoof_model = await asyncio.to_thread(spoof_model.get, settings["spoof_model"])
    processed = 0
    for msg in messages:
        receipt_handle = msg.get("receipt_handle", "")
        body = msg.get("body") or {}
        att_id_raw = body.get("attendance_id") or body.get("attendance_log_id")
        if not att_id_raw:
            logger.warning("SQS message thiếu attendance_id, xóa bỏ: %s", body)
            await asyncio.to_thread(queue.delete_message, receipt_handle)
            continue

        try:
            att_uuid = uuid.UUID(str(att_id_raw))
        except ValueError:
            logger.warning("SQS attendance_id không hợp lệ (%s), xóa bỏ", att_id_raw)
            await asyncio.to_thread(queue.delete_message, receipt_handle)
            continue

        # Tính T_sqs_wait (ưu tiên cùng CLOCK_MONOTONIC trên cùng EC2)
        t_sqs_wait_ms = 0.0
        enq_perf = body.get("enqueued_perf_ts")
        if isinstance(enq_perf, (int, float)):
            diff_ms = (t_recv_perf - float(enq_perf)) * 1000.0
            if 0.0 <= diff_ms <= 86_400_000.0:
                t_sqs_wait_ms = diff_ms
        if t_sqs_wait_ms == 0.0 and isinstance(body.get("enqueued_wall_ms"), (int, float)):
            t_sqs_wait_ms = max(0.0, t_recv_wall_ms - float(body["enqueued_wall_ms"]))
        if t_sqs_wait_ms == 0.0 and msg.get("sent_timestamp_ms"):
            t_sqs_wait_ms = max(0.0, t_recv_wall_ms - float(msg["sent_timestamp_ms"]))

        async with pool.acquire() as conn:
            row = await conn.fetchrow(
                """
                SELECT
                    al.id,
                    al.employee_id,
                    al.device_id,
                    al.s3_key,
                    al.work_date,
                    al.scanned_at,
                    al.match_score,
                    al.spoof_status,
                    al.spoof_retry_count,
                    e.full_name,
                    e.employee_code,
                    d.device_id AS device_code
                FROM attendance_logs al
                LEFT JOIN employees e ON e.id = al.employee_id
                LEFT JOIN devices d ON d.id = al.device_id
                WHERE al.id = $1;
                """,
                att_uuid,
            )

        if row is None or row["spoof_status"] != "PENDING":
            await asyncio.to_thread(queue.delete_message, receipt_handle)
            continue

        done = await _process_single_spoof_row(
            pool,
            storage,
            spoof_model,
            notify_client,
            event_publisher,
            row,
            real_th=real_th,
            fake_th=fake_th,
            tg_spoof_enabled=tg_spoof_enabled,
            t_sqs_wait_ms=t_sqs_wait_ms,
            queue_backend="sqs",
        )
        if done:
            await asyncio.to_thread(queue.delete_message, receipt_handle)
        processed += 1

    return processed


async def run_missing_checkout_scan(pool: asyncpg.Pool, work_date: date) -> int:
    """
    Job 23:55 (idempotent): Quét v_daily_timesheets ngày `work_date` có check_in_at
    nhưng check_out_at IS NULL -> tạo vi phạm MISSING_CHECKOUT (không tạo trùng).
    """
    async with pool.acquire() as conn:
        rows = await conn.fetch(
            """
            SELECT employee_id, employee_code, full_name, shift_name, check_in_at
            FROM v_daily_timesheets
            WHERE work_date = $1
              AND check_in_at IS NOT NULL
              AND check_out_at IS NULL;
            """,
            work_date,
        )

        created = 0
        for row in rows:
            details = {
                "employee_code": row["employee_code"],
                "full_name": row["full_name"],
                "shift_name": row["shift_name"],
                "check_in_at": row["check_in_at"].astimezone(VN_TZ).isoformat() if row["check_in_at"] else None,
            }
            inserted_id = await conn.fetchval(
                """
                INSERT INTO violations (type, severity, status, employee_id, work_date, details)
                VALUES ('MISSING_CHECKOUT', 'MEDIUM', 'OPEN', $1, $2, $3::jsonb)
                ON CONFLICT (employee_id, work_date) WHERE type = 'MISSING_CHECKOUT'
                DO NOTHING
                RETURNING id;
                """,
                row["employee_id"],
                work_date,
                json.dumps(details),
            )
            if inserted_id is not None:
                created += 1

    return created

async def run_missing_checkout_catchup(pool: asyncpg.Pool, today: date, lookback_days: int = 7) -> int:
    """Quét bù MISSING_CHECKOUT cho các ngày trước nếu server tắt lúc 23:55."""
    total_created = 0
    for delta in range(1, lookback_days + 1):
        past_day = today - timedelta(days=delta)
        total_created += await run_missing_checkout_scan(pool, past_day)
    return total_created

async def run_daily_email_report(
    pool: asyncpg.Pool,
    notify_client: Any,
    work_date: date,
) -> bool:
    """
    Job 23:59: Tổng hợp bảng công ngày, danh sách vắng mặt động & vi phạm OPEN,
    gửi email qua adapter Notify kể cả ngày trống 0 lượt chấm công.
    """
    settings = await get_all_settings(pool)
    email_cfg = settings.get("daily_email_report") or {}
    if not email_cfg.get("enabled", True):
        return False

    recipients = [str(r).strip() for r in (email_cfg.get("recipients") or []) if str(r).strip()]
    if not recipients:
        logger.info("daily_email_report chưa có recipients, bỏ qua gửi email ngày %s", work_date)
        return False

    timesheets = await get_daily_timesheets(pool, work_date)
    absents = await get_absent_employees(pool, work_date)
    async with pool.acquire() as conn:
        open_vios = await conn.fetch(
            """
            SELECT type, severity, work_date, employee_id
            FROM violations
            WHERE status = 'OPEN'
            ORDER BY created_at DESC
            LIMIT 200;
            """
        )

    present_count = len(timesheets)
    late_count = sum(1 for r in timesheets if (r.get("late_minutes") or 0) > 0)
    absent_count = len(absents)
    open_vio_count = len(open_vios)

    rows_html = []
    for r in timesheets:
        ci = r["check_in_at"].astimezone(VN_TZ).strftime("%H:%M") if r.get("check_in_at") else "--:--"
        co = r["check_out_at"].astimezone(VN_TZ).strftime("%H:%M") if r.get("check_out_at") else "--:--"
        rows_html.append(
            f"<tr><td>{html.escape(str(r['employee_code']))}</td>"
            f"<td>{html.escape(str(r['full_name']))}</td>"
            f"<td>{ci}</td><td>{co}</td>"
            f"<td>{int(r.get('late_minutes') or 0)}p</td>"
            f"<td>{int(r.get('work_minutes') or 0)}p</td>"
            f"<td>{html.escape(str(r.get('status') or ''))}</td></tr>"
        )
    table_body = (
        "".join(rows_html)
        if rows_html
        else '<tr><td colspan="7">Không có lượt chấm công nào trong ngày.</td></tr>'
    )

    absent_names = ", ".join(html.escape(str(a["full_name"])) for a in absents) or "Không có"
    subject = f"[Chấm công IoT] Báo cáo cuối ngày {work_date.strftime('%d/%m/%Y')}"
    body_html = f"""
    <html><body style="font-family:sans-serif;color:#111">
      <h2>Báo cáo chấm công ngày {work_date.strftime('%d/%m/%Y')}</h2>
      <p><b>Có mặt:</b> {present_count} | <b>Đi trễ:</b> {late_count} |
         <b>Vắng mặt:</b> {absent_count} | <b>Vi phạm đang mở:</b> {open_vio_count}</p>
      <table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;width:100%">
        <thead><tr><th>Mã NV</th><th>Họ tên</th><th>Vào</th><th>Ra</th><th>Trễ</th><th>Giờ làm</th><th>Trạng thái</th></tr></thead>
        <tbody>{table_body}</tbody>
      </table>
      <p><b>Danh sách vắng mặt:</b> {absent_names}</p>
    </body></html>
    """
    body_text = (
        f"Bao cao cham cong {work_date}: Co mat={present_count}, "
        f"Di tre={late_count}, Vang={absent_count}, Vi pham OPEN={open_vio_count}."
    )
    return await _notify_email(notify_client, recipients, subject, body_html, body_text)


# ---------------------------------------------------------------------------
# Entrypoints chạy container `worker_spoof` & `worker_scheduler`
# ---------------------------------------------------------------------------
async def _post_internal_event(event_type: str, payload: dict[str, Any]) -> None:
    cfg = get_config()
    url = f"{cfg.internal_api_url.rstrip('/')}/internal/events"
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            await client.post(
                url,
                json={"event_type": event_type, "payload": payload},
                headers={"X-Internal-Secret": cfg.internal_secret},
            )
    except Exception as exc:
        logger.warning("Không gửi được webhook /internal/events (%s): %s", event_type, exc)


async def _run_spoof_loop() -> None:
    cfg = get_config()
    logging.basicConfig(level=cfg.log_level)
    spoof_model = SpoofModels(Path(cfg.weights_dir))
    pool = await create_db_pool()
    storage = get_storage()
    queue = get_queue()
    notify = get_notifier()
    stop_event = asyncio.Event()

    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except NotImplementedError:
            pass

    use_sqs = cfg.queue_backend == "sqs"
    logger.info(
        "worker_spoof đã khởi động (spoof_model=%s, queue_backend=%s, storage=%s)",
        (await get_all_settings(pool))["spoof_model"],
        cfg.queue_backend,
        cfg.storage_backend,
    )
    try:
        while not stop_event.is_set():
            if use_sqs:
                try:
                    cnt = await process_sqs_batch(
                        pool,
                        queue,
                        storage,
                        spoof_model,
                        notify,
                        _post_internal_event,
                        max_messages=10,
                        wait_seconds=20,
                    )
                except Exception as exc:
                    logger.warning("Lỗi kéo SQS, đợi 3s thử lại: %s", exc)
                    await asyncio.sleep(3.0)
                    continue
                if cnt == 0:
                    await asyncio.sleep(0.2)
            else:
                try:
                    cnt = await process_spoof_batch(
                        pool, storage, spoof_model, notify, _post_internal_event, max_batch=10
                    )
                    await asyncio.sleep(0.5 if cnt > 0 else 2.0)
                except Exception as exc:
                    logger.exception("Lỗi vòng lặp worker_spoof (local), đợi 3s thử lại: %s", exc)
                    await asyncio.sleep(3.0)
    finally:
        _flush_spoof_metrics(force=True)
        await close_db_pool(pool)


async def _run_scheduler_loop() -> None:
    cfg = get_config()
    logging.basicConfig(level=cfg.log_level)
    pool = await create_db_pool()
    notify = get_notifier()
    stop_event = asyncio.Event()

    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except NotImplementedError:
            pass

    last_scan_date: date | None = None
    last_catchup_date: date | None = None
    last_email_date: date | None = None
    logger.info("worker_scheduler đã khởi động (TZ=%s)", cfg.tz)
    try:
        while not stop_event.is_set():
            try:
                now_vn = datetime.now(VN_TZ)
                today = now_vn.date()
                hhmm = now_vn.strftime("%H:%M")

                # Quét bù các ngày cũ ngay khi bật container hoặc khi sang ngày mới
                if last_catchup_date != today:
                    catchup_created = await run_missing_checkout_catchup(pool, today, lookback_days=7)
                    last_catchup_date = today
                    if catchup_created > 0:
                        logger.info("Quét bù MISSING_CHECKOUT (7 ngày gần nhất): tạo mới %d bản ghi", catchup_created)
                        await _post_internal_event(
                            "VIOLATION_CREATED",
                            {"type": "MISSING_CHECKOUT", "work_date": today.isoformat(), "created": catchup_created},
                        )

                if hhmm == "23:55" and last_scan_date != today:
                    created = await run_missing_checkout_scan(pool, today)
                    last_scan_date = today
                    logger.info("Job 23:55 MISSING_CHECKOUT ngày %s: tạo mới %d bản ghi", today, created)
                    if created > 0:
                        await _post_internal_event(
                            "VIOLATION_CREATED",
                            {"type": "MISSING_CHECKOUT", "work_date": today.isoformat(), "created": created},
                        )

                settings = await get_all_settings(pool)
                email_cfg = settings.get("daily_email_report") or {}
                send_time = str(email_cfg.get("send_time", "23:59")).strip()
                if hhmm == send_time and last_email_date != today:
                    sent = await run_daily_email_report(pool, notify, today)
                    last_email_date = today
                    logger.info("Job %s Email cuối ngày %s: sent=%s", send_time, today, sent)
            except Exception as exc:
                logger.exception("Lỗi vòng lặp worker_scheduler, thử lại ở chu kỳ sau: %s", exc)

            await asyncio.sleep(20.0)
    finally:
        await close_db_pool(pool)


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "spoof"
    if mode == "scheduler":
        asyncio.run(_run_scheduler_loop())
    else:
        asyncio.run(_run_spoof_loop())