# Thử YOLO11n phát hiện khuôn mặt

API mặc định dùng YuNet. Chỉ bật YOLO sau khi tải đúng `best.onnx` từ
`face_run/weights/` trên Kaggle, đặt vào `backend/weights/best.onnx`.
Git bỏ qua file ONNX. Giữ `yunet.onnx` để có thể chuyển lại.

## Thử độc lập trước khi bật API

Chạy từ thư mục gốc repo bằng PowerShell hoặc Bash với Docker. Lệnh build cần
Internet để tải thư viện. Lệnh thử ảnh tắt mạng, chỉ nạp detector, không cần
`.env`, camera, database hay các trọng số còn lại.

```sh
docker build -t attendance-yolo-local ./backend
docker run --rm --network none -v "${PWD}/backend/weights:/app/weights:ro" -v "${PWD}/local_storage:/app/local_storage" attendance-yolo-local python -m app.preview_yolo
```

Mặc định dùng `backend/weights/test_face.jpg`. Mở `local_storage/yolo_preview.jpg`
để kiểm tra vị trí khung và điểm. Ảnh kết quả bị ghi đè sau mỗi lần thử.
Để thử ảnh JPEG từ ESP32-CAM, đặt ảnh trong `local_storage` rồi thêm đường dẫn
như `/app/local_storage/room.jpg` vào cuối lệnh run. Thử phòng trống, đồ vật,
mặt gần mép ảnh, một và ba người. Đối chiếu với cùng ảnh trên Kaggle.

## Bật trong hệ thống local

Dùng cấu hình local và các model còn lại của dự án. Chỉnh `.env` ở gốc repo:

```dotenv
FACE_DETECTOR=yolo
YOLO_CONF=0.50
YOLO_IOU=0.45
```

Hai ngưỡng là giá trị khởi điểm để thử. CONF lọc điểm phát hiện mặt, IOU
khử khung trùng bằng NMS. Hiệu chỉnh trên cả ảnh trống lẫn ảnh có người.
Giữ nguyên ngưỡng so khớp danh tính của MobileFaceNet khi thử detector.

```sh
docker compose up -d --build --force-recreate api
docker compose logs --tail=100 api
```

Kiểm tra log có `detector=YOLOFaceDetector`. Khi chọn YOLO mà thiếu model,
sai cấu hình hoặc sai dạng tensor, API dừng khởi động để tránh nhầm với YuNet.
Kiểm tra LIVE_PREVIEW, ENROLL (hai mặt phải tạm dừng), ATTENDANCE và ảnh crop
hậu kiểm. Detector trả mọi mặt qua ngưỡng và NMS. Pipeline giữ quy tắc lọc
kích thước và giới hạn track như trước. Để quay lại, đổi `FACE_DETECTOR=yunet`
và tạo lại container API.

## Định dạng export

YOLO11n detect một lớp face, FP32, batch 1, `imgsz=640`, `dynamic=False`,
`nms=False`. Input RGB NCHW [1,3,640,640] trong [0,1]. Output [1,5,8400]
gồm cx, cy, w, h theo pixel và điểm face. Adapter dùng letterbox, loại
padding, quy đổi về tọa độ gốc và chạy NMS. Không dùng model COCO 80 lớp
hay model có NMS tích hợp. Phải kiểm tra đúng trọng số face dù shape khớp.

Kiểm thử từ thư mục backend sau khi cài `requirements.txt`:

```sh
python -m pytest -q tests/test_yolo_detector.py tests/test_02_pipeline.py
```
