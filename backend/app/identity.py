"""Personal Telegram receipts. The camera path never waits for the Telegram network."""

import asyncio
import base64
import hashlib
import io
import logging
import re
import secrets
from uuid import UUID

import asyncpg
import httpx
import qrcode
from fastapi import HTTPException

from app.config import VN_TZ, get_config

log = logging.getLogger(__name__)

# Additive bootstrap, also for existing RDS installs. No camera data in the outbox.
SCHEMA = """
CREATE TABLE IF NOT EXISTS employee_chat (
    employee_id uuid PRIMARY KEY REFERENCES employees ON DELETE CASCADE,
    binding uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    chat_id bigint UNIQUE CHECK(chat_id > 0),
    label text,
    linked boolean NOT NULL DEFAULT false,
    token_hash text UNIQUE,
    expires timestamptz NOT NULL,
    CHECK (NOT linked OR chat_id IS NOT NULL)
);
CREATE TABLE IF NOT EXISTS scan_receipts (
    log_id uuid PRIMARY KEY REFERENCES attendance_logs ON DELETE CASCADE,
    binding uuid NOT NULL,
    nonce uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    gap double precision,
    status text NOT NULL CHECK(status IN
        ('NOTICE','WAITING','CONFIRMED','PASSED','EXPIRED','DISPUTED','FAILED')),
    expires timestamptz NOT NULL,
    due timestamptz DEFAULT now(),
    attempts int NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS receipts_due ON scan_receipts(due) WHERE due IS NOT NULL;
CREATE INDEX IF NOT EXISTS receipts_live ON scan_receipts(binding,status)
    WHERE status IN ('WAITING','CONFIRMED');
"""


async def bootstrap(pool):
    async with pool.acquire() as c, c.transaction():
        await c.execute("SELECT pg_advisory_xact_lock(11072816)")
        await c.execute(SCHEMA)


def bot_token():
    cfg = get_config()
    return (
        cfg.telegram_bot_token.strip() if cfg.notify_backend == "telegram_ses" else ""
    )


async def bot_call(client, method, **data):
    # Never include request URLs (which contain the bot token) in errors.
    response = await client.post(
        f"https://api.telegram.org/bot{bot_token()}/{method}",
        json=data,
        timeout=30 if method == "getUpdates" else 6,
    )
    result = response.json()
    if not result.get("ok"):
        raise RuntimeError("Telegram API")
    return result["result"]


def digest(token):
    return hashlib.sha256(token.encode()).hexdigest()


async def link_info(pool, employee):
    row = await pool.fetchrow(
        """
        SELECT label, linked, binding FROM employee_chat
        WHERE employee_id=$1 AND (linked OR expires>now())""",
        employee,
    )
    return {
        "enabled": bool(bot_token()),
        "linked": bool(row and row["linked"]),
        "label": row["label"] if row else None,
        "binding": row["binding"] if row else None,
    }


async def start_link(pool, employee):
    if not bot_token():
        raise HTTPException(409, "Chưa cấu hình bot Telegram trên máy chủ.")
    try:
        async with httpx.AsyncClient() as client:
            bot = await bot_call(client, "getMe")
            if (await bot_call(client, "getWebhookInfo")).get("url"):
                raise RuntimeError("webhook")
    except Exception:
        raise HTTPException(
            503, "Kiểm tra kết nối, token và webhook của bot Telegram."
        ) from None
    token = secrets.token_urlsafe(24)
    url = f"https://t.me/{bot['username']}?start={token}"
    data = io.BytesIO()
    qrcode.make(url).save(data, format="PNG")
    binding = await pool.fetchval(
        """
        INSERT INTO employee_chat(employee_id,token_hash,expires)
        SELECT id,$2,now()+interval '2 minutes' FROM employees WHERE id=$1 AND is_active
        ON CONFLICT(employee_id) DO UPDATE SET binding=gen_random_uuid(), chat_id=NULL,
        label=NULL,token_hash=EXCLUDED.token_hash, expires=EXCLUDED.expires
        WHERE NOT employee_chat.linked RETURNING binding""",
        employee,
        digest(token),
    )
    if not binding:
        raise HTTPException(409, "Nhân viên đã liên kết hoặc không hoạt động.")
    return {
        "qr": "data:image/png;base64," + base64.b64encode(data.getvalue()).decode(),
        "binding": binding,
    }


