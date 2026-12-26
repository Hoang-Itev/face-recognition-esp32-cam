"""Thử detector trên một ảnh, không khởi động API, DB hay MQTT."""

import argparse
import os
from pathlib import Path

import cv2

from app.ai_models import create_face_detector


def main() -> None:
    weights = Path(os.getenv("WEIGHTS_DIR", "/app/weights"))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("image", nargs="?", type=Path, default=weights / "test_face.jpg")
    parser.add_argument("--output", type=Path, default=Path("/app/local_storage/yolo_preview.jpg"))
    args = parser.parse_args()
    if args.image.resolve() == args.output.resolve():
        parser.error("Hãy chọn đường dẫn kết quả khác ảnh gốc.")
    image = cv2.imread(str(args.image))
    if image is None:
        parser.error(f"Không đọc được ảnh {args.image}")
    os.environ["FACE_DETECTOR"] = "yolo"  # Chỉ áp dụng cho tiến trình thử ảnh.
    detector = create_face_detector(weights)
    faces = detector.detect(image)
    print(f"{type(detector).__name__}: {len(faces)} khuôn mặt")
    for face in faces:
        x1, y1, x2, y2 = face["bbox"]
        score = face["score"]
        print(f"bbox={face['bbox']} score={score:.3f}")
        cv2.rectangle(image, (x1, y1), (x2 - 1, y2 - 1), (0, 255, 0), 2)
        cv2.putText(image, f"{score:.2f}", (x1, max(18, y1 - 5)),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 255, 0), 2)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    if not cv2.imwrite(str(args.output), image):
        raise OSError(f"Không ghi được {args.output}")
    print(args.output)


if __name__ == "__main__":
    main()
