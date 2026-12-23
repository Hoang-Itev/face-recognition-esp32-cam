# AI_SPEC.md — Hệ thống Chấm công Nhận diện Khuôn mặt IoT (ESP32-CAM & AWS Cloud)

> **CHỈ THỊ BẮT BUỘC CHO AI CODING:** Đọc kỹ toàn bộ tài liệu này cùng `TEST_SPEC.md` trước khi tạo hoặc sửa bất kỳ file nào. Mọi quyết định kiến trúc, tên file, tên bảng, tên topic MQTT, thông số AI và ranh giới Local ↔ AWS đều đã được khóa cứng. **Không tự ý thay đổi công nghệ, không cài thư viện ngoài đặc tả, không tách thêm file nhỏ lẻ khi không được yêu cầu.**

---

## 1. Kiến trúc tổng thể & Nguyên tắc kỹ thuật khóa cứng

### 1.1. Mô hình triển khai
- **Cloud-only AI:** Toàn bộ suy luận AI chạy tập trung trên 1 máy chủ **Amazon EC2** (Docker Compose, region `ap-southeast-1`). Thiết bị biên **ESP32-CAM (OV2640)** chỉ chụp ảnh VGA (640×480), giữ kết nối MQTT điều khiển và đẩy luồng JPEG khi được kích hoạt.
- **Mặc định khi khởi động:** ESP32-CAM luôn boot ở trạng thái `IDLE` (vẫn MQTT Heartbeat + LWT để báo `ONLINE/OFFLINE`, **không** mở WebSocket đẩy ảnh cho đến khi Admin bấm chuyển mode từ Web).
- **Bảo mật & Phân quyền:** Chỉ 1 tài khoản Admin, lưu `ADMIN_USERNAME` và `ADMIN_PASSWORD_HASH` (bcrypt) trong `.env`, xác thực Web bằng **JWT Bearer**. ESP32 xác thực WebSocket bằng `device_token` (đã hash trong DB) và xác thực AWS IoT Core bằng chứng chỉ **X.509**. EC2 dùng **IAM Role** cho AWS SDK (không hardcode Access Key).

### 1.2. 4 Chế độ vận hành của ESP32-CAM (khóa cứng)

| Chế độ | Hành vi thiết bị & Backend | Lưu DB / Ảnh / Vi phạm? |
|---|---|---|
| **`IDLE`** *(Mặc định khi boot)* | Chỉ giữ MQTT Heartbeat 30s + LWT. Không mở WS stream. Reboot luôn về IDLE và đồng bộ lại Web. | Không |
| **`LIVE_PREVIEW`** | Stream VGA về Backend, đẩy Canvas. Có **2 sub-mode tách biệt**:<br>• **Test Nhận diện** (mặc định): Detector → RTMPose-S (106 điểm + góc + mũi tên) → MobileFaceNet → `pgvector` (hiện bbox, WxH px, góc, tên, Cosine).<br>• **Test Anti-Spoof (riêng):** Detector → crop `2.7x` → `MiniFASNetV2` (chỉ bbox, `real_score`, nhãn `REAL/NEED_REVIEW/SPOOF`; **không** chạy RTMPose/MobileFaceNet). | Không |
| **`ENROLL`** | Chỉ kích hoạt từ Tab 5 (gắn `employee_id`). Chỉ cho **1 khuôn mặt** trong khung. Kết thúc bất kỳ lý do gì (Lưu/Hủy/90s/Đóng tab) → Backend đưa ESP32 về `IDLE`. | Chỉ lưu khi Admin bấm **"Xác nhận lưu"** |
| **`ATTENDANCE`** | Stream chấm công đa khuôn mặt (tối đa `max_faces_per_frame`, mặc định 3), Active Liveness + Lazy Recognition, hiển thị Kiosk, đẩy job hậu kiểm `MiniFASNetV2`. | **Có** |

**Quy chuẩn đèn Flash:** Nút bật/tắt + thanh trượt `0–255` phải có ở **3 nơi**: Tab 2 Kiosk, Modal Đăng ký (Tab 5), Tab 7 Thiết bị.

### 1.3. Ràng buộc công nghệ (cấm đoán)

- **BỎ ORM:** Cấm SQLAlchemy/Tortoise/Alembic. Bắt buộc **SQL thuần qua `asyncpg` + `pgvector`** + **Pydantic**.
- **Nguồn chân lý DB duy nhất:** `db/init.sql`.
- **Không hạ tầng thừa:** Cấm Redis/Celery/Kafka/Nginx. Dùng **Caddy** làm Reverse Proxy (HTTPS/WSS + serve bản build React tĩnh cùng domain, tránh CORS).
- **Không chặn Event Loop:** Mọi decode JPEG (OpenCV) và suy luận ONNX phải đẩy sang thread pool (`asyncio.to_thread` / `ThreadPoolExecutor`).
- **4 adapter Local ↔ AWS** trong `backend/app/cloud.py`, điều khiển bằng `.env`:

