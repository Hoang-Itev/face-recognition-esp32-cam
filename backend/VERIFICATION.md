# Xác nhận chấm công qua Telegram

## Chuẩn bị máy chủ

- Cập nhật cả API, worker và giao diện. Firmware và các tệp ONNX giữ nguyên.
- Tài khoản PostgreSQL của API cần quyền tạo bảng và chỉ mục khi nâng cấp. API tự bổ sung `employee_chat` và `scan_receipts` lúc khởi động. Bộ cài mới có sẵn cấu trúc này trong `db/init.sql`.
- Đặt `NOTIFY_BACKEND=telegram_ses` và `TELEGRAM_BOT_TOKEN` trong môi trường máy chủ. Giữ `TELEGRAM_CHAT_ID` cho cảnh báo quản trị. Mỗi nhân viên liên kết trực tiếp với bot, không cần điền chat ID vào cấu hình.
- Dùng một tiến trình API nhận tin cho mỗi bot. Không bật webhook hay chạy thêm một bản thử nghiệm dùng cùng token. Khi thử cục bộ hãy dùng bot riêng. Không đưa token vào Git, trình duyệt hoặc firmware.
- Kênh cá nhân hoạt động độc lập với công tắc cảnh báo quản trị. Ảnh khuôn mặt và điểm so khớp không được gửi qua kênh cá nhân.

## Liên kết

1. Vào **Nhân viên**, chọn **Telegram** bên cạnh đúng hồ sơ rồi chọn **Tạo mã QR**.
2. Nhân viên quét mã bằng điện thoại của mình và nhấn **Start** trong chat riêng với bot.
3. Quản trị viên kiểm tra nhân viên đang có mặt và so mã trên điện thoại với mã trên màn hình trước khi chọn **Xác nhận liên kết**. Mã QR dùng một lần và phiên liên kết hết hạn sau 2 phút. Nếu sai tài khoản, hủy mã.
4. Khi đổi tài khoản, dùng **Gỡ liên kết** rồi liên kết lại. Yêu cầu đang chờ trên tài khoản cũ bị hủy.

## Quy tắc chấm công

Hệ thống vẫn tìm kiếm 1:N. Mỗi nhân viên được tính một lần theo điểm cao nhất trong các mẫu đã lưu. Nếu Top 1 chưa đạt ngưỡng nhận diện thì xử lý như người lạ. Khi chỉ có một ứng viên, không áp dụng điều kiện chênh lệch.

| Thông số trong Cài đặt | Mặc định cài mới | Cách dùng |
| --- | ---: | --- |
| Ngưỡng nhận diện | 0,55 | Top 1 phải đạt ít nhất mức này. |
| Chặn đăng ký trùng | 0,55 | Chặn nếu một ảnh đạt mức này với nhân viên khác. Không đặt cao hơn ngưỡng nhận diện. |
| Chênh lệch Top 1 và Top 2 | 0,10 | Nếu hiệu hai điểm nhỏ hơn mức này, cần xác nhận. Đặt 0 để tắt điều kiện chênh lệch. |

Đây là giá trị khởi đầu. Điểm cosine không biểu thị phần trăm xác suất đúng. Cần hiệu chỉnh với camera và tập nhân viên thực tế. Người lạ vẫn có thể đạt điểm cao với một hồ sơ duy nhất.

- Khi hai ứng viên gần nhau, kiosk báo cần xác nhận. Chỉ tài khoản đã liên kết của Top 1 mới được phản hồi trong 90 giây. Lượt này chưa được tính cho tới khi có xác nhận và hậu kiểm người thật. Nếu hậu kiểm yêu cầu xem xét, quản trị viên phải duyệt sau khi nhân viên xác nhận.
- Nếu thiếu liên kết, không có bot, hết hạn hoặc phát hiện giả mạo, lượt cần xác nhận không được tự động tính. Khi lỗi gửi, hệ thống thử lại tối đa bốn lần gửi trong thời hạn.
- Lượt thông thường giữ luồng hậu kiểm hiện có. Nhân viên đã liên kết có thể bấm **Không phải tôi** trong 24 giờ. Hệ thống ngừng tính lượt đó và mở mục **Vi phạm** để quản trị viên xử lý. Phản hồi này không tự chuyển công sang Top 2.

## Kiểm tra trước khi lưu khuôn mặt

Sau khi chụp đủ 7 ảnh, bấm **Kiểm tra nhận diện** và nhìn thẳng. Máy lấy 6 khung hình mới để thực hiện 3 lượt so khớp, mỗi lượt dùng trung bình hai vector đã chuẩn hóa. Cả ba lượt phải nhận đúng mẫu mới và đủ cách biệt với người gần nhất. Các lượt thử không ghi chấm công.

Khi điểm gần nhất nằm trong khoảng 0,10 dưới ngưỡng chặn trùng, bước thử là bắt buộc. Với ngưỡng 0,55, khoảng này là từ 0,45 đến dưới 0,55. Nếu tải ảnh lên mà gặp cảnh báo, hãy đăng ký trực tiếp bằng camera. API kiểm tra lại khi lưu, kể cả khi đã thử thành công.

## Xuất bảng công

Vào **Lịch sử & Công → Bảng công & Vắng mặt → Xuất Excel**. Tab **Ngày** lấy các ngày đã chọn. Tab **Tháng** cộng trọn từng tháng liên quan theo giờ Việt Nam, kể cả khi chỉ lọc một ngày. Hai tab dùng cùng bộ lọc nhân viên và phòng ban. Tổng phút gồm công tạm tính của các lượt hợp lệ đang chờ hậu kiểm. Xem thêm số ngày thiếu lượt, số ngày tạm tính và số ngày bổ sung tay trước khi chốt công.
