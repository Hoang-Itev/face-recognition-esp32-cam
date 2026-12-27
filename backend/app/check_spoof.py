"""Kiểm tra cặp file xuất từ notebook GPU, không kết nối AWS hoặc DB."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

import cv2
import numpy as np

from app.ai_models import DEFAULT_CDC_FILE, create_spoof_model


def check_export(folder: Path) -> tuple[float, float]:
    report = json.loads((folder / "evaluation.json").read_text(encoding="utf-8"))
    model_path = folder / DEFAULT_CDC_FILE
    if report.get("classes") != {"0": "SPOOF", "1": "REAL"}:
        raise ValueError("Thứ tự nhãn trong evaluation.json không đúng.")
    if hashlib.sha256(model_path.read_bytes()).hexdigest() != report.get("onnx_sha256"):
        raise ValueError("SHA-256 không khớp. Hãy lấy ONNX và evaluation.json từ cùng lần xuất.")
    if report.get("complete") is not True:
        print("Bản tạm, chưa có kết quả test cuối cùng.")
    model = create_spoof_model(folder, "mobilenetv3_cdc")
    # Ảnh thử có ba kênh khác nhau. JPEG chất lượng 96 giống ảnh hậu kiểm.
    crop = np.random.default_rng(42).integers(0, 256, (160, 192, 3), dtype=np.uint8)
    ok, buf = cv2.imencode(".jpg", crop, [cv2.IMWRITE_JPEG_QUALITY, 96])
    if not ok:
        raise RuntimeError("Không mã hóa được JPEG thử nghiệm.")
    jpeg = cv2.imdecode(buf, cv2.IMREAD_COLOR)
    return model.infer(crop), model.infer(jpeg)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path, help="Thư mục PTIT_FAS chứa ONNX và evaluation.json")
    raw, jpeg = check_export(parser.parse_args().folder)
    print(f"ONNX OK | p_real BGR={raw:.6f} | JPEG={jpeg:.6f}")
    print("Chỉ kiểm tra tích hợp với ảnh mẫu. Cần đo riêng bằng ESP32-CAM.")