| Thành phần | Biến `.env` | Local | Production (AWS) |
|---|---|---|---|
| Database | `DATABASE_URL` | Container `pgvector/pgvector:pg16` | Amazon RDS (PostgreSQL + pgvector) |
| Lưu ảnh | `STORAGE_BACKEND` | `local` (`local_storage/` + route đọc có JWT) | `s3` (S3 Private + Presigned URL 5 phút + Lifecycle 90 ngày) |
| Hàng đợi hậu kiểm | `QUEUE_BACKEND` | `local` (worker quét `PENDING` mỗi vài giây) | `sqs` (Long Polling 20s + DLQ sau 3 lần lỗi) |
| MQTT Control | `MQTT_BACKEND` | `local` (Eclipse Mosquitto cổng 1883) | `aws_iot` (AWS IoT Core TLS 8883 + X.509) |
| Cảnh báo | `NOTIFY_BACKEND` | `console` (log) | `telegram_ses` (Telegram Bot + SES) |

---

## 2. Cấu trúc thư mục khóa cứng

```text
esp32-attendance-iot/
├── AI_SPEC.md
├── TEST_SPEC.md
├── .gitignore
├── .dockerignore
├── .env.example
├── docker-compose.yml
├── docker-compose.override.yml
├── docker-compose.prod.yml
│
├── infra/
│   ├── mosquitto.conf
│   ├── Caddyfile
│   └── certs/                    # gitignored
│
├── db/
│   └── init.sql                  # 7 bảng + View v_daily_timesheets + Seed
│
├── local_storage/                # gitignored
│
├── backend/
│   ├── Dockerfile
│   ├── requirements.txt
│   ├── weights/                  # .pt & .onnx (gitignored)
│   ├── app/
│   │   ├── config.py
│   │   ├── db.py
│   │   ├── cloud.py
│   │   ├── schemas.py
│   │   ├── ai_models.py
│   │   ├── ai_pipeline.py
│   │   ├── routes_api.py
│   │   ├── routes_ws.py
│   │   ├── main.py
│   │   └── workers.py
│   ├── scripts/
│   │   ├── export_onnx.py
│   │   └── benchmark.py
│   └── tests/
│       ├── conftest.py
│       ├── test_01_ai_models.py
│       ├── test_02_pipeline.py
│       ├── test_03_db_timesheet.py
│       ├── test_04_api_security.py
│       ├── test_05_realtime_workers.py
│       └── test_06_aws_prod.py
│
├── esp32_firmware/
│   ├── secrets.example.h
│   ├── config.h
│   └── esp32_firmware.ino        # hoặc main.cpp
│
└── frontend/
    ├── .env.example
    └── src/
        ├── api.ts
        ├── App.tsx
        └── pages/
            ├── DashboardPage.tsx
            ├── KioskPage.tsx
            ├── AttendancePage.tsx
            ├── ViolationsPage.tsx
            ├── EmployeesPage.tsx
            └── AdminPages.tsx
```

---

## 3. Đặc tả 4 Model AI & Luồng xử lý Đa khuôn mặt

### 3.1. Thông số kỹ thuật khóa cứng

| Vai trò | Model | Đầu vào & Tiền xử lý | Đầu ra & Lưu ý |
|---|---|---|---|
| **Face Detector** | **YuNet** (ONNX) | Ảnh VGA 640×480 | Bọc sau `BaseFaceDetector` để thay model sau này không sửa `ai_pipeline.py`. Lọc mặt nhỏ hơn `min_face_px` (70). |
| **Landmarks & Pose** | **RTMPose-S** (`.pt` → `.onnx`, CSPNeXt-S) | `256×256`, **RGB**, crop face `crop_scale = 1.25` | **106 điểm**. Dùng 5 chỉ số **`[104, 105, 54, 84, 90]`** (mắt trái, mắt phải, mũi, mép trái, mép phải) để align; tính `(Yaw, Pitch, Roll)`. |
| **Face Recognition** | **MobileFaceNet** (`.pt` → `.onnx`, ArcFace WebFace) | `112×112`, **RGB**, chuẩn hóa **`[-1, 1]`** sau Affine Align 5 điểm | Vector **`128-d`**, **L2-normalize** trước khi lưu và trước khi query Cosine. |
| **Passive Anti-Spoof** | **`MiniFASNetV2.onnx`** (chỉ trong `worker_spoof` + sub-mode Test Anti-Spoof) | `80×80`, **BGR**, dải **`[0, 255]`**, crop `scale = 2.7` quanh bbox | Softmax, lấy **`real_score` tại index `1`**. **Không bao giờ** chạy trong tiến trình WebSocket chính. |

### 3.2. Pipeline chấm công — Lazy Recognition (`backend/app/ai_pipeline.py`)

Hỗ trợ tối đa `max_faces_per_frame` (mặc định 3) bằng Multi-face Tracker (gán `track_id` liên tục; cho phép mất tối đa **5 frame** rồi xuất hiện lại → giữ nguyên `track_id` + state; quá 5 frame hoặc IoU = 0 → hủy, cấp mới quay về `WAIT_FRONTAL`).

**Ưu tiên track:** Khi đủ số mặt tối đa, **giữ các `track_id` đang xử lý dở**, không đá văng người đang xoay đầu chỉ vì người mới bước vào gần hơn.

Mỗi `track_id` qua đúng 4 trạng thái:

#### Bước 1 — `WAIT_FRONTAL`
- Chạy Detector + RTMPose-S (106 điểm) tính `(Yaw, Pitch, Roll)`.
- Nếu `|Yaw| > frontal_yaw_deg` hoặc `|Pitch| > frontal_pitch_deg` → hướng dẫn `"Nhìn thẳng vào camera"`.
- Khi vào vùng thẳng **2 frame liên tiếp** → lưu đệm vào RAM của `track_id` **cả 2 frame** + bbox + 5 điểm `[104, 105, 54, 84, 90]` của từng frame.
- Nếu `liveness_num_actions == 0` → nhảy thẳng Bước 3 (`RECOGNITION`).
- Ngược lại → Bước 2.

#### Bước 2 — `LIVENESS_CHALLENGE`
- Sinh ngẫu nhiên `1` hoặc `2` hành động từ **`{TURN_LEFT, TURN_RIGHT, LOOK_UP, LOOK_DOWN}`** (nếu 2 thì hành động 2 khác hành động 1; không cần về 0° ở giữa).
- Hiển thị mũi tên theo **quy tắc UX mũi tên** (deadzone + ưu tiên Pitch) ngay trên box của `track_id` đó.
- **Điều kiện đạt 1 hành động:** góc xoay vượt ngưỡng (`liveness_yaw_deg` / `liveness_pitch_up_deg` / `liveness_pitch_down_deg`) và giữ **2 frame liên tiếp**.
- **Timeout:** `liveness_timeout_sec` (mặc định 8s) tính **riêng cho mỗi hành động**.
- **Người bỏ đi trước timeout:** hủy `track_id` im lặng, **không tạo vi phạm**.
- **Người vẫn đứng đến hết timeout:** lấy frame thẳng gần 0° nhất trong đệm Bước 1, crop `scale = 2.7`, tải Storage, tạo `ACTIVE_LIVENESS_FAILED`, bắn Telegram (nếu bật), `track_id` → `DONE`.

#### Bước 3 — `RECOGNITION` (chạy đúng 1 lần sau khi Pass Liveness)
- Lấy **2 frame thẳng + 5 điểm** đã đệm ở Bước 1 (không dùng frame đang quay).
- Affine Align 5 điểm → `112×112 RGB [-1, 1]` → MobileFaceNet cho **cả 2 frame** → **trung bình 2 vector rồi L2-normalize lại** thành vector `128-d` cuối cùng.
- Chọn **1 frame** có góc gần 0° nhất (hoặc Laplacian sharpness cao hơn) để crop `scale = 2.7` → lưu Storage + hậu kiểm `MiniFASNetV2`.
- **1:N trên `pgvector`** (chỉ `employees.is_active = TRUE`), lấy Cosine **MAX** trên các ảnh đơn:
  - `>= match_threshold` (0.55) → kiểm tra `min_checkout_gap` + `debounce` (mục 3.3).
  - `< match_threshold` → `UNKNOWN`: tải ảnh `2.7x`, tạo `UNKNOWN_FACE`, bắn Telegram (cooldown 30s/camera), `track_id` → `DONE`.
- Không lưu `CENTROID`. Bảng `face_embeddings` không có `pose_type = 'CENTROID'` và không có cột `is_centroid`.

#### Bước 4 — `DONE`
- Giữ kết quả tối thiểu 2–3 giây; khóa trạng thái đến khi mặt rời khung (mất `track_id`).

### 3.3. Debounce & min_checkout_gap

- **Camera `AUTO`:** nếu đã có `check_in_at` trong ngày và `now - check_in_at < min_checkout_gap_minutes` (30p) → **không ghi DB**, hiện `"Đã chấm vào lúc HH:MM (chưa đủ thời gian chấm ra)"`.
- **Debounce:** nếu đã có lượt `is_valid = TRUE` trong `debounce_minutes` (3p) — phạm vi theo `debounce_scope` (`GLOBAL` hoặc `PER_CAMERA`) → **không ghi DB**, hiện `"Đã chấm công lúc HH:MM"`. *(Lượt trước đã bị `worker_spoof` đổi `is_valid = FALSE` thì được chấm lại ngay).*
- Nếu hợp lệ: upload `2.7x`, chèn `attendance_logs` (`event_type` = `AUTO`/`CHECK_IN`/`CHECK_OUT` theo role camera, `is_valid = TRUE`, `is_manual = FALSE`, `spoof_status = 'PENDING'`), đẩy song song: WS Kiosk + Dashboard, MQTT `feedback` về ESP32, queue `{attendance_id, employee_id, s3_key, device_id}`.

### 3.4. Quy chuẩn UX mũi tên (áp dụng chung ENROLL & ATTENDANCE)

- Mũi tên xoay trực quan theo hướng người dùng xoay đầu.
- **Deadzone:** khi `|Yaw| ≤ deadzone_yaw` và `|Pitch| ≤ deadzone_pitch` → khóa `STRAIGHT`, không nhấp nháy mũi tên.
- **Ưu tiên trục Pitch:** khi `Pitch` vượt ngưỡng `UP`/`DOWN` đồng thời `Yaw` hơi lệch → **ưu tiên hiển thị `UP`/`DOWN`**, không nhảy sang `LEFT`/`RIGHT`.

