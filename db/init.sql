-- ============================================================================
-- db/init.sql — Hệ thống Chấm công Nhận diện Khuôn mặt IoT (PostgreSQL 16)
-- Bảng nghiệp vụ, liên kết Telegram, trigger, view và cấu hình mặc định
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS vector;

-- Hàm trigger tự động cập nhật cột updated_at
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ============================================================================
-- 1. CA LÀM VIỆC (shifts)
-- Chỉ hỗ trợ ca trong ngày (end_time > start_time), không có break_minutes
-- ============================================================================
CREATE TABLE IF NOT EXISTS shifts (
    id                        SERIAL PRIMARY KEY,
    name                      VARCHAR(80) UNIQUE NOT NULL,
    start_time                TIME NOT NULL,
    end_time                  TIME NOT NULL,
    grace_late_minutes        INT NOT NULL DEFAULT 10 CHECK (grace_late_minutes >= 0),
    grace_early_minutes       INT NOT NULL DEFAULT 5  CHECK (grace_early_minutes >= 0),
    ot_threshold_minutes      INT NOT NULL DEFAULT 30 CHECK (ot_threshold_minutes >= 0),
    min_checkout_gap_minutes  INT NOT NULL DEFAULT 30 CHECK (min_checkout_gap_minutes >= 1),
    work_days                 SMALLINT[] NOT NULL DEFAULT '{1,2,3,4,5}', -- 1=Thứ 2 .. 7=CN
    is_default                BOOLEAN NOT NULL DEFAULT FALSE,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_shifts_same_day CHECK (end_time > start_time),
    CONSTRAINT chk_shifts_work_days_valid CHECK (
        array_length(work_days, 1) IS NULL
        OR (work_days <@ ARRAY[1,2,3,4,5,6,7]::SMALLINT[])
    )
);

-- Chỉ cho phép tối đa 1 ca mặc định tại một thời điểm
CREATE UNIQUE INDEX IF NOT EXISTS uq_shifts_single_default
    ON shifts (is_default)
    WHERE is_default = TRUE;

-- Chặn xóa ca làm việc đang là ca mặc định ngay ở tầng DB
CREATE OR REPLACE FUNCTION prevent_delete_default_shift()
RETURNS TRIGGER AS $$
BEGIN
    IF OLD.is_default = TRUE THEN
        RAISE EXCEPTION 'Cannot delete default shift (id=%). Assign another default shift first.', OLD.id;
    END IF;
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_shifts_prevent_delete_default ON shifts;
CREATE TRIGGER trg_shifts_prevent_delete_default
    BEFORE DELETE ON shifts
    FOR EACH ROW
    EXECUTE FUNCTION prevent_delete_default_shift();

DROP TRIGGER IF EXISTS trg_shifts_updated_at ON shifts;
CREATE TRIGGER trg_shifts_updated_at
    BEFORE UPDATE ON shifts
    FOR EACH ROW
    EXECUTE FUNCTION set_updated_at();