async def claim(pool, message):
    chat = message.get("chat", {})
    sender = message.get("from", {})
    token = re.fullmatch(r"/start ([A-Za-z0-9_-]{32})", message.get("text") or "")
    if not token or chat.get("type") != "private" or chat.get("id") != sender.get("id"):
        return None
    label = " ".join(
        str(sender.get(k) or "") for k in ("first_name", "last_name")
    ).strip()
    if sender.get("username"):
        label += " @" + sender["username"]
    try:
        async with pool.acquire() as c, c.transaction():
            await c.execute(
                "DELETE FROM employee_chat WHERE NOT linked AND expires<=now()"
            )
            row = await c.fetchval(
                """
                UPDATE employee_chat SET chat_id=$2,label=$3,token_hash=NULL
                WHERE token_hash=$1 AND NOT linked AND expires>now() RETURNING binding
                """,
                digest(token[1]),
                chat["id"],
                label[:160],
            )
    except asyncpg.UniqueViolationError:
        return "Tài khoản này đã liên kết với hồ sơ khác."
    return (
        f"Mã đối chiếu {str(row)[:6].upper()}. Đưa mã cho quản trị viên để liên kết."
        if row
        else "Mã đã dùng hoặc hết hạn."
    )


async def manage(pool, employee, binding, action):
    if action == "confirm":
        result = await pool.fetchval(
            """
            UPDATE employee_chat SET linked=true WHERE employee_id=$1 AND binding=$2
            AND NOT linked AND chat_id IS NOT NULL AND expires>now() RETURNING chat_id""",
            employee,
            binding,
        )
        if not result:
            raise HTTPException(409, "Liên kết chưa được quét hoặc đã hết hạn.")
    elif action == "remove":
        async with pool.acquire() as c, c.transaction():
            if not await c.fetchval(
                "DELETE FROM employee_chat WHERE employee_id=$1 AND binding=$2 RETURNING binding",
                employee,
                binding,
            ):
                raise HTTPException(409, "Liên kết đã thay đổi.")
            await c.execute(
                """UPDATE scan_receipts SET status='EXPIRED', due=NULL
                WHERE binding=$1 AND status IN ('WAITING','CONFIRMED')""",
                binding,
            )
    else:
        raise HTTPException(400, "Thao tác không hợp lệ.")
    return await link_info(pool, employee)


async def receipt_action(pool, callback):
    sender = callback.get("from", {}).get("id")
    chat = callback.get("message", {}).get("chat", {})
    action = re.fullmatch(r"(yes|no):([a-f0-9]{32})", callback.get("data") or "")
    if (
        not action
        or not sender
        or chat.get("type") != "private"
        or chat.get("id") != sender
    ):
        return "Yêu cầu không hợp lệ.", None
    async with pool.acquire() as c, c.transaction():
        row = await c.fetchrow(
            """
            SELECT a.*, r.status AS receipt FROM scan_receipts r
            JOIN attendance_logs a ON a.id=r.log_id
            JOIN employee_chat b ON b.binding=r.binding AND b.employee_id=a.employee_id
            JOIN employees e ON e.id=a.employee_id
            WHERE r.nonce=$1 AND b.linked AND b.chat_id=$2 AND e.is_active AND r.expires>now()
              AND r.status IN ('NOTICE','WAITING') FOR UPDATE OF b,r,a
            """,
            UUID(action[2]),
            sender,
        )
        if not row or (action[1] == "yes" and row["receipt"] != "WAITING"):
            return "Yêu cầu đã xử lý hoặc hết hạn.", None
        key = row["id"]
        if action[1] == "yes":
            if row["spoof_status"] == "SPOOF_DETECTED":
                return "Lượt này đã bị từ chối.", None
            await c.execute(
                "UPDATE scan_receipts SET status='CONFIRMED',due=NULL WHERE log_id=$1",
                key,
            )
            return "Đã xác nhận danh tính.", key
        await c.execute(
            "UPDATE scan_receipts SET status='DISPUTED',due=NULL WHERE log_id=$1", key
        )
        await c.execute("UPDATE attendance_logs SET is_valid=false WHERE id=$1", key)
        await c.execute(
            """
            INSERT INTO violations(type,severity,employee_id,device_id,attendance_log_id,work_date,s3_key,details)
            VALUES('NEED_REVIEW','HIGH',$1,$2,$3,$4,$5,'{"reason":"NOT_ME"}')""",
            row["employee_id"],
            row["device_id"],
            key,
            row["work_date"],
            row["s3_key"],
        )
        return "Đã báo quản trị viên. Lượt này tạm ngưng tính công.", key


