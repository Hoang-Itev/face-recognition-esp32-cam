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

## Giữ cố định bản đang chạy để demo

Chạy bằng tài khoản `ubuntu` trên EC2 khi hệ thống và RDS đang hoạt động tốt. Sau khi lấy script từ GitHub, **lưu trước khi deploy bản mới**.

```bash
cd /home/ubuntu/app &&
git pull --ff-only origin main &&
bash infra/stable.sh save
```

Chờ `STABLE SAVED`. Script kiểm tra API, DB và hai worker, đối chiếu trang web qua Caddy, sao chép file web và ONNX, rồi xuất Docker image của ba container đang chạy vào một file nén. Lệnh này không chạy build hay khởi động lại camera. Mã commit của lần deploy cũ chỉ để tham khảo. Ngay cả khi đã pull mã mới, bản lưu vẫn lấy từ ứng dụng đang chạy.

Thư mục `/home/ubuntu/attendance-stable` nằm ngoài Git. Lệnh lưu từ chối ghi đè. Các lần deploy hay rollback thông thường không luân chuyển thư mục này. Nên sao chép toàn bộ thư mục về nơi riêng vì nếu mất ổ đĩa EC2 thì bản lưu trên đó cũng mất. Không đưa bản lưu lên GitHub.

Kiểm tra bản cố định mà không đổi ứng dụng

```bash
bash ~/attendance-stable/stable.sh check
```

`STABLE OK` xác nhận các file còn nguyên và cấu hình Compose, model còn khớp. Khi thật sự muốn quay lại bản demo, chạy

```bash
bash ~/attendance-stable/stable.sh restore
```

Chờ `STABLE RESTORED` rồi làm mới trình duyệt và thử camera. Script dùng lại các image có sẵn hoặc nạp từ file nén nếu Docker đã dọn chúng. Script có thể dùng lại nhiều lần. Nếu phải thay backend, camera có thể ngắt tạm thời. Nếu khôi phục lỗi, script cố đưa ứng dụng về trạng thái trước lệnh restore.

- Bản lưu dành cho cùng máy chủ với dự án tại `~/app`. Không có dữ liệu RDS, S3, file `.env`, chứng chỉ, firmware hoặc hạ tầng AWS. Cần giữ cấu hình và schema tương thích.
- File ONNX được sao lưu tại `~/attendance-stable/backend/weights/`. Nếu file đang dùng đã đổi hoặc bị thiếu, script dừng để tránh tự ghi đè model. Tương tự, cần kiểm tra riêng nếu Compose đã thay đổi.
- Khi restore thực sự thay ứng dụng, mốc rollback thông thường bị vô hiệu hóa. Bản cố định vẫn còn nguyên. Lần chạy `deploy.sh` kế tiếp sẽ đồng bộ cả frontend và backend theo main mới nhất.

## Quay lại bản trước

Khi bản mới vẫn chạy nhưng có lỗi nghiệp vụ, dùng tài khoản `ubuntu` trên EC2. Có thể kiểm tra bản dự phòng trước mà không khởi động lại dịch vụ

```bash
bash /home/ubuntu/app/infra/rollback.sh --check
```

Nếu thấy `ROLLBACK READY`, đọc tên bản và các thành phần sẽ thay đổi. Khi thực sự cần quay lại, chạy

```bash
bash /home/ubuntu/app/infra/rollback.sh
```

Chờ `ROLLBACK OK`, làm mới trình duyệt và kiểm tra nghiệp vụ. Nếu chỉ thay giao diện, API và worker vẫn chạy. Khi phải thay image, camera có thể mất kết nối tạm thời. Nếu kiểm tra sau khi đổi thất bại, script sẽ cố đưa ứng dụng về trạng thái ngay trước lệnh rollback.

- Chỉ dùng được sau khi phiên bản mới của `deploy.sh` cập nhật thành công và có thay đổi thực tế ở file web hoặc image. Các bản cài cũ không tự có bản dự phòng. Nếu chưa biết commit cũ, script ghi rõ đây là bản trước lần triển khai đầu tiên.
- Chỉ quay lại một lần cho mỗi bản dự phòng. Chạy deploy khi không có thay đổi hoặc khi build lỗi sẽ giữ nguyên bản dự phòng đang có. Không xóa các thư mục `.git/attendance-release.*` hay chạy lệnh dọn image Docker khi còn cần bản cũ.
- Script dùng file web và image trên EC2, không cần tải từ GitHub hay build lại. Giữ cấu hình Compose, `.env`, dữ liệu RDS, chứng chỉ, model và firmware hiện tại. Chỉ dùng với bản tương thích cấu hình và schema đang có. Không dùng cùng các script triển khai thủ công khác.
- Mã nguồn trên EC2 và GitHub vẫn ở `main`. Hãy sửa lỗi trên `main` trước khi chạy lại `deploy.sh`, vì lệnh đó sẽ triển khai bản mới nhất. Khi cần build lại cùng commit, dùng `--full`.

## Phạm vi

Script không tự chạy khi push lên GitHub. Chỉ triển khai ứng dụng. Thay đổi schema RDS, biến môi trường, file ONNX, chứng chỉ, cấu hình Caddy, hạ tầng AWS hoặc firmware cần xử lý riêng. Việc khôi phục ứng dụng không hoàn tác thay đổi dữ liệu. Chỉ đưa mã đã duyệt vào main vì máy chủ sẽ chạy mã từ nhánh này.
