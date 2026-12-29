"""Integration tests use disposable PostgreSQL, scripted faces and a mock Telegram API."""

from datetime import date
from io import BytesIO
from unittest.mock import AsyncMock, MagicMock
from zipfile import ZipFile
import asyncio
import base64

import cv2
import numpy as np
import pytest

from app import identity, enroll_check
from app.db import search_preview_embedding
from tests.conftest import make_bgr_frame, vn_dt
from tests.test_02_pipeline import _make_pipeline
from tests.test_04_api_security import _seed_device_with_token
from tests import test_04_api_security

api_env = test_04_api_security.api_env  # pytest fixture shared with the API tests


CHAT = 123456789101
PERSON = {
    "from": {"id": CHAT, "first_name": "An"},
    "chat": {"id": CHAT, "type": "private"},
}


async def pair(api_env, db_pool, employee, monkeypatch):
    monkeypatch.setenv("NOTIFY_BACKEND", "telegram_ses")
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "dummy")
    # Stable QR pattern for the OpenCV decoder across platforms.
    monkeypatch.setattr(
        identity.secrets, "token_urlsafe", lambda n: "0123456789abcdefghijklmnopqrstuv"
    )
    bot = AsyncMock(side_effect=[{"username": "test_bot"}, {"url": ""}])
    monkeypatch.setattr(identity, "bot_call", bot)
    monkeypatch.setattr(identity.httpx, "AsyncClient", MagicMock())
    client, headers = api_env["client"], api_env["headers"]
    path = f"/api/v1/employees/{employee}/telegram"
    resp = await client.post(path + "/start", headers=headers)
    assert resp.status_code == 200
    image = cv2.imdecode(
        np.frombuffer(
            base64.b64decode(resp.json()["qr"].split(",")[1]), dtype=np.uint8
        ),
        0,
    )
    url = cv2.QRCodeDetector().detectAndDecode(image)[0]
    assert url.startswith("https://t.me/test_bot?start=")
    start = "/start " + url.split("=")[1]
    msg = {**PERSON, "text": start}
    assert not await identity.claim(
        db_pool, {**msg, "chat": {"type": "group", "id": -10}}
    )
    answer = await identity.claim(db_pool, msg)
    assert "quản trị" in answer
    assert "đã dùng" in await identity.claim(db_pool, msg)
    info = (await client.get(path, headers=headers)).json()
    assert info["binding"][:6].upper() in answer
    assert not info["linked"] and info["label"] == "An"
    result = await client.post(
        path + "/confirm", params={"binding": info["binding"]}, headers=headers
    )
    assert result.json()["linked"]
    return info["binding"]


async def scan(api_env, db_pool, db_factory, monkeypatch, gap):
    await _seed_device_with_token(db_factory)
    employee = await db_factory.create_employee()
    service = api_env["app"].state.attendance_service
    frame = make_bgr_frame()
    assert (await service.record_recognition(employee, "cam01", 0.70, frame, gap=0.03))[
        "status"
    ] == "UNLINKED"
    assert not await db_pool.fetchval("select count(*) from attendance_logs")
    await pair(api_env, db_pool, employee, monkeypatch)
    result = await service.record_recognition(employee, "cam01", 0.70, frame, gap=gap)
    key = result["attendance_id"]
    send = AsyncMock()
    monkeypatch.setattr(identity, "bot_call", send)
    assert await identity.send_one(db_pool, None)
    assert not await identity.send_one(db_pool, None)
    payload = send.await_args.kwargs
    assert payload["chat_id"] == CHAT and "0.70" not in payload["text"]
    buttons = payload["reply_markup"]["inline_keyboard"][0]
    assert buttons[-1]["text"] == "Không phải tôi"
    callback = {
        "from": PERSON["from"],
        "message": PERSON,
        "data": buttons[0]["callback_data"],
    }
    return key, callback


