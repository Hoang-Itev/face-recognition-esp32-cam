"""Kiểm thử hợp đồng detector, không cần tải trọng số, GPU hoặc kết nối AWS."""

from types import SimpleNamespace

import numpy as np
import pytest

from app import ai_models as ai


class FakeSession:
    def __init__(self, rows):
        self.output = np.zeros((1, 5, 8400), np.float32)
        if rows:
            self.output[0, :, :len(rows)] = np.asarray(rows).T

    def get_inputs(self):
        return [SimpleNamespace(name="images", type="tensor(float)", shape=[1, 3, 640, 640])]

    def get_outputs(self):
        return [SimpleNamespace(shape=list(self.output.shape))]

    def run(self, _, inputs):
        self.blob = inputs["images"]
        return [self.output]


def detector(monkeypatch, rows):
    session = FakeSession(rows)
    monkeypatch.setattr(ai, "_create_ort_session", lambda path: session)
    return ai.YOLOFaceDetector("best.onnx")


def test_vga_preprocess_nms_and_inverse_letterbox(monkeypatch):
    model = detector(monkeypatch, [
        [400, 300, 80, 100, 0.7],
        [151, 201, 100, 80, 0.8],  # Trùng mặt có điểm 0.95
        [150, 200, 100, 80, 0.95],
        [550, 200, 90, 80, 0.49],
        [300, 25, 40, 45, 0.9],  # Nằm hoàn toàn trong padding
        [300, 200, np.nan, 50, 0.9],
    ])
    image = np.full((480, 640, 3), (10, 20, 30), dtype=np.uint8)
    faces = model.detect(image)
    blob = model.session.blob
    assert blob.shape == (1, 3, 640, 640) and blob.dtype == np.float32
    np.testing.assert_allclose(blob[0, :, 79, 0], 114 / 255)
    np.testing.assert_allclose(blob[0, :, 80, 0], np.array([30, 20, 10]) / 255)
    assert [f["bbox"] for f in faces] == [(100, 80, 200, 160), (360, 170, 440, 270)]
    assert [f["score"] for f in faces] == pytest.approx([0.95, 0.7])


def test_portrait_downscale_clip_and_reject_degenerate(monkeypatch):
    model = detector(monkeypatch, [
        [100, 100, 100, 120, 0.9], [300, 300, 0, 10, 0.8],
        [600, 90, 40, 60, 0.9], [550, 630, 60, 60, 0.7],
    ])
    faces = model.detect(np.zeros((1280, 960, 3), np.uint8))
    assert [f["bbox"] for f in faces] == [(0, 80, 140, 320), (880, 1200, 960, 1280)]


def test_no_face_and_empty_frame(monkeypatch):
    model = detector(monkeypatch, [])
    assert model.detect(np.empty((0, 0, 3), np.uint8)) == []
    assert model.detect(np.zeros((480, 640, 3), np.uint8)) == []


def test_no_business_limit_or_min_face_in_detector(monkeypatch):
    model = detector(monkeypatch, [[x, 200, 40, 40, 0.9] for x in range(40, 640, 60)])
    assert len(model.detect(np.zeros((480, 640, 3), np.uint8))) == 10


def test_selector_and_settings(monkeypatch, tmp_path):
    monkeypatch.delenv("FACE_DETECTOR", raising=False)
    monkeypatch.setattr(ai, "YuNetFaceDetector", lambda path: path)
    assert ai.create_face_detector(tmp_path, "old.onnx") == tmp_path / "old.onnx"
    monkeypatch.setenv("FACE_DETECTOR", "YOLO")
    monkeypatch.setenv("YOLO_CONF", "0.65")
    monkeypatch.setenv("YOLO_IOU", "0.35")
    with pytest.raises(FileNotFoundError, match="best.onnx"):
        ai.create_face_detector(tmp_path)
    session = FakeSession([[150, 200, 90, 80, 0.60]])
    monkeypatch.setattr(ai, "_create_ort_session", lambda path: session)
    model = ai.create_face_detector(tmp_path)
    assert model.nms_threshold == 0.35
    assert model.detect(np.zeros((480, 640, 3), np.uint8)) == []
    monkeypatch.setenv("YOLO_CONF", "1.1")
    with pytest.raises(ValueError, match="YOLO_CONF"):
        ai.create_face_detector(tmp_path)
    monkeypatch.setenv("FACE_DETECTOR", "typo")
    with pytest.raises(ValueError, match="FACE_DETECTOR"):
        ai.create_face_detector(tmp_path)


@pytest.mark.parametrize("shape", [(1, 84, 8400), (1, 300, 6)])
def test_reject_wrong_export(monkeypatch, shape):
    session = FakeSession([])
    session.output = np.zeros(shape, np.float32)
    monkeypatch.setattr(ai, "_create_ort_session", lambda path: session)
    with pytest.raises(ValueError, match="nms=False"):
        ai.YOLOFaceDetector("wrong.onnx")
