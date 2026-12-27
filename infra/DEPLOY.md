# Cập nhật ứng dụng trên EC2

Dùng cho máy đã cài hệ thống trong `/home/ubuntu/app`, có Docker Compose, Caddy, API, hai worker và cấu hình production. Chạy bằng tài khoản `ubuntu` khi EC2 và RDS đã sẵn sàng. Không chạy cả script bằng `sudo`.

## Lần đầu lấy script về máy chủ

Đưa thay đổi lên nhánh `main` của GitHub. Trong cửa sổ SSH của EC2, chạy một lần

```bash
cd /home/ubuntu/app &&
git pull --ff-only origin main &&
bash infra/deploy.sh
```

## Mỗi lần nhóm cập nhật main

Chỉ cần chạy lệnh sau từ bất kỳ thư mục nào trên EC2

```bash
bash /home/ubuntu/app/infra/deploy.sh
```

Script lấy bản mới từ GitHub rồi so sánh với commit triển khai thành công gần nhất. Bản đầu cập nhật cả frontend lẫn backend. Những lần sau, thay đổi trong `frontend/` chỉ cần build lại web. Thay đổi trong `backend/` sẽ build API, worker chống giả và worker lập lịch. Trong lúc thay API, kết nối camera có thể ngắt tạm thời. Caddy vẫn chạy.

Khi thấy `DEPLOY OK <commit>`, đối chiếu commit với GitHub rồi làm mới trình duyệt. Script kiểm tra API, kết nối DB, trạng thái chạy của worker và các file mới qua thư mục Caddy. Vẫn cần kiểm tra camera và nghiệp vụ thực tế khi thay đổi luồng xử lý.

## Nếu có lỗi

- Nếu Git báo lệch nhánh hoặc có sửa đổi cục bộ, xem `git status` và `git log -3 --oneline` trước khi xử lý. Không xóa file cấu hình để ép cập nhật.
- Nếu build lỗi, sửa trên GitHub và chạy lại cùng lệnh. Khi thay ứng dụng gặp lỗi, script cố gắng khôi phục image và giao diện cũ. Git vẫn giữ mã vừa kéo. Mốc thành công trong `.git/attendance-release` chỉ đổi sau khi các kiểm tra đạt.
- Nếu khôi phục lỗi, kiểm tra `sudo docker ps -a`. Sau khi xử lý nguyên nhân, dùng `bash /home/ubuntu/app/infra/deploy.sh --full` để build lại cả hai phần. Cũng dùng tùy chọn này khi cần đồng bộ lại sau khi triển khai thủ công.

## Phạm vi

Script không tự chạy khi push lên GitHub. Chỉ triển khai ứng dụng. Thay đổi schema RDS, biến môi trường, file ONNX, chứng chỉ, cấu hình Caddy, hạ tầng AWS hoặc firmware cần xử lý riêng. Việc khôi phục ứng dụng không hoàn tác thay đổi dữ liệu. Chỉ đưa mã đã duyệt vào main vì máy chủ sẽ chạy mã từ nhánh này.
