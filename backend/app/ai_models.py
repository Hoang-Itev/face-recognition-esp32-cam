"""
Wrapper ONNX cho 4 model AI:
  1. YuNetFaceDetector hoặc YOLOFaceDetector — phát hiện khuôn mặt
  2. RTMPoseLandmarkModel — 106 landmarks + trích 5 điểm [104, 105, 54, 84, 90] + góc đầu (yaw, pitch, roll)
  3. MobileFaceNetRecogModel — căn chỉnh 5 điểm về 112x112 + vector 128-d L2-normalized
  4. MiniFASNetV2 hoặc MobileNetV3-Large + CDC — hậu kiểm ảnh BGR crop 2.7x

Quy ước góc đầu (độ) khớp test_02_pipeline.py:
  - yaw < 0: quay TRÁI (TURN_LEFT) | yaw > 0: quay PHẢI (TURN_RIGHT)
  - pitch > 0: ngẩng LÊN (LOOK_UP) | pitch < 0: cúi XUỐNG (LOOK_DOWN)
"""

from __future__ import annotations

import os
import threading
from abc import ABC, abstractmethod
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from app.config import SPOOF_MODELS

# 5 điểm trích từ 106 landmarks: [mắt trái, mắt phải, đầu mũi, khóe miệng trái, khóe miệng phải]
KPS5_INDICES: tuple[int, int, int, int, int] = (104, 105, 54, 84, 90)

# Mẫu tọa độ đích chuẩn ArcFace 112x112 ứng với KPS5_INDICES
ARCFACE_DST_112 = np.array(
    [
        [38.2946, 51.6963],  # 104: mắt trái (bên trái ảnh)
        [73.5318, 51.5014],  # 105: mắt phải (bên phải ảnh)
        [56.0252, 71.7366],  # 54:  đầu mũi
        [41.5493, 92.3655],  # 84:  khóe miệng trái
        [70.7299, 92.2041],  # 90:  khóe miệng phải
    ],
    dtype=np.float32,
)

# Mô hình 3D chuẩn cho 5 điểm (hệ tọa độ camera OpenCV: +X phải, +Y xuống, +Z đi vào màn hình)
FACE_3D_MODEL_5PTS = np.array(
    [
        [-30.0, -35.0, 30.0],  # 104: mắt trái
        [30.0, -35.0, 30.0],   # 105: mắt phải
        [0.0, 0.0, 0.0],       # 54:  đầu mũi
        [-25.0, 30.0, 25.0],   # 84:  khóe miệng trái
        [25.0, 30.0, 25.0],    # 90:  khóe miệng phải
    ],
    dtype=np.float64,
)

# Tên file mặc định trong WEIGHTS_DIR (đổi tại đây hoặc truyền đường dẫn riêng nếu khác)
DEFAULT_YUNET_FILE = "yunet.onnx"
DEFAULT_YOLO_FILE = "best.onnx"
DEFAULT_RTMPOSE_FILE = "landmark_106.onnx"
DEFAULT_MOBILEFACENET_FILE = "recognition_v2.onnx"
DEFAULT_MINIFASNET_FILE = "MiniFASNetV2.onnx"
DEFAULT_CDC_FILE = "ptit_mnv3l_cdc_128.onnx"


def _create_ort_session(
    model_path: str | Path,
    providers: list[str] | None = None,
    intra_op_threads: int | None = None,
):
    """Tạo onnxruntime.InferenceSession (lazy import để unit test không phụ thuộc runtime khi mock)."""
    import onnxruntime as ort

    path = Path(model_path)
    if not path.is_file():
        raise FileNotFoundError(f"Không tìm thấy file ONNX: {path}")

    opts = ort.SessionOptions()
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    opts.inter_op_num_threads = 1
    threads = intra_op_threads or int(os.getenv("ORT_INTRA_OP_THREADS", "2"))
    opts.intra_op_num_threads = max(1, threads)

    return ort.InferenceSession(
        str(path),
        sess_options=opts,
        providers=providers or ["CPUExecutionProvider"],
    )


