"""Kiểm tra adapter hậu kiểm và cấu hình API/worker, không cần AWS hay trọng số."""

from types import SimpleNamespace

import numpy as np
import pytest

from app import ai_models as ai, routes_api, workers
from app.config import get_default_settings
from app.db import get_all_settings
from app.main import create_app
from httpx import AsyncClient, ASGITransport


class Session:
    def __init__(self, mini=False):
        side = 80 if mini else 128
        self.input = SimpleNamespace(name="input" if mini else "bgr", type="tensor(float)",
                                     shape=["N", 3, side, side])
        self.output = SimpleNamespace(name="output" if mini else "logits", type="tensor(float)",
                                      shape=["N", 3 if mini else 2])
        self.scores = np.array([[0, 0, 0] if mini else [1000, 1001]], dtype=np.float32)

    def get_inputs(self):
        return [self.input]

    def get_outputs(self):
        return [self.output]

    def run(self, names, feed):
        assert names == [self.output.name]
        self.blob = feed[self.input.name]
        return [self.scores]


@pytest.fixture
def paths(monkeypatch):
    calls = []

    def load(path, providers=None):
        calls.append(path)
        return Session(mini=path.name == "MiniFASNetV2.onnx")

    monkeypatch.setattr(ai, "_create_ort_session", load)
    for name in ("create_face_detector", "RTMPoseLandmarkModel", "MobileFaceNetRecogModel"):
        monkeypatch.setattr(ai, name, lambda *args: None)
    return calls


def test_default_minifas_lazy(tmp_path, paths):
    assert get_default_settings()["spoof_model"] == "minifasnetv2"
    (tmp_path / ai.DEFAULT_MINIFASNET_FILE).touch()
    bundle = ai.AIModelBundle(tmp_path)
    assert not paths
    assert bundle.infer_spoof(np.zeros((90, 70, 3), np.uint8)) == pytest.approx(1 / 3)
    assert bundle.ensure_spoof_model().session.blob.shape == (1, 3, 80, 80)
    assert paths == [tmp_path / "MiniFASNetV2.onnx"]


def test_cdc_channels_and_reuse(tmp_path, paths):
    (tmp_path / ai.DEFAULT_CDC_FILE).touch()
    models = ai.SpoofModels(tmp_path)
    model = models.get("mobilenetv3_cdc")
    crop = np.full((65, 79, 3), (7, 80, 233), np.uint8)
    assert model.infer(crop) == pytest.approx(0.73105858)
    blob = model.session.blob
    assert blob.shape == (1, 3, 128, 128)
    assert blob.dtype == np.float32 and blob.flags.c_contiguous
    np.testing.assert_array_equal(blob[0, :, 0, 0], [7, 80, 233])
    assert models.get("mobilenetv3_cdc") is model
    assert paths == [tmp_path / ai.DEFAULT_CDC_FILE]


@pytest.fixture
async def admin(db_pool, tmp_path, paths, monkeypatch):
    monkeypatch.setenv("WEIGHTS_DIR", str(tmp_path))
    bundle = ai.AIModelBundle(tmp_path)
    bundle.detector = SimpleNamespace(detect=lambda img: [{"bbox": (5, 5, 100, 100)}])
    app = create_app(db_pool=db_pool, ai_models=bundle)
    app.dependency_overrides[routes_api.require_admin] = lambda: "admin"
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://local/api/v1/") as client:
        yield app.state, client


