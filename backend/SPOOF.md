# Thử MobileNetV3-Large + CDC trên nhánh PR

API dùng model cho chế độ `SPOOF_TEST`. Worker `worker_spoof` chấm lại ảnh JPEG đã lưu khi chấm công. Cả hai đọc `SPOOF_MODEL` từ cùng file `.env`. Khi chưa cấu hình, hệ thống tiếp tục dùng MiniFASNetV2.

| SPOOF_MODEL | File đặt trong backend/weights |
| --- | --- |
| `minifasnetv2` | `MiniFASNetV2.onnx` |
| `mobilenetv3_cdc` | `ptit_mnv3l_cdc_128.onnx` |

Giữ lại cả hai file để chuyển về model cũ khi cần. Không ghi đè `best.onnx` của YOLO. Trọng số nằm ngoài Git.

## Kiểm tra ngoại tuyến trên Windows

Từ Output của cùng một lần chạy notebook GPU, giải nén hoặc chép hai file `ptit_mnv3l_cdc_128.onnx` và `evaluation.json` vào thư mục `Downloads\PTIT_FAS`. Dùng nhánh PR trong môi trường Python đã cài `backend/requirements.txt`. Từ thư mục gốc dự án, chạy trong PowerShell.

```powershell
cd backend
python -m app.check_spoof "$HOME\Downloads\PTIT_FAS"
```

Lệnh kiểm tra thứ tự nhãn, mã SHA-256 của model và giao diện ONNX rồi chạy thử ảnh BGR trước và sau khi nén JPEG. Bước này không cần cấu hình AWS, cơ sở dữ liệu hay camera. Dòng `ONNX OK` xác nhận backend đọc và chạy được model. Hai điểm số trên ảnh ngẫu nhiên không dùng để kết luận độ chính xác. Nếu có cảnh báo bản tạm, hãy chờ notebook đánh giá xong trước khi chọn model cuối cùng.

## Thử với camera trên máy local

Sau khi kiểm tra ngoại tuyến, chép riêng file ONNX vào `backend/weights`. Đặt `SPOOF_MODEL=mobilenetv3_cdc` trong `.env` của môi trường local đã cấu hình sẵn. Khi chọn CDC, API và worker sẽ báo lỗi khởi động nếu thiếu file hoặc sai giao diện tensor. Chờ xử lý hết các lượt chấm công đang chờ rồi tạo lại cả hai dịch vụ từ thư mục gốc dự án.

```bash
docker compose up -d --build --force-recreate api worker_spoof
docker compose logs --tail=50 api worker_spoof
```

- Kiểm tra log khởi động của từng dịch vụ có `spoof_model=mobilenetv3_cdc`. Trường `spoof_model` ở `/api/v1/health` chỉ phản ánh cấu hình API. Để thấy tên model trong Cài đặt, build lại giao diện bằng `npm ci` rồi `npm run build` trong `frontend`.
- Thử người thật, ảnh in và màn hình điện thoại ở nhiều mức sáng trong `SPOOF_TEST`. Sau đó kiểm tra một lượt chấm công thử đi từ `PENDING` đến kết quả hậu kiểm. Hai luồng có thể cho điểm khác nhau do chọn khung hình và nén JPEG.
- Ghi lại ngưỡng cũ trước khi điều chỉnh. Điểm từ ngưỡng thật trở lên là `REAL`, dưới ngưỡng giả là `SPOOF_DETECTED`, còn lại là `NEED_REVIEW`. Ngưỡng nhị phân tối ưu trên validation của notebook không tự thay thế hai ngưỡng này. Kiểm tra cả tỷ lệ nhận nhầm ảnh giả lẫn tỷ lệ từ chối người thật trên ảnh ESP32-CAM trước khi sử dụng.
- Để quay lại, đặt `SPOOF_MODEL=minifasnetv2`, khôi phục hai ngưỡng nếu đã đổi và tạo lại hai dịch vụ như trên.

## Giao diện ONNX của CDC

Ảnh cắt 2,7× được resize thành 128×128. Input `bgr` là float32 [N, 3, 128, 128], kênh BGR, giá trị 0–255. Graph đã đổi BGR sang RGB và chuẩn hóa ImageNet. Output `logits` là float32 [N, 2] theo thứ tự SPOOF, REAL. Backend lấy cột 1 sau softmax. Kiểm tra tên và kích thước tensor không thể xác nhận thứ tự nhãn của một bản export khác.
