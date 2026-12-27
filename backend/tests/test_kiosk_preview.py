"""Regression tests for kiosk sessions, per-face tracking and distinct top-3."""
import asyncio

import numpy as np

from app.db import search_preview_embedding
from app.polyprotect import generate_user_params, match_1_to_n, transform_embedding
from tests.conftest import make_bgr_frame, make_unit_vector
from tests.test_02_pipeline import _make_pipeline
from tests.test_04_api_security import _seed_device_with_token, api_env


def test_one_preview_match_per_face_and_id_survives_area_reordering():
    pipe, det, lmk, recog, _, _, matches = _make_pipeline()
    lmk.pose_map["default"] = (0., 0., 0.)
    pipe.preview_match_fn = lambda v: matches.append(v) or {
        "employee_id": "one", "full_name": "Test", "score": .1,
        "ranking": [{"employee_id": "one", "name": "Test", "score": .1}],
    }

    def frame(t, right):
        det.next_faces = [{"bbox": b, "score": .99} for b in [(25, 60, 175, 210), right]]
        out = pipe.process_frame(make_bgr_frame(), mode="LIVE_PREVIEW", now_ts=t)
        assert not out["recognitions"] and not out["violations"]
        assert all(b["employee_name"] is None and b["ranking"] for b in out["boxes"])
        return [b["track_id"] for b in out["boxes"]]

    ids = frame(1., (300, 60, 420, 180))
    assert frame(1.15, (280, 40, 450, 210)) == ids[::-1]
    assert len(matches) == recog.call_count == 4
    assert not set(ids).intersection(frame(3., (300, 60, 420, 180)))


def test_protected_preview_reuses_top_one_and_groups_seven_poses():
    probe = make_unit_vector(seed=33)
    candidates = []
    for i in range(5):
        c, e = generate_user_params(5)
        template = transform_embedding(probe if i == 0 else make_unit_vector(seed=i), c, e, overlap=2)
        for _ in range(7):
            candidates.append(dict(employee_id=i, full_name=str(i), param_m=5,
                                   param_overlap=2, coeffs=c, exps=e, template=template))
    expected = match_1_to_n(probe, candidates)
    ranking = []
    assert match_1_to_n(probe, candidates, ranking=ranking) == expected
    assert len({r["employee_id"] for r in ranking}) == len(ranking) == 3
    assert ranking[0]["employee_id"] == str(expected["employee_id"])
    assert all(set(r) == {"employee_id", "name", "score"} for r in ranking)
    assert np.all(np.diff([r["score"] for r in ranking]) <= 0)


async def test_plain_preview_distinct_active_people(db_factory, db_pool, monkeypatch):
    monkeypatch.setenv("POLYPROTECT_ENABLED", "false")
    probe = make_unit_vector(seed=3)
    for i in range(5):
        person = await db_factory.create_employee(is_active=i != 4, full_name=f"Staff {i}")
        for pose in ("LEFT", "FRONTAL"):
            await db_factory.add_embedding(person, make_unit_vector(seed=i), pose_type=pose)
    hit = await search_preview_embedding(db_pool, probe)
    assert hit["full_name"] == "Staff 3"
    assert len({row["employee_id"] for row in hit["ranking"]}) == 3
    assert not any(row["name"] == "Staff 4" for row in hit["ranking"])


async def test_old_session_cannot_pause_new_owner_and_ack_must_match(api_env, db_factory):
    await _seed_device_with_token(db_factory)
    handler = api_env["app"].state.mqtt_handler

    async def send(owner, mode):
        res = await api_env["client"].post(
            "/api/v1/devices/cam01/command", headers=api_env["headers"],
            json=dict(action="SET_MODE", mode=mode, kiosk_session=owner, release=mode == "IDLE"))
        assert res.status_code == 200
        return res.json()

    await send("session-A", "ATTENDANCE")
    await send("session-B", "LIVE_PREVIEW")
    assert not (await send("session-A", "IDLE"))["released"]
    assert handler.ws_manager.device_modes["cam01"] == "LIVE_PREVIEW"
    req = asyncio.create_task(send("session-B", "IDLE"))
    for _ in range(100):
        await asyncio.sleep(.005)
        if handler.stop_waiters:
            break
    device, cmd = next(iter(handler.stop_waiters))
    await handler.handle_ack(device, {"cmd_id": cmd, "ok": True, "mode": "IDLE"})
    assert (await req)["confirmed"]
    assert not handler.stop_waiters and not handler.ws_manager.kiosk_owners
