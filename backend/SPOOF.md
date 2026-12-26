# Thử MobileNetV3-Large + CDC trên nhánh PR

API dùng model cho chế độ `SPOOF_TEST`. Worker `worker_spoof` chấm lại ảnh JPEG đã lưu khi chấm công. Cả hai đọc `SPOOF_MODEL` từ cùng file `.env`. Khi chưa cấu hình, hệ thống tiếp tục dùng MiniFASNetV2.

| SPOOF_MODEL | File đặt trong backend/weights |
| --- | --- |
| `minifasnetv2` | `MiniFASNetV2.onnx` |
| `mobilenetv3_cdc` | `ptit_mnv3l_cdc_128.onnx` |

Giữ lại cả hai file để chuyển về model cũ khi cần. Không ghi đè `best.onnx` của YOLO. Trọng số nằm ngoài Git.

## Kiểm tra trước khi đổi model

1. Dùng file ONNX do notebook của nhóm xuất. Nếu thử checkpoint giữa chừng, sao chép bản ONNX có cùng giao diện sang tên file CDC trong bảng.
2. Từ thư mục gốc dự án, chạy thử trong container riêng trên máy thử nghiệm có Docker Compose và file `.env`. Lệnh dưới không khởi động worker hoặc kết nối cơ sở dữ liệu.

```bash
docker compose -f docker-compose.prod.yml build api
docker compose -f docker-compose.prod.yml run --rm --no-deps -T -e SPOOF_MODEL=mobilenetv3_cdc api python - <<'PY'
from pathlib import Path
import numpy as np
from app.ai_models import create_spoof_model
from app.config import get_config

cfg = get_config()
model = create_spoof_model(Path(cfg.weights_dir), cfg.spoof_model)
score = model.infer(np.zeros((160, 160, 3), dtype=np.uint8))
print(cfg.spoof_model, "ONNX OK", score)
PY
```

Ảnh đen chỉ kiểm tra khả năng nạp và chạy ONNX. Khi chọn CDC, API và worker sẽ báo lỗi khởi động nếu thiếu file hoặc giao diện tensor không khớp.

## Thử với camera

Trên môi trường thử nghiệm, đặt `SPOOF_MODEL=mobilenetv3_cdc` trong `.env`. Chờ xử lý hết các lượt chấm công đang chờ trước khi chuyển model. Tạo lại **cả API và worker** để hai luồng dùng cùng cấu hình.

```bash
docker compose -f docker-compose.prod.yml up -d --build --force-recreate api worker_spoof
docker compose -f docker-compose.prod.yml logs --tail=50 api worker_spoof
```

- Kiểm tra log khởi động của từng dịch vụ có `spoof_model=mobilenetv3_cdc`. Trường `spoof_model` ở `/api/v1/health` chỉ phản ánh cấu hình API. Để thấy tên model trong Cài đặt, build lại giao diện bằng `npm ci` rồi `npm run build` trong `frontend`.
- Thử người thật, ảnh in và màn hình điện thoại ở nhiều mức sáng trong `SPOOF_TEST`. Sau đó kiểm tra một lượt chấm công thử đi từ `PENDING` đến kết quả hậu kiểm. Hai luồng có thể cho điểm khác nhau do chọn khung hình và nén JPEG.
- Ghi lại ngưỡng cũ trước khi điều chỉnh. Điểm từ ngưỡng thật trở lên là `REAL`, dưới ngưỡng giả là `SPOOF_DETECTED`, còn lại là `NEED_REVIEW`. Ngưỡng nhị phân tối ưu trên validation của notebook không tự thay thế hai ngưỡng này. Kiểm tra cả tỷ lệ nhận nhầm ảnh giả lẫn tỷ lệ từ chối người thật trên ảnh ESP32-CAM trước khi sử dụng.
- Để quay lại, đặt `SPOOF_MODEL=minifasnetv2`, khôi phục hai ngưỡng nếu đã đổi và tạo lại hai dịch vụ như trên.

## Giao diện ONNX của CDC

Ảnh cắt 2,7× được resize thành 128×128. Input `bgr` là float32 [N, 3, 128, 128], kênh BGR, giá trị 0–255. Graph đã đổi BGR sang RGB và chuẩn hóa ImageNet. Output `logits` là float32 [N, 2] theo thứ tự SPOOF, REAL. Backend lấy cột 1 sau softmax. Kiểm tra tên và kích thước tensor không thể xác nhận thứ tự nhãn của một bản export khác.