def _clamp_bbox(
    bbox: tuple[int, int, int, int] | list[float] | np.ndarray,
    img_w: int,
    img_h: int,
) -> tuple[int, int, int, int]:
    """Clamp bbox về đúng biên ảnh [0, img_w] x [0, img_h]."""
    x1, y1, x2, y2 = (int(round(float(v))) for v in bbox)
    x1 = max(0, min(img_w - 1, x1))
    y1 = max(0, min(img_h - 1, y1))
    x2 = max(0, min(img_w, x2))
    y2 = max(0, min(img_h, y2))
    return x1, y1, x2, y2


def crop_face_with_scale(
    frame_bgr: np.ndarray,
    bbox: tuple[int, int, int, int] | list[float] | np.ndarray,
    scale: float = 2.7,
    out_size: tuple[int, int] | None = None,
    border_mode: int = cv2.BORDER_REPLICATE,
) -> np.ndarray:
    """
    Cắt khuôn mặt theo tỉ lệ phóng `scale` (mặc định 2.7x cho hậu kiểm & ảnh bằng chứng).
    Giữ tâm bbox đúng giữa ảnh cắt bằng cách padding/clamp an toàn khi khuôn mặt sát mép 640x480.
    """
    img_h, img_w = frame_bgr.shape[:2]
    x1, y1, x2, y2 = (float(v) for v in bbox)
    bw = max(1.0, x2 - x1)
    bh = max(1.0, y2 - y1)

    new_w = max(1, int(round(bw * scale)))
    new_h = max(1, int(round(bh * scale)))
    cx = (x1 + x2) / 2.0
    cy = (y1 + y2) / 2.0

    nx1 = int(round(cx - new_w / 2.0))
    ny1 = int(round(cy - new_h / 2.0))
    nx2 = nx1 + new_w
    ny2 = ny1 + new_h

    src_x1 = max(0, nx1)
    src_y1 = max(0, ny1)
    src_x2 = min(img_w, nx2)
    src_y2 = min(img_h, ny2)

    if src_x2 <= src_x1 or src_y2 <= src_y1:
        fallback_h, fallback_w = (out_size[1], out_size[0]) if out_size else (new_h, new_w)
        return np.zeros((fallback_h, fallback_w, 3), dtype=np.uint8)

    patch = frame_bgr[src_y1:src_y2, src_x1:src_x2].copy()

    if out_size is not None:
        patch = cv2.resize(patch, out_size, interpolation=cv2.INTER_LINEAR)
    return patch


def align_face_5pts(
    frame_bgr: np.ndarray,
    kps5: np.ndarray,
    output_size: int = 112,
) -> np.ndarray:
    """Căn chỉnh khuôn mặt bằng biến đổi affine từ 5 điểm [104, 105, 54, 84, 90] về 112x112."""
    src_pts = np.asarray(kps5, dtype=np.float32).reshape(5, 2)
    dst_pts = ARCFACE_DST_112 * (float(output_size) / 112.0)

    matrix, _ = cv2.estimateAffinePartial2D(src_pts, dst_pts, method=cv2.LMEDS)
    if matrix is None:
        # Dự phòng nếu 5 điểm suy biến (thẳng hàng): crop quanh bounding box của kps5
        x1, y1 = np.min(src_pts, axis=0)
        x2, y2 = np.max(src_pts, axis=0)
        return crop_face_with_scale(
            frame_bgr,
            (float(x1), float(y1), float(x2), float(y2)),
            scale=1.6,
            out_size=(output_size, output_size),
        )

    return cv2.warpAffine(
        frame_bgr,
        matrix,
        (output_size, output_size),
        flags=cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=(0, 0, 0),
    )


