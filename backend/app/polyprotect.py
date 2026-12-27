"""
PolyProtect (Hahn & Marcel, IEEE TIFS 2022) — Bảo vệ mẫu sinh trắc học khuôn mặt
không thể đảo ngược, hủy bỏ/cấp lại được và không liên kết chéo (ISO/IEC 24745).

Tham số chuẩn bài báo cho MobileFaceNet 128-D:
  - m = 5 biến mỗi đa thức
  - overlap = 2 (bước trượt s = 3) -> k = 42 chiều vừa khít 128-D (5 + 41*3 = 128)
  - C_u: 5 số nguyên phân biệt, khác 0 trong [-50, 50]
  - E_u: hoán vị ngẫu nhiên của {1, 2, 3, 4, 5}
  - So khớp bằng Cosine Similarity trên mẫu đã chuẩn hóa L2
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import math
import secrets
from typing import Any

import numpy as np

DEFAULT_POLY_M = 5
DEFAULT_POLY_OVERLAP = 2
COEFF_MIN = -50
COEFF_MAX = 50


def compute_protected_dim(n: int = 128, m: int = DEFAULT_POLY_M, overlap: int = DEFAULT_POLY_OVERLAP) -> int:
    if m < 2:
        raise ValueError("param_m phải >= 2")
    if not (0 <= overlap < m):
        raise ValueError(f"param_overlap phải nằm trong [0, {m - 1}]")
    step = m - overlap
    if n <= m:
        return 1
    return math.ceil((n - m) / step) + 1


def generate_user_params(
    m: int = DEFAULT_POLY_M,
    coeff_min: int = COEFF_MIN,
    coeff_max: int = COEFF_MAX,
) -> tuple[list[int], list[int]]:
    """Sinh bộ khóa riêng (C_u, E_u) an toàn mật mã cho 1 nhân viên."""
    pool = [v for v in range(coeff_min, coeff_max + 1) if v != 0]
    if len(pool) < m:
        raise ValueError("Khoảng hệ số không đủ phần tử phân biệt")

    # Chọn m hệ số phân biệt khác 0 bằng secrets (CSPRNG)
    coeffs: list[int] = []
    avail = list(pool)
    for _ in range(m):
        idx = secrets.randbelow(len(avail))
        coeffs.append(avail.pop(idx))

    # Hoán vị ngẫu nhiên {1, 2, ..., m}
    exps = list(range(1, m + 1))
    for i in range(m - 1, 0, -1):
        j = secrets.randbelow(i + 1)
        exps[i], exps[j] = exps[j], exps[i]

    return coeffs, exps


def _build_windows(vec: np.ndarray, m: int, overlap: int) -> np.ndarray:
    """Cắt vector n chiều thành ma trận cửa sổ W có kích thước (k, m)."""
    arr = np.asarray(vec, dtype=np.float64).reshape(-1)
    n = arr.shape[0]
    step = m - overlap
    k = compute_protected_dim(n, m, overlap)
    needed = m + (k - 1) * step
    if needed > n:
        arr = np.pad(arr, (0, needed - n), mode="constant", constant_values=0.0)

    starts = np.arange(k) * step
    idx = starts[:, None] + np.arange(m)[None, :]
    return arr[idx]


def transform_embedding(
    vec: list[float] | np.ndarray,
    coeffs: list[int] | np.ndarray,
    exps: list[int] | np.ndarray,
    overlap: int = DEFAULT_POLY_OVERLAP,
) -> np.ndarray:
    """
    Ánh xạ đa thức nhiều biến V (128-D) -> P_hat (k-D, chuẩn hóa L2):
      p_j = sum_{r=0}^{m-1} c_r * (v_{j*s + r})^{e_r}
    """
    c = np.asarray(coeffs, dtype=np.float64).reshape(-1)
    e = np.asarray(exps, dtype=np.int64).reshape(-1)
    m = c.shape[0]
    if e.shape[0] != m:
        raise ValueError("Độ dài coeffs và exps phải bằng nhau")

    w = _build_windows(np.asarray(vec, dtype=np.float64), m=m, overlap=overlap)
    # Tính lũy thừa nguyên chính xác cho từng cột r
    powered = np.empty_like(w, dtype=np.float64)
    for r in range(m):
        powered[:, r] = np.power(w[:, r], int(e[r]))

    p = powered @ c
    norm = float(np.linalg.norm(p))
    if norm > 1e-12:
        p = p / norm
    return p.astype(np.float32)


def match_1_to_n(
    query_vec: list[float] | np.ndarray,
    candidates: list[dict[str, Any]],
    *, ranking: list[dict[str, Any]] | None = None,
) -> dict[str, Any] | None:
    """
    So khớp 1:N vectorized theo khóa riêng từng nhân viên.
    Mỗi phần tử trong `candidates` gồm:
      - employee_id, full_name, (tùy chọn employee_code, avatar_s3_key)
      - coeffs: list[int], exps: list[int]
      - param_m: int, param_overlap: int
      - template: list[float] | np.ndarray (mẫu đã bảo vệ chuẩn hóa L2)
    """
    if not candidates:
        return None

    q_arr = np.asarray(query_vec, dtype=np.float64).reshape(-1)
    best_candidate: dict[str, Any] | None = None
    best_score = -2.0
    per_employee: dict[Any, tuple[float, str]] = {}

    # Gom nhóm theo (param_m, param_overlap) để xử lý vectorized an toàn kể cả khi đổi cấu hình
    groups: dict[tuple[int, int], list[dict[str, Any]]] = {}
    for item in candidates:
        key = (int(item["param_m"]), int(item["param_overlap"]))
        groups.setdefault(key, []).append(item)

    for (m, overlap), items in groups.items():
        w = _build_windows(q_arr, m=m, overlap=overlap)  # (k, m)
        k = w.shape[0]

        # Tính trước lũy thừa W^1 .. W^m một lần duy nhất cho probe: shape (m, k, m)
        w_powers = np.empty((m, k, m), dtype=np.float64)
        w_powers[0] = w
        for p_idx in range(1, m):
            w_powers[p_idx] = w_powers[p_idx - 1] * w

        # Gom danh sách khóa duy nhất theo từng nhân viên
        emp_pos: dict[Any, int] = {}
        uniq_coeffs: list[list[int]] = []
        uniq_exps: list[list[int]] = []
        item_emp_idx = np.empty(len(items), dtype=np.int64)
        stored_templates = np.empty((len(items), k), dtype=np.float64)

        for idx, it in enumerate(items):
            eid = it["employee_id"]
            pos = emp_pos.get(eid)
            if pos is None:
                pos = len(uniq_coeffs)
                emp_pos[eid] = pos
                uniq_coeffs.append(it["coeffs"])
                uniq_exps.append(it["exps"])
            item_emp_idx[idx] = pos
            stored_templates[idx] = np.asarray(it["template"], dtype=np.float64).reshape(k)

        coeffs_mat = np.asarray(uniq_coeffs, dtype=np.float64)     # (U, m)
        exps_zero = np.asarray(uniq_exps, dtype=np.int64) - 1      # (U, m) giá trị 0..m-1

        # Áp đồng loạt toàn bộ khóa nhân viên lên probe -> (U, k)
        selected = w_powers[
            exps_zero[:, None, :],
            np.arange(k)[None, :, None],
            np.arange(m)[None, None, :],
        ]  # (U, k, m)
        probe_mat = np.einsum("ukr,ur->uk", selected, coeffs_mat)

        p_norms = np.linalg.norm(probe_mat, axis=1, keepdims=True)
        probe_mat = np.divide(probe_mat, p_norms, out=np.zeros_like(probe_mat), where=p_norms > 1e-12)

        t_norms = np.linalg.norm(stored_templates, axis=1, keepdims=True)
        stored_norm = np.divide(
            stored_templates, t_norms, out=np.zeros_like(stored_templates), where=t_norms > 1e-12
        )

        # Cosine Similarity cho toàn bộ mẫu đăng ký trong 1 phép einsum
        scores = np.einsum("tk,tk->t", probe_mat[item_emp_idx], stored_norm)
        if ranking is not None:
            # Reuse the scores from this pass. Seven poses still count as one person.
            for item, val in zip(items, scores):
                eid = item["employee_id"]
                if eid not in per_employee or val > per_employee[eid][0]:
                    per_employee[eid] = (float(val), item["full_name"])
        top_idx = int(np.argmax(scores))
        top_score = float(scores[top_idx])

        if top_score > best_score:
            best_score = top_score
            best_candidate = items[top_idx]

    if ranking is not None:
        for eid, (val, name) in sorted(per_employee.items(), key=lambda row: -row[1][0])[:3]:
            ranking.append({"employee_id": str(eid), "name": name, "score": round(val, 5)})

    if best_candidate is None:
        return None

    return {
        "employee_id": best_candidate["employee_id"],
        "full_name": best_candidate["full_name"],
        "employee_code": best_candidate.get("employee_code"),
        "avatar_s3_key": best_candidate.get("avatar_s3_key"),
        "score": float(best_score),
    }


# ---------------------------------------------------------------------------
# Bảo vệ khóa (C_u, E_u) khi lưu DB: Encrypt-then-MAC (SHA-256 CTR + HMAC-SHA256)
# ---------------------------------------------------------------------------
def _derive_subkeys(master_key: str) -> tuple[bytes, bytes]:
    raw = master_key.encode("utf-8")
    enc_key = hashlib.sha256(b"polyprotect-enc:" + raw).digest()
    mac_key = hashlib.sha256(b"polyprotect-mac:" + raw).digest()
    return enc_key, mac_key


def _keystream(enc_key: bytes, nonce: bytes, length: int) -> bytes:
    out = bytearray()
    counter = 0
    while len(out) < length:
        block = hashlib.sha256(enc_key + nonce + counter.to_bytes(4, "big")).digest()
        out.extend(block)
        counter += 1
    return bytes(out[:length])


def encrypt_int_list(values: list[int], master_key: str) -> str:
    enc_key, mac_key = _derive_subkeys(master_key)
    plaintext = json.dumps([int(v) for v in values]).encode("utf-8")
    nonce = secrets.token_bytes(16)
    stream = _keystream(enc_key, nonce, len(plaintext))
    ciphertext = bytes(a ^ b for a, b in zip(plaintext, stream))
    tag = hmac.new(mac_key, nonce + ciphertext, hashlib.sha256).digest()
    return base64.urlsafe_b64encode(nonce + tag + ciphertext).decode("ascii")


def decrypt_int_list(token: str, master_key: str) -> list[int]:
    enc_key, mac_key = _derive_subkeys(master_key)
    blob = base64.urlsafe_b64decode(token.encode("ascii"))
    if len(blob) < 48:
        raise ValueError("Dữ liệu khóa PolyProtect không hợp lệ")
    nonce, tag, ciphertext = blob[:16], blob[16:48], blob[48:]
    expected_tag = hmac.new(mac_key, nonce + ciphertext, hashlib.sha256).digest()
    if not hmac.compare_digest(tag, expected_tag):
        raise ValueError("Xác thực toàn vẹn khóa PolyProtect thất bại (sai POLYPROTECT_MASTER_KEY)")
    stream = _keystream(enc_key, nonce, len(ciphertext))
    plaintext = bytes(a ^ b for a, b in zip(ciphertext, stream))
    return [int(v) for v in json.loads(plaintext.decode("utf-8"))]