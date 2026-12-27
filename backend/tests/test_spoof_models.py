"""Kiểm tra adapter hậu kiểm và cấu hình API/worker, không cần AWS hay trọng số."""

from types import SimpleNamespace

import numpy as np
import pytest

from app import ai_models as ai, routes_api, workers
from app.config import get_config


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


def test_default_minifas_lazy(monkeypatch, tmp_path, paths):
    monkeypatch.delenv("SPOOF_MODEL", raising=False)
    assert get_config().spoof_model == "minifasnetv2"
    bundle = ai.AIModelBundle(tmp_path)
    assert not paths
    assert bundle.infer_spoof(np.zeros((90, 70, 3), np.uint8)) == pytest.approx(1 / 3)
    assert bundle.ensure_spoof_model().session.blob.shape == (1, 3, 80, 80)
    assert paths == [tmp_path / "MiniFASNetV2.onnx"]


async def test_cdc_api_and_worker(monkeypatch, tmp_path, paths):
    monkeypatch.setenv("SPOOF_MODEL", " MobileNetV3_CDC ")
    monkeypatch.setenv("WEIGHTS_DIR", str(tmp_path))
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(db_pool=None)))
    assert (await routes_api.health_check(request))["spoof_model"] == "mobilenetv3_cdc"
    bundle = ai.AIModelBundle()
    expected = tmp_path / "ptit_mnv3l_cdc_128.onnx"
    assert paths == [expected]
    crop = np.full((65, 79, 3), (7, 80, 233), np.uint8)
    assert bundle.infer_spoof(crop) == pytest.approx(0.73105858)
    blob = bundle.spoof_model.session.blob
    assert blob.shape == (1, 3, 128, 128)
    assert blob.dtype == np.float32 and blob.flags.c_contiguous
    np.testing.assert_array_equal(blob[0, :, 0, 0], [7, 80, 233])

    async def stop_before_db():
        raise RuntimeError("stop before DB")

    monkeypatch.setattr(workers, "create_db_pool", stop_before_db)
    with pytest.raises(RuntimeError, match="stop before DB"):
        await workers._run_spoof_loop()
    assert paths == [expected, expected]


@pytest.mark.parametrize("bad", ["", "mobilenet_typo"])
def test_bad_choice(monkeypatch, bad):
    monkeypatch.setenv("SPOOF_MODEL", bad)
    with pytest.raises(ValueError, match="SPOOF_MODEL"):
        get_config()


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
