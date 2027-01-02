"""Trial enrollment is session-local. A probe never becomes an enrolled sample."""

import asyncio
from dataclasses import dataclass, field

import numpy as np
from fastapi import HTTPException

from app.config import get_config
from app.db import search_duplicate_embedding
from app.polyprotect import generate_user_params, transform_embedding


@dataclass
class Trial:
    state: str = "idle"
    nearest: dict | None = None
    probes: list = field(default_factory=list)
    results: list = field(default_factory=list)
    params: tuple | None = None
    after: float = 0
    hint: str = ""

    def public(self):
        return dict(
            state=self.state, nearest=self.nearest, results=self.results, hint=self.hint
        )

    def start(self, now):
        if self.state not in ("warning", "failed", "clear", "passed"):
            raise HTTPException(409, "Kiểm tra lại bộ ảnh trước khi thử.")
        self.state = "testing"
        self.probes.clear()
        self.results.clear()
        self.hint = "Nhìn thẳng vào camera"
        self.after = now + 0.3
        cfg = get_config()
        if cfg.polyprotect_enabled and self.params is None:
            self.params = generate_user_params(m=cfg.polyprotect_m)


def normalized(v):
    v = np.asarray(v, dtype=np.float32).reshape(128)
    n = float(np.linalg.norm(v))
    if not np.isfinite(n) or n < 1e-10:
        raise ValueError("Invalid embedding")
    return v / n


def live_probe(ai, frame, min_px):
    faces = ai.detect(frame)
    if len(faces) != 1:
        return None
    x, y, x2, y2 = box = tuple(round(float(t)) for t in faces[0]["bbox"])
    if min(x2 - x, y2 - y) < min_px:
        return None
    lm = ai.infer_landmarks(frame, box)
    if not (abs(lm["yaw"]) < 10 and abs(lm["pitch"]) < 10):
        return None
    return normalized(ai.embed(frame, lm["kps5"]))


async def compare(pool, session, probe, settings):
    def project(v):
        if session.trial.params is None:
            return normalized(v)
        return transform_embedding(
            v, *session.trial.params, overlap=get_config().polyprotect_overlap
        )

    query = project(probe)
    own = max(float(np.dot(query, project(s.embedding_128))) for s in session.captured)
    competitor = await search_duplicate_embedding(
        pool, probe, exclude_employee_id=session.employee_id
    )
    other = float(competitor["score"]) if competitor else None
    ok = own >= settings["match_threshold"] and (
        other is None
        or (own > other and round(own - other, 5) >= settings["identity_margin"])
    )
    return dict(
        own=round(own, 4), other=round(other, 4) if other is not None else None, ok=ok
    )


async def observe(manager, session, frame):
    trial = session.trial
    now = manager._clock()
    if trial.state != "testing" or now < trial.after or session.saving:
        return
    trial.after = now + 0.32
    settings = manager._settings_getter()
    try:
        vector = await asyncio.to_thread(
            live_probe, manager._ai_models_getter(), frame, settings["min_face_px"]
        )
        if vector is None:
            trial.hint = "Cần một người nhìn thẳng, đủ gần camera"
            if len(trial.probes) % 2:
                trial.probes.pop()
            return
        trial.probes.append(vector)
        trial.hint = "Giữ mặt ở giữa khung hình"
        if len(trial.probes) % 2:
            return
        query = normalized(trial.probes[-2] + trial.probes[-1])
        trial.results.append(await compare(manager._db_pool, session, query, settings))
        if len(trial.results) == 3:
            trial.state = "passed" if all(r["ok"] for r in trial.results) else "failed"
            trial.hint = ""
    except Exception:
        trial.state = "failed"
        trial.hint = "Không thể kiểm tra. Vui lòng thử lại."


async def assess(pool, employee, samples, settings, session=None, *, commit=False):
    trial = session.trial if session else Trial()
    if trial.state == "testing":
        raise HTTPException(409, "Đang kiểm tra nhận diện.")
    limit = settings["duplicate_threshold"]
    nearest = None
    for sample in samples:
        hit = await search_duplicate_embedding(
            pool, sample.embedding_128, exclude_employee_id=employee
        )
        if hit and (nearest is None or hit["score"] > nearest["score"]):
            nearest = hit
    if nearest:
        trial.nearest = dict(
            name=nearest["full_name"],
            code=nearest["employee_code"],
            score=round(float(nearest["score"]), 4),
        )
        if nearest["score"] >= limit:
            trial.state = "blocked"
            return nearest
    else:
        trial.nearest = None
    warning = nearest and nearest["score"] >= max(0.0, round(limit - 0.10, 5))
    if trial.state == "passed" and commit:
        # Re-run against the current gallery under the same lock as the final write.
        if len(trial.probes) != 6:
            trial.state = "failed"
        else:
            trial.results = [
                await compare(pool, session, normalized(a + b), settings)
                for a, b in zip(trial.probes[::2], trial.probes[1::2])
            ]
            if not all(r["ok"] for r in trial.results):
                trial.state = "failed"
    if trial.state not in ("passed", "failed"):
        trial.state = "warning" if warning else "clear"
    if commit and session is not None and trial.state != "passed" and (warning or trial.state == "failed"):
        raise HTTPException(
            409, "Cần kiểm tra nhận diện trực tiếp bằng camera trước khi lưu."
        )
    return None
