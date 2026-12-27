"""Cross-layer regression tests, using the same isolated Postgres and scripted AI as A-03."""
from datetime import date
from unittest.mock import AsyncMock, Mock

import pytest

from app.db import create_violation
from app.telegram_delivery import deliver_one, queued
from app.workers import process_spoof_batch
from tests.conftest import encode_jpeg, make_bgr_frame, vn_dt
from tests.test_02_pipeline import _make_pipeline
from tests.test_04_api_security import api_env, _seed_device_with_token


async def test_preview_token_capture_review_cancel(api_env, db_factory, db_pool):
    await _seed_device_with_token(db_factory, mode="ATTENDANCE")
    employee = await db_factory.create_employee(is_enrolled=False)
    mgr = api_env["app"].state.enroll_manager
    data = {"device_id": "cam01"}

    async def post(action):
        return await api_env["client"].post(f"/api/v1/employees/{employee}/enroll/{action}",
                                            headers=api_env["headers"], json=data)

    assert (await post("preview")).status_code == 409
    data["force"] = True
    token = (await post("preview")).json()["preview_token"]
    api_env["clock"].now += 96
    assert await mgr.cleanup_expired() == []
    assert mgr.get_session("cam01") is None
    assert (await post("start")).status_code == 409
    data["preview_token"] = token
    assert (await post("start")).status_code == 200
    assert (await post("samples")).status_code == 409
    for i, angle in enumerate([(-16, 0), (0, 0), (0, 0), (0, 0), (-16, 0), (16, 0), (0, 15), (0, -15)]):
        api_env["ai"].marker_pose[i+11] = (*angle, 0)
        for _ in range(3):
            guide = mgr.process_enroll_frame("cam01", make_bgr_frame(marker_val=i+11))
        assert guide["captured_count"] == i
    samples = (await post("samples")).json()
    assert len(samples) == 7 and all(x.startswith("data:image/jpeg;base64,") for x in samples)
    data["preview_token"] = "different-tab"
    assert (await post("cancel")).status_code == 409
    assert (await post("preview")).status_code == 409
    data["preview_token"] = token
    assert (await post("preview")).json() == {"preview_token": token, "previous": "ATTENDANCE"}
    assert mgr.get_session("cam01") is None
    assert await db_pool.fetchval("SELECT mode FROM devices WHERE device_id='cam01'") == "LIVE_PREVIEW"
    assert (await post("cancel")).status_code == 200
    assert await db_pool.fetchval("SELECT mode FROM devices WHERE device_id='cam01'") == "ATTENDANCE"
    assert not await db_pool.fetchval("SELECT COUNT(*) FROM face_embeddings")


async def test_day_roles_paging_and_csv(api_env, db_factory):
    day = date(2026, 1, 5)
    emp = await db_factory.create_employee(full_name="An Nguyen", department="Lab")
    other = await db_factory.create_employee(full_name="Other", department="Sales")
    await db_factory.add_attendance(other, vn_dt(day, 8, 0))
    ids = [await db_factory.add_attendance(emp, vn_dt(day, h, 0), manual_note="Ghi chú")
           for h in [8, 12, 17]]
    root = "/api/v1/attendance"
    client, headers = api_env["client"], api_env["headers"]
    for n, role in enumerate(["CHECK_OUT", "INTERMEDIATE", "CHECK_IN"]):
        res = await client.get(root + "/logs", params={"search": "An Nguyen", "limit": 1, "offset": n},
                               headers=headers)
        assert res.json()[0]["day_role"] == role
    for idx, status in [(0, 400), (1, 200), (2, 200), (0, 200)]:
        res = await client.patch(f"{root}/logs/{ids[idx]}/validity", headers=headers,
                                 json={"is_valid": False, "manual_note": "Hủy"})
        assert res.status_code == status
        if status == 200:
            assert "Ghi chú" in res.json()["manual_note"]
    result = await client.get(root + "/export.csv", headers=headers,
                              params={"from_date": str(day), "department": "Sales", "search": "Other"})
    assert "Other" in result.text and "An Nguyen" not in result.text


async def test_telegram_retry_without_blocking_and_no_old_alerts(db_pool, db_factory):
    notify = Mock(defer_telegram=True)
    notify.send_telegram = AsyncMock(side_effect=[False, True])
    storage = Mock()
    raw = encode_jpeg(make_bgr_frame())
    storage.get_bytes.return_value = raw
    emp = await db_factory.create_employee()
    day = date(2026, 1, 5)
    await db_factory.add_attendance(emp, vn_dt(day, 8, 0), spoof_status="PENDING")
    await create_violation(db_pool, violation_type="CAMERA_OFFLINE", severity="HIGH")
    await process_spoof_batch(db_pool, storage, Mock(infer=lambda _: 0.1), notify, None)
    notify.send_telegram.assert_not_awaited()
    assert await deliver_one(db_pool, storage, notify)
    assert not await deliver_one(db_pool, storage, notify)
    await db_pool.execute("""UPDATE violations SET details=details || '{"telegram_due":0}'::jsonb
                             WHERE type='SPOOF_ATTEMPT'""")
    assert await deliver_one(db_pool, storage, notify)
    assert not await deliver_one(db_pool, storage, notify)
    assert await db_pool.fetchval("SELECT COUNT(*) FROM violations WHERE notified_telegram") == 1
    args = notify.send_telegram.await_args
    assert "SPOOF" not in args.args[1] and "score" not in args.args[1]
    assert args.kwargs["image_bytes"] == raw
    assert not queued(notify, False)


async def test_pending_check_does_not_reverse_manual_cancel(db_pool, db_factory):
    emp = await db_factory.create_employee()
    day = date(2026, 1, 5)
    log = await db_factory.add_attendance(emp, vn_dt(day, 8, 0), spoof_status="PENDING",
                                          manual_by="admin", is_valid=False)
    storage = Mock()
    storage.get_bytes.return_value = encode_jpeg(make_bgr_frame())
    await process_spoof_batch(db_pool, storage, Mock(infer=lambda _: 0.9), None, None)
    row = await db_pool.fetchrow("SELECT * FROM attendance_logs WHERE id=$1", log)
    assert row["spoof_status"] == "REAL" and not row["is_valid"]


def test_timeout_retry_does_not_spam():
    pipe, det, lmk, *_ = _make_pipeline(settings_override={"liveness_num_actions": 1, "liveness_timeout_sec": 8})
    det.next_faces = [{"bbox": (200, 140, 320, 260), "score": .99}]
    lmk.pose_map["default"] = (0., 0., 0.)
    frames = [pipe.process_frame(make_bgr_frame(), now_ts=t) for t in [1, 2, 11, 14, 15, 24]]
    assert frames[2]["boxes"][0]["outcome"] == "ACTIVE_LIVENESS_FAILED"
    assert frames[3]["boxes"][0]["state"] == "WAIT_FRONTAL"
    assert frames[2]["violations"][0]["should_notify_telegram"]
    assert not frames[5]["violations"][0]["should_notify_telegram"]