async def test_live_switch_persists_and_restores_thresholds(admin, db_pool, tmp_path):
    state, client = admin
    for name in (ai.DEFAULT_MINIFASNET_FILE, ai.DEFAULT_CDC_FILE):
        (tmp_path / name).touch()
    pipe = state.get_pipeline("cam1")
    image = np.zeros((120, 120, 3), np.uint8)

    def preview():
        return pipe.process_frame(image, "LIVE_PREVIEW", "SPOOF_TEST")["boxes"][0]

    assert (await client.put("settings", json={"spoof_fake_threshold": 0.28})).status_code == 200
    assert preview()["spoof_score"] == pytest.approx(1/3)
    changed = await client.put("settings", json={"spoof_model": "mobilenetv3_cdc", "spoof_real_threshold": .7})
    assert changed.json()["spoof_fake_threshold"] == .45
    assert (await client.get("health")).json()["spoof_model"] == "mobilenetv3_cdc"
    assert (await get_all_settings(db_pool))["spoof_model"] == "mobilenetv3_cdc"
    assert state.get_pipeline("cam1") is pipe
    assert preview()["spoof_label"] == "REAL"
    assert preview()["spoof_score"] == pytest.approx(.73105858)
    stale = await client.put("settings", json={"spoof_model": "minifasnetv2",
                                               "expected_spoof_model": "minifasnetv2"})
    assert stale.status_code == 409
    restored = (await client.put("settings", json={"spoof_model": "minifasnetv2"})).json()
    assert restored["spoof_fake_threshold"] == .28
    assert restored["spoof_real_threshold"] == .75
    assert preview()["spoof_score"] == pytest.approx(1/3)
    again = await client.put("settings", json={"spoof_model": "mobilenetv3_cdc"})
    assert again.json()["spoof_real_threshold"] == .7


async def test_replaced_file_is_checked_again(admin, tmp_path, monkeypatch):
    _, client = admin
    (tmp_path / ai.DEFAULT_MINIFASNET_FILE).touch()
    path = tmp_path / ai.DEFAULT_CDC_FILE
    path.touch()
    for name in ("mobilenetv3_cdc", "minifasnetv2"):
        assert (await client.put("settings", json={"spoof_model": name})).status_code == 200
    path.write_bytes(b"wrong model")
    monkeypatch.setattr(ai, "_create_ort_session", lambda *a, **kw: Session(mini=True))
    assert (await client.put("settings", json={"spoof_model": "mobilenetv3_cdc"})).status_code == 422
    assert (await client.get("health")).json()["spoof_model"] == "minifasnetv2"


async def test_invalid_switch_keeps_all_settings(admin, db_pool, tmp_path, monkeypatch):
    state, client = admin
    before = (await client.get("settings")).json()
    for bad in ("unknown", None, [], 1):
        assert (await client.put("settings", json={"spoof_model": bad})).status_code == 400
    for fake in (True, -1, .75, 1.1, "0.6"):
        assert (await client.put("settings", json={"spoof_fake_threshold": fake})).status_code == 400
    payload = {"spoof_model": "mobilenetv3_cdc", "debounce_minutes": 98}
    assert (await client.put("settings", json=payload)).status_code == 422
    (tmp_path / ai.DEFAULT_CDC_FILE).touch()
    monkeypatch.setattr(ai, "_create_ort_session", lambda *a, **kw: Session(mini=True))
    assert (await client.put("settings", json=payload)).status_code == 422
    assert state.settings_cache == before == await get_all_settings(db_pool)