-- ============================================================================
-- 2. NHÂN VIÊN (employees)
-- Chặn xóa ca đang có nhân viên (ON DELETE RESTRICT).
-- Xóa nhân viên là xóa cứng (CASCADE sang embeddings, attendance_logs, violations).
-- ============================================================================
CREATE TABLE IF NOT EXISTS employees (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_code   VARCHAR(30) UNIQUE NOT NULL,
    full_name       VARCHAR(120) NOT NULL,
    department      VARCHAR(80),
    email           VARCHAR(120),
    phone           VARCHAR(20),
    shift_id        INT NOT NULL REFERENCES shifts(id) ON DELETE RESTRICT,
    avatar_s3_key   TEXT,
    is_enrolled     BOOLEAN NOT NULL DEFAULT FALSE,
    enrolled_count  SMALLINT NOT NULL DEFAULT 0 CHECK (enrolled_count >= 0),
    is_active       BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_employees_shift_id
    ON employees (shift_id);

CREATE INDEX IF NOT EXISTS idx_employees_active_enrolled
    ON employees (is_active, is_enrolled);

DROP TRIGGER IF EXISTS trg_employees_updated_at ON employees;
CREATE TRIGGER trg_employees_updated_at
    BEFORE UPDATE ON employees
    FOR EACH ROW
    EXECUTE FUNCTION set_updated_at();

-- ============================================================================
-- 3. VECTOR KHUÔN MẶT (face_embeddings)
-- Chỉ lưu vector ảnh đơn 128-d L2-normalized (KHÔNG lưu CENTROID)
-- ============================================================================
CREATE TABLE IF NOT EXISTS face_embeddings (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id  UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    embedding    vector(128) NOT NULL,
    pose_type    VARCHAR(16) NOT NULL CHECK (pose_type IN ('FRONTAL', 'LEFT', 'RIGHT', 'UP', 'DOWN', 'FREE')),
    s3_key       TEXT NOT NULL,
    yaw_deg      REAL,
    pitch_deg    REAL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_face_embeddings_employee_id
    ON face_embeddings (employee_id);

-- Chỉ mục HNSW cho truy vấn Cosine Similarity 1:N tốc độ cao
CREATE INDEX IF NOT EXISTS idx_face_embeddings_hnsw
    ON face_embeddings
    USING hnsw (embedding vector_cosine_ops)
    WITH (m = 16, ef_construction = 64);

-- ============================================================================
-- 3B. BẢO VỆ MẪU SINH TRẮC HỌC POLYPROTECT (Hahn & Marcel, IEEE TIFS 2022)
-- Tách kho khóa riêng từng nhân viên và mẫu bảo vệ k chiều (không lưu 128-D gốc)
-- ============================================================================
CREATE TABLE IF NOT EXISTS polyprotect_keys (
    employee_id   UUID PRIMARY KEY REFERENCES employees(id) ON DELETE CASCADE,
    key_version   INT NOT NULL DEFAULT 1,
    param_m       SMALLINT NOT NULL DEFAULT 5 CHECK (param_m >= 2),
    param_overlap SMALLINT NOT NULL DEFAULT 2 CHECK (param_overlap >= 0 AND param_overlap < param_m),
    coeffs_enc    TEXT NOT NULL,
    exps_enc      TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_polyprotect_keys_updated_at ON polyprotect_keys;
CREATE TRIGGER trg_polyprotect_keys_updated_at
    BEFORE UPDATE ON polyprotect_keys
    FOR EACH ROW
    EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS protected_face_embeddings (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id  UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    key_version  INT NOT NULL DEFAULT 1,
    template     REAL[] NOT NULL,
    pose_type    VARCHAR(16) NOT NULL CHECK (pose_type IN ('FRONTAL', 'LEFT', 'RIGHT', 'UP', 'DOWN', 'FREE')),
    s3_key       TEXT NOT NULL,
    yaw_deg      REAL,
    pitch_deg    REAL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_protected_embeddings_employee_id
    ON protected_face_embeddings (employee_id);
-- ============================================================================
-- 4. THIẾT BỊ ESP32-CAM (devices)
-- ============================================================================
CREATE TABLE IF NOT EXISTS devices (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    device_id       VARCHAR(64) UNIQUE NOT NULL, -- Khớp AWS IoT Thing Name
    name            VARCHAR(100) NOT NULL,
    location        VARCHAR(120),
    device_token    TEXT NOT NULL,               -- Lưu dạng hash
    role            VARCHAR(16) NOT NULL DEFAULT 'AUTO'
                    CHECK (role IN ('AUTO', 'IN_ONLY', 'OUT_ONLY')),
    mode            VARCHAR(20) NOT NULL DEFAULT 'IDLE'
                    CHECK (mode IN ('IDLE', 'LIVE_PREVIEW', 'ENROLL', 'ATTENDANCE')),
    is_online       BOOLEAN NOT NULL DEFAULT FALSE,
    flash_level     SMALLINT NOT NULL DEFAULT 0 CHECK (flash_level BETWEEN 0 AND 255),
    wifi_rssi       SMALLINT,
    free_heap_kb    INT,
    avg_fps         REAL,
    avg_latency_ms  REAL,
    last_seen_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_devices_updated_at ON devices;
CREATE TRIGGER trg_devices_updated_at
    BEFORE UPDATE ON devices
    FOR EACH ROW
    EXECUTE FUNCTION set_updated_at();

-- ============================================================================
-- 5. NHẬT KÝ CHẤM CÔNG (attendance_logs)
-- Nguồn dữ liệu gốc duy nhất cho SQL View v_daily_timesheets
-- ============================================================================
CREATE TABLE IF NOT EXISTS attendance_logs (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id            UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    device_id              UUID REFERENCES devices(id) ON DELETE SET NULL,
    scanned_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    work_date              DATE NOT NULL DEFAULT ((NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::DATE),
    event_type             VARCHAR(16) NOT NULL DEFAULT 'AUTO'
                           CHECK (event_type IN ('AUTO', 'CHECK_IN', 'CHECK_OUT')),
    match_score            REAL,
    active_liveness_passed BOOLEAN NOT NULL DEFAULT FALSE,
    active_challenges      JSONB NOT NULL DEFAULT '[]'::jsonb,
    s3_key                 TEXT,
    spoof_status           VARCHAR(20) NOT NULL DEFAULT 'PENDING'
                           CHECK (spoof_status IN ('PENDING', 'REAL', 'NEED_REVIEW', 'SPOOF_DETECTED', 'SKIPPED')),
    spoof_score            REAL,
    spoof_retry_count      SMALLINT NOT NULL DEFAULT 0 CHECK (spoof_retry_count >= 0),
    spoof_checked_at       TIMESTAMPTZ,
    is_valid               BOOLEAN NOT NULL DEFAULT TRUE,
    is_manual              BOOLEAN NOT NULL DEFAULT FALSE,
    manual_by              VARCHAR(80),
    manual_note            TEXT,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_attendance_logs_emp_date
    ON attendance_logs (employee_id, work_date, scanned_at DESC);

CREATE INDEX IF NOT EXISTS idx_attendance_logs_valid_date
    ON attendance_logs (work_date, employee_id)
    WHERE is_valid = TRUE;

CREATE INDEX IF NOT EXISTS idx_attendance_logs_pending_spoof
    ON attendance_logs (created_at ASC)
    WHERE spoof_status = 'PENDING';

-- ============================================================================
-- 6. VI PHẠM & HÀNG ĐỢI CẦN DUYỆT (violations)
-- ============================================================================
CREATE TABLE IF NOT EXISTS violations (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    type               VARCHAR(32) NOT NULL CHECK (type IN (
                           'SPOOF_ATTEMPT',
                           'NEED_REVIEW',
                           'ACTIVE_LIVENESS_FAILED',
                           'UNKNOWN_FACE',
                           'MISSING_CHECKOUT',
                           'CAMERA_OFFLINE'
                       )),
    severity           VARCHAR(16) NOT NULL DEFAULT 'MEDIUM'
                       CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH')),
    status             VARCHAR(24) NOT NULL DEFAULT 'OPEN'
                       CHECK (status IN ('OPEN', 'APPROVED_VALID', 'CONFIRMED_VIOLATION', 'RESOLVED')),
    employee_id        UUID REFERENCES employees(id) ON DELETE CASCADE,
    device_id          UUID REFERENCES devices(id) ON DELETE SET NULL,
    attendance_log_id  UUID REFERENCES attendance_logs(id) ON DELETE CASCADE,
    work_date          DATE NOT NULL DEFAULT ((NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::DATE),
    s3_key             TEXT,
    details            JSONB NOT NULL DEFAULT '{}'::jsonb,
    reviewed_by        VARCHAR(80),
    reviewed_at        TIMESTAMPTZ,
    review_note        TEXT,
    notified_telegram  BOOLEAN NOT NULL DEFAULT FALSE,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_violations_status_type
    ON violations (status, type, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_violations_open_camera_offline
    ON violations (device_id)
    WHERE type = 'CAMERA_OFFLINE' AND status = 'OPEN';

-- Chống tạo trùng MISSING_CHECKOUT cho cùng 1 nhân viên trong cùng 1 ngày
CREATE UNIQUE INDEX IF NOT EXISTS uq_violations_missing_checkout
    ON violations (employee_id, work_date)
    WHERE type = 'MISSING_CHECKOUT';

DROP TRIGGER IF EXISTS trg_violations_updated_at ON violations;
CREATE TRIGGER trg_violations_updated_at
    BEFORE UPDATE ON violations
    FOR EACH ROW
    EXECUTE FUNCTION set_updated_at();

-- ============================================================================
-- 7. CÀI ĐẶT HỆ THỐNG ĐỘNG (system_settings)
-- Không lưu secret/password tại đây
-- ============================================================================
CREATE TABLE IF NOT EXISTS system_settings (
    key         VARCHAR(64) PRIMARY KEY,
    value       JSONB NOT NULL,
    description TEXT,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_system_settings_updated_at ON system_settings;
CREATE TRIGGER trg_system_settings_updated_at
    BEFORE UPDATE ON system_settings
    FOR EACH ROW
    EXECUTE FUNCTION set_updated_at();

-- ============================================================================
-- 8–9. Liên kết Telegram và xác nhận lượt chấm công
-- Đồng bộ với app.identity.bootstrap để nâng cấp các DB đã có.
-- ============================================================================

CREATE TABLE IF NOT EXISTS employee_chat (
    employee_id uuid PRIMARY KEY REFERENCES employees ON DELETE CASCADE,
    binding uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    chat_id bigint UNIQUE CHECK(chat_id > 0),
    label text,
    linked boolean NOT NULL DEFAULT false,
    token_hash text UNIQUE,
    expires timestamptz NOT NULL,
    CHECK (NOT linked OR chat_id IS NOT NULL)
);
CREATE TABLE IF NOT EXISTS scan_receipts (
    log_id uuid PRIMARY KEY REFERENCES attendance_logs ON DELETE CASCADE,
    binding uuid NOT NULL,
    nonce uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    gap double precision,
    status text NOT NULL CHECK(status IN
        ('NOTICE','WAITING','CONFIRMED','PASSED','EXPIRED','DISPUTED','FAILED')),
    expires timestamptz NOT NULL,
    due timestamptz DEFAULT now(),
    attempts int NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS receipts_due ON scan_receipts(due) WHERE due IS NOT NULL;
CREATE INDEX IF NOT EXISTS receipts_live ON scan_receipts(binding,status)
    WHERE status IN ('WAITING','CONFIRMED');

-- ============================================================================
-- SQL VIEW: BẢNG CÔNG NGÀY TÍNH ĐỘNG (v_daily_timesheets)
-- - Chỉ tính trên attendance_logs WHERE is_valid = TRUE
-- - Ngày làm việc: chặn effective_in >= start_time; chặn effective_out <= end_time nếu chưa đạt OT
-- - Không trừ nghỉ trưa
-- - Ngày nghỉ cuối tuần: late = 0, early = 0, toàn bộ work_minutes tính thành overtime_minutes
-- ============================================================================
CREATE OR REPLACE VIEW v_daily_timesheets AS
WITH valid_logs AS (
    SELECT
        al.employee_id,
        al.work_date,
        al.scanned_at,
        al.event_type,
        al.is_manual,
        e.employee_code,
        e.full_name,
        e.department,
        e.shift_id,
        s.name AS shift_name,
        s.start_time,
        s.end_time,
        s.grace_late_minutes,
        s.grace_early_minutes,
        s.ot_threshold_minutes,
        s.min_checkout_gap_minutes,
        s.work_days
    FROM attendance_logs al
    JOIN employees e ON e.id = al.employee_id
    JOIN shifts s ON s.id = e.shift_id
    WHERE al.is_valid = TRUE
),
first_in AS (
    SELECT
        employee_id,
        work_date,
        MIN(scanned_at) FILTER (WHERE event_type IN ('AUTO', 'CHECK_IN')) AS check_in_at,
        COUNT(*)::INT AS punch_count,
        BOOL_OR(is_manual) AS has_manual_entry
    FROM valid_logs
    GROUP BY employee_id, work_date
),
paired AS (
    SELECT
        vl.employee_id,
        vl.employee_code,
        vl.full_name,
        vl.department,
        vl.shift_id,
        vl.shift_name,
        vl.work_date,
        vl.start_time,
        vl.end_time,
        vl.grace_late_minutes,
        vl.grace_early_minutes,
        vl.ot_threshold_minutes,
        vl.min_checkout_gap_minutes,
        vl.work_days,
        fi.check_in_at,
        MAX(vl.scanned_at) FILTER (
            WHERE vl.event_type = 'CHECK_OUT'
               OR (
                   vl.event_type = 'AUTO'
                   AND fi.check_in_at IS NOT NULL
                   AND vl.scanned_at >= fi.check_in_at + make_interval(mins => vl.min_checkout_gap_minutes)
               )
        ) AS check_out_at,
        fi.punch_count,
        fi.has_manual_entry
    FROM valid_logs vl
    JOIN first_in fi
      ON fi.employee_id = vl.employee_id
     AND fi.work_date = vl.work_date
    GROUP BY
        vl.employee_id,
        vl.employee_code,
        vl.full_name,
        vl.department,
        vl.shift_id,
        vl.shift_name,
        vl.work_date,
        vl.start_time,
        vl.end_time,
        vl.grace_late_minutes,
        vl.grace_early_minutes,
        vl.ot_threshold_minutes,
        vl.min_checkout_gap_minutes,
        vl.work_days,
        fi.check_in_at,
        fi.punch_count,
        fi.has_manual_entry
),
calc AS (
    SELECT
        p.*,
        (EXTRACT(ISODOW FROM p.work_date)::SMALLINT = ANY(p.work_days)) AS is_work_day,
        (p.check_in_at AT TIME ZONE 'Asia/Ho_Chi_Minh') AS local_in_ts,
        (p.check_out_at AT TIME ZONE 'Asia/Ho_Chi_Minh') AS local_out_ts,
        (p.work_date + p.start_time) AS shift_start_ts,
        (p.work_date + p.end_time) AS shift_end_ts
    FROM paired p
),
metrics AS (
    SELECT
        c.*,
        CASE
            WHEN NOT c.is_work_day OR c.local_in_ts IS NULL THEN 0
            WHEN c.local_in_ts > (c.shift_start_ts + make_interval(mins => c.grace_late_minutes))
                THEN GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (c.local_in_ts - c.shift_start_ts)) / 60)::INT)
            ELSE 0
        END AS late_minutes,
        CASE
            WHEN NOT c.is_work_day OR c.local_out_ts IS NULL THEN 0
            WHEN c.local_out_ts < (c.shift_end_ts - make_interval(mins => c.grace_early_minutes))
                THEN GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (c.shift_end_ts - c.local_out_ts)) / 60)::INT)
            ELSE 0
        END AS early_leave_minutes,
        CASE
            WHEN c.local_in_ts IS NULL OR c.local_out_ts IS NULL THEN 0
            WHEN NOT c.is_work_day
                THEN GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (c.check_out_at - c.check_in_at)) / 60)::INT)
            WHEN c.local_out_ts > (c.shift_end_ts + make_interval(mins => c.ot_threshold_minutes))
                THEN GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (c.local_out_ts - c.shift_end_ts)) / 60)::INT)
            ELSE 0
        END AS overtime_minutes,
        CASE
            WHEN c.local_in_ts IS NULL OR c.local_out_ts IS NULL THEN 0
            WHEN NOT c.is_work_day
                THEN GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (c.check_out_at - c.check_in_at)) / 60)::INT)
            ELSE GREATEST(
                0,
                FLOOR(
                    EXTRACT(
                        EPOCH FROM (
                            (
                                CASE
                                    WHEN c.local_out_ts > (c.shift_end_ts + make_interval(mins => c.ot_threshold_minutes))
                                        THEN c.local_out_ts
                                    ELSE LEAST(c.local_out_ts, c.shift_end_ts)
                                END
                            ) - GREATEST(c.local_in_ts, c.shift_start_ts)
                        )
                    ) / 60
                )::INT
            )
        END AS work_minutes
    FROM calc c
)
SELECT
    m.employee_id,
    m.employee_code,
    m.full_name,
    m.department,
    m.shift_id,
    m.shift_name,
    m.work_date,
    m.is_work_day,
    m.check_in_at,
    m.check_out_at,
    m.punch_count,
    m.has_manual_entry,
    m.late_minutes,
    m.early_leave_minutes,
    m.overtime_minutes,
    m.work_minutes,
    CASE
        WHEN m.check_in_at IS NOT NULL AND m.check_out_at IS NULL THEN 'MISSING_CHECKOUT'
        WHEN m.check_in_at IS NULL AND m.check_out_at IS NOT NULL THEN 'MISSING_CHECKIN'
        WHEN NOT m.is_work_day THEN 'WEEKEND_OT'
        WHEN m.late_minutes > 0 AND m.early_leave_minutes > 0 THEN 'LATE_AND_EARLY'
        WHEN m.late_minutes > 0 THEN 'LATE'
        WHEN m.early_leave_minutes > 0 THEN 'EARLY_LEAVE'
        ELSE 'PRESENT'
    END AS status
FROM metrics m;

-- ============================================================================
-- SEED DATA MẶC ĐỊNH (Idempotent)
-- ============================================================================

-- 1. Ca làm việc mặc định: Ca Hành Chính (08:00 - 17:00, Thứ 2 - Thứ 6)
INSERT INTO shifts (
    name, start_time, end_time,
    grace_late_minutes, grace_early_minutes,
    ot_threshold_minutes, min_checkout_gap_minutes,
    work_days, is_default
)
VALUES (
    'Ca Hành Chính', '08:00:00', '17:00:00',
    10, 5, 30, 30,
    '{1,2,3,4,5}', TRUE
)
ON CONFLICT (name) DO NOTHING;

-- 2. Cài đặt hệ thống mặc định
INSERT INTO system_settings (key, value, description) VALUES
    ('match_threshold', '0.55'::jsonb, 'Ngưỡng Cosine Similarity tối thiểu để nhận diện nhân viên'),
    ('identity_margin', '0.10'::jsonb, 'Chênh lệch tối thiểu giữa hai nhân viên'),
    ('duplicate_threshold', '0.55'::jsonb, 'Ngưỡng Cosine chặn cứng trùng lặp chéo khi đăng ký khuôn mặt mới'),
    ('min_face_px', '70'::jsonb, 'Kích thước cạnh khuôn mặt tối thiểu (pixel) để xử lý'),
    ('max_faces_per_frame', '3'::jsonb, 'Số lượng khuôn mặt tối đa theo dõi đồng thời trên mỗi khung hình'),
    ('debounce_minutes', '3'::jsonb, 'Thời gian chống ghi đúp giữa các lượt chấm công hợp lệ (phút)'),
    ('debounce_scope', '"GLOBAL"'::jsonb, 'Phạm vi Debounce: GLOBAL (toàn hệ thống) hoặc PER_CAMERA (theo từng camera)'),
    ('enroll_angles', '{
        "frontal_yaw_deg": 15,
        "frontal_pitch_deg": 15,
        "yaw_min": 10,
        "yaw_max": 25,
        "pitch_up_min": 10,
        "pitch_up_max": 25,
        "pitch_down_min": 10,
        "pitch_down_max": 25,
        "deadzone_yaw": 8,
        "deadzone_pitch": 8
    }'::jsonb, 'Ngưỡng góc đầu (độ) cho chế độ đăng ký chuẩn 7 góc và deadzone mũi tên UX'),
    ('liveness_num_actions', '1'::jsonb, 'Số hành động Active Liveness: 0 (tắt để test Passive), 1, hoặc 2'),
    ('liveness_timeout_sec', '8'::jsonb, 'Thời gian chờ tối đa (giây) cho mỗi hành động xoay đầu'),
    ('liveness_yaw_deg', '20'::jsonb, 'Ngưỡng góc quay ngang (trái/phải, độ) để vượt qua Active Liveness'),
    ('liveness_pitch_up_deg', '12'::jsonb, 'Ngưỡng góc ngẩng đầu (độ) để vượt qua Active Liveness'),
    ('liveness_pitch_down_deg', '12'::jsonb, 'Ngưỡng góc cúi đầu (độ) để vượt qua Active Liveness'),
    ('spoof_real_threshold', '0.75'::jsonb, 'Ngưỡng real_score của MiniFASNetV2 xác nhận ảnh thật (REAL)'),
    ('spoof_fake_threshold', '0.45'::jsonb, 'Ngưỡng real_score dưới mức này bị đánh dấu giả mạo (SPOOF_DETECTED)'),
        ('telegram_alerts', '{
        "enabled": true,
        "spoof": true,
        "offline": true,
        "unknown": true,
        "liveness_fail": true,
        "unknown_alert_cooldown_sec": 30
    }'::jsonb, 'Cấu hình bật/tắt độc lập 4 loại cảnh báo Telegram và cooldown chống spam'),
    ('daily_email_report', '{
        "enabled": true,
        "send_time": "23:59",
        "recipients": []
    }'::jsonb, 'Cấu hình giờ gửi và danh sách email nhận báo cáo tổng hợp cuối ngày')
ON CONFLICT (key) DO NOTHING;