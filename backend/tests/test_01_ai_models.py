import os
import json
import numpy as np
import pytest

WEIGHTS_DIR = os.path.join(os.path.dirname(__file__), "..", "weights")
ASSETS_DIR = os.path.join(os.path.dirname(__file__), "assets")
EXPORT_REPORT = os.path.join(WEIGHTS_DIR, "export_report.json")


def _load_sample_bgr(filename: str) -> np.ndarray:
    import cv2

    path = os.path.join(ASSETS_DIR, filename)
    assert os.path.exists(path), (
        f"Thiếu ảnh kiểm thử '{path}'. Cần chuẩn bị 3 ảnh mặt rõ nét: "
        "person_a_1.jpg, person_a_2.jpg, person_b_1.jpg trong backend/tests/assets/."
    )
    img = cv2.imread(path)
    assert img is not None, f"Không đọc được ảnh {path}"
    return img


def test_M01_onnx_matches_pytorch():
    """M-01: Đối chiếu sai số PyTorch vs ONNX cho RTMPose-S và MobileFaceNet."""
    assert os.path.exists(EXPORT_REPORT), (
        "Chưa có weights/export_report.json — chạy backend/scripts/export_onnx.py trước."
    )
    with open(EXPORT_REPORT, "r", encoding="utf-8") as f:
        report = json.load(f)

    assert report["rtmpose"]["max_abs_diff"] < 1e-4
    assert (
        report["mobilefacenet"]["max_abs_diff"] < 1e-4
        or report["mobilefacenet"]["cosine_sim"] > 0.9999
    )


def test_M02_rtmpose_106_geometry():
    """M-02: Kiểm tra hình học 106 điểm và 5 điểm [104, 105, 54, 84, 90]."""
    from app.ai_models import YuNetDetector, RTMPoseModel

    img = _load_sample_bgr("person_a_1.jpg")
    h, w = img.shape[:2]

    detector = YuNetDetector()
    faces = detector.detect(img)
    assert len(faces) >= 1, "YuNet không phát hiện được khuôn mặt trên person_a_1.jpg"

    rtmpose = RTMPoseModel()
    kpts, pose = rtmpose.infer(img, faces[0].bbox)

    assert kpts.shape == (106, 2)
    assert np.all(kpts[:, 0] >= -5) and np.all(kpts[:, 0] <= w + 5)
    assert np.all(kpts[:, 1] >= -5) and np.all(kpts[:, 1] <= h + 5)

    left_eye, right_eye, nose, left_mouth, right_mouth = kpts[[104, 105, 54, 84, 90]]
    assert left_eye[0] < right_eye[0], "Mắt trái (104) phải nằm bên trái mắt phải (105)"
    assert left_mouth[0] < right_mouth[0], "Khóe miệng trái (84) phải nằm bên trái khóe phải (90)"
    avg_eye_y = 0.5 * (left_eye[1] + right_eye[1])
    avg_mouth_y = 0.5 * (left_mouth[1] + right_mouth[1])
    assert avg_eye_y < nose[1] < avg_mouth_y, "Đầu mũi (54) phải nằm giữa mắt và miệng"
    assert all(k in pose for k in ("yaw", "pitch", "roll"))


def test_M03_mobilefacenet_l2_and_cosine():
    """M-03: Vector 128-d L2-normalized và độ tách biệt Cosine cùng người vs khác người."""
    from app.ai_models import (
        YuNetDetector,
        RTMPoseModel,
        MobileFaceNetModel,
        align_face_5pts,
    )

    detector = YuNetDetector()
    rtmpose = RTMPoseModel()
    recog = MobileFaceNetModel()

    def _embed(fname: str) -> np.ndarray:
        img = _load_sample_bgr(fname)
        faces = detector.detect(img)
        assert len(faces) >= 1, f"Không thấy mặt trong {fname}"
        kpts, _ = rtmpose.infer(img, faces[0].bbox)
        aligned = align_face_5pts(img, kpts[[104, 105, 54, 84, 90]], output_size=112)
        assert aligned.shape == (112, 112, 3)
        vec = recog.infer(aligned)
        assert vec.shape == (128,)
        assert abs(float(np.linalg.norm(vec)) - 1.0) < 1e-5
        return vec

    vec_a1 = _embed("person_a_1.jpg")
    vec_a2 = _embed("person_a_2.jpg")
    vec_b1 = _embed("person_b_1.jpg")

    sim_same = float(np.dot(vec_a1, vec_a2))
    sim_diff = float(np.dot(vec_a1, vec_b1))
    assert sim_same > sim_diff + 0.15, (
        f"Độ tách biệt yếu: same={sim_same:.4f}, diff={sim_diff:.4f}"
    )


def test_M04_minifasnet_bgr_softmax_index1():
    """M-04: Đầu vào 80x80 BGR [0, 255] scale=2.7 và softmax index 1."""
    from app.ai_models import YuNetDetector, MiniFASNetModel, crop_face_with_scale

    img = _load_sample_bgr("person_a_1.jpg")
    faces = YuNetDetector().detect(img)
    assert len(faces) >= 1

    crop = crop_face_with_scale(img, faces[0].bbox, scale=2.7, out_size=(80, 80))
    assert crop.shape == (80, 80, 3)
    assert crop.dtype == np.uint8

    model = MiniFASNetModel()
    real_score, probs = model.infer_with_probs(crop)
    assert abs(float(np.sum(probs)) - 1.0) < 1e-4
    assert abs(float(real_score) - float(probs[1])) < 1e-6
    assert 0.0 <= real_score <= 1.0


def test_M05_crop_edge_boundaries():
    """M-05: Khuôn mặt sát 4 mép khung hình 640x480 không crash hay âm tọa độ."""
    from app.ai_models import crop_face_with_scale

    frame = np.full((480, 640, 3), 127, dtype=np.uint8)
    edge_bboxes = [
        (0, 0, 80, 80),
        (560, 0, 640, 80),
        (0, 400, 80, 480),
        (570, 410, 640, 480),
        (-10, -10, 70, 70),
    ]

    for bbox in edge_bboxes:
        crop_rtm = crop_face_with_scale(frame, bbox, scale=1.25, out_size=(256, 256))
        crop_fas = crop_face_with_scale(frame, bbox, scale=2.7, out_size=(80, 80))
        assert crop_rtm.shape == (256, 256, 3)
        assert crop_fas.shape == (80, 80, 3)


def test_M06_base_face_detector_swappable():
    """M-06: Thay detector giả kế thừa BaseFaceDetector không cần sửa ai_pipeline."""
    from app.ai_models import BaseFaceDetector, DetectedFace
    from app.ai_pipeline import AttendancePipeline

    class DummyDetector(BaseFaceDetector):
        def detect(self, frame_bgr: np.ndarray):
            return [DetectedFace(bbox=(100, 100, 220, 220), score=0.99)]

    dummy = DummyDetector()
    pipeline = AttendancePipeline(detector=dummy, landmark_model=None, recog_model=None)
    assert isinstance(pipeline.detector, BaseFaceDetector)
    res = pipeline.detector.detect(np.zeros((480, 640, 3), dtype=np.uint8))
    assert len(res) == 1 and res[0].bbox == (100, 100, 220, 220)