async def settle(pool):
    # The worker and the user may answer in either order. A manual cancellation wins.
    async with pool.acquire() as c, c.transaction():
        failed = await c.fetch("""UPDATE scan_receipts r SET status='FAILED',due=NULL
            FROM attendance_logs a WHERE a.id=r.log_id AND r.status IN ('WAITING','CONFIRMED')
            AND a.spoof_status='SPOOF_DETECTED' RETURNING r.log_id AS id""")
        expired = await c.fetch("""UPDATE scan_receipts SET status='EXPIRED',due=NULL
            WHERE status='WAITING' AND expires<=now() RETURNING log_id AS id""")
        passed = await c.fetch("""
            WITH passed AS (
              UPDATE scan_receipts r SET status='PASSED'
              FROM attendance_logs a,employee_chat b,employees e
              WHERE r.status='CONFIRMED' AND a.id=r.log_id AND a.manual_by IS NULL
                AND b.employee_id=a.employee_id AND b.binding=r.binding AND b.linked
                AND e.id=a.employee_id AND e.is_active AND a.spoof_status='REAL'
              RETURNING r.log_id
            )
            UPDATE attendance_logs SET is_valid=true FROM passed
            WHERE id=passed.log_id AND manual_by IS NULL AND spoof_status='REAL'
            RETURNING id, employee_id, work_date""")
        return passed, expired + failed


async def send_one(pool, client):
    row = await pool.fetchrow("""
        WITH job AS (
          SELECT r.log_id,b.chat_id,a.scanned_at,a.event_type,d.device_id AS camera
          FROM scan_receipts r JOIN attendance_logs a ON a.id=r.log_id
          JOIN employee_chat b ON b.binding=r.binding AND b.employee_id=a.employee_id
          JOIN employees e ON e.id=a.employee_id LEFT JOIN devices d ON d.id=a.device_id
          WHERE b.linked AND e.is_active AND r.due<=now() AND r.expires>now()
            AND r.status IN ('NOTICE','WAITING') AND r.attempts<4
          ORDER BY r.due LIMIT 1 FOR UPDATE OF r SKIP LOCKED
        )
        UPDATE scan_receipts r SET attempts=r.attempts+1,due=now()+interval '12 seconds'
        FROM job WHERE r.log_id=job.log_id RETURNING r.*,job.chat_id,job.scanned_at,job.event_type,job.camera""")
    if not row:
        return False
    need = row["status"] == "WAITING"
    title = (
        "Xác nhận chấm công"
        if need
        else {"CHECK_IN": "Chấm vào", "CHECK_OUT": "Chấm ra"}.get(
            row["event_type"], "Chấm công"
        )
    )
    text = f"{title}\n{row['scanned_at'].astimezone(VN_TZ):%H:%M:%S · %d/%m/%Y}\n{row['camera'] or 'Camera'}"
    nonce = row["nonce"].hex
    buttons = [{"text": "Không phải tôi", "callback_data": "no:" + nonce}]
    if need:
        text += f"\nXác nhận trước {row['expires'].astimezone(VN_TZ):%H:%M:%S}."
        buttons.insert(0, {"text": "Xác nhận", "callback_data": "yes:" + nonce})
    await bot_call(
        client,
        "sendMessage",
        chat_id=row["chat_id"],
        text=text,
        reply_markup={"inline_keyboard": [buttons]},
    )
    await pool.execute(
        "UPDATE scan_receipts SET due=NULL WHERE log_id=$1", row["log_id"]
    )
    return True


async def receive(pool, client, ws):
    offset = 0
    while True:
        try:
            updates = await bot_call(
                client,
                "getUpdates",
                offset=offset,
                timeout=20,
                allowed_updates=["message", "callback_query"],
            )
            for update in updates:
                if "callback_query" in update:
                    cb = update["callback_query"]
                    result, key = await receipt_action(pool, cb)
                    if key:
                        await ws.broadcast_dashboard(
                            "ATTENDANCE_UPDATED", {"attendance_id": str(key)}
                        )
                        if result.startswith("Đã báo"):
                            await ws.broadcast_dashboard(
                                "VIOLATION_CREATED", {"type": "NEED_REVIEW"}
                            )
                    offset = update["update_id"] + 1
                    await bot_call(
                        client,
                        "answerCallbackQuery",
                        callback_query_id=cb["id"],
                        text=result,
                        show_alert=True,
                    )
                    if key:
                        await bot_call(
                            client,
                            "editMessageReplyMarkup",
                            chat_id=cb["from"]["id"],
                            message_id=cb["message"]["message_id"],
                            reply_markup={"inline_keyboard": []},
                        )
                else:
                    msg = update.get("message", {})
                    answer = await claim(pool, msg)
                    offset = update["update_id"] + 1
                    if answer:
                        await bot_call(
                            client,
                            "sendMessage",
                            chat_id=msg["chat"]["id"],
                            text=answer,
                        )
        except Exception as exc:
            log.warning("Telegram nhận tin: %s", type(exc).__name__)
            await asyncio.sleep(4)


async def run_personal(pool, ws):
    async with httpx.AsyncClient() as client:
        poll = asyncio.create_task(receive(pool, client, ws))
        try:
            while True:
                try:
                    passed, closed = await settle(pool)
                    for row in passed + closed:
                        await ws.broadcast_dashboard(
                            "ATTENDANCE_UPDATED", {"attendance_id": str(row["id"])}
                        )
                    if await send_one(pool, client):
                        continue
                except Exception as exc:
                    log.warning("Telegram cá nhân: %s", type(exc).__name__)
                await asyncio.sleep(1)
        finally:
            poll.cancel()
            await asyncio.gather(poll, return_exceptions=True)


async def guard_restore(conn, key, review=None):
    row = await conn.fetchrow(
        """
        SELECT r.status,r.log_id,a.spoof_status FROM scan_receipts r
        JOIN attendance_logs a ON a.id=r.log_id WHERE log_id=$1 FOR UPDATE OF a,r""",
        key,
    )
    if not row:
        return
    if row["status"] in ("WAITING", "EXPIRED", "FAILED") or (
        row["status"] == "CONFIRMED"
        and (not review or row["spoof_status"] != "NEED_REVIEW")
    ):
        raise HTTPException(409, "Lượt này chưa đủ xác nhận. Vui lòng chấm lại.")
    if row["status"] == "DISPUTED":
        ok = review and await conn.fetchval(
            """
            SELECT 1 FROM violations WHERE id=$1 AND attendance_log_id=$2
            AND details->>'reason'='NOT_ME' AND status='OPEN'""",
            review,
            key,
        )
        if not ok or row["spoof_status"] != "REAL":
            raise HTTPException(
                409, "Cần xử lý phản hồi của nhân viên và kiểm tra chống giả."
            )
    if row["status"] in ("CONFIRMED", "DISPUTED"):
        await conn.execute(
            "UPDATE scan_receipts SET status='PASSED' WHERE log_id=$1", key
        )
