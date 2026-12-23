"""
Tầng 2: AI Pipeline, Multi-Face State Machine, UX Mũi Tên & LIVE_PREVIEW 2 Sub-mode.
Phủ 100% mã test P-01 -> P-09 theo TEST_SPEC.md.

CONTRACT BẮT BUỘC CHO `backend/app/ai_pipeline.py` (AI CODING PHẢI ĐỌC TRƯỚC KHI CODE):
1. Quy ước góc đầu (độ):
   - Yaw < 0: quay TRÁI (TURN_LEFT), Yaw > 0: quay PHẢI (TURN_RIGHT)
   - Pitch > 0: ngẩng LÊN (LOOK_UP), Pitch < 0: cúi XUỐNG (LOOK_DOWN)
2. Hàm `compute_arrow_direction(yaw_deg: float, pitch_deg: float, enroll_angles: dict) -> str`:
   - Trả về 1 trong 5 giá trị: "STRAIGHT", "LEFT", "RIGHT", "UP", "DOWN".
   - Deadzone: |yaw| <= deadzone_yaw và |pitch| <= deadzone_pitch -> "STRAIGHT".
   - Ưu tiên Pitch: nếu |pitch| vượt ngưỡng UP/DOWN -> trả "UP"/"DOWN" ngay cả khi |yaw| lệch.
3. Class `AttendancePipeline`:
   - Khởi tạo nhận dependency injection:
     AttendancePipeline(
         detector,           # Kế thừa BaseFaceDetector: detect(frame_bgr) -> list[dict(bbox=(x1,y1,x2,y2), score=float)]
         landmark_model,     # infer(frame_bgr, bbox) -> dict(landmarks=(106,2), kps5=(5,2), yaw=float, pitch=float, roll=float)
         recog_model,        # embed(frame_bgr, kps5) -> np.ndarray(128,) L2-normalized
         spoof_model=None,   # infer(crop_27x_bgr) -> float (real_score in [0,1])
         match_fn=None,      # Callable[[np.ndarray], dict | None] trả {employee_id, employee_name, score} hoặc None
         settings_getter=None,  # Callable[[], dict] trả dict 15 khóa system_settings hiện hành
     )
   - Phương thức chính:
     process_frame(
         frame_bgr: np.ndarray,
         mode: str = "ATTENDANCE",              # "ATTENDANCE" | "LIVE_PREVIEW"
         preview_submode: str = "RECOG_TEST",   # "RECOG_TEST" | "SPOOF_TEST"
         device_id: str = "cam01",
         now_ts: float | None = None,           # Cho phép bơm thời gian đơn điệu để test timeout & cooldown
     ) -> dict:
       Trả về dict gồm:
         - "boxes": list[dict] (mỗi box có: track_id, bbox, state, arrow_dir, instruction,
                                employee_id, employee_name, match_score, spoof_score, spoof_label)
         - "recognitions": list[dict] (các lượt chấm công hợp lệ vừa hoàn tất trong frame này:
                                       track_id, employee_id, employee_name, match_score,
                                       embedding_128, crop_27x_bgr, active_challenges)
         - "violations": list[dict] (các vi phạm vừa phát sinh: type, device_id, crop_27x_bgr,
                                     should_notify_telegram, details)
"""

from __future__ import annotations

import copy
from typing import Any

import numpy as np
import pytest

from app.ai_models import BaseFaceDetector
from app.ai_pipeline import AttendancePipeline, compute_arrow_direction
from tests.conftest import DEFAULT_SETTINGS, make_bgr_frame, make_unit_vector


# ---------------------------------------------------------------------------
# Spy / Scriptable Fake Models để kiểm chứng Call Count & dữ liệu đầu vào
# ---------------------------------------------------------------------------
class ScriptedDetector(BaseFaceDetector):
    def __init__(self):
        self.next_faces: list[dict[str, Any]] = []
        self.call_count = 0

    def detect(self, frame_bgr: np.ndarray) -> list[dict[str, Any]]:
        self.call_count += 1
        return copy.deepcopy(self.next_faces)


class ScriptedLandmarkModel:
    def __init__(self):
        # Map bbox tuple (hoặc "default") -> (yaw, pitch, roll)
        self.pose_map: dict[Any, tuple[float, float, float]] = {"default": (0.0, 0.0, 0.0)}
        self.call_count = 0

    def infer(self, frame_bgr: np.ndarray, bbox: tuple[int, int, int, int]) -> dict[str, Any]:
        self.call_count += 1
        key = tuple(int(v) for v in bbox)
        yaw, pitch, roll = self.pose_map.get(key, self.pose_map.get("default", (0.0, 0.0, 0.0)))
        x1, y1, x2, y2 = bbox
        cx, cy = (x1 + x2) / 2.0, (y1 + y2) / 2.0
        lmk = np.zeros((106, 2), dtype=np.float32)
        kps5 = np.array(
            [
                [cx - 15, cy - 10],  # 104: left eye
                [cx + 15, cy - 10],  # 105: right eye
                [cx, cy],            # 54: nose
                [cx - 12, cy + 15],  # 84: left mouth
                [cx + 12, cy + 15],  # 90: right mouth
            ],
            dtype=np.float32,
        )
        for idx, pt in zip([104, 105, 54, 84, 90], kps5):
            lmk[idx] = pt
        return {"landmarks": lmk, "kps5": kps5, "yaw": yaw, "pitch": pitch, "roll": roll}


class SpyRecogModel:
    def __init__(self, marker_to_vec: dict[int, np.ndarray] | None = None):
        self.call_count = 0
        self.seen_markers: list[int] = []
        self.marker_to_vec = marker_to_vec or {}

    def embed(self, frame_bgr: np.ndarray, kps5: np.ndarray) -> np.ndarray:
        self.call_count += 1
        marker = int(frame_bgr[0, 0, 0])
        self.seen_markers.append(marker)
        if marker in self.marker_to_vec:
            return self.marker_to_vec[marker].copy()
        return make_unit_vector(seed=marker)


class SpySpoofModel:
    def __init__(self, score: float = 0.88):
        self.score = score
        self.call_count = 0
        self.last_crop_shape: tuple[int, ...] | None = None

    def infer(self, crop_27x_bgr: np.ndarray) -> float:
        self.call_count += 1
        self.last_crop_shape = crop_27x_bgr.shape
        return self.score


def _pose_for_challenge(challenge: str) -> tuple[float, float, float]:
    """Trả về góc đầu vượt ngưỡng tương ứng 4 hướng thử thách."""
    return {
        "TURN_LEFT": (-25.0, 0.0, 0.0),
        "TURN_RIGHT": (25.0, 0.0, 0.0),
        "LOOK_UP": (0.0, 16.0, 0.0),
        "LOOK_DOWN": (0.0, -16.0, 0.0),
    }[challenge]


def _make_pipeline(
    settings_override: dict[str, Any] | None = None,
    match_result: dict[str, Any] | None = None,
    marker_to_vec: dict[int, np.ndarray] | None = None,
    spoof_score: float = 0.88,
):
    settings = copy.deepcopy(DEFAULT_SETTINGS)
    if settings_override:
        settings.update(settings_override)

    det = ScriptedDetector()
    lmk = ScriptedLandmarkModel()
    recog = SpyRecogModel(marker_to_vec=marker_to_vec)
    spoof = SpySpoofModel(score=spoof_score)
    matched_vectors: list[np.ndarray] = []

    def _match_fn(vec: np.ndarray):
        matched_vectors.append(vec.copy())
        return match_result

    pipe = AttendancePipeline(
        detector=det,
        landmark_model=lmk,
        recog_model=recog,
        spoof_model=spoof,
        match_fn=_match_fn,
        settings_getter=lambda: settings,
    )
    return pipe, det, lmk, recog, spoof, settings, matched_vectors


# ===========================================================================
# P-01: Kiểm chứng Lazy Recognition & Đệm 2 frame thẳng
# ===========================================================================
def test_P01_lazy_recognition_and_two_frontal_frame_buffer():
    v1 = make_unit_vector(seed=101)
    v2 = make_unit_vector(seed=102)
    v_turn = make_unit_vector(seed=200)
    expected_avg = (v1 + v2) / np.linalg.norm(v1 + v2)

    pipe, det, lmk, recog, _, _, matched_vectors = _make_pipeline(
        settings_override={"liveness_num_actions": 1},
        match_result={"employee_id": "emp-1", "employee_name": "An", "score": 0.85},
        marker_to_vec={101: v1, 102: v2, 200: v_turn},
    )
    det.next_faces = [{"bbox": (200, 140, 320, 260), "score": 0.99}]

    # Frame 1 thẳng hơi lệch (yaw=6, pitch=5), marker=101
    lmk.pose_map["default"] = (6.0, 5.0, 0.0)
    out1 = pipe.process_frame(make_bgr_frame(marker_val=101), now_ts=1.0)
    assert recog.call_count == 0, "WAIT_FRONTAL frame 1 KHÔNG được gọi MobileFaceNet"
    assert out1["boxes"][0]["state"] == "WAIT_FRONTAL"

    # Frame 2 thẳng rất gần 0° (yaw=1, pitch=0.5), marker=102 -> chuyển sang LIVENESS_CHALLENGE
    lmk.pose_map["default"] = (1.0, 0.5, 0.0)
    out2 = pipe.process_frame(make_bgr_frame(marker_val=102), now_ts=1.2)
    assert recog.call_count == 0, "Chuyển sang LIVENESS_CHALLENGE vẫn KHÔNG được gọi MobileFaceNet"
    assert out2["boxes"][0]["state"] == "LIVENESS_CHALLENGE"

    # Lấy hướng thử thách đang được giao cho track
    challenge = out2["boxes"][0].get("current_challenge") or out2["boxes"][0].get("challenge")
    assert challenge in {"TURN_LEFT", "TURN_RIGHT", "LOOK_UP", "LOOK_DOWN"}

    # 2 frame đang xoay nhẹ (chưa vượt ngưỡng) dùng marker=200
    lmk.pose_map["default"] = (5.0, 0.0, 0.0)
    pipe.process_frame(make_bgr_frame(marker_val=200), now_ts=1.4)
    pipe.process_frame(make_bgr_frame(marker_val=200), now_ts=1.6)
    assert recog.call_count == 0, "Đang xoay dở KHÔNG được gọi MobileFaceNet"

    # Frame vượt ngưỡng lần 1 (chưa đủ 2 frame liên tiếp)
    lmk.pose_map["default"] = _pose_for_challenge(challenge)
    pipe.process_frame(make_bgr_frame(marker_val=200), now_ts=1.8)
    assert recog.call_count == 0, "Mới đạt 1 frame vượt ngưỡng chưa được Pass Liveness"

    # Frame vượt ngưỡng lần 2 liên tiếp -> PASS LIVENESS -> gọi MobileFaceNet ĐÚNG 2 LẦN cho 2 frame thẳng đệm
    out_pass = pipe.process_frame(make_bgr_frame(marker_val=200), now_ts=2.0)
    assert recog.call_count == 2, f"Phải gọi MobileFaceNet đúng 2 lần cho 2 frame đệm, thực tế: {recog.call_count}"
    assert recog.seen_markers == [101, 102], (
        f"Phải dùng đúng 2 frame thẳng đệm [101, 102], tuyệt đối không dùng frame đang quay 200: {recog.seen_markers}"
    )

    assert len(out_pass["recognitions"]) == 1
    rec = out_pass["recognitions"][0]
    assert len(matched_vectors) == 1
    assert np.allclose(matched_vectors[0], expected_avg, atol=1e-4), (
        "Vector truy vấn phải là trung bình L2-normalized của 2 frame thẳng đệm"
    )
    assert abs(float(np.linalg.norm(matched_vectors[0])) - 1.0) < 1e-4

    # Ảnh cắt 2.7x phải lấy từ frame gần 0° nhất trong 2 frame đệm (marker 102, không phải 101 hay 200)
    crop = rec["crop_27x_bgr"]
    assert crop is not None and crop.size > 0
    center_pixel = int(crop[crop.shape[0] // 2, crop.shape[1] // 2, 0])
    assert center_pixel == 102, f"Ảnh 2.7x phải cắt từ frame thẳng gần 0° nhất (102), nhận: {center_pixel}"


# ===========================================================================
# P-02: Lọc kích thước, giới hạn 3 mặt & Ưu tiên giữ Track đang chạy dở
# ===========================================================================
def test_P02_size_filter_max_faces_and_track_priority():
    pipe, det, lmk, _, _, _, _ = _make_pipeline(
        settings_override={"min_face_px": 70, "max_faces_per_frame": 3, "liveness_num_actions": 1}
    )
    lmk.pose_map["default"] = (0.0, 0.0, 0.0)

    # 1 mặt nhỏ 50x50 (<70) + 4 mặt lớn kích thước tăng dần
    face_small = {"bbox": (10, 10, 60, 60), "score": 0.99}      # 50x50 -> bị loại
    face_a = {"bbox": (80, 100, 160, 180), "score": 0.98}       # 80x80 -> nhỏ nhất trong 4 mặt lớn
    face_b = {"bbox": (180, 100, 270, 190), "score": 0.98}      # 90x90
    face_c = {"bbox": (300, 100, 400, 200), "score": 0.98}      # 100x100
    face_d = {"bbox": (420, 100, 530, 210), "score": 0.98}      # 110x110

    det.next_faces = [face_small, face_a, face_b, face_c, face_d]
    out1 = pipe.process_frame(make_bgr_frame(), now_ts=1.0)
    assert len(out1["boxes"]) == 3, "Chỉ được track tối đa max_faces_per_frame = 3 mặt"

    # 3 mặt được chọn phải là 3 mặt lớn nhất (face_b, face_c, face_d), loại face_small và face_a
    tracked_bboxes = {tuple(b["bbox"]) for b in out1["boxes"]}
    assert tuple(face_small["bbox"]) not in tracked_bboxes
    assert tuple(face_a["bbox"]) not in tracked_bboxes
    assert tracked_bboxes == {tuple(face_b["bbox"]), tuple(face_c["bbox"]), tuple(face_d["bbox"])}

    # Frame 2 đưa cả 3 mặt lên LIVENESS_CHALLENGE
    out2 = pipe.process_frame(make_bgr_frame(), now_ts=1.2)
    active_ids = {b["track_id"] for b in out2["boxes"]}
    assert all(b["state"] == "LIVENESS_CHALLENGE" for b in out2["boxes"])

    # Frame 3: Một khuôn mặt thứ 4 CỰC LỚN (200x200) bước vào -> KHÔNG được đá văng 3 track đang chạy dở
    face_huge = {"bbox": (10, 240, 210, 440), "score": 0.99}
    det.next_faces = [face_b, face_c, face_d, face_huge]
    out3 = pipe.process_frame(make_bgr_frame(), now_ts=1.4)
    assert len(out3["boxes"]) == 3
    assert {b["track_id"] for b in out3["boxes"]} == active_ids, (
        "Phải ưu tiên giữ nguyên 3 track_id đang chạy dở, không đá văng khi có mặt mới lớn hơn"
    )


# ===========================================================================
# P-03: Độ bền Tracker (mất 4 frame giữ, mất 6 frame hủy) & Chống tráo người (IoU = 0)
# ===========================================================================
def test_P03_tracker_dropout_tolerance_and_anti_swap():
    pipe, det, lmk, _, _, _, _ = _make_pipeline(settings_override={"liveness_num_actions": 1})
    bbox_orig = (200, 140, 320, 260)
    det.next_faces = [{"bbox": bbox_orig, "score": 0.99}]
    lmk.pose_map["default"] = (0.0, 0.0, 0.0)

    # Đưa vào LIVENESS_CHALLENGE
    pipe.process_frame(make_bgr_frame(), now_ts=1.0)
    out2 = pipe.process_frame(make_bgr_frame(), now_ts=1.1)
    tid1 = out2["boxes"][0]["track_id"]
    assert out2["boxes"][0]["state"] == "LIVENESS_CHALLENGE"

    # (a) Mất mặt liên tiếp 4 frame (<= 5) rồi quay lại đúng vị trí -> giữ nguyên track_id & state
    det.next_faces = []
    for i in range(4):
        pipe.process_frame(make_bgr_frame(), now_ts=1.2 + i * 0.1)

    det.next_faces = [{"bbox": bbox_orig, "score": 0.99}]
    out_back = pipe.process_frame(make_bgr_frame(), now_ts=1.7)
    assert out_back["boxes"][0]["track_id"] == tid1
    assert out_back["boxes"][0]["state"] == "LIVENESS_CHALLENGE"

    # (b) Mất mặt liên tiếp 6 frame (> 5) -> xóa track cũ, cấp track_id mới ở WAIT_FRONTAL
    det.next_faces = []
    for i in range(6):
        pipe.process_frame(make_bgr_frame(), now_ts=2.0 + i * 0.1)

    det.next_faces = [{"bbox": bbox_orig, "score": 0.99}]
    out_new = pipe.process_frame(make_bgr_frame(), now_ts=3.0)
    tid2 = out_new["boxes"][0]["track_id"]
    assert tid2 != tid1
    assert out_new["boxes"][0]["state"] == "WAIT_FRONTAL"

    # (c) Chống tráo người: đang ở LIVENESS_CHALLENGE mà bbox nhảy sang góc khác (IoU = 0)
    pipe.process_frame(make_bgr_frame(), now_ts=3.1)  # lên LIVENESS_CHALLENGE
    det.next_faces = [{"bbox": (20, 20, 140, 140), "score": 0.99}]  # IoU = 0 với bbox_orig
    out_swap = pipe.process_frame(make_bgr_frame(), now_ts=3.2)
    assert out_swap["boxes"][0]["track_id"] != tid2
    assert out_swap["boxes"][0]["state"] == "WAIT_FRONTAL"


# ===========================================================================
# P-04: Active Liveness 0 vs 1 vs 2 hành động (đủ 4 hướng & timeout tính riêng)
# ===========================================================================
def test_P04_active_liveness_zero_one_two_actions_and_four_directions():
    bbox = (200, 140, 320, 260)

    # (a) liveness_num_actions = 0 -> qua 2 frame thẳng nhảy thẳng RECOGNITION/DONE
    pipe0, det0, lmk0, recog0, _, _, _ = _make_pipeline(
        settings_override={"liveness_num_actions": 0},
        match_result={"employee_id": "emp-1", "employee_name": "Binh", "score": 0.8},
    )
    det0.next_faces = [{"bbox": bbox, "score": 0.99}]
    lmk0.pose_map["default"] = (0.0, 0.0, 0.0)
    pipe0.process_frame(make_bgr_frame(), now_ts=1.0)
    out0 = pipe0.process_frame(make_bgr_frame(), now_ts=1.2)
    assert len(out0["recognitions"]) == 1
    assert recog0.call_count == 2
    assert out0["boxes"][0]["state"] == "DONE"

    # (b) liveness_num_actions = 2 -> 2 hành động khác nhau, timeout 8s tính riêng từng hành động
    seen_directions: set[str] = set()
    for trial in range(25):
        pipe2, det2, lmk2, recog2, _, _, _ = _make_pipeline(
            settings_override={"liveness_num_actions": 2, "liveness_timeout_sec": 8},
            match_result={"employee_id": "emp-1", "employee_name": "Binh", "score": 0.8},
        )
        det2.next_faces = [{"bbox": bbox, "score": 0.99}]
        lmk2.pose_map["default"] = (0.0, 0.0, 0.0)
        pipe2.process_frame(make_bgr_frame(), now_ts=10.0)
        out_ch1 = pipe2.process_frame(make_bgr_frame(), now_ts=10.2)
        ch1 = out_ch1["boxes"][0].get("current_challenge") or out_ch1["boxes"][0].get("challenge")
        seen_directions.add(ch1)

        if trial == 0:
            # Kiểm tra timeout tính riêng: đợi tới t=16.0s (gần hết 8s của action 1) mới hoàn thành action 1
            lmk2.pose_map["default"] = _pose_for_challenge(ch1)
            pipe2.process_frame(make_bgr_frame(), now_ts=16.0)  # frame 1 vượt ngưỡng
            out_mid = pipe2.process_frame(make_bgr_frame(), now_ts=16.2)  # frame 2 -> qua action 2
            assert recog2.call_count == 0, "Xong hành động 1/2 vẫn CHƯA được nhận diện"
            assert out_mid["boxes"][0]["state"] == "LIVENESS_CHALLENGE"
            ch2 = out_mid["boxes"][0].get("current_challenge") or out_mid["boxes"][0].get("challenge")
            assert ch2 != ch1, "2 hành động liên tiếp không được trùng nhau"
            seen_directions.add(ch2)

            # Lúc t=22.0s (đã quá 10.2 + 8 = 18.2s nhưng mới 5.8s kể từ khi bắt đầu action 2) -> CHƯA timeout
            lmk2.pose_map["default"] = (0.0, 0.0, 0.0)
            out_still_alive = pipe2.process_frame(make_bgr_frame(), now_ts=22.0)
            assert len(out_still_alive["violations"]) == 0
            assert out_still_alive["boxes"][0]["state"] == "LIVENESS_CHALLENGE"

            # Hoàn thành action 2 (2 frame liên tiếp)
            lmk2.pose_map["default"] = _pose_for_challenge(ch2)
            pipe2.process_frame(make_bgr_frame(), now_ts=22.2)
            out_done = pipe2.process_frame(make_bgr_frame(), now_ts=22.4)
            assert len(out_done["recognitions"]) == 1
            assert recog2.call_count == 2
        else:
            # Kiểm tra nhanh sự đa dạng cả 4 hướng
            lmk2.pose_map["default"] = _pose_for_challenge(ch1)
            pipe2.process_frame(make_bgr_frame(), now_ts=11.0)
            out_m = pipe2.process_frame(make_bgr_frame(), now_ts=11.2)
            ch2 = out_m["boxes"][0].get("current_challenge") or out_m["boxes"][0].get("challenge")
            assert ch2 != ch1
            seen_directions.add(ch2)

    assert seen_directions == {"TURN_LEFT", "TURN_RIGHT", "LOOK_UP", "LOOK_DOWN"}, (
        f"Active Liveness phải sinh đủ cả 4 hướng, chỉ thấy: {seen_directions}"
    )


# ===========================================================================
# P-05: Timeout xoay đầu (tạo ACTIVE_LIVENESS_FAILED) vs Người đi ngang bỏ đi (0 vi phạm)
# ===========================================================================
def test_P05_liveness_timeout_vs_walk_away():
    bbox = (200, 140, 320, 260)

    # (a) Người đi ngang bỏ đi sau 3s (< timeout 8s) -> hủy im lặng, 0 vi phạm
    pipe_a, det_a, lmk_a, _, _, _, _ = _make_pipeline(
        settings_override={"liveness_num_actions": 1, "liveness_timeout_sec": 8}
    )
    det_a.next_faces = [{"bbox": bbox, "score": 0.99}]
    lmk_a.pose_map["default"] = (0.0, 0.0, 0.0)
    pipe_a.process_frame(make_bgr_frame(), now_ts=10.0)
    pipe_a.process_frame(make_bgr_frame(), now_ts=10.2)  # vào LIVENESS_CHALLENGE

    det_a.next_faces = []  # Rời khung hình lúc t=13.0s
    violations_a = []
    for i in range(10):
        res = pipe_a.process_frame(make_bgr_frame(), now_ts=13.0 + i * 1.0)
        violations_a.extend(res["violations"])
    assert len(violations_a) == 0, "Người bỏ đi trước khi hết timeout KHÔNG được tạo vi phạm"

    # (b) Người vẫn đứng trước cam quá 8s không xoay -> tạo ACTIVE_LIVENESS_FAILED kèm ảnh 2.7x
    pipe_b, det_b, lmk_b, _, _, _, _ = _make_pipeline(
        settings_override={"liveness_num_actions": 1, "liveness_timeout_sec": 8}
    )
    det_b.next_faces = [{"bbox": bbox, "score": 0.99}]
    lmk_b.pose_map["default"] = (0.0, 0.0, 0.0)
    pipe_b.process_frame(make_bgr_frame(marker_val=111), now_ts=10.0)
    pipe_b.process_frame(make_bgr_frame(marker_val=111), now_ts=10.2)

    out_timeout = pipe_b.process_frame(make_bgr_frame(marker_val=222), now_ts=18.5)
    assert len(out_timeout["violations"]) == 1
    vio = out_timeout["violations"][0]
    assert vio["type"] == "ACTIVE_LIVENESS_FAILED"
    assert vio["crop_27x_bgr"] is not None
    # Ảnh bằng chứng phải cắt từ frame thẳng đệm (111), không phải frame lúc timeout (222)
    c = vio["crop_27x_bgr"]
    assert int(c[c.shape[0] // 2, c.shape[1] // 2, 0]) == 111
    assert out_timeout["boxes"][0]["state"] == "DONE"


# ===========================================================================
# P-06: Trạng thái khóa DONE chống ép xoay lại liên tục
# ===========================================================================
def test_P06_done_state_locks_until_face_leaves():
    bbox = (200, 140, 320, 260)
    pipe, det, lmk, recog, _, _, _ = _make_pipeline(
        settings_override={"liveness_num_actions": 0},
        match_result={"employee_id": "emp-1", "employee_name": "Cuong", "score": 0.88},
    )
    det.next_faces = [{"bbox": bbox, "score": 0.99}]
    lmk.pose_map["default"] = (0.0, 0.0, 0.0)

    pipe.process_frame(make_bgr_frame(), now_ts=1.0)
    out_done = pipe.process_frame(make_bgr_frame(), now_ts=1.2)
    tid = out_done["boxes"][0]["track_id"]
    assert out_done["boxes"][0]["state"] == "DONE"
    assert recog.call_count == 2

    # Gửi tiếp 10 frame mặt vẫn đứng nguyên -> giữ nguyên DONE, không chạy lại nhận diện
    for i in range(10):
        out_stay = pipe.process_frame(make_bgr_frame(), now_ts=1.4 + i * 0.2)
        assert out_stay["boxes"][0]["track_id"] == tid
        assert out_stay["boxes"][0]["state"] == "DONE"
        assert len(out_stay["recognitions"]) == 0
    assert recog.call_count == 2

    # Rời khung hình (> 5 frame) rồi quay lại -> tạo track_id mới ở WAIT_FRONTAL
    det.next_faces = []
    for i in range(6):
        pipe.process_frame(make_bgr_frame(), now_ts=5.0 + i * 0.2)

    det.next_faces = [{"bbox": bbox, "score": 0.99}]
    out_return = pipe.process_frame(make_bgr_frame(), now_ts=7.0)
    assert out_return["boxes"][0]["track_id"] != tid
    assert out_return["boxes"][0]["state"] == "WAIT_FRONTAL"


# ===========================================================================
# P-07: Phát hiện người lạ (UNKNOWN_FACE) ngay lập tức & Cooldown Telegram 30s
# ===========================================================================
def test_P07_unknown_face_immediate_violation_and_telegram_cooldown():
    bbox = (200, 140, 320, 260)
    pipe, det, lmk, _, _, _, _ = _make_pipeline(
        settings_override={"liveness_num_actions": 0, "match_threshold": 0.55},
        match_result={"employee_id": "emp-1", "employee_name": "An", "score": 0.42},  # < 0.55 -> UNKNOWN
    )
    lmk.pose_map["default"] = (0.0, 0.0, 0.0)

    def _run_unknown_visit(start_ts: float):
        det.next_faces = [{"bbox": bbox, "score": 0.99}]
        pipe.process_frame(make_bgr_frame(), now_ts=start_ts)
        out = pipe.process_frame(make_bgr_frame(), now_ts=start_ts + 0.2)
        # Rời khung 6 frame để kết thúc track
        det.next_faces = []
        for i in range(6):
            pipe.process_frame(make_bgr_frame(), now_ts=start_ts + 0.5 + i * 0.1)
        return out

    # Lần 1 lúc t=10s -> tạo ngay UNKNOWN_FACE kèm ảnh 2.7x VÀ bắn Telegram
    out1 = _run_unknown_visit(10.0)
    assert len(out1["violations"]) == 1
    assert out1["violations"][0]["type"] == "UNKNOWN_FACE"
    assert out1["violations"][0]["crop_27x_bgr"] is not None
    assert out1["violations"][0]["should_notify_telegram"] is True

    # Lần 2 lúc t=20s (cách 10s < cooldown 30s cùng camera) -> vẫn tạo vi phạm DB nhưng KHÔNG bắn Telegram
    out2 = _run_unknown_visit(20.0)
    assert len(out2["violations"]) == 1
    assert out2["violations"][0]["type"] == "UNKNOWN_FACE"
    assert out2["violations"][0]["should_notify_telegram"] is False

    # Lần 3 lúc t=42s (cách lần bắn trước 32s > 30s) -> bắn Telegram trở lại
    out3 = _run_unknown_visit(42.0)
    assert len(out3["violations"]) == 1
    assert out3["violations"][0]["should_notify_telegram"] is True


# ===========================================================================
# P-08: Quy chuẩn UX Mũi tên (Deadzone & Ưu tiên Pitch)
# ===========================================================================
def test_P08_arrow_ux_deadzone_and_pitch_priority():
    angles = DEFAULT_SETTINGS["enroll_angles"]

    # Trong deadzone (|yaw| <= 8, |pitch| <= 8) -> khóa STRAIGHT
    assert compute_arrow_direction(0.0, 0.0, angles) == "STRAIGHT"
    assert compute_arrow_direction(7.5, -7.0, angles) == "STRAIGHT"
    assert compute_arrow_direction(-8.0, 8.0, angles) == "STRAIGHT"

    # Xoay ngang thuần (pitch trong deadzone)
    assert compute_arrow_direction(-15.0, 2.0, angles) == "LEFT"
    assert compute_arrow_direction(15.0, -3.0, angles) == "RIGHT"

    # Ưu tiên Pitch: cúi xuống vượt ngưỡng đồng thời quay trái/phải -> vẫn trả DOWN
    assert compute_arrow_direction(18.0, -14.0, angles) == "DOWN"
    assert compute_arrow_direction(-20.0, -15.0, angles) == "DOWN"

    # Ưu tiên Pitch: ngẩng lên vượt ngưỡng đồng thời quay trái/phải -> vẫn trả UP
    assert compute_arrow_direction(18.0, 14.0, angles) == "UP"
    assert compute_arrow_direction(-20.0, 15.0, angles) == "UP"


# ===========================================================================
# P-09: LIVE_PREVIEW 2 sub-mode tách biệt hoàn toàn (RECOG_TEST vs SPOOF_TEST)
# ===========================================================================
def test_P09_live_preview_two_isolated_submodes():
    bbox = (200, 140, 320, 260)

    # (a) Sub-mode RECOG_TEST: chạy Detector + RTMPose + MobileFaceNet + match, 0 DB/ảnh/vi phạm
    pipe1, det1, lmk1, recog1, spoof1, _, _ = _make_pipeline(
        match_result={"employee_id": "emp-1", "employee_name": "Dung", "score": 0.91}
    )
    det1.next_faces = [{"bbox": bbox, "score": 0.99}]
    lmk1.pose_map["default"] = (3.0, -2.0, 0.0)

    out_recog = pipe1.process_frame(
        make_bgr_frame(), mode="LIVE_PREVIEW", preview_submode="RECOG_TEST", now_ts=1.0
    )
    assert lmk1.call_count == 1
    assert recog1.call_count == 1
    assert spoof1.call_count == 0
    assert len(out_recog["recognitions"]) == 0
    assert len(out_recog["violations"]) == 0
    assert out_recog["boxes"][0]["employee_name"] == "Dung"
    assert abs(out_recog["boxes"][0]["match_score"] - 0.91) < 1e-4

    # (b) Sub-mode SPOOF_TEST: chỉ chạy Detector + crop 2.7x + MiniFASNetV2; RTMPose & MobileFaceNet = 0 lần
    pipe2, det2, lmk2, recog2, spoof2, _, _ = _make_pipeline(spoof_score=0.22)
    det2.next_faces = [{"bbox": bbox, "score": 0.99}]

    out_spoof = pipe2.process_frame(
        make_bgr_frame(), mode="LIVE_PREVIEW", preview_submode="SPOOF_TEST", now_ts=1.0
    )
    assert lmk2.call_count == 0, "SPOOF_TEST tuyệt đối KHÔNG được gọi RTMPose-S"
    assert recog2.call_count == 0, "SPOOF_TEST tuyệt đối KHÔNG được gọi MobileFaceNet"
    assert spoof2.call_count == 1
    assert len(out_spoof["recognitions"]) == 0
    assert len(out_spoof["violations"]) == 0
    assert abs(out_spoof["boxes"][0]["spoof_score"] - 0.22) < 1e-4
    assert out_spoof["boxes"][0]["spoof_label"] in {"SPOOF", "SPOOF_DETECTED"}