# Đổi mô hình chống giả mạo

Trong **Cài đặt → Chống giả mạo → Mô hình hậu kiểm**, chọn một mô hình, kiểm tra hai ngưỡng rồi nhấn **Lưu thay đổi**. Chỉ tài khoản quản trị được phép đổi cấu hình.

| Tên trên web | File trong `backend/weights/` | Khóa trong CSDL |
| --- | --- | --- |
| MiniFASNetV2 | `MiniFASNetV2.onnx` | `minifasnetv2` |
| MobileNetV3 + CDC | `ptit_mnv3l_cdc_128.onnx` | `mobilenetv3_cdc` |

## Chuẩn bị một lần

- Triển khai đồng bộ giao diện, API và worker. Hai container API và worker dùng chung thư mục trọng số trên máy chủ.
- Giữ file MiniFASNetV2 và thêm file CDC khi sẵn sàng. Chép xong file mới dưới tên tạm rồi đổi tên để tránh đọc file đang ghi. Không ghi đè `best.onnx` của YOLO. Trọng số nằm ngoài Git.
- Không cần sửa `.env`, chạy SQL hay nạp lại firmware. Hệ thống cũ tiếp tục dùng MiniFASNetV2 và giữ hai ngưỡng đang có. Chỉ cần chọn lại MiniFASNetV2 và lưu nếu muốn quay về.

## Cách áp dụng

API kiểm tra file, nạp ONNX và thử suy luận trước khi lưu thay đổi mô hình. Nếu lỗi, trang Cài đặt báo tên file cần kiểm tra và giữ cấu hình cũ. Lựa chọn và ngưỡng được ghi cùng giao dịch vào bảng `system_settings`. API dùng một tiến trình như cấu hình Docker Compose của dự án.

- Kiosk dùng lựa chọn mới từ khung hình thử chống giả tiếp theo. Cùng một khung hình dùng cùng một mô hình.
- Worker đọc cấu hình khi bắt đầu mỗi lô, cả khi lấy từ PostgreSQL và SQS. Lô đã bắt đầu dùng trọn cấu hình cũ. Lượt còn chờ được chấm theo cấu hình lúc worker bắt đầu lô. Không chấm lại bản ghi đã hoàn tất.
- Nếu file bị xóa hoặc hỏng sau khi lưu, hãy khôi phục file hoặc chọn mô hình còn hoạt động. Worker sẽ thử lại, không tự âm thầm chuyển mô hình. Trường `spoof_model` ở `/api/v1/health` là lựa chọn của API, không xác nhận worker đã chạy lô mới.

Mỗi mô hình lưu riêng hai ngưỡng. CDC khởi đầu với 0,45 và 0,75 như mặc định của hệ thống. Điểm dưới ngưỡng thấp là giả mạo, từ ngưỡng cao trở lên là người thật, khoảng giữa cần xem lại. Đây là giá trị khởi đầu. Hãy kiểm tra bằng người thật, ảnh in và màn hình trên ESP32-CAM trước khi dùng để chấm công. Ngưỡng nhị phân của notebook không tự thay thế hai ngưỡng này.

## Kiểm tra ngoại tuyến tùy chọn

Từ Output của cùng một lần chạy notebook GPU, đặt `ptit_mnv3l_cdc_128.onnx` và `evaluation.json` vào thư mục `Downloads\PTIT_FAS`. Dùng môi trường có `backend/requirements.txt`. Từ thư mục gốc dự án, chạy trong PowerShell.

```powershell
cd backend
python -m app.check_spoof "$HOME\Downloads\PTIT_FAS"
```

Lệnh kiểm tra thứ tự nhãn, SHA-256 và giao diện ONNX rồi thử ảnh BGR trước và sau khi nén JPEG. Không cần AWS, cơ sở dữ liệu hoặc camera. Kết quả này chỉ xác nhận khả năng tích hợp.

Ảnh cắt 2,7× được đổi kích thước thành 128×128. Input `bgr` là float32 [N, 3, 128, 128] với giá trị 0–255. Graph đã đổi BGR sang RGB và chuẩn hóa ImageNet. Output `logits` là float32 [N, 2] theo thứ tự SPOOF, REAL. Backend lấy cột 1 sau softmax.