---

## 4. Cơ sở dữ liệu — 7 bảng + 1 SQL View (`db/init.sql`)

PostgreSQL 16 + `pgcrypto` + `vector` (pgvector). **Không** bảng `admins`, **không** bảng vật lý `daily_timesheets`, **không** `CENTROID`, **không** `break_minutes`.

### 4.1. 7 bảng cốt lõi

| # | Bảng | Cột/ràng buộc cốt lõi |
|---|---|---|
| **1** | `shifts` | `id SERIAL PK`, `name UNIQUE`, `start_time TIME`, `end_time TIME`, `grace_late_minutes (10)`, `grace_early_minutes (5)`, `ot_threshold_minutes (30)`, `min_checkout_gap_minutes (30)`, `work_days SMALLINT[] {1..5}`, `is_default`, `created_at`, `updated_at`. **CHECK `end_time > start_time`**. **Không có `break_minutes`**. Seed `"Ca Hành Chính"` 08:00–17:00. |
| **2** | `employees` | `id UUID PK`, `employee_code UNIQUE`, `full_name`, `department`, `email`, `phone`, `shift_id FK`, `avatar_s3_key`, `is_enrolled (FALSE)`, `enrolled_count SMALLINT (0)`, `is_active (TRUE)`, `created_at`, `updated_at`. |
| **3** | `face_embeddings` | `id UUID PK`, `employee_id FK CASCADE`, `embedding vector(128)`, `pose_type CHECK IN ('FRONTAL','LEFT','RIGHT','UP','DOWN')` **(không CENTROID)**, `s3_key`, `yaw_deg`, `pitch_deg`, `created_at`. **HNSW** `vector_cosine_ops (m=16, ef_construction=64)`. **Không có `is_centroid`**. |
| **4** | `devices` | `id UUID PK`, `device_id UNIQUE` (khớp IoT Thing Name), `name`, `location`, `device_token` (hash), `role CHECK IN ('AUTO','IN_ONLY','OUT_ONLY')`, `mode CHECK IN ('IDLE','LIVE_PREVIEW','ENROLL','ATTENDANCE') DEFAULT 'IDLE'`, `is_online`, `flash_level 0..255`, `wifi_rssi`, `free_heap_kb`, `avg_fps`, `avg_latency_ms`, `last_seen_at`, `created_at`, `updated_at`. |
| **5** | `attendance_logs` | `id UUID PK`, `employee_id FK CASCADE`, `device_id FK SET NULL`, `scanned_at TIMESTAMPTZ`, `work_date DATE` (+07), `event_type CHECK IN ('AUTO','CHECK_IN','CHECK_OUT')`, `match_score REAL`, `active_liveness_passed BOOL (TRUE)`, `active_challenges JSONB`, `s3_key`, `spoof_status CHECK IN ('PENDING','REAL','NEED_REVIEW','SPOOF_DETECTED','SKIPPED') DEFAULT 'PENDING'`, `spoof_score REAL`, `spoof_checked_at`, **`spoof_retry_count SMALLINT DEFAULT 0`**, `is_valid BOOL (TRUE)`, `is_manual BOOL (FALSE)`, `manual_by`, `manual_note`, `created_at`. |
| **6** | `violations` | `id UUID PK`, `type CHECK IN ('SPOOF_ATTEMPT','NEED_REVIEW','ACTIVE_LIVENESS_FAILED','UNKNOWN_FACE','MISSING_CHECKOUT','CAMERA_OFFLINE')`, `severity CHECK IN ('LOW','MEDIUM','HIGH') DEFAULT 'MEDIUM'`, `status CHECK IN ('OPEN','APPROVED_VALID','CONFIRMED_VIOLATION','RESOLVED') DEFAULT 'OPEN'`, `employee_id FK CASCADE NULL`, `device_id FK SET NULL NULL`, `attendance_log_id FK NULL`, `work_date DATE` (+07), `s3_key`, `details JSONB`, `reviewed_by`, `reviewed_at`, `review_note`, `notified_telegram BOOL (FALSE)`, `created_at`. |
| **7** | `system_settings` | `key PK VARCHAR(64)`, `value JSONB`, `description`, `updated_at`. **Không lưu secret.** 15 khóa seed (mục 4.4). |

### 4.2. View `v_daily_timesheets` — công thức khóa cứng

- **Nguồn:** chỉ `attendance_logs.is_valid = TRUE`.
- **`check_in_at`:** `MIN(scanned_at)` với `event_type IN ('AUTO','CHECK_IN')`.
- **`check_out_at`:** `MAX(scanned_at)` với `event_type = 'CHECK_OUT'` **hoặc** `event_type = 'AUTO'` cách `check_in_at` >= `min_checkout_gap_minutes`.
- **Ngày làm bình thường** (thứ trong tuần thuộc `work_days`):
  - `late_minutes = local_in - start_time` nếu `local_in > start_time + grace_late_minutes`, ngược lại 0.
  - `check_out_at IS NULL` → `early = 0`, `OT = 0`, `work = 0`.
  - Có `check_out_at`:
    - `early_leave_minutes = end_time - local_out` nếu `local_out < end_time - grace_early_minutes`, ngược lại 0.
    - `overtime_minutes = local_out - end_time` nếu `local_out > end_time + ot_threshold_minutes`, ngược lại 0.
    - `effective_in = MAX(local_in, start_time)`.
    - `effective_out = MIN(local_out, end_time)` nếu `OT = 0`, ngược lại `local_out`.
    - `work_minutes = MAX(0, effective_out - effective_in)`.