@pytest.mark.parametrize("sqs", [False, True])
async def test_worker_switch_between_batches_only(admin, tmp_path, db_pool, db_factory, monkeypatch, sqs):
    from datetime import datetime, timezone

    _, client = admin
    (tmp_path / ai.DEFAULT_CDC_FILE).touch()
    emp = await db_factory.create_employee()
    cam = await db_factory.create_device()
    ids = []
    for hour in (8, 9):
        now = datetime(2026, 12, 21, hour, tzinfo=timezone.utc)
        ids.append(await db_factory.add_attendance(emp, now, now.date(), device_uuid=cam,
                                                   s3_key="demo.jpg", spoof_status="PENDING"))
    seen = []
    (tmp_path / ai.DEFAULT_MINIFASNET_FILE).touch()
    models = ai.SpoofModels(tmp_path)

    async def process(pool, storage, model, *args, **kw):
        seen.append((type(model), kw["real_th"]))
        if len(seen) == 1:
            change = await client.put("settings", json={"spoof_model": "mobilenetv3_cdc",
                                                        "spoof_real_threshold": .8})
            assert change.status_code == 200
        return False

    monkeypatch.setattr(workers, "_process_single_spoof_row", process)
    for _ in range(2):
        if sqs:
            queue = SimpleNamespace(receive_spoof_jobs=lambda **kw: [
                {"body": {"attendance_id": str(i)}, "receipt_handle": str(i)} for i in ids])
            await workers.process_sqs_batch(db_pool, queue, None, models, None, None)
        else:
            await workers.process_spoof_batch(db_pool, None, models, None, None)
    assert seen == [(ai.MiniFASNetV2SpoofModel, .75)] * 2 + [(ai.MobileNetV3CDCSpoofModel, .8)] * 2


def test_missing_cdc_never_falls_back(tmp_path):
    (tmp_path / "MiniFASNetV2.onnx").touch()
    with pytest.raises(FileNotFoundError, match="ptit_mnv3l_cdc_128"):
        ai.create_spoof_model(tmp_path, "mobilenetv3_cdc")


@pytest.mark.parametrize("tensor,attr,value", [
    ("input", "name", "rgb"), ("input", "type", "tensor(float16)"),
    ("input", "shape", [1, 3, 80, 80]), ("input", "shape", [2, 3, 128, 128]),
    ("output", "name", "probabilities"), ("output", "shape", ["N", 3]),
])
def test_wrong_cdc_graph(monkeypatch, tmp_path, tensor, attr, value):
    session = Session()
    setattr(getattr(session, tensor), attr, value)
    monkeypatch.setattr(ai, "_create_ort_session", lambda *a, **kw: session)
    with pytest.raises(ValueError, match="MobileNetV3 CDC"):
        ai.create_spoof_model(tmp_path, "mobilenetv3_cdc")


def test_invalid_score(tmp_path, paths):
    model = ai.create_spoof_model(tmp_path, "mobilenetv3_cdc")
    model.session.scores[0, 1] = np.nan
    with pytest.raises(ValueError, match="không hữu hạn"):
        model.infer(np.zeros((84, 84, 3), np.uint8))


def test_runtime_shape_matches_single_face(tmp_path, paths):
    model = ai.create_spoof_model(tmp_path, "mobilenetv3_cdc")
    model.session.scores = np.ones((2, 2), np.float32)
    with pytest.raises(ValueError, match="logits"):
        model.infer(np.zeros((128, 128, 3), np.uint8))
    with pytest.raises(ValueError, match="ba kênh"):
        model.infer(np.zeros((128, 128), np.uint8))


def test_notebook_export_check(tmp_path, paths, capsys):
    import hashlib
    import json
    from app.check_spoof import check_export

    data = b"onnx fixture"
    (tmp_path / ai.DEFAULT_CDC_FILE).write_bytes(data)
    report = {"complete": False, "classes": {"0": "SPOOF", "1": "REAL"},
              "onnx_sha256": hashlib.sha256(data).hexdigest()}
    path = tmp_path / "evaluation.json"
    path.write_text(json.dumps(report))
    assert check_export(tmp_path) == pytest.approx((0.73105858, 0.73105858))
    assert "Bản tạm" in capsys.readouterr().out
    report["classes"] = {"0": "REAL", "1": "SPOOF"}
    path.write_text(json.dumps(report))
    with pytest.raises(ValueError, match="nhãn"):
        check_export(tmp_path)
    report["classes"] = {"0": "SPOOF", "1": "REAL"}
    report["onnx_sha256"] = "wrong"
    path.write_text(json.dumps(report))
    with pytest.raises(ValueError, match="SHA-256"):
        check_export(tmp_path)
    assert paths == [tmp_path / ai.DEFAULT_CDC_FILE]
