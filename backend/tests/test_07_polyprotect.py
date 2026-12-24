"""Unit test kiểm chứng PolyProtect (Hahn & Marcel, IEEE TIFS 2022) & tính chất ISO/IEC 24745."""

from __future__ import annotations

import uuid

import numpy as np
import pytest

from app.config import get_config
from app.polyprotect import (
    compute_protected_dim,
    decrypt_int_list,
    encrypt_int_list,
    generate_user_params,
    match_1_to_n,
    transform_embedding,
)


def _rand_unit_vec(rng: np.random.Generator, dim: int = 128) -> np.ndarray:
    v = rng.normal(0.0, 1.0, size=dim).astype(np.float32)
    return v / np.linalg.norm(v)


def test_dimension_and_params():
    # MobileFaceNet 128-D với m=5, overlap=2 -> 42 chiều vừa khít không padding
    assert compute_protected_dim(128, m=5, overlap=2) == 42

    coeffs, exps = generate_user_params(m=5)
    assert len(coeffs) == 5 and len(set(coeffs)) == 5
    assert all(-50 <= c <= 50 and c != 0 for c in coeffs)
    assert sorted(exps) == [1, 2, 3, 4, 5]


def test_key_encrypt_decrypt_and_tamper_detection():
    master = "unit-test-master-key-2026"
    coeffs, exps = [-12, 7, 33, -4, 19], [3, 1, 5, 2, 4]

    c_enc = encrypt_int_list(coeffs, master)
    e_enc = encrypt_int_list(exps, master)

    assert decrypt_int_list(c_enc, master) == coeffs
    assert decrypt_int_list(e_enc, master) == exps

    with pytest.raises(ValueError):
        decrypt_int_list(c_enc, "wrong-master-key")


def test_accuracy_and_1_to_n_vectorized_matching():
    rng = np.random.default_rng(2026)
    candidates = []
    users = []

    for idx in range(25):
        eid = uuid.uuid4()
        base_vec = _rand_unit_vec(rng)
        coeffs, exps = generate_user_params(m=5)
        tpl = transform_embedding(base_vec, coeffs, exps, overlap=2)
        assert tpl.shape == (42,)
        assert np.isclose(np.linalg.norm(tpl), 1.0, atol=1e-5)

        users.append((eid, f"User {idx}", base_vec))
        candidates.append(
            {
                "employee_id": eid,
                "full_name": f"User {idx}",
                "param_m": 5,
                "param_overlap": 2,
                "coeffs": coeffs,
                "exps": exps,
                "template": tpl,
            }
        )

    # Probe nhiễu nhẹ cùng người -> khớp đúng người với điểm cao
    target_id, target_name, target_vec = users[7]
    probe = target_vec + rng.normal(0.0, 0.03, size=128).astype(np.float32)
    probe = probe / np.linalg.norm(probe)

    hit = match_1_to_n(probe, candidates)
    assert hit is not None
    assert hit["employee_id"] == target_id
    assert hit["full_name"] == target_name
    assert hit["score"] > 0.85


def test_unlinkability_and_revocability():
    """Cùng 1 khuôn mặt nhưng 2 bộ khóa (C, E) khác nhau phải tạo ra 2 mẫu không liên kết được."""
    rng = np.random.default_rng(2026)
    scores = []
    for _ in range(100):
        face_vec = _rand_unit_vec(rng)
        c1, e1 = generate_user_params(m=5)
        c2, e2 = generate_user_params(m=5)
        tpl_old = transform_embedding(face_vec, c1, e1, overlap=2)
        tpl_new = transform_embedding(face_vec, c2, e2, overlap=2)
        scores.append(float(np.dot(tpl_old, tpl_new)))

    # Trung bình độ tương đồng giữa mẫu cũ & mẫu cấp lại mới gần 0 (rơi về vùng khác người)
    assert abs(float(np.mean(scores))) < 0.15


def test_config_env_toggle(monkeypatch):
    monkeypatch.setenv("POLYPROTECT_ENABLED", "true")
    monkeypatch.setenv("POLYPROTECT_M", "5")
    monkeypatch.setenv("POLYPROTECT_OVERLAP", "2")
    cfg = get_config()
    assert cfg.polyprotect_enabled is True
    assert cfg.polyprotect_m == 5
    assert cfg.polyprotect_overlap == 2