- **Ngày nghỉ cuối tuần** (không thuộc `work_days`, nhưng có chấm):
  - `late = 0`, `early = 0`.
  - Có đủ in + out: `work_minutes = MAX(0, check_out - check_in)`, **`overtime_minutes = work_minutes`**.
- **Không trừ nghỉ trưa** (không có `break_minutes`).
- **Status:** `MISSING_CHECKOUT` chỉ trả khi `check_out_at IS NULL AND work_date < today` (dùng cho job 23:55 query trực tiếp `check_out_at IS NULL`, không dựa vào status cho ngày hiện tại); `LATE_AND_EARLY`, `LATE`, `EARLY_LEAVE`, `PRESENT`.

### 4.3. Nghiệp vụ ABSENT

Truy vấn động: `is_active = TRUE` **AND** `is_enrolled = TRUE` **AND** thứ trong tuần thuộc `shifts.work_days` **AND** không có dòng trong `v_daily_timesheets` của ngày đó. **Không chèn dòng giả.**

### 4.4. 15 khóa seed `system_settings`

| Key | Default | Mô tả |
|---|---|---|
| `match_threshold` | `0.55` | Ngưỡng Cosine 1:N |
| `min_face_px` | `70` | Cạnh mặt tối thiểu (px) |
| `max_faces_per_frame` | `3` | Số mặt đồng thời |
| `debounce_minutes` | `3` | Chống ghi đúp |
| `debounce_scope` | `"GLOBAL"` | `"GLOBAL"` hoặc `"PER_CAMERA"` |
| `enroll_angles` | `{frontal_yaw_deg:15, frontal_pitch_deg:15, yaw_min:10, yaw_max:25, pitch_up_min:10, pitch_up_max:25, pitch_down_min:10, pitch_down_max:25, deadzone_yaw:8, deadzone_pitch:8}` | Ngưỡng góc ENROLL + deadzone mũi tên |
| `liveness_num_actions` | `1` | `0`, `1`, `2` |
| `liveness_timeout_sec` | `8` | Timeout **mỗi hành động** |
| `liveness_yaw_deg` | `20` | Ngưỡng quay trái/phải |
| `liveness_pitch_up_deg` | `12` | Ngưỡng ngẩng |
| `liveness_pitch_down_deg` | `12` | Ngưỡng cúi |
| `spoof_real_threshold` | `0.75` | >= REAL |
| `spoof_fake_threshold` | `0.45` | < SPOOF_DETECTED |
| `telegram_alerts` | `{enabled:true, spoof:true, offline:true, unknown:true, liveness_fail:true, unknown_alert_cooldown_sec:30}` | Bật/tắt 4 loại + cooldown chống spam |
| `daily_email_report` | `{enabled:true, send_time:"23:59", recipients:[]}` | Email cuối ngày, gửi cả ngày trống |

---

## 5. 7 Luồng nghiệp vụ & 8 Tab giao diện Web

### 5.1. 7 luồng

1. **Luồng 1 — IoT Control Plane:**
   - ESP32 boot `IDLE`, kết nối MQTT (Mosquitto Local / AWS IoT Core X.509), phát `ONLINE`, đăng ký LWT `OFFLINE`.
   - Heartbeat 30s topic `devices/{id}/telemetry`: `mode, wifi_rssi, free_heap_kb, flash_level, uptime_sec, capture_fps, rtt_p50_ms, drop_rate`.
   - **Giám sát rớt mạng 24/7:** nhận LWT `OFFLINE` **bất kỳ giờ nào** → `is_online = FALSE`, tạo `CAMERA_OFFLINE (OPEN)`, bắn Telegram. Khi `ONLINE` lại → `is_online = TRUE`, **tự đóng** violation đang mở của thiết bị sang `RESOLVED`.
   - **Điều khiển từ xa:** Admin đổi mode / Flash / Snapshot → REST → MQTT `command` → ESP32 → `ack`.
   - **`SNAPSHOT`:** chỉ để chỉnh góc máy, xem trên UI + tải về, **không lưu S3/DB**. `IDLE` → ESP32 chụp 1 tấm gửi HTTP POST rồi giữ `IDLE`. Đang stream → trình duyệt chụp từ khung hình.
   - **Xóa thiết bị:** xóa cứng; `attendance_logs.device_id` và `violations.device_id` → `NULL`.

2. **Luồng 2 — ENROLL:**
   - Hai phương thức: **(a)** Chụp qua ESP32-CAM; **(b)** Upload 1–7 ảnh từ máy tính.
   - **Tranh chấp:** chặn 409 nếu camera đang có phiên ENROLL khác. Nếu đang `ATTENDANCE` → confirm trước khi chuyển.
   - **Phiên RAM 90s**, tự hủy nếu hết hạn / đóng tab.
   - **Chỉ 1 khuôn mặt** trong khung; >= 2 mặt → tạm dừng + cảnh báo.
   - **Chế độ Chuẩn (mặc định):** bắt buộc đủ **7 ảnh**: 3 `FRONTAL` + 1 `LEFT` + 1 `RIGHT` + 1 `UP` + 1 `DOWN`. Ngưỡng góc lấy từ `enroll_angles`.
   - **Chế độ Tự do:** gạt công tắc, không ép góc, đủ 7 ảnh bất kỳ (giữ ổn định 2–3 frame hoặc bấm chụp tay).
   - **Anti-Duplicate chặn cứng:** so vector vừa trích với `face_embeddings` của **nhân viên khác đang `is_active = TRUE`** (không so với chính nhân viên đang enroll). Nếu >= ngưỡng trùng (dùng `match_threshold`) → báo đỏ kèm tên + ảnh nhân viên kia, **khóa nút "Xác nhận lưu"**.
   - **Xác nhận lưu (1 transaction):** nếu Re-enroll → xóa toàn bộ vector cũ + ảnh cũ S3/Local; chèn bộ mới (**7 ảnh đơn, không CENTROID**); `avatar_s3_key` = crop `2.7x` từ **tấm FRONTAL đầu tiên**; cập nhật `is_enrolled = TRUE`, `enrolled_count = số vector`.
   - **Kết thúc bất kỳ** → MQTT đưa ESP32 về `IDLE`.

3. **Luồng 3 — Chấm công realtime:** pipeline mục 3.2 + debounce + `min_checkout_gap` + ghi log + đẩy WS/MQTT/Queue.

4. **Luồng 4 — Công & Quét cuối ngày:**
   - Ca **cùng ngày** (`end_time > start_time`, không ca qua đêm).
   - Không `break_minutes`.
   - View `v_daily_timesheets` là nguồn tính công duy nhất.
   - **Job 23:55:** query `v_daily_timesheets` của ngày hiện tại, nhân viên có `check_in_at IS NOT NULL AND check_out_at IS NULL` → tạo `MISSING_CHECKOUT`. **Idempotent:** kiểm tra violation `OPEN` cùng `(employee_id, work_date, type)` trước khi chèn.
   - **ABSENT:** động (mục 4.3).
   - **Xóa cứng nhân viên:** CASCADE `face_embeddings` + `attendance_logs` + `violations`, đồng thời xóa file ảnh trên Storage.
   - **Chặn xóa ca:** không xóa được ca `is_default = TRUE` hoặc đang có nhân viên.

5. **Luồng 5 — Anti-Spoof ngầm (`worker_spoof`):**
   - Tách hoàn toàn khỏi API.
   - SQS (Production) / quét `PENDING` (Local), **gom lô tối đa 10**.
   - `MiniFASNetV2.onnx` BGR 80×80 [0, 255], `real_score = output[1]`:
     - `>= 0.75` → `REAL`.
     - `[0.45, 0.75)` → `NEED_REVIEW`, `is_valid` giữ TRUE, tạo violation `NEED_REVIEW`.
     - `< 0.45` → `SPOOF_DETECTED`, `is_valid = FALSE`, tạo `SPOOF_ATTEMPT`, bắn Telegram kèm ảnh.
   - **Retry Limit:** lỗi tải S3/suy luận quá **3 lần** → `spoof_retry_count = 3`, tự chuyển `NEED_REVIEW` + tạo violation `NEED_REVIEW` (ghi chú lỗi).
   - Sau xử lý → webhook `POST /internal/events` để API đẩy `SPOOF_UPDATED` lên `ws_dashboard`.

6. **Luồng 6 — Duyệt vi phạm (Human-in-the-Loop):**
   - Tab 4 hiển thị 6 loại: `SPOOF_ATTEMPT, NEED_REVIEW, ACTIVE_LIVENESS_FAILED, UNKNOWN_FACE, MISSING_CHECKOUT, CAMERA_OFFLINE`.
   - Đối chiếu ảnh bằng chứng `2.7x` **vs** `avatar_s3_key` của nhân viên (cùng tỷ lệ `2.7x`), kèm Cosine, `real_score`, camera, thời gian.
   - **Ma trận thao tác khóa cứng:**

| Loại | Trạng thái công | Nút thao tác |
|---|---|---|
| `SPOOF_ATTEMPT` | `is_valid = FALSE` | **Duyệt hợp lệ** → `is_valid = TRUE`, `APPROVED_VALID` / **Xác nhận giả mạo** → giữ FALSE, `CONFIRMED_VIOLATION` |
| `NEED_REVIEW` | `is_valid = TRUE` | **Duyệt hợp lệ** → giữ TRUE, `APPROVED_VALID` / **Xác nhận giả mạo** → `is_valid = FALSE`, `CONFIRMED_VIOLATION` |
| `MISSING_CHECKOUT` | chỉ có in | **Bổ sung giờ ra** → chèn `CHECK_OUT (is_manual=TRUE, spoof_status='SKIPPED', is_valid=TRUE)` + `RESOLVED` / **Đóng không bổ sung** → `CONFIRMED_VIOLATION` |
| `ACTIVE_LIVENESS_FAILED`, `UNKNOWN_FACE`, `CAMERA_OFFLINE` | không gắn công | **Đã xem / Đóng** → `RESOLVED` (riêng `CAMERA_OFFLINE` tự động `RESOLVED` khi online lại) |
| Sai loại thao tác cho sai loại vi phạm | — | **400** |

   - **Chấm công tay chủ động (Tab 3):** POST `/api/v1/attendance/manual` chèn `CHECK_IN` hoặc `CHECK_OUT` bất cứ lúc nào, bắt buộc `manual_note`, lưu `manual_by`.

7. **Luồng 7 — Cảnh báo & Báo cáo:**
   - **Telegram 4 loại:** `SPOOF_ATTEMPT`, `CAMERA_OFFLINE`, `UNKNOWN_FACE` (cooldown 30s/camera), `ACTIVE_LIVENESS_FAILED`. Bật/tắt độc lập trong `telegram_alerts`.
   - **Email 23:59** (sau job 23:55): tổng hợp `v_daily_timesheets`, `ABSENT`, `violations` chưa duyệt. **Gửi cả ngày trống.**

### 5.2. 8 Tab Web

| # | Tab | Chức năng |
|---|---|---|
| 1 | Dashboard | 4 KPI ngày (Có mặt / Đi trễ / Vắng mặt động / Vi phạm chờ duyệt), feed chấm công mới realtime, trạng thái Online/Offline camera, biểu đồ 7 ngày. |
| 2 | Kiosk / Live View | 1 camera. `<canvas>` HTML5 + thanh điều khiển: chọn camera, cụm mode `IDLE / LIVE_PREVIEW / ATTENDANCE`, **sub-mode Test Nhận diện / Test Anti-Spoof khi ở LIVE_PREVIEW**, Flash + thanh trượt, Snapshot (xem + tải), `FPS / Latency ms`, Fullscreen (ẩn toolbar, rê chuột lên mép trên mới hiện). |
| 3 | Lịch sử & Bảng công | (a) `attendance_logs` chi tiết + nút **Bổ sung chấm công tay**. (b) `v_daily_timesheets` + `ABSENT` + **Export CSV UTF-8 BOM**. |
| 4 | Vi phạm & Cần duyệt | Badge `OPEN`, lọc 6 loại, modal đối chiếu ảnh + ma trận nút theo Luồng 6. |
| 5 | Nhân viên & Đăng ký mặt | CRUD nhân viên (xóa cứng + xóa ảnh), gán ca, `enrolled_count`. Modal 2 tab: **ESP32-CAM** (công tắc Tự do, thanh Flash, mũi tên deadzone + pitch priority, cảnh báo trùng cứng) / **Upload 1–7 ảnh**. |
| 6 | Ca làm việc | CRUD `shifts`, validate `end_time > start_time`, không `break_minutes`, chặn xóa ca mặc định / ca đang có NV. |
| 7 | Thiết bị ESP32-CAM | CRUD, cấp/xoay `device_token`, vai trò, RSSI/RAM/FPS/Latency, Flash + thanh trượt, Snapshot, đổi mode, lịch sử rớt mạng. |
| 8 | Cài đặt hệ thống | Sửa 15 khóa `system_settings` không cần restart. |

---

## 6. Contract giao tiếp

### 6.1. MQTT Control Plane (5 topic)

| Topic | Hướng | QoS | Payload JSON |
|---|---|---|---|
| `devices/{id}/telemetry` | ESP → Cloud | 0 | `mode, wifi_rssi, free_heap_kb, flash_level, uptime_sec, capture_fps, rtt_p50_ms, drop_rate` |
| `devices/{id}/status` | ESP/Broker → Cloud | 1 Retained | `status: ONLINE | OFFLINE` (LWT) |
| `devices/{id}/command` | Cloud → ESP | 1 | `cmd_id, action (SET_MODE | SET_FLASH | SNAPSHOT), mode/flash_level` |
| `devices/{id}/ack` | ESP → Cloud | 1 | `cmd_id, ok, mode, flash_level, error?` |
| `devices/{id}/feedback` | Cloud → ESP | 1 | `status (SUCCESS | LIVENESS_FAIL | UNKNOWN | DEBOUNCE), employee_name?` |

### 6.2. WebSocket (3 kênh)

| Path | Xác thực | Quy tắc |
|---|---|---|
| `/ws/camera/{device_id}` | `device_token` (query/header) | ESP → Server: gói nhị phân `[8-byte header: uint32 frame_seq + uint32 t_capture_ms][JPEG]`. Server **Latest-Frame-Only** (queue size 1). Server → ESP: JSON nhẹ `{frame_seq, t_server_ms, status}` để ESP tính `T_RTT_ESP`. |
| `/ws/kiosk/{device_id}` | JWT (query) | **Lazy Relay:** 0 client → không serialize JPEG. Có client → gói nhị phân **`[4-byte json_len LE][JSON overlay][JPEG]`** với `frame_seq, mode, fps, latency_ms, enroll_guide?, boxes[]` (`track_id, bbox, state, instruction, employee_name?, match_score?, message?`). Hỗ trợ `ping/pong` (`client_ts`). |
| `/ws/dashboard` | JWT (query) | Chỉ JSON: `event_type (ATTENDANCE_RECORDED | SPOOF_UPDATED | VIOLATION_CREATED | DEVICE_STATUS)` + payload rút gọn. |

### 6.3. REST API

- Tiền tố `/api/v1/...`, `Authorization: Bearer <jwt>` (trừ `login`, `healthcheck`, `snapshot upload` xác thực bằng `device_token`).
- Nhóm endpoint:
  - `/health`, `/auth/login`
  - `/dashboard/summary`
  - `/employees` (CRUD + `/enroll/start`, `/enroll/confirm`, `/enroll/cancel`, `/enroll/upload`, `/embeddings`)
  - `/devices` (CRUD + `/{id}/command`, `/{id}/snapshot`, `/{id}/history-offline`)
  - `/attendance/logs`, `/attendance/timesheets`, `/attendance/absent`, `/attendance/manual`, `/attendance/export.csv`
  - `/violations`, `/violations/{id}/review`
  - `/shifts` (CRUD), `/settings` (GET/PUT), `/media/{s3_key}` (chỉ `STORAGE_BACKEND=local`, có JWT)
- **Webhook:** `POST /internal/events` (`X-Internal-Secret`, Caddy chặn 403 từ ngoài).
- **SQS payload:** `{attendance_id, employee_id, s3_key, device_id, enqueued_perf_ts}`.

---

## 7. Đo lường độ trễ & FPS

- **Đồng hồ đơn điệu:** ESP32 `esp_timer_get_time()`, Python `time.perf_counter()`, React `performance.now()`. **Không trừ chéo đồng hồ khác máy.**
- **4 phép đo:**
  1. **ESP ↔ EC2:** ring buffer 32 ô `{frame_seq, t_capture, t_send}` → `T_RTT_ESP`, `drop_rate`. Server log `T_queue, T_decode, T_det, T_lmk, T_align, T_recog, T_db, jpeg_size_bytes`. `T_net_2way = T_RTT_ESP - T_server`.
  2. **IoT Control:** `T_IoT_cmd = t_ack_recv - t_cmd_pub` theo `cmd_id`.
  3. **Kiosk (Glass-to-Glass):** `T_RTT_Web` (ping/pong), `T_render` (decode + vẽ canvas). `T_G2G ≈ T_capture + 0.5*T_net_2way + T_server + 0.5*T_RTT_Web + T_render`.
  4. **Hậu kiểm ngầm:** `T_async_spoof = T_sqs_wait + T_s3_dl + T_minifas + T_db_update`.
- **Chống nhiễu:** buffer RAM, xả CSV mỗi 50–100 frame khi benchmark bật; tắt Serial ESP32 khi đo.
- **`benchmark.py`:** warm-up 50 frame, đo 300 frame × 5 lần, xuất Mean ± Std, P50, P95, P99, 3 mốc `Capture FPS / Ingress FPS / Effective FPS` cho 1/2/3 mặt, Local LAN vs AWS EC2.

---

## 8. Lộ trình 7 giai đoạn

> **LUẬT:** Thực hiện đúng thứ tự. Sau mỗi giai đoạn, **AI phải tự chạy test tương ứng và sửa đến khi pass 100%** mới báo hoàn thành.

| GĐ | File chính | Test chạy cuối GĐ |
|---|---|---|
| **0 — Hạ tầng Local & DB** | `.gitignore, .dockerignore, .env.example, docker-compose*.yml, infra/mosquitto.conf, db/init.sql` | `docker compose up -d db mosquitto` OK; verify 7 bảng + view + seed; test pub/sub Mosquitto 1883. |
| **1 — ONNX & Models** | `backend/scripts/export_onnx.py, backend/app/ai_models.py` | `pytest backend/tests/test_01_ai_models.py` pass 100% (**M-01..M-06**). |
| **2 — Backend core + Pipeline + DB** | `backend/Dockerfile, requirements.txt, app/config.py, app/db.py, app/schemas.py, app/cloud.py (nhánh local), app/ai_pipeline.py, tests/conftest.py` | `pytest tests/test_02_pipeline.py tests/test_03_db_timesheet.py` pass 100% (**P-01..P-09, D-01..D-10**). |
| **3 — API + WS + 2 Workers** | `app/routes_api.py, app/routes_ws.py, app/main.py, app/workers.py` | `pytest tests/test_04_api_security.py tests/test_05_realtime_workers.py` pass 100% (**A-01..A-09, W-01..W-05**). |
| **4 — Firmware ESP32-CAM (LAN)** | `esp32_firmware/esp32_firmware.ino, config.h, secrets.example.h` | Checklist A phần firmware trong `TEST_SPEC.md`. |
| **5 — Frontend 8 Tab & E2E Local** | `frontend/src/api.ts, App.tsx, pages/*.tsx` | `npx tsc --noEmit` + `npm run build` 0 lỗi; checklist B; E2E với ESP32 thật. |
| **6 — AWS Production & Benchmark** | nhánh AWS trong `app/cloud.py`, `docker-compose.prod.yml`, `infra/Caddyfile`, `#define USE_CLOUD_TLS`, `benchmark.py` | `pytest tests/test_06_aws_prod.py` pass 100% (**C-01..C-04**); checklist C; xuất CSV & bảng benchmark. |