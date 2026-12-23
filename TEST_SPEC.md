# TEST_SPEC.md — Bộ Đặc Tả Kiểm Thử Tự Động (6 Tầng)

> **CHỈ THỊ BẮT BUỘC CHO AI CODING:** Đọc kỹ file này cùng `AI_SPEC.md` trước khi viết mã nguồn hoặc viết test cho bất kỳ giai đoạn nào. Mọi ca kiểm thử (Test Case) dưới đây đều bám chặt nghiệp vụ đã khóa cứng.

---

## 1. 5 Luật Chống AI Gian Lận Test

1. **Cấm sửa đề test để cho qua lỗi code:** Khi một ca test fail, bắt buộc sửa code nguồn trong `backend/app/`, tuyệt đối không nới lỏng điều kiện assert, không xóa test case, không dùng `pytest.skip()` để lách lỗi.
2. **Cấm mock Database cho test nghiệp vụ:** Toàn bộ Tầng 3, 4, 5 phải chạy trên **PostgreSQL 16 + pgvector thật** (container `db` Local, nạp từ `db/init.sql`) — cấm SQLite hoặc mock kết quả SQL.
3. **Bắt buộc test đủ 3 nhánh:** Mỗi tính năng phải kiểm thử đủ **Happy Path**, **Boundary** (mốc biên phút/ngưỡng), **Negative** (từ chối/lỗi/vi phạm).
4. **Dùng Spy / Call Counter để kiểm chứng kiến trúc:** Các quy tắc kiến trúc như Lazy Recognition hay Test Anti-Spoof tách riêng khỏi luồng nhận diện bắt buộc phải gắn bộ đếm số lần gọi model (`call_count`), không chỉ kiểm tra kết quả đầu ra.
5. **Tự cô lập dữ liệu test:** Mỗi hàm test phải tự dọn dữ liệu hoặc dùng transaction/cleanup trong `conftest.py` để thứ tự chạy pytest không bao giờ ảnh hưởng lẫn nhau.

---

## 2. Cấu trúc thư mục kiểm thử (`backend/tests/`)

```text
backend/tests/
├── conftest.py                  # Fixture DB pool thật, dọn bảng, tạo JWT Admin, mock MQTT/Storage
├── test_01_ai_models.py         # Tầng 1 — Chạy cuối GĐ 1
├── test_02_pipeline.py          # Tầng 2 — Chạy cuối GĐ 2
├── test_03_db_timesheet.py      # Tầng 3 — Chạy cuối GĐ 2
├── test_04_api_security.py      # Tầng 4 — Chạy cuối GĐ 3
├── test_05_realtime_workers.py  # Tầng 5 — Chạy cuối GĐ 3
└── test_06_aws_prod.py          # Tầng 6 — Chạy cuối GĐ 6
```

---

## 3. Ma Trận Bộ Test Chi Tiết (43 Test Cases + 8 Checklist)

### Tầng 1: AI Models & Tiền xử lý (`tests/test_01_ai_models.py`) — Chạy cuối GĐ 1

| Mã | Ca kiểm thử | Tiêu chí Pass bắt buộc |
|---|---|---|
| **M-01** | Sai số PyTorch vs ONNX (RTMPose-S, MobileFaceNet) | `max_abs_diff < 1e-4` trên cùng ảnh đầu vào. |
| **M-02** | Chuẩn đầu ra RTMPose-S (106 điểm) | Trả đúng mảng `(106, 2)` nằm trong khung ảnh; 5 điểm `[104, 105, 54, 84, 90]` thỏa quan hệ hình học (mắt trái bên trái mắt phải theo trục X, mũi giữa mắt và miệng). |
| **M-03** | Chuẩn đầu ra MobileFaceNet (128-d) | Vector đúng 128 chiều, `abs(norm - 1.0) < 1e-4`; Cosine cùng người > khác người rõ rệt. |
| **M-04** | Chuẩn đầu vào/ra MiniFASNetV2 | Đúng BGR 80×80, dải `[0, 255]`, `real_score` tại index 1, `∈ [0, 1]`, tổng softmax ≈ 1.0. |
| **M-05** | Ca biên: mặt sát mép khung 640×480 | Crop `scale = 1.25` (RTMPose) và `scale = 2.7` (MiniFASNet) ở 4 góc sát mép không crash, không âm tọa độ (padding/clamp an toàn). |
| **M-06** | Tính thay thế của `BaseFaceDetector` | Bơm 1 class giả kế thừa `BaseFaceDetector` vào pipeline chạy thông suốt mà không sửa `ai_pipeline.py`. |