def estimate_head_pose(
    kps5: np.ndarray,
    image_shape: tuple[int, ...],
    flip_yaw: bool = False,
) -> tuple[float, float, float]:
    """
    Ước lượng (yaw, pitch, roll) theo độ từ 5 điểm mặt bằng solvePnP (SQPNP).
    Dựa trên vector pháp tuyến khuôn mặt n_cam = R @ [0, 0, -1] để tránh lỗi gimbal lock.
    """
    img_h, img_w = int(image_shape[0]), int(image_shape[1])
    focal = float(img_w)
    camera_matrix = np.array(
        [
            [focal, 0.0, img_w / 2.0],
            [0.0, focal, img_h / 2.0],
            [0.0, 0.0, 1.0],
        ],
        dtype=np.float64,
    )
    dist_coeffs = np.zeros((4, 1), dtype=np.float64)
    img_pts = np.asarray(kps5, dtype=np.float64).reshape(5, 2)

    ok, rvec, _tvec = cv2.solvePnP(
        FACE_3D_MODEL_5PTS,
        img_pts,
        camera_matrix,
        dist_coeffs,
        flags=cv2.SOLVEPNP_SQPNP,
    )
    if not ok:
        return 0.0, 0.0, 0.0

    rot_mat, _ = cv2.Rodrigues(rvec)
    # Hướng mũi nhìn ra phía camera trong hệ local là [0, 0, -1]
    n_cam = rot_mat @ np.array([0.0, 0.0, -1.0], dtype=np.float64)

    yaw = float(np.degrees(np.arctan2(n_cam[0], -n_cam[2])))
    pitch = float(np.degrees(np.arctan2(-n_cam[1], np.hypot(n_cam[0], n_cam[2]))))
    roll = float(np.degrees(np.arctan2(rot_mat[1, 0], rot_mat[0, 0])))

    if flip_yaw:
        yaw = -yaw
    return yaw, pitch, roll


def _build_topdown_affine(
    bbox: tuple[int, int, int, int] | list[float] | np.ndarray,
    dst_w: int,
    dst_h: int,
    bbox_scale: float = 1.25,
) -> np.ndarray:
    """Tạo ma trận affine 2x3 giữ đúng tỉ lệ khung hình từ bbox gốc sang kích thước input RTMPose."""
    x1, y1, x2, y2 = (float(v) for v in bbox)
    cx = (x1 + x2) / 2.0
    cy = (y1 + y2) / 2.0
    bw = max(1.0, x2 - x1) * bbox_scale
    bh = max(1.0, y2 - y1) * bbox_scale

    aspect = float(dst_w) / float(dst_h)
    if bw > bh * aspect:
        bh = bw / aspect
    else:
        bw = bh * aspect

    src_tri = np.array(
        [
            [cx, cy],
            [cx, cy - bh / 2.0],
            [cx - bw / 2.0, cy],
        ],
        dtype=np.float32,
    )
    dst_tri = np.array(
        [
            [dst_w / 2.0, dst_h / 2.0],
            [dst_w / 2.0, 0.0],
            [0.0, dst_h / 2.0],
        ],
        dtype=np.float32,
    )
    return cv2.getAffineTransform(src_tri, dst_tri)


# ---------------------------------------------------------------------------
# 1. Face Detector trừu tượng, YuNet và YOLO
# ---------------------------------------------------------------------------
class BaseFaceDetector(ABC):
    """Detector luôn trả tọa độ trên frame gốc cho tracker và landmark."""

    @abstractmethod
    def detect(self, frame_bgr: np.ndarray) -> list[dict[str, Any]]:
        """
        Trả về list các dict đã sắp xếp giảm dần theo score:
          {"bbox": (x1, y1, x2, y2), "score": float}
        """


class YuNetFaceDetector(BaseFaceDetector):
    def __init__(
        self,
        model_path: str | Path,
        score_threshold: float = 0.75,
        nms_threshold: float = 0.3,
        top_k: int = 5000,
    ):
        path = Path(model_path)
        if not path.is_file():
            raise FileNotFoundError(f"Không tìm thấy YuNet ONNX: {path}")

        self.model_path = str(path)
        self.score_threshold = float(score_threshold)
        self.nms_threshold = float(nms_threshold)
        self.top_k = int(top_k)
        self._input_size = (640, 480)
        self._lock = threading.Lock()
        self._detector = cv2.FaceDetectorYN.create(
            self.model_path,
            "",
            self._input_size,
            self.score_threshold,
            self.nms_threshold,
            self.top_k,
        )

    def detect(self, frame_bgr: np.ndarray, max_side: int = 640) -> list[dict[str, Any]]:
        if frame_bgr is None or frame_bgr.size == 0:
            return []

        orig_h, orig_w = frame_bgr.shape[:2]
        scale = min(1.0, float(max_side) / float(max(orig_h, orig_w)))
        if scale < 1.0:
            det_w = max(1, int(round(orig_w * scale)))
            det_h = max(1, int(round(orig_h * scale)))
            det_img = cv2.resize(frame_bgr, (det_w, det_h), interpolation=cv2.INTER_AREA)
        else:
            det_w, det_h = orig_w, orig_h
            det_img = frame_bgr

        with self._lock:
            if (det_w, det_h) != self._input_size:
                self._detector.setInputSize((det_w, det_h))
                self._input_size = (det_w, det_h)
            _, raw_faces = self._detector.detect(det_img)

        if raw_faces is None or len(raw_faces) == 0:
            return []

        inv_scale = 1.0 / scale
        results: list[dict[str, Any]] = []
        for det in raw_faces:
            x = float(det[0]) * inv_scale
            y = float(det[1]) * inv_scale
            w = float(det[2]) * inv_scale
            h = float(det[3]) * inv_scale
            score = float(det[14])
            x1, y1, x2, y2 = _clamp_bbox((x, y, x + w, y + h), orig_w, orig_h)
            if x2 <= x1 or y2 <= y1:
                continue
            results.append({"bbox": (x1, y1, x2, y2), "score": score})

        results.sort(key=lambda item: item["score"], reverse=True)
        return results