@pytest.mark.parametrize("first", ["REAL", "SPOOF_DETECTED", "NEED_REVIEW", None])
async def test_ambiguous_scan(api_env, db_pool, db_factory, monkeypatch, first):
    key, cb = await scan(api_env, db_pool, db_factory, monkeypatch, 0.04)
    assert cb["data"].startswith("yes:")

    async def valid():
        return await db_pool.fetchval(
            "SELECT is_valid FROM attendance_logs WHERE id=$1", key
        )

    assert not await valid()
    state = await api_env["client"].get(
        f"/api/v1/attendance/verification/{key}", headers=api_env["headers"]
    )
    assert state.json()["status"] == "WAITING"
    assert not (
        await identity.receipt_action(
            db_pool,
            {
                **cb,
                "from": {"id": 11},
                "message": {"chat": {"id": 11, "type": "private"}},
            },
        )
    )[1]
    if first:
        await db_pool.execute("update attendance_logs set spoof_status=$1", first)
        assert not (await identity.settle(db_pool))[0]
    assert not await valid()
    _, accepted = await identity.receipt_action(db_pool, cb)
    assert bool(accepted) == (first != "SPOOF_DETECTED")
    assert not (await identity.receipt_action(db_pool, cb))[1]
    if first is None:
        assert not (await identity.settle(db_pool))[0]
        await db_pool.execute("update attendance_logs set spoof_status='REAL'")
    await identity.settle(db_pool)
    assert await valid() == (first in ("REAL", None))
    assert not (await identity.settle(db_pool))[0]


async def test_expiry_and_no_restore(api_env, db_pool, db_factory, monkeypatch):
    key, cb = await scan(api_env, db_pool, db_factory, monkeypatch, 0)
    await db_pool.execute("update scan_receipts set expires=now()-interval '1 second'")
    assert not (await identity.receipt_action(db_pool, cb))[1]
    await identity.settle(db_pool)
    res = await api_env["client"].patch(
        f"/api/v1/attendance/logs/{key}/validity",
        headers=api_env["headers"],
        json={"is_valid": True},
    )
    assert res.status_code == 409
    assert not await db_pool.fetchval("SELECT count(*) FROM v_daily_timesheets")


async def test_dispute(api_env, db_pool, db_factory, monkeypatch):
    key, cb = await scan(api_env, db_pool, db_factory, monkeypatch, 0.10)
    assert cb["data"].startswith("no:")
    assert await db_pool.fetchval("select is_valid from attendance_logs")
    assert (await identity.receipt_action(db_pool, cb))[1] == key
    assert not (await identity.receipt_action(db_pool, cb))[1]
    assert not await db_pool.fetchval("select is_valid from attendance_logs")
    assert (
        await db_pool.fetchval(
            "select count(*) from violations where details->>'reason'='NOT_ME'"
        )
        == 1
    )
    await db_pool.execute("UPDATE attendance_logs SET spoof_status='REAL'")
    assert not (await identity.settle(db_pool))[0]
    vid = await db_pool.fetchval("select id from violations")
    resp = await api_env["client"].post(
        f"/api/v1/violations/{vid}/review",
        headers=api_env["headers"],
        json={"action": "APPROVE_VALID"},
    )
    assert resp.status_code == 200
    assert await db_pool.fetchval("select is_valid from attendance_logs")


async def test_two_distinct_people(db_factory, db_pool):
    a, b = await db_factory.create_employee(), await db_factory.create_employee()
    v = np.eye(128, dtype=np.float32)
    await db_factory.add_embedding(a, v[0])
    await db_factory.add_embedding(a, v[0])
    await db_factory.add_embedding(b, 0.94 * v[0] + np.sqrt(1 - 0.94**2) * v[1])
    match = await search_preview_embedding(db_pool, v[0])
    pipe, det, *_ = _make_pipeline({"liveness_num_actions": 0}, match)
    det.next_faces = [{"bbox": (200, 140, 320, 260), "score": 0.99}]
    pipe.process_frame(make_bgr_frame(), now_ts=1)
    out = pipe.process_frame(make_bgr_frame(), now_ts=1.2)
    assert out["recognitions"][0]["gap"] == pytest.approx(0.06)


@pytest.mark.parametrize("protected", [False, True])
async def test_live_trial(api_env, db_pool, db_factory, monkeypatch, protected):
    monkeypatch.setenv("POLYPROTECT_ENABLED", str(protected))
    await _seed_device_with_token(db_factory)
    employee = await db_factory.create_employee(is_enrolled=False)
    ai = api_env["ai"]
    mgr = api_env["app"].state.enroll_manager
    client, headers = api_env["client"], api_env["headers"]
    body = {"device_id": "cam01", "free_mode": True}

    async def post(op):
        return await client.post(
            f"/api/v1/employees/{employee}/enroll/{op}", headers=headers, json=body
        )

    assert (
        await client.put(
            "/api/v1/settings", headers=headers, json={"duplicate_threshold": 0.65}
        )
    ).status_code == 422
    assert (
        await client.put(
            "/api/v1/settings", headers=headers, json={"duplicate_threshold": 0.53}
        )
    ).status_code == 200
    body["preview_token"] = (await post("preview")).json()["preview_token"]
    assert (await post("start")).status_code == 200
    frame = make_bgr_frame(marker_val=20)
    for _ in range(21):
        mgr.process_enroll_frame("cam01", frame)
    sess = mgr.get_session("cam01")
    assert len(sess.captured) == 7
    if not protected:
        other = await db_factory.create_employee()
        v = sess.captured[0].embedding_128
        orth = enroll_check.normalized(np.eye(128)[0] - v * v[0])
        await db_factory.add_embedding(other, 0.5 * v + np.sqrt(0.75) * orth)
        assert (await post("check")).json()["state"] == "warning"
        assert (await post("confirm")).status_code == 409
    assert (await post("check?test=true")).json()["state"] == "testing"
    assert (await post("confirm")).status_code == 409
    if not protected:
        # A fresh probe matching the competitor must fail, even after all 7 poses passed.
        ai.marker_vec[21] = 0.5 * v + np.sqrt(0.75) * orth
        for _ in range(6):
            api_env["clock"].now += 0.5
            await enroll_check.observe(mgr, sess, make_bgr_frame(marker_val=21))
        assert sess.trial.state == "failed"
        assert (await post("confirm")).status_code == 409
        assert (await post("check?test=true")).json()["state"] == "testing"
    ai.marker_vec[21] = sess.captured[0].embedding_128.copy()
    for _ in range(6):
        api_env["clock"].now += 0.5
        await enroll_check.observe(mgr, sess, make_bgr_frame(marker_val=21))
    assert sess.trial.state == "passed"
    assert len(sess.trial.results) == 3
    assert not await db_pool.fetchval("select count(*) from attendance_logs")
    resp = await post("confirm")
    assert resp.status_code == 200, resp.text
    match = await search_preview_embedding(db_pool, ai.marker_vec[21])
    assert str(match["employee_id"]) == str(employee)
    assert match["score"] == pytest.approx(1, abs=0.0001)


async def test_excel(api_env, db_factory):
    e = await db_factory.create_employee(code="NV01", full_name="=2+2")
    for day in (1, 8):
        for h in (8, 17):
            await db_factory.add_attendance(e, vn_dt(date(2026, 1, day), h, 0))
    route = "/api/v1/attendance/export.xlsx?from_date=2026-01-08&to_date=2026-01-08"
    res = await api_env["client"].get(route, headers=api_env["headers"])
    assert res.status_code == 200
    with ZipFile(BytesIO(res.content)) as z:
        meta = z.read("xl/workbook.xml").decode()
        assert meta.count("<sheet ") == 2 and "Ngày" in meta and "Tháng" in meta
        day = z.read("xl/worksheets/sheet1.xml")
        month = z.read("xl/worksheets/sheet2.xml")
        assert b"<f>" not in day and b"<f>" not in month
        assert b"<v>540</v>" in day and b"<v>1080</v>" in month
        assert b'width="18.' in day


async def test_concurrent_scan_unlink(api_env, db_pool, db_factory, monkeypatch):
    await _seed_device_with_token(db_factory)
    employee = await db_factory.create_employee()
    binding = await pair(api_env, db_pool, employee, monkeypatch)
    service = api_env["app"].state.attendance_service
    jobs = [
        service.record_recognition(employee, "cam01", 0.75, make_bgr_frame(), gap=0.01)
        for _ in range(3)
    ]
    scans = await asyncio.gather(*jobs)
    assert all(item["status"] == "WAITING" for item in scans)
    assert len({item["attendance_id"] for item in scans}) == 1
    assert await db_pool.fetchval("SELECT count(*) FROM attendance_logs") == 1
    url = f"/api/v1/employees/{employee}/telegram/remove"
    result = await api_env["client"].post(
        url, params={"binding": binding}, headers=api_env["headers"]
    )
    assert result.status_code == 200 and not result.json()["linked"]
    assert await db_pool.fetchval("SELECT status FROM scan_receipts") == "EXPIRED"
    assert not await identity.send_one(db_pool, None)
    assert not await db_pool.fetchval("SELECT is_valid FROM attendance_logs")
