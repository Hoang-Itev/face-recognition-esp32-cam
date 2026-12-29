"""
AI Pipeline, Multi-Face State Machine, UX Mũi Tên & LIVE_PREVIEW 2 Sub-mode.
Đồng bộ 100% contract của test_02_pipeline.py (P-01 -> P-09):
  - Quy ước góc đầu: yaw < 0 (TURN_LEFT), yaw > 0 (TURN_RIGHT), pitch > 0 (LOOK_UP), pitch < 0 (LOOK_DOWN).
  - Lazy Recognition: WAIT_FRONTAL đệm đúng 2 frame thẳng gần 0° -> LIVENESS_CHALLENGE
    -> chỉ gọi MobileFaceNet đúng 2 lần cho 2 frame đệm khi PASS tất cả hành động.
  - Ảnh bằng chứng 2.7x luôn cắt từ frame thẳng có hypot(yaw, pitch) nhỏ nhất trong bộ đệm.
  - LIVE_PREVIEW tách biệt hoàn toàn RECOG_TEST và SPOOF_TEST (không DB/ảnh/vi phạm).
"""

from __future__ import annotations

import math
import random
import time
from dataclasses import dataclass, field
from typing import Any, Callable

import numpy as np

from app.ai_models import BaseFaceDetector, SpoofModels, crop_face_with_scale
from app.config import get_default_settings

ALL_CHALLENGES: tuple[str, ...] = ("TURN_LEFT", "TURN_RIGHT", "LOOK_UP", "LOOK_DOWN")

CHALLENGE_ARROW_MAP: dict[str, str] = {
    "TURN_LEFT": "LEFT",
    "TURN_RIGHT": "RIGHT",
    "LOOK_UP": "UP",
    "LOOK_DOWN": "DOWN",
}

CHALLENGE_TEXT_MAP: dict[str, str] = {
    "TURN_LEFT": "Quay đầu sang TRÁI",
    "TURN_RIGHT": "Quay đầu sang PHẢI",
    "LOOK_UP": "Ngẩng đầu LÊN",
    "LOOK_DOWN": "Cúi đầu XUỐNG",
}

MAX_MISSED_FRAMES = 5
IOU_MATCH_THRESHOLD = 0.30
REQUIRED_FRONTAL_FRAMES = 2
REQUIRED_CHALLENGE_FRAMES = 2

_LMK106_KEYS: tuple[str, ...] = (
    "landmarks_106",
    "lmk_106",
    "landmark_106",
    "landmarks106",
    "kps106",
    "landmark_2d_106",
    "landmarks",
    "points",
    "pts",
)


def _format_points(pts: Any, min_points: int = 1) -> list[list[float]] | None:
    if pts is None:
        return None
    try:
        arr = np.asarray(pts, dtype=np.float32)
        if arr.ndim != 2 or arr.shape[1] < 2 or arr.shape[0] < min_points:
            return None
        return np.round(arr[:, :2], 1).tolist()
    except Exception:
        return None


def _extract_landmarks_106(lmk: dict[str, Any]) -> list[list[float]] | None:
    for key in _LMK106_KEYS:
        if key in lmk and lmk[key] is not None:
            pts = _format_points(lmk[key], min_points=10)
            if pts is not None:
                return pts
    return None


def compute_arrow_direction(
    yaw_deg: float,
    pitch_deg: float,
    enroll_angles: dict[str, Any] | None = None,
) -> str:
    """
    Trả về 1 trong 5 giá trị: 'STRAIGHT', 'LEFT', 'RIGHT', 'UP', 'DOWN'.
    - Deadzone: |yaw| <= deadzone_yaw và |pitch| <= deadzone_pitch -> 'STRAIGHT'.
    - Ưu tiên Pitch: |pitch| vượt ngưỡng UP/DOWN -> trả ngay dù |yaw| đang lệch.
    """
    angles = enroll_angles or {}
    deadzone_yaw = float(angles.get("deadzone_yaw", 8.0))
    deadzone_pitch = float(angles.get("deadzone_pitch", 8.0))
    pitch_up_min = float(angles.get("pitch_up_min", deadzone_pitch))
    pitch_down_min = float(angles.get("pitch_down_min", deadzone_pitch))

    if abs(yaw_deg) <= deadzone_yaw and abs(pitch_deg) <= deadzone_pitch:
        return "STRAIGHT"

    if pitch_deg >= pitch_up_min:
        return "UP"
    if pitch_deg <= -pitch_down_min:
        return "DOWN"

    if yaw_deg < -deadzone_yaw:
        return "LEFT"
    if yaw_deg > deadzone_yaw:
        return "RIGHT"

    if pitch_deg > deadzone_pitch:
        return "UP"
    if pitch_deg < -deadzone_pitch:
        return "DOWN"
    return "STRAIGHT"


def _bbox_area(bbox: tuple[int, int, int, int]) -> int:
    return max(0, bbox[2] - bbox[0]) * max(0, bbox[3] - bbox[1])


def _bbox_min_side(bbox: tuple[int, int, int, int]) -> int:
    return min(max(0, bbox[2] - bbox[0]), max(0, bbox[3] - bbox[1]))


def _crop_face_clean(
    frame_bgr: np.ndarray,
    bbox: tuple[int, int, int, int],
    scale: float = 1.8,
) -> np.ndarray:
    """Cắt ảnh khuôn mặt gọn trong khung hình, không kéo sọc viền."""
    h, w = frame_bgr.shape[:2]
    x1, y1, x2, y2 = bbox
    bw = max(1, x2 - x1)
    bh = max(1, y2 - y1)
    cx = (x1 + x2) / 2.0
    cy = (y1 + y2) / 2.0
    nx1 = max(0, int(round(cx - (bw * scale) / 2.0)))
    ny1 = max(0, int(round(cy - (bh * scale) / 2.0)))
    nx2 = min(w, int(round(cx + (bw * scale) / 2.0)))
    ny2 = min(h, int(round(cy + (bh * scale) / 2.0)))
    if nx2 <= nx1 or ny2 <= ny1:
        return frame_bgr.copy()
    return frame_bgr[ny1:ny2, nx1:nx2].copy()

def _compute_iou(box_a: tuple[int, int, int, int], box_b: tuple[int, int, int, int]) -> float:
    ax1, ay1, ax2, ay2 = box_a
    bx1, by1, bx2, by2 = box_b
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax2, bx2), min(ay2, by2)
    iw, ih = max(0, ix2 - ix1), max(0, iy2 - iy1)
    inter = iw * ih
    if inter <= 0:
        return 0.0
    union = _bbox_area(box_a) + _bbox_area(box_b) - inter
    return float(inter) / float(union) if union > 0 else 0.0


def _pick_challenges(num_actions: int) -> list[str]:
    if num_actions <= 0:
        return []
    seq: list[str] = []
    for _ in range(num_actions):
        candidates = [c for c in ALL_CHALLENGES if not seq or c != seq[-1]]
        seq.append(random.choice(candidates))
    return seq


def _challenge_satisfied(
    challenge: str,
    yaw: float,
    pitch: float,
    yaw_thresh: float,
    pitch_up_thresh: float,
    pitch_down_thresh: float,
) -> bool:
    if challenge == "TURN_LEFT":
        return yaw <= -yaw_thresh
    if challenge == "TURN_RIGHT":
        return yaw >= yaw_thresh
    if challenge == "LOOK_UP":
        return pitch >= pitch_up_thresh
    if challenge == "LOOK_DOWN":
        return pitch <= -pitch_down_thresh
    return False


@dataclass
class _FrontalSample:
    frame_bgr: np.ndarray
    bbox: tuple[int, int, int, int]
    kps5: np.ndarray
    yaw: float
    pitch: float
    roll: float

    @property
    def angle_dist(self) -> float:
        return math.hypot(self.yaw, self.pitch)


@dataclass
class _FaceTrack:
    track_id: int
    bbox: tuple[int, int, int, int]
    state: str = "WAIT_FRONTAL"
    missed_frames: int = 0
    retry_at: float | None = None
    outcome: str | None = None
    frontal_buffer: list[_FrontalSample] = field(default_factory=list)
    challenge_queue: list[str] = field(default_factory=list)
    completed_challenges: list[str] = field(default_factory=list)
    challenge_index: int = 0
    challenge_started_at: float = 0.0
    challenge_pass_streak: int = 0
    employee_id: Any = None
    employee_name: str | None = None
    match_score: float | None = None
    instruction: str = "Nhìn thẳng vào camera"
    arrow_dir: str = "STRAIGHT"
    yaw: float = 0.0
    pitch: float = 0.0
    roll: float = 0.0
    kps5: list[list[float]] | None = None
    landmarks: list[list[float]] | None = None
    remaining_sec: float | None = None
    timeout_sec: float | None = None

    @property
    def current_challenge(self) -> str | None:
        if self.state == "LIVENESS_CHALLENGE" and self.challenge_index < len(self.challenge_queue):
            return self.challenge_queue[self.challenge_index]
        return None


class AttendancePipeline:
    def __init__(
        self,
        detector: BaseFaceDetector,
        landmark_model: Any,
        recog_model: Any,
        spoof_model: Any = None,
        match_fn: Callable[[np.ndarray], dict[str, Any] | None] | None = None,
        settings_getter: Callable[[], dict[str, Any]] | None = None,
        preview_match_fn: Callable[[np.ndarray], dict[str, Any] | None] | None = None,
    ):
        self.detector = detector
        self.landmark_model = landmark_model
        self.recog_model = recog_model
        self.spoof_model = spoof_model
        self.match_fn = match_fn
        self.preview_match_fn = preview_match_fn or match_fn
        self._preview_tracks: dict[str, dict[int, tuple[Any, float]]] = {}
        self._preview_next: dict[str, int] = {}
        self.settings_getter = settings_getter or get_default_settings

        self._next_track_id = 1
        self._tracks_by_device: dict[str, dict[int, _FaceTrack]] = {}
        self._last_unknown_alert_ts: dict[str, float] = {}
        self._last_timeout_alert_ts: dict[str, float] = {}

    def reset_device(self, device_id: str) -> None:
        """Xóa toàn bộ track đang theo dõi của 1 camera (gọi khi đổi chế độ)."""
        self._tracks_by_device.pop(device_id, None)
        self._preview_tracks.pop(device_id, None)
        self._preview_next.pop(device_id, None)

    def _get_settings(self) -> dict[str, Any]:
        defaults = get_default_settings()
        live = self.settings_getter() or {}
        merged = dict(defaults)
        merged.update(live)
        return merged

    def _new_track(self, bbox: tuple[int, int, int, int]) -> _FaceTrack:
        tid = self._next_track_id
        self._next_track_id += 1
        return _FaceTrack(track_id=tid, bbox=bbox)

    def _filter_faces(
        self,
        raw_faces: list[dict[str, Any]],
        min_face_px: int,
    ) -> list[tuple[int, int, int, int]]:
        valid: list[tuple[int, int, int, int]] = []
        for det in raw_faces:
            x1, y1, x2, y2 = (int(round(float(v))) for v in det["bbox"])
            bbox = (x1, y1, x2, y2)
            if _bbox_min_side(bbox) >= min_face_px:
                valid.append(bbox)
        return valid

    def _best_frontal_sample(self, track: _FaceTrack) -> _FrontalSample | None:
        if not track.frontal_buffer:
            return None
        return min(track.frontal_buffer, key=lambda s: s.angle_dist)

    def _box_payload(self, track: _FaceTrack) -> dict[str, Any]:
        return {
            "track_id": track.track_id,
            "bbox": track.bbox,
            "state": track.state,
            "outcome": track.outcome,
            "arrow_dir": track.arrow_dir,
            "instruction": track.instruction,
            "current_challenge": track.current_challenge,
            "employee_id": track.employee_id,
            "employee_name": track.employee_name,
            "match_score": track.match_score,
            "spoof_score": None,
            "spoof_label": None,
            "yaw": track.yaw,
            "pitch": track.pitch,
            "roll": track.roll,
            "kps5": track.kps5,
            "landmarks": track.landmarks,
            "remaining_sec": track.remaining_sec,
            "timeout_sec": track.timeout_sec,
        }

    def _should_notify_unknown(self, device_id: str, now_ts: float, tg_cfg: dict[str, Any]) -> bool:
        if not (tg_cfg.get("enabled", True) and tg_cfg.get("unknown", True)):
            return False
        cooldown = float(tg_cfg.get("unknown_alert_cooldown_sec", 30))
        last_ts = self._last_unknown_alert_ts.get(device_id)
        if last_ts is not None and (now_ts - last_ts) < cooldown:
            return False
        self._last_unknown_alert_ts[device_id] = now_ts
        return True

    def _run_recognition(
        self,
        track: _FaceTrack,
        device_id: str,
        now_ts: float,
        settings: dict[str, Any],
        recognitions: list[dict[str, Any]],
        violations: list[dict[str, Any]],
    ) -> None:
        """Chỉ gọi MobileFaceNet đúng 2 lần trên 2 frame thẳng đệm & cắt ảnh 2.7x từ frame gần 0° nhất."""
        samples = track.frontal_buffer[:REQUIRED_FRONTAL_FRAMES]
        best = self._best_frontal_sample(track)
        crop_27x = (
            crop_face_with_scale(best.frame_bgr, best.bbox, scale=2.7)
            if best is not None
            else None
        )

        embeddings: list[np.ndarray] = []
        for s in samples:
            vec = np.asarray(self.recog_model.embed(s.frame_bgr, s.kps5), dtype=np.float32).reshape(-1)
            norm = float(np.linalg.norm(vec))
            if norm > 1e-12:
                vec = vec / norm
            embeddings.append(vec)

        avg_vec = np.mean(np.stack(embeddings, axis=0), axis=0).astype(np.float32)
        avg_norm = float(np.linalg.norm(avg_vec))
        if avg_norm > 1e-12:
            avg_vec = avg_vec / avg_norm

        match_threshold = float(settings.get("match_threshold", 0.55))
        match = self.match_fn(avg_vec) if self.match_fn is not None else None
        score = float(match.get("score", 0.0)) if match is not None else 0.0

        if match is not None and score >= match_threshold:
            emp_id = match.get("employee_id")
            emp_name = match.get("employee_name") or match.get("full_name")
            track.employee_id = emp_id
            track.employee_name = emp_name
            track.match_score = score
            runner = next((r for r in (match.get("ranking") or [])
                           if str(r["employee_id"]) != str(emp_id)), None)
            gap = round(score - float(runner["score"]), 5) if runner else None
            track.instruction = f"Chào {emp_name}" if emp_name else "Đã ghi nhận"
            track.arrow_dir = "STRAIGHT"
            recognitions.append(
                {
                    "track_id": track.track_id,
                    "employee_id": emp_id,
                    "employee_name": emp_name,
                    "match_score": score,
                    "gap": gap,
                    "embedding_128": avg_vec,
                    "crop_27x_bgr": crop_27x,
                    "active_challenges": list(track.completed_challenges),
                }
            )
        else:
            tg_cfg = settings.get("telegram_alerts") or {}
            track.employee_id = None
            track.employee_name = None
            track.match_score = score if match is not None else None
            track.instruction = "Chưa nhận ra khuôn mặt. Vui lòng thử lại"
            track.outcome = "UNKNOWN_FACE"
            track.retry_at = now_ts + 3.0
            track.arrow_dir = "STRAIGHT"
            violations.append(
                {
                    "type": "UNKNOWN_FACE",
                    "device_id": device_id,
                    "crop_27x_bgr": _crop_face_clean(best.frame_bgr, best.bbox) if best is not None else crop_27x,
                    "should_notify_telegram": self._should_notify_unknown(device_id, now_ts, tg_cfg),
                    "details": {
                        "best_score": round(score, 4),
                        "match_threshold": match_threshold,
                        "track_id": track.track_id,
                    },
                }
            )

        track.state = "DONE"
        track.kps5 = None
        track.landmarks = None
        track.frontal_buffer.clear()

    def _preview_ids(self, device_id: str, boxes: list, now: float) -> list[int]:
        # Keep short-lived preview tracks independent from attendance challenges.
        tracks = {k: v for k, v in self._preview_tracks.get(device_id, {}).items() if now-v[1] < 0.8}
        pairs = [(_compute_iou(prev, box), tid, i)
                 for tid, (prev, _) in tracks.items() for i, box in enumerate(boxes)]
        ids = [0] * len(boxes)
        for iou, tid, i in sorted(pairs, reverse=True):
            if iou >= IOU_MATCH_THRESHOLD and not ids[i] and tid not in ids:
                ids[i] = tid
        for i, box in enumerate(boxes):
            if not ids[i]:
                ids[i] = self._preview_next.get(device_id, 1)
                self._preview_next[device_id] = ids[i] + 1
            tracks[ids[i]] = (box, now)
        self._preview_tracks[device_id] = tracks
        return ids

    def _process_live_preview(
        self,
        frame_bgr: np.ndarray,
        preview_submode: str,
        settings: dict[str, Any],
        device_id: str, now: float,
        include_landmarks_in_spoof: bool = False,
    ) -> dict[str, Any]:
        min_face_px = int(settings.get("min_face_px", 70))
        max_faces = int(settings.get("max_faces_per_frame", 3))
        enroll_angles = settings.get("enroll_angles") or {}
        match_threshold = float(settings.get("match_threshold", 0.55))
        spoof_real_th = float(settings.get("spoof_real_threshold", 0.75))
        spoof_fake_th = float(settings.get("spoof_fake_threshold", 0.45))

        raw_faces = self.detector.detect(frame_bgr)
        valid_bboxes = self._filter_faces(raw_faces, min_face_px)
        valid_bboxes.sort(key=_bbox_area, reverse=True)
        selected = valid_bboxes[:max_faces]
        ids = self._preview_ids(device_id, selected, now)

        boxes: list[dict[str, Any]] = []
        if preview_submode == "SPOOF_TEST":
            # Model và hai ngưỡng cùng thuộc một ảnh chụp cấu hình cho toàn bộ frame.
            model = self.spoof_model
            if selected and isinstance(model, SpoofModels):
                model = model.get(settings["spoof_model"])
            # Mặc định cô lập tuyệt đối (pytest); chỉ chạy thêm landmark khi Kiosk WS bật
            for idx, bbox in zip(ids, selected):
                crop_27x = crop_face_with_scale(frame_bgr, bbox, scale=2.7)
                score = float(model.infer(crop_27x)) if model is not None else 0.0
                if score >= spoof_real_th:
                    label = "REAL"
                elif score < spoof_fake_th:
                    label = "SPOOF_DETECTED"
                else:
                    label = "NEED_REVIEW"

                box_item: dict[str, Any] = {
                    "track_id": idx,
                    "bbox": bbox,
                    "state": "SPOOF_TEST",
                    "arrow_dir": "STRAIGHT",
                    "instruction": f"{label} ({score:.2f})",
                    "current_challenge": None,
                    "employee_id": None,
                    "employee_name": None,
                    "match_score": None,
                    "spoof_score": score,
                    "spoof_label": label,
                    "spoof_real_threshold": spoof_real_th,
                    "spoof_fake_threshold": spoof_fake_th,
                }
                if include_landmarks_in_spoof and self.landmark_model is not None:
                    try:
                        lmk = self.landmark_model.infer(frame_bgr, bbox)
                        yaw = float(lmk["yaw"])
                        pitch = float(lmk["pitch"])
                        roll = float(lmk["roll"])
                        box_item.update(
                            {
                                "yaw": yaw,
                                "pitch": pitch,
                                "roll": roll,
                                "arrow_dir": compute_arrow_direction(yaw, pitch, enroll_angles),
                                "kps5": _format_points(lmk.get("kps5"), min_points=3),
                                "landmarks": _extract_landmarks_106(lmk),
                            }
                        )
                    except Exception:
                        pass
                boxes.append(box_item)
        else:
            # RECOG_TEST: chạy Detector + RTMPose + MobileFaceNet + match (không Spoof, không DB)
            for idx, bbox in zip(ids, selected):
                lmk = self.landmark_model.infer(frame_bgr, bbox)
                yaw = float(lmk["yaw"])
                pitch = float(lmk["pitch"])
                roll = float(lmk["roll"])
                vec = np.asarray(self.recog_model.embed(frame_bgr, lmk["kps5"]), dtype=np.float32).reshape(-1)
                norm = float(np.linalg.norm(vec))
                if norm > 1e-12:
                    vec = vec / norm

                match = self.preview_match_fn(vec) if self.preview_match_fn is not None else None
                score = float(match.get("score", 0.0)) if match is not None else None
                is_hit = match is not None and score is not None and score >= match_threshold
                emp_id = match.get("employee_id") if is_hit else None
                emp_name = (match.get("employee_name") or match.get("full_name")) if is_hit else None

                boxes.append(
                    {
                        "track_id": idx,
                        "bbox": bbox,
                        "state": "RECOG_TEST",
                        "arrow_dir": compute_arrow_direction(yaw, pitch, enroll_angles),
                        "instruction": f"{emp_name} ({score:.2f})" if is_hit else "Người lạ",
                        "current_challenge": None,
                        "employee_id": emp_id,
                        "employee_name": emp_name,
                        "match_score": score,
                        "ranking": match.get("ranking", []) if match else [],
                        "match_threshold": match_threshold,
                        "spoof_score": None,
                        "spoof_label": None,
                        "yaw": yaw,
                        "pitch": pitch,
                        "roll": roll,
                        "kps5": _format_points(lmk.get("kps5"), min_points=3),
                        "landmarks": _extract_landmarks_106(lmk),
                    }
                )

        return {"boxes": boxes, "recognitions": [], "violations": [], "face_count": len(raw_faces)}

    def process_frame(
        self,
        frame_bgr: np.ndarray,
        mode: str = "ATTENDANCE",
        preview_submode: str = "RECOG_TEST",
        device_id: str = "cam01",
        now_ts: float | None = None,
        include_landmarks_in_spoof: bool = False,
    ) -> dict[str, Any]:
        ts = float(now_ts) if now_ts is not None else time.monotonic()
        settings = self._get_settings()

        if mode == "LIVE_PREVIEW":
            return self._process_live_preview(
                frame_bgr,
                preview_submode,
                settings,
                device_id=device_id, now=ts,
                include_landmarks_in_spoof=include_landmarks_in_spoof,
            )

        min_face_px = int(settings.get("min_face_px", 70))
        max_faces = int(settings.get("max_faces_per_frame", 3))
        enroll_angles = settings.get("enroll_angles") or {}
        frontal_yaw = float(enroll_angles.get("frontal_yaw_deg", 15.0))
        frontal_pitch = float(enroll_angles.get("frontal_pitch_deg", 15.0))
        num_actions = int(settings.get("liveness_num_actions", 1))
        timeout_sec = float(settings.get("liveness_timeout_sec", 8.0))
        liveness_yaw = float(settings.get("liveness_yaw_deg", 20.0))
        liveness_pitch_up = float(settings.get("liveness_pitch_up_deg", 12.0))
        liveness_pitch_down = float(settings.get("liveness_pitch_down_deg", 12.0))
        tg_cfg = settings.get("telegram_alerts") or {}

        tracks = self._tracks_by_device.setdefault(device_id, {})
        raw_faces = self.detector.detect(frame_bgr)
        valid_bboxes = self._filter_faces(raw_faces, min_face_px)

        # Do not keep a failed challenge or an unknown identity on screen forever.
        for tid, track in list(tracks.items()):
            if track.retry_at is not None and ts >= track.retry_at:
                del tracks[tid]

        # 1. Ghép detection với track đang tồn tại theo IoU giảm dần
        pairs: list[tuple[float, int, int]] = []
        for tid, tr in tracks.items():
            for det_idx, det_bbox in enumerate(valid_bboxes):
                iou = _compute_iou(tr.bbox, det_bbox)
                if iou >= IOU_MATCH_THRESHOLD:
                    pairs.append((iou, tid, det_idx))
        pairs.sort(key=lambda item: item[0], reverse=True)

        matched_tids: set[int] = set()
        matched_det_idxs: set[int] = set()
        visible_tracks: list[_FaceTrack] = []

        for _iou, tid, det_idx in pairs:
            if tid in matched_tids or det_idx in matched_det_idxs:
                continue
            tr = tracks[tid]
            tr.bbox = valid_bboxes[det_idx]
            tr.missed_frames = 0
            matched_tids.add(tid)
            matched_det_idxs.add(det_idx)
            visible_tracks.append(tr)

        # 2. Track mất mặt: quá 5 frame xóa im lặng
        for tid in list(tracks.keys()):
            if tid in matched_tids:
                continue
            tracks[tid].missed_frames += 1
            if tracks[tid].missed_frames > MAX_MISSED_FRAMES:
                del tracks[tid]

        # 3. Cấp track mới cho khuôn mặt chưa ghép (tối đa max_faces)
        slots_left = max(0, max_faces - len(tracks))
        if slots_left > 0:
            unmatched_bboxes = [
                valid_bboxes[i] for i in range(len(valid_bboxes)) if i not in matched_det_idxs
            ]
            unmatched_bboxes.sort(key=_bbox_area, reverse=True)
            for bbox in unmatched_bboxes[:slots_left]:
                new_tr = self._new_track(bbox)
                tracks[new_tr.track_id] = new_tr
                visible_tracks.append(new_tr)

        # 4. Chạy state machine trên từng khuôn mặt hiển thị
        recognitions: list[dict[str, Any]] = []
        violations: list[dict[str, Any]] = []
        boxes: list[dict[str, Any]] = []

        for tr in visible_tracks:
            if tr.state == "DONE":
                boxes.append(self._box_payload(tr))
                continue

            lmk = self.landmark_model.infer(frame_bgr, tr.bbox)
            yaw = float(lmk["yaw"])
            pitch = float(lmk["pitch"])
            roll = float(lmk["roll"])
            tr.yaw, tr.pitch, tr.roll = yaw, pitch, roll
            tr.kps5 = _format_points(lmk.get("kps5"), min_points=3)
            tr.landmarks = _extract_landmarks_106(lmk)

            if tr.state == "WAIT_FRONTAL":
                tr.arrow_dir = compute_arrow_direction(yaw, pitch, enroll_angles)
                tr.instruction = "Nhìn thẳng vào camera"
                if abs(yaw) <= frontal_yaw and abs(pitch) <= frontal_pitch:
                    tr.frontal_buffer.append(
                        _FrontalSample(
                            frame_bgr=frame_bgr.copy(),
                            bbox=tr.bbox,
                            kps5=np.asarray(lmk["kps5"], dtype=np.float32).copy(),
                            yaw=yaw,
                            pitch=pitch,
                            roll=roll,
                        )
                    )
                if len(tr.frontal_buffer) >= REQUIRED_FRONTAL_FRAMES:
                    if num_actions <= 0:
                        self._run_recognition(tr, device_id, ts, settings, recognitions, violations)
                    else:
                        tr.state = "LIVENESS_CHALLENGE"
                        tr.challenge_queue = _pick_challenges(num_actions)
                        tr.completed_challenges = []
                        tr.challenge_index = 0
                        tr.challenge_started_at = ts
                        tr.challenge_pass_streak = 0
                        tr.timeout_sec = timeout_sec
                        tr.remaining_sec = round(timeout_sec, 1)
                        ch = tr.current_challenge
                        tr.arrow_dir = CHALLENGE_ARROW_MAP[ch]
                        tr.instruction = CHALLENGE_TEXT_MAP[ch]

            elif tr.state == "LIVENESS_CHALLENGE":
                ch = tr.current_challenge
                passed = ch is not None and _challenge_satisfied(
                    ch, yaw, pitch, liveness_yaw, liveness_pitch_up, liveness_pitch_down
                )
                completed_action = False
                if passed:
                    tr.challenge_pass_streak += 1
                    if tr.challenge_pass_streak >= REQUIRED_CHALLENGE_FRAMES:
                        tr.completed_challenges.append(ch)
                        tr.challenge_index += 1
                        tr.challenge_pass_streak = 0
                        completed_action = True
                else:
                    tr.challenge_pass_streak = 0

                if completed_action:
                    if tr.challenge_index >= len(tr.challenge_queue):
                        tr.remaining_sec = None
                        tr.timeout_sec = None
                        self._run_recognition(tr, device_id, ts, settings, recognitions, violations)
                    else:
                        tr.challenge_started_at = ts
                        tr.timeout_sec = timeout_sec
                        tr.remaining_sec = round(timeout_sec, 1)
                        next_ch = tr.current_challenge
                        tr.arrow_dir = CHALLENGE_ARROW_MAP[next_ch]
                        tr.instruction = CHALLENGE_TEXT_MAP[next_ch]
                elif (ts - tr.challenge_started_at) >= timeout_sec:
                    best = self._best_frontal_sample(tr)
                    crop_27x = (
                        _crop_face_clean(best.frame_bgr, best.bbox)
                        if best is not None
                        else _crop_face_clean(frame_bgr, tr.bbox)
                    )
                    send_alert = (tg_cfg.get("enabled", True) and tg_cfg.get("liveness_fail", True)
                                  and ts - self._last_timeout_alert_ts.get(device_id, -math.inf)
                                  >= float(tg_cfg.get("unknown_alert_cooldown_sec", 30)))
                    if send_alert:
                        self._last_timeout_alert_ts[device_id] = ts
                    violations.append(
                        {
                            "type": "ACTIVE_LIVENESS_FAILED",
                            "device_id": device_id,
                            "crop_27x_bgr": crop_27x,
                            "should_notify_telegram": bool(send_alert),
                            "details": {
                                "failed_challenge": ch,
                                "completed_challenges": list(tr.completed_challenges),
                                "timeout_sec": timeout_sec,
                                "track_id": tr.track_id,
                            },
                        }
                    )
                    tr.state = "DONE"
                    tr.remaining_sec = None
                    tr.timeout_sec = None
                    tr.kps5 = None
                    tr.landmarks = None
                    tr.instruction = "Hết thời gian. Vui lòng thử lại"
                    tr.outcome = "ACTIVE_LIVENESS_FAILED"
                    tr.retry_at = ts + 3.0
                    tr.arrow_dir = "STRAIGHT"
                    tr.frontal_buffer.clear()
                else:
                    rem = max(0.0, timeout_sec - (ts - tr.challenge_started_at))
                    tr.timeout_sec = timeout_sec
                    tr.remaining_sec = round(rem, 1)
                    tr.arrow_dir = CHALLENGE_ARROW_MAP[ch]
                    tr.instruction = CHALLENGE_TEXT_MAP[ch]

            boxes.append(self._box_payload(tr))

        return {
            "boxes": boxes,
            "face_count": len(raw_faces),
            "recognitions": recognitions,
            "violations": violations,
        }