class YOLOFaceDetector(BaseFaceDetector):
    """YOLO11 detect một lớp face, ONNX FP32 640 vuông, không nhúng NMS."""

    SIZE = 640

    def __init__(self, model_path: str | Path, score_threshold: float = 0.5,
                 nms_threshold: float = 0.45):
        if not (0 < score_threshold < 1 and 0 < nms_threshold < 1):
            raise ValueError("YOLO_CONF và YOLO_IOU phải nằm trong khoảng (0, 1).")
        self.score_threshold = score_threshold
        self.nms_threshold = nms_threshold
        self.session = _create_ort_session(model_path)
        inputs, outputs = self.session.get_inputs(), self.session.get_outputs()
        # Loại nhầm model COCO, model có landmark hoặc ONNX đã tích hợp NMS.
        if (len(inputs) != 1 or inputs[0].type != "tensor(float)"
                or inputs[0].shape != [1, 3, self.SIZE, self.SIZE]
                or len(outputs) != 1 or outputs[0].shape != [1, 5, 8400]):
            raise ValueError(
                f"{model_path}: cần YOLO11 face FP32 [1,3,640,640] -> [1,5,8400] "
                f"(nms=False), nhận {[i.shape for i in inputs]} -> {[o.shape for o in outputs]}"
            )
        self.input_name = inputs[0].name

    def detect(self, frame_bgr: np.ndarray) -> list[dict[str, Any]]:
        if frame_bgr is None or frame_bgr.size == 0:
            return []
        h, w = frame_bgr.shape[:2]
        scale = self.SIZE / max(w, h)
        rw, rh = max(1, round(w * scale)), max(1, round(h * scale))
        left, top = (self.SIZE - rw) // 2, (self.SIZE - rh) // 2
        canvas = np.full((self.SIZE, self.SIZE, 3), 114, dtype=np.uint8)
        canvas[top:top + rh, left:left + rw] = (
            frame_bgr if (rw, rh) == (w, h) else cv2.resize(frame_bgr, (rw, rh))
        )
        blob = cv2.dnn.blobFromImage(canvas, scalefactor=1 / 255.0, swapRB=True)
        # Mỗi dự đoán là cx, cy, w, h, p(face). Không có cột objectness riêng.
        pred = self.session.run(None, {self.input_name: blob})[0][0].T
        keep = (pred[:, 4] >= self.score_threshold) & np.isfinite(pred).all(axis=1)
        pred = pred[keep]
        if not len(pred):
            return []
        # Hoàn tác letterbox trước khi trả bbox cho RTMPose và crop hậu kiểm.
        center = pred[:, :2] - np.array([left, top], dtype=np.float32)
        half = pred[:, 2:4] / 2
        factors = np.array([w / rw, h / rh], dtype=np.float32)
        lo = np.clip(np.rint((center - half) * factors), 0, [w, h]).astype(int)
        hi = np.clip(np.rint((center + half) * factors), 0, [w, h]).astype(int)
        valid = (hi > lo).all(axis=1)
        if not valid.any():
            return []
        boxes = np.column_stack((lo[valid], (hi - lo)[valid])).tolist()
        scores = pred[valid, 4].tolist()
        # Lọc confidence đã thực hiện ở trên, không giới hạn số người tại đây.
        indices = cv2.dnn.NMSBoxes(boxes, scores, 0.0, self.nms_threshold)
        results = []
        for i in np.asarray(indices).reshape(-1):
            x, y, bw, bh = boxes[i]
            results.append({"bbox": (x, y, x + bw, y + bh), "score": scores[i]})
        return sorted(results, key=lambda face: face["score"], reverse=True)


def face_detector_name() -> str:
    return os.getenv("FACE_DETECTOR", "yunet").strip().lower()


def create_face_detector(weights_dir: Path, yunet_file: str = DEFAULT_YUNET_FILE) -> BaseFaceDetector:
    name = face_detector_name()
    if name == "yunet":
        return YuNetFaceDetector(weights_dir / yunet_file)
    if name == "yolo":
        return YOLOFaceDetector(
            weights_dir / DEFAULT_YOLO_FILE,
            score_threshold=float(os.getenv("YOLO_CONF", "0.50")),
            nms_threshold=float(os.getenv("YOLO_IOU", "0.45")),
        )
    raise ValueError(f"FACE_DETECTOR={name!r} không hợp lệ. Chọn yunet hoặc yolo.")


# ---------------------------------------------------------------------------
# 2. RTMPose-S (106 landmarks + SimCC decode + Pose Estimation)
# ---------------------------------------------------------------------------
class RTMPoseLandmarkModel:
    def __init__(
        self,
        model_path: str | Path,
        bbox_scale: float = 1.25,
        simcc_split_ratio: float | None = None,
        mean: tuple[float, float, float] = (123.675, 116.28, 103.53),
        std: tuple[float, float, float] = (58.395, 57.12, 57.375),
        bgr_to_rgb: bool = True,
        flip_yaw: bool = False,
        providers: list[str] | None = None,
    ):
        self.session = _create_ort_session(model_path, providers=providers)
        inp = self.session.get_inputs()[0]
        self.input_name = inp.name
        shape = inp.shape  # kỳ vọng (N, 3, H, W)
        self.input_h = int(shape[2]) if len(shape) == 4 and isinstance(shape[2], int) else 256
        self.input_w = int(shape[3]) if len(shape) == 4 and isinstance(shape[3], int) else 256

        self.output_names = [o.name for o in self.session.get_outputs()]
        self.bbox_scale = float(bbox_scale)
        self.simcc_split_ratio = simcc_split_ratio
        self.mean = np.array(mean, dtype=np.float32).reshape(1, 1, 3)
        self.std = np.array(std, dtype=np.float32).reshape(1, 1, 3)
        self.bgr_to_rgb = bgr_to_rgb
        self.flip_yaw = flip_yaw

    def _preprocess(self, frame_bgr: np.ndarray, bbox: tuple[int, int, int, int]) -> tuple[np.ndarray, np.ndarray]:
        affine = _build_topdown_affine(bbox, self.input_w, self.input_h, bbox_scale=self.bbox_scale)
        crop = cv2.warpAffine(
            frame_bgr,
            affine,
            (self.input_w, self.input_h),
            flags=cv2.INTER_LINEAR,
            borderMode=cv2.BORDER_CONSTANT,
            borderValue=(0, 0, 0),
        )
        if self.bgr_to_rgb:
            crop = cv2.cvtColor(crop, cv2.COLOR_BGR2RGB)
        blob = (crop.astype(np.float32) - self.mean) / self.std
        blob = np.transpose(blob, (2, 0, 1))[np.newaxis, ...]  # (1, 3, H, W)
        return np.ascontiguousarray(blob), affine

    def _decode_landmarks(self, outputs: list[np.ndarray], inv_affine: np.ndarray) -> np.ndarray:
        if len(outputs) == 1:
            pts = np.asarray(outputs[0], dtype=np.float32)
            if pts.ndim == 3:
                pts = pts[0]
            elif pts.ndim == 2 and pts.shape[0] == 1 and pts.shape[1] % 2 == 0:
                pts = pts.reshape(-1, 2)
            if pts.ndim != 2 or pts.shape[1] != 2:
                raise ValueError(f"Output landmark_106 không hợp lệ: shape={pts.shape}")

            x_in = pts[:, 0].copy()
            y_in = pts[:, 1].copy()
            # Nếu graph ONNX xuất tọa độ chuẩn hóa [0, 1] thì nhân lại kích thước input (256x256)
            if float(np.max(np.abs(pts))) <= 2.0:
                x_in *= float(self.input_w)
                y_in *= float(self.input_h)

        elif len(outputs) == 2:
            simcc_x = np.asarray(outputs[0], dtype=np.float32)
            simcc_y = np.asarray(outputs[1], dtype=np.float32)
            if simcc_x.ndim == 3:
                simcc_x = simcc_x[0]
            if simcc_y.ndim == 3:
                simcc_y = simcc_y[0]

            split_x = float(self.simcc_split_ratio) if self.simcc_split_ratio else (simcc_x.shape[-1] / float(self.input_w))
            split_y = float(self.simcc_split_ratio) if self.simcc_split_ratio else (simcc_y.shape[-1] / float(self.input_h))

            x_in = np.argmax(simcc_x, axis=-1).astype(np.float32) / split_x
            y_in = np.argmax(simcc_y, axis=-1).astype(np.float32) / split_y
        else:
            shapes = [np.asarray(o).shape for o in outputs]
            raise ValueError(f"RTMPose ONNX trả số lượng output không hỗ trợ: {shapes}")

        pts_hom = np.stack([x_in, y_in, np.ones_like(x_in)], axis=-1)  # (K, 3)
        landmarks = (pts_hom @ inv_affine.T).astype(np.float32)        # (K, 2)
        return landmarks

    def infer(self, frame_bgr: np.ndarray, bbox: tuple[int, int, int, int]) -> dict[str, Any]:
        blob, affine = self._preprocess(frame_bgr, bbox)
        outputs = self.session.run(self.output_names, {self.input_name: blob})
        inv_affine = cv2.invertAffineTransform(affine)
        landmarks = self._decode_landmarks(outputs, inv_affine)

        if landmarks.shape[0] <= max(KPS5_INDICES):
            raise ValueError(
                f"RTMPose phải trả >= {max(KPS5_INDICES) + 1} landmarks, nhận {landmarks.shape}."
            )

        kps5 = landmarks[list(KPS5_INDICES)].astype(np.float32)
        yaw, pitch, roll = estimate_head_pose(kps5, frame_bgr.shape, flip_yaw=self.flip_yaw)

        return {
            "landmarks": landmarks,
            "kps5": kps5,
            "yaw": yaw,
            "pitch": pitch,
            "roll": roll,
        }


# ---------------------------------------------------------------------------
# 3. MobileFaceNet (Alignment 5 điểm -> 128-d L2-normalized)
# ---------------------------------------------------------------------------
class MobileFaceNetRecogModel:
    def __init__(
        self,
        model_path: str | Path,
        mean: float = 127.5,
        std: float = 127.5,
        bgr_to_rgb: bool = True,
        expected_dim: int = 128,
        providers: list[str] | None = None,
    ):
        self.session = _create_ort_session(model_path, providers=providers)
        inp = self.session.get_inputs()[0]
        self.input_name = inp.name
        shape = inp.shape  # kỳ vọng (N, 3, 112, 112)
        self.input_h = int(shape[2]) if len(shape) == 4 and isinstance(shape[2], int) else 112
        self.input_w = int(shape[3]) if len(shape) == 4 and isinstance(shape[3], int) else 112
        self.output_name = self.session.get_outputs()[0].name

        self.mean = float(mean)
        self.std = float(std)
        self.bgr_to_rgb = bgr_to_rgb
        self.expected_dim = int(expected_dim)

    def embed(self, frame_bgr: np.ndarray, kps5: np.ndarray) -> np.ndarray:
        aligned = align_face_5pts(frame_bgr, kps5, output_size=self.input_h)
        if aligned.shape[1] != self.input_w:
            aligned = cv2.resize(aligned, (self.input_w, self.input_h), interpolation=cv2.INTER_LINEAR)

        if self.bgr_to_rgb:
            aligned = cv2.cvtColor(aligned, cv2.COLOR_BGR2RGB)

        blob = (aligned.astype(np.float32) - self.mean) / self.std
        blob = np.transpose(blob, (2, 0, 1))[np.newaxis, ...]
        raw = self.session.run([self.output_name], {self.input_name: np.ascontiguousarray(blob)})[0]

        vec = np.asarray(raw, dtype=np.float32).reshape(-1)
        if vec.shape[0] != self.expected_dim:
            raise ValueError(
                f"MobileFaceNet kỳ vọng vector {self.expected_dim}-d, nhận {vec.shape[0]}-d."
            )

        norm = float(np.linalg.norm(vec))
        if norm > 1e-12:
            vec = vec / norm
        return vec


# ---------------------------------------------------------------------------
# 4. Chống giả mạo thụ động. Cả hai adapter đều nhận BGR [0, 255].
# ---------------------------------------------------------------------------
class ONNXSpoofModel:
    """Trả xác suất REAL từ logits, giữ nguyên thứ tự kênh BGR của OpenCV."""

    expected_output: tuple[int, int] | None = None

    def _validate_session(self) -> None:
        if not self.session.get_inputs() or not self.session.get_outputs():
            raise ValueError("Model chống giả mạo thiếu input hoặc output.")

    def __init__(
        self,
        model_path: str | Path,
        real_class_index: int = 1,
        apply_softmax: bool = True,
        providers: list[str] | None = None,
    ):
        self.session = _create_ort_session(model_path, providers=providers)
        self._validate_session()
        inp = self.session.get_inputs()[0]
        self.input_name = inp.name
        shape = inp.shape
        self.input_h = int(shape[2]) if len(shape) == 4 and isinstance(shape[2], int) else 80
        self.input_w = int(shape[3]) if len(shape) == 4 and isinstance(shape[3], int) else 80
        self.output_name = self.session.get_outputs()[0].name

        self.real_class_index = int(real_class_index)
        self.apply_softmax = bool(apply_softmax)

    def infer(self, crop_27x_bgr: np.ndarray) -> float:
        """Nhận ảnh cắt BGR tỉ lệ 2.7x, trả về real_score trong [0.0, 1.0]."""
        if crop_27x_bgr is None or crop_27x_bgr.size == 0:
            raise ValueError("Ảnh đầu vào cho hậu kiểm bị rỗng.")

        if crop_27x_bgr.ndim != 3 or crop_27x_bgr.shape[2] != 3:
            raise ValueError("Hậu kiểm cần ảnh BGR ba kênh.")

        resized = cv2.resize(crop_27x_bgr, (self.input_w, self.input_h), interpolation=cv2.INTER_LINEAR)
        # Bản export CDC tự đổi BGR sang RGB và chuẩn hóa ImageNet trong graph.
        blob = np.transpose(resized.astype(np.float32), (2, 0, 1))[np.newaxis, ...]
        raw = self.session.run([self.output_name], {self.input_name: np.ascontiguousarray(blob)})[0]

        if self.expected_output is not None and np.shape(raw) != self.expected_output:
            raise ValueError(f"Sai kích thước logits khi hậu kiểm: {np.shape(raw)}.")
        scores = np.asarray(raw, dtype=np.float32).reshape(-1)
        if not scores.size or not np.isfinite(scores).all():
            raise ValueError("Điểm hậu kiểm rỗng hoặc không hữu hạn.")
        if self.apply_softmax:
            shifted = scores - np.max(scores)
            exp = np.exp(shifted)
            probs = exp / np.sum(exp)
        else:
            probs = scores

        if not 0 <= self.real_class_index < probs.shape[0]:
            raise ValueError(
                f"Model hậu kiểm trả {probs.shape[0]} lớp, không tồn tại real_class_index={self.real_class_index}."
            )
        return float(np.clip(probs[self.real_class_index], 0.0, 1.0))


class MiniFASNetV2SpoofModel(ONNXSpoofModel):
    """Giữ adapter cũ cho MiniFASNetV2, mặc định 80x80 và REAL ở cột 1."""


class MobileNetV3CDCSpoofModel(ONNXSpoofModel):
    """Bản export PTIT, FP32 BGR 128x128, hai logits [SPOOF, REAL]."""

    expected_output = (1, 2)

    def _validate_session(self) -> None:
        inputs, outputs = self.session.get_inputs(), self.session.get_outputs()

        def matches(tensors, name, dims):
            if len(tensors) != 1:
                return False
            t = tensors[0]
            return (t.name == name and t.type == "tensor(float)" and t.shape
                    and t.shape[1:] == dims
                    and (not isinstance(t.shape[0], int) or t.shape[0] == 1))

        if not matches(inputs, "bgr", [3, 128, 128]) or not matches(outputs, "logits", [2]):
            raise ValueError(
                "MobileNetV3 CDC cần ONNX FP32 bgr [N,3,128,128] -> logits [N,2] "
                "hỗ trợ batch 1, thứ tự SPOOF, REAL."
            )


def create_spoof_model(
    weights_dir: Path, name: str, minifasnet_file: str = DEFAULT_MINIFASNET_FILE
) -> ONNXSpoofModel:
    """Cùng lựa chọn trọng số cho SPOOF_TEST và worker hậu kiểm."""
    if name == "minifasnetv2":
        return MiniFASNetV2SpoofModel(weights_dir / minifasnet_file)
    if name == "mobilenetv3_cdc":
        return MobileNetV3CDCSpoofModel(weights_dir / DEFAULT_CDC_FILE)
    raise ValueError(f"Mô hình chống giả mạo không được hỗ trợ: {name!r}")


# ---------------------------------------------------------------------------
# Mỗi tiến trình giữ tối đa hai phiên ONNX, dùng chung giữa các camera.
# ---------------------------------------------------------------------------
class SpoofModels:
    def __init__(self, weights_dir: Path, mini_file: str = DEFAULT_MINIFASNET_FILE):
        self.weights_dir = weights_dir
        self.mini_file = mini_file
        self._sessions: dict[str, tuple[tuple[int, int, int], ONNXSpoofModel]] = {}
        self._lock = threading.Lock()

    def path(self, name: str) -> Path:
        if name not in SPOOF_MODELS:
            raise ValueError("Mô hình chống giả mạo không hợp lệ.")
        return self.weights_dir / (self.mini_file if name == "minifasnetv2" else DEFAULT_CDC_FILE)

    def get(self, name: str) -> ONNXSpoofModel:
        # Đọc lại nếu file đã được thay, kể cả khi từng kích hoạt model này.
        path = self.path(name)
        stat = path.stat()
        version = (stat.st_ino, stat.st_size, stat.st_mtime_ns)
        cached = self._sessions.get(name)
        if cached and cached[0] == version:
            return cached[1]
        with self._lock:
            cached = self._sessions.get(name)
            if cached and cached[0] == version:
                return cached[1]
            model = create_spoof_model(self.weights_dir, name, self.mini_file)
            model.infer(np.zeros((128, 128, 3), dtype=np.uint8))
            self._sessions[name] = (version, model)
            return model


class AIModelBundle:
    def __init__(
        self,
        weights_dir: str | Path | None = None,
        yunet_file: str = DEFAULT_YUNET_FILE,
        rtmpose_file: str = DEFAULT_RTMPOSE_FILE,
        mobilefacenet_file: str = DEFAULT_MOBILEFACENET_FILE,
        minifasnet_file: str = DEFAULT_MINIFASNET_FILE,
        load_spoof_immediately: bool = False,
    ):
        base_dir = Path(weights_dir or os.getenv("WEIGHTS_DIR", "/app/weights"))
        self.weights_dir = base_dir
        self.spoof_models = SpoofModels(base_dir, minifasnet_file)

        self.detector = create_face_detector(base_dir, yunet_file)
        self.landmark_model = RTMPoseLandmarkModel(base_dir / rtmpose_file)
        self.recog_model = MobileFaceNetRecogModel(base_dir / mobilefacenet_file)
        if load_spoof_immediately:
            self.ensure_spoof_model()

    def ensure_spoof_model(self) -> ONNXSpoofModel:
        """Tương thích với script cũ chỉ dùng MiniFASNetV2."""
        return self.spoof_models.get("minifasnetv2")

    # 3 hàm rút gọn khớp ScriptableAIForAPI (dùng trực tiếp cho Enroll / Upload)
    def detect(self, frame_bgr: np.ndarray) -> list[dict[str, Any]]:
        return self.detector.detect(frame_bgr)

    def infer_landmarks(self, frame_bgr: np.ndarray, bbox: tuple[int, int, int, int]) -> dict[str, Any]:
        return self.landmark_model.infer(frame_bgr, bbox)

    def embed(self, frame_bgr: np.ndarray, kps5: np.ndarray) -> np.ndarray:
        return self.recog_model.embed(frame_bgr, kps5)

    def infer_spoof(self, crop_27x_bgr: np.ndarray) -> float:
        return self.ensure_spoof_model().infer(crop_27x_bgr)