### Tầng 2: AI Pipeline, State Machine & UX Mũi Tên (`tests/test_02_pipeline.py`) — Chạy cuối GĐ 2

*(Sử dụng ảnh mẫu + mock góc đầu (Yaw, Pitch, Roll) điều khiển được để kiểm chứng chính xác mọi nhánh chuyển trạng thái).*

| Mã | Ca kiểm thử | Tiêu chí Pass bắt buộc |
|---|---|---|
| **P-01** | Kiểm chứng Lazy Recognition & Đệm 2 frame thẳng | Gửi 2 frame thẳng → 4 frame đang quay trái. Spy kiểm tra: MobileFaceNet gọi **0 lần** ở WAIT_FRONTAL, **0 lần** khi xoay đầu, **đúng 2 lần** (cho 2 frame đã đệm) ngay khi Pass Liveness; vector cuối là **trung bình 2 vector đã L2-normalize** (tuyệt đối không dùng frame đang quay); ảnh crop 2.7x lấy từ frame **gần 0° nhất** trong 2 frame đệm. |
| **P-02** | Lọc kích thước, giới hạn mặt & Ưu tiên giữ Track | Đưa 5 mặt (1 mặt 50×50 nhỏ hơn `min_face_px = 70` + 4 mặt lớn): loại mặt nhỏ, chỉ track đúng 3 mặt lớn nhất (`max_faces_per_frame = 3`). Khi 3 mặt đang xoay dở mà mặt thứ 4 lớn hơn bước vào → **vẫn giữ 3 track đang chạy dở**, không đá văng. |
| **P-03** | Khả năng chịu rơi frame của Tracker & Chống tráo người | Mất mặt liên tiếp **4 frame** rồi xuất hiện lại đúng vị trí → giữ nguyên `track_id` + state cũ. Mất mặt **6 frame** hoặc bbox nhảy xa `IoU = 0` → hủy `track_id` cũ, cấp mới quay về `WAIT_FRONTAL`. |
| **P-04** | Active Liveness 0 vs 1 vs 2 hành động (đủ 4 hướng) | `liveness_num_actions = 0`: qua WAIT_FRONTAL nhảy thẳng RECOGNITION (không sinh thử thách). `= 1`: chỉ pass khi giữ góc vượt ngưỡng **2 frame liên tiếp** (1 frame giật không pass). `= 2`: sinh 2 hành động khác nhau từ đủ **4 hướng `{TURN_LEFT, TURN_RIGHT, LOOK_UP, LOOK_DOWN}`**, timeout 8s tính **riêng từng hành động**. |
| **P-05** | Timeout xoay đầu vs Người đi ngang bỏ đi | (a) Người rời khung sau 3s (trước timeout 8s) → hủy `track_id` im lặng, **0 vi phạm** được tạo. (b) Người vẫn đứng quá 8s không hoàn thành → tạo `ACTIVE_LIVENESS_FAILED` kèm ảnh 2.7x từ frame thẳng đệm, chuyển `DONE`. |
| **P-06** | Trạng thái khóa DONE | Sau khi chấm xong (hoặc lỗi/unknown), gửi tiếp 10 frame mặt đứng nguyên → giữ nguyên `DONE`, không ép quay lại WAIT_FRONTAL. Chỉ tạo phiên mới khi mặt rời khung rồi quay lại. |
| **P-07** | Phát hiện người lạ (`UNKNOWN_FACE`) & Cooldown Telegram | Mặt pass liveness nhưng Cosine < `match_threshold` → tạo ngay `UNKNOWN_FACE` kèm ảnh 2.7x (không cần đợi lặp lại). Người lạ rời đi và quay lại liên tiếp trong 30s trên cùng camera → **vẫn ghi DB** nhưng **không spam Telegram** trong thời gian cooldown. |
| **P-08** | Quy chuẩn UX Mũi tên (Deadzone & Ưu tiên Pitch) | Góc đầu trong deadzone → mũi tên khóa `STRAIGHT` (không nhảy trái/phải). Đầu cúi vượt ngưỡng DOWN đồng thời hơi quay trái/phải → mũi tên vẫn ưu tiên `DOWN` (tương tự `UP`). |
| **P-09** | `LIVE_PREVIEW` 2 sub-mode tách biệt | (a) Sub-mode **Test Nhận diện**: chạy Detector + RTMPose + MobileFaceNet + match, trả overlay tên/Cosine/góc, **0 dòng DB / 0 ảnh / 0 vi phạm**. (b) Sub-mode **Test Anti-Spoof**: chạy Detector + crop 2.7x + MiniFASNetV2, Spy chứng minh **RTMPose và MobileFaceNet gọi 0 lần**, **0 dòng DB / 0 ảnh / 0 vi phạm**. |

### Tầng 3: Database, pgvector & Tính công động (`tests/test_03_db_timesheet.py`) — Chạy cuối GĐ 2

*(Chạy 100% trên PostgreSQL thật đã nạp `db/init.sql`).*

| Mã | Ca kiểm thử | Tiêu chí Pass bắt buộc |
|---|---|---|
| **D-01** | Truy vấn pgvector 1:N (không CENTROID) | `face_embeddings` **không có `pose_type = 'CENTROID'`**, **không có cột `is_centroid`**. Truy vấn 1:N chỉ quét `is_active = TRUE`, lấy Cosine MAX trên ảnh đơn, trả đúng nhân viên khớp nhất. |
| **D-02** | Ca biên Đi trễ (Ca 08:00–17:00, ân hạn 10p) | Quét `08:10:00 (+07)` → `late_minutes = 0`. Quét `08:11:00 (+07)` → `late_minutes = 11` (tính từ giờ gốc 08:00, không phải 1). |
| **D-03** | Công thức giờ làm: Chặn đầu vào/ra & Không trừ nghỉ trưa | (a) Vào 07:40, ra 17:10 (OT threshold 30p) → `effective_in = 08:00`, `effective_out = 17:00`, `overtime_minutes = 0`, `work_minutes = 540` (9 tiếng, **không trừ nghỉ trưa**). (b) Vào 07:40, ra 17:31 → `overtime_minutes = 31`, `work_minutes = 571`. |
| **D-04** | Ca biên Về sớm & `min_checkout_gap_minutes` (30p) | Ra `16:55:00` → `early_leave = 0`; ra `16:54:00` → `early_leave = 6`. Camera `AUTO` có 2 dòng 08:00 và 08:15 (cách 15p) → `check_out_at` trên View vẫn **NULL**. |
| **D-05** | Camera ép vai trò `IN_ONLY / OUT_ONLY` | Quét `IN_ONLY` lúc 08:00 và `OUT_ONLY` lúc 08:10 (cách 10p) → View vẫn ghi nhận đủ `check_in_at = 08:00` và `check_out_at = 08:10`. |
| **D-06** | Tính động của View khi hủy/khôi phục công (`is_valid`) | NV có 2 lượt AUTO lúc 08:00 và 08:05: đổi lượt 08:00 thành `is_valid = FALSE` → View tự đôn 08:05 lên làm `check_in_at`. Đổi tất cả thành FALSE → biến mất khỏi View. Khôi phục TRUE → khôi phục nguyên vẹn. |
| **D-07** | Bổ sung giờ thủ công (Manual Override) | Chèn 1 dòng `CHECK_OUT` (`is_manual = TRUE`, `spoof_status = 'SKIPPED'`, `is_valid = TRUE`) cho ngày thiếu checkout → View tự tính đủ `work_minutes`, `early_leave`, `overtime`. |
| **D-08** | Truy vấn vắng mặt (`ABSENT`) động | Tạo 4 NV active: NV1 đi làm, NV2 **đã enroll (`is_enrolled = TRUE`)** nghỉ không chấm, NV3 chưa enroll (`is_enrolled = FALSE`), NV4 không có lịch làm hôm đó (`work_days`) → truy vấn ABSENT trả về **duy nhất NV2** (không chèn dòng giả vào `attendance_logs`). |
| **D-09** | Đi làm ngày nghỉ cuối tuần (ngoài `work_days`) | NV ca Thứ 2–Thứ 6 đi chấm Thứ 7 từ 09:00–12:30 → `late = 0`, `early = 0`, `work_minutes = 210`, `overtime_minutes = 210`. |
| **D-10** | Ràng buộc toàn vẹn Ca, Xóa cứng NV & Xóa Thiết bị | (a) Tạo ca `end_time ≤ start_time` → DB từ chối constraint. (b) Xóa ca mặc định / ca đang có NV → bị chặn. (c) Xóa cứng NV → CASCADE xóa sạch `face_embeddings`, `attendance_logs`, `violations` của NV đó. (d) Xóa thiết bị → `attendance_logs` & `violations` còn nguyên với `device_id = NULL`. |

### Tầng 4: REST API, Bảo mật & Nghiệp vụ 7 Luồng (`tests/test_04_api_security.py`) — Chạy cuối GĐ 3

| Mã | Ca kiểm thử | Tiêu chí Pass bắt buộc |
|---|---|---|
| **A-01** | Bảo mật JWT & Webhook nội bộ | `/api/v1/*` không token hoặc token sai → **401**. Sai mật khẩu login → **401**. `POST /internal/events` thiếu/sai `X-Internal-Secret` → **403**. |
| **A-02** | Bảo mật `device_token`, SNAPSHOT RAM-only & Media Local | Upload `/devices/{id}/snapshot` sai token → **401**; đúng token → **200**, ảnh **chỉ lưu RAM tạm** (0 dòng DB, 0 file trong `local_storage/`). Đọc `/api/v1/media/{key}` không JWT → **401**; có JWT kèm path traversal (`../../.env`) → **400/403**. |
| **A-03** | ENROLL qua ESP32 — Chuẩn 7 ảnh, Tự do & Tranh chấp | (a) Camera đang có phiên ENROLL khác → **409**. Camera đang ATTENDANCE chưa gửi cờ xác nhận → trả cảnh báo yêu cầu confirm. (b) Khung hình 2 mặt → tạm dừng, không chụp. (c) **Chuẩn 7 ảnh** (3 thẳng + L/R/U/D); **Chế độ Tự do** cho phép đủ 7 ảnh bất kỳ. (d) Bấm Lưu: đúng 7 vector ảnh đơn (**0 CENTROID**), `avatar_s3_key` cắt 2.7x từ tấm thẳng đầu tiên, `is_enrolled = TRUE`, MQTT đưa cam về **IDLE**. |
| **A-04** | Anti-Duplicate Chặn cứng & Re-enroll 1 Transaction | (a) Vector đăng ký khớp NV khác đang active vượt ngưỡng → báo trùng kèm NV kia và **chặn cứng API xác nhận lưu (409)**. (b) **Re-enroll:** hủy giữa chừng thì 7 vector cũ còn nguyên; xác nhận lưu thì thay thế sạch bộ cũ bằng bộ mới **trong 1 transaction** và xóa ảnh cũ khỏi Storage. |
| **A-05** | Upload ảnh từ máy tính (1–7 ảnh) | Gửi 1–7 ảnh qua API: ảnh không có mặt hoặc 2 mặt bị từ chối rõ lỗi; ảnh trùng NV khác bị **chặn cứng**; ảnh hợp lệ trích đủ vector, lưu `avatar_s3_key` (2.7x) và bật `is_enrolled = TRUE`. |
| **A-06** | Hết hạn phiên ENROLL (90s) | Sau 90s không xác nhận → phiên RAM tự hủy, dọn buffer, MQTT đưa camera về **IDLE**, không lưu rác vào DB. |
| **A-07** | Chặn ghi dưới `min_checkout_gap` & Debounce (`GLOBAL` vs `PER_CAMERA`) | (a) Cam AUTO: chấm lần 2 sau 10p (< 30p) → **không ghi DB**, trả `"Đã chấm vào lúc HH:MM (chưa đủ thời gian chấm ra)"`. (b) Debounce 3p: `debounce_scope = GLOBAL` → chấm trên cam 2 bị chặn; đổi `PER_CAMERA` → chấm trên cam 2 được ghi. (c) Nếu lượt trước bị đổi `is_valid = FALSE` → **không bị chặn Debounce**. |
| **A-08** | Ma trận Duyệt Vi phạm (Tab 4) & Chấm công tay chủ động (Tab 3) | (a) Test đúng ma trận 6 loại: `SPOOF_ATTEMPT` (APPROVE_VALID→TRUE, CONFIRM→FALSE), `NEED_REVIEW` (APPROVE_VALID→TRUE, CONFIRM→FALSE), `MISSING_CHECKOUT` (MANUAL_OVERRIDE→chèn CHECK_OUT + RESOLVED, CONFIRM→CONFIRMED_VIOLATION), `UNKNOWN_FACE / ACTIVE_LIVENESS_FAILED / CAMERA_OFFLINE` (chỉ `RESOLVED`; **chặn thao tác sai loại với 400**). (b) `POST /api/v1/attendance/manual` chèn được **cả** `CHECK_IN` và `CHECK_OUT`, bắt buộc có `manual_note`. |
| **A-09** | Xóa cứng NV dọn Storage, Settings tức thì & Xuất CSV | (a) `DELETE /api/v1/employees/{id}` xóa sạch DB **và** file ảnh tương ứng trong `local_storage/`. (b) `PUT /api/v1/settings` sửa `match_threshold, liveness_num_actions, enroll_angles, debounce_scope, telegram_alerts` có hiệu lực **ngay không cần restart**. (c) `/api/v1/attendance/export.csv` trả **200**, bắt đầu bằng **UTF-8 BOM (`\xef\xbb\xbf`)**, khớp dữ liệu `v_daily_timesheets`. |

### Tầng 5: WebSocket, MQTT & 2 Workers (`tests/test_05_realtime_workers.py`) — Chạy cuối GĐ 3

| Mã | Ca kiểm thử | Tiêu chí Pass bắt buộc |
|---|---|---|
| **W-01** | `ws_camera`: Binary Framing & Latest-Frame-Only | Gửi 10 gói nhị phân `[8-byte header: uint32 frame_seq + uint32 t_capture_ms][JPEG]` trong 100ms khi giả lập AI mất 200ms/frame → server vứt frame giữa, xử lý và trả JSON chứa **đúng `frame_seq = 10`**, tổng thời gian **không dồn cục thành 2000ms**. |
| **W-02** | `ws_kiosk`: Lazy Relay, Sync Framing & Ping/Pong | 0 client mở `ws_kiosk` → **không serialize/relay JPEG**. Khi có client → nhận gói nhị phân đồng bộ **`[4-byte json_len LE][JSON overlay][JPEG]`**, đầy đủ `boxes, fps, latency_ms`; gửi `ping` kèm `client_ts` nhận lại `pong` khớp `client_ts`. |
| **W-03** | `worker_spoof`: 3 vùng điểm & Retry tối đa 3 lần | Mock `real_score` trên 4 dòng `PENDING`: (a) `0.85` → `REAL`, giữ `is_valid = TRUE`; (b) `0.60` → `NEED_REVIEW`, tạo violation `NEED_REVIEW`, giữ `is_valid = TRUE`; (c) `0.20` → `SPOOF_DETECTED`, đổi `is_valid = FALSE`, tạo `SPOOF_ATTEMPT`, bắn Telegram, gọi `/internal/events` đẩy `SPOOF_UPDATED` lên `ws_dashboard`; (d) Giả lập lỗi tải ảnh **3 lần liên tiếp** → `spoof_retry_count = 3`, tự chuyển `spoof_status = 'NEED_REVIEW'` + tạo violation `NEED_REVIEW` (không kẹt PENDING mãi). |
| **W-04** | `worker_scheduler`: Quét 23:55 & Email 23:59 | (a) Gọi hàm quét 23:55 với NV có `CHECK_IN` chưa có `CHECK_OUT` → tạo đúng **1** vi phạm `MISSING_CHECKOUT` (chạy lại lần 2 **không tạo trùng**). (b) Gọi hàm gửi email 23:59 vào ngày có dữ liệu **và cả ngày trống 0 lượt chấm** → đều tổng hợp đầy đủ và gửi thành công qua adapter Notify. |
| **W-05** | MQTT Control Plane: LWT 24/7, Tự đóng RESOLVED & Đồng bộ Reboot | (a) Publish LWT `OFFLINE` lúc **02:00 sáng** (ngoài giờ hành chính) → vẫn cập nhật `is_online = FALSE`, tạo ngay `CAMERA_OFFLINE (OPEN)` và bắn Telegram ngay (0s trễ). (b) Publish `ONLINE` lại → `is_online = TRUE`, **tự động đóng** `CAMERA_OFFLINE` sang `RESOLVED`. (c) Publish telemetry `mode = IDLE` sau reboot → DB đồng bộ về IDLE. (d) Gửi lệnh `SET_FLASH` → nhận `ack` khớp `cmd_id` → tính được `T_IoT_cmd`. |

### Tầng 6: Firmware ESP32, Frontend & AWS Production — Chạy ở GĐ 4, 5, 6

#### A. Checklist Firmware ESP32-CAM (`esp32_firmware/esp32_firmware.ino` — GĐ 4 & GĐ 6)

1. Biên dịch không lỗi trên Arduino IDE (đặt đúng `CAMERA_FB_IN_PSRAM`, tắt Bluetooth).
2. Khởi động mặc định ở **`IDLE`** (không mở WebSocket); rút điện đột ngột → Web chuyển `OFFLINE` trong **< 45s** và tạo `CAMERA_OFFLINE`; cắm lại → tự về `IDLE` và **tự đóng** vi phạm `RESOLVED`.
3. Chụp `SNAPSHOT` khi `IDLE` → nhận ảnh thành công và thiết bị **vẫn giữ nguyên `IDLE`**.
4. Chạy `ATTENDANCE` liên tục 15 phút → `free_heap_kb` ổn định không tụt dần; ring buffer 32 ô không crash khi server cố tình drop 50% frame hoặc ngắt WS.
5. (GĐ 6 AWS) Kiểm tra ổn định Internal DRAM khi bật `#define USE_CLOUD_TLS` (MQTT TLS 8883 + WSS 443).

#### B. Kiểm chứng Frontend React (`frontend/` — GĐ 5)

1. `npx tsc --noEmit` và `npm run build` đạt **0 lỗi**.
2. Script kiểm tra contract: mọi endpoint REST trong `frontend/src/api.ts` đều khớp **100%** với `/openapi.json` của FastAPI.
3. Kiểm tra đủ **3 vị trí** điều khiển đèn Flash (Tab 2 Kiosk, Modal Đăng ký Tab 5, Tab 7 Thiết bị), nút gạt **Chế độ tự do** + **Upload ảnh** ở Tab 5, và công tắc **2 sub-mode** trên `LIVE_PREVIEW` ở Tab 2.

#### C. AWS Production, Caddy & CloudWatch (`tests/test_06_aws_prod.py` — GĐ 6)

| Mã | Ca kiểm thử | Tiêu chí Pass bắt buộc |
|---|---|---|
| **C-01** | Adapter Amazon S3 | Mock boto3 / dùng moto: upload thành công, sinh Presigned URL hết hạn **300s**, xóa file thành công khi xóa nhân viên. |
| **C-02** | Adapter Amazon SQS | Gửi đủ payload 4 khóa `(attendance_id, employee_id, s3_key, device_id)` + `enqueued_perf_ts`; chỉ `delete_message` sau khi xử lý xong hoặc đã chuyển sang `NEED_REVIEW` sau 3 lần lỗi. |
| **C-03** | Adapter AWS IoT Core (TLS 8883) & Amazon SES | Khởi tạo MQTT TLS đọc đủ 3 file cert X.509 (root-CA, cert, private.key); SES định dạng và gửi báo cáo ngày thành công không lỗi. |
| **C-04** | Bảo mật Caddy & Cấu hình CloudWatch | `Caddyfile` chặn **403** mọi request tới `/internal/*` từ ngoài Internet, proxy `/api/*` và `/ws/*` về `api:8000`, phục vụ bản build tĩnh React. `docker-compose.prod.yml` gắn cấu hình logging CloudWatch (`awslogs`) hợp lệ. |

---

## 4. Tổng hợp số lượng

- **Tầng 1 (AI Models):** 6 test — M-01..M-06
- **Tầng 2 (Pipeline):** 9 test — P-01..P-09
- **Tầng 3 (DB & Timesheet):** 10 test — D-01..D-10
- **Tầng 4 (API & Security):** 9 test — A-01..A-09
- **Tầng 5 (Realtime & Workers):** 5 test — W-01..W-05
- **Tầng 6 (AWS Prod):** 4 test — C-01..C-04
- **Tổng test mã hóa:** **43 test cases**
- **Checklist thủ công:** 8 mục (5 firmware + 3 frontend)