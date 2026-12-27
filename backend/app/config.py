"""
Cấu hình môi trường (đọc động từ env để pytest monkeypatch luôn có hiệu lực)
và 16 khóa cài đặt mặc định đồng bộ với db/init.sql & conftest.py.
"""

from __future__ import annotations

import copy
import os
from dataclasses import dataclass
from typing import Any
from zoneinfo import ZoneInfo

VN_TZ = ZoneInfo("Asia/Ho_Chi_Minh")

DEFAULT_SETTINGS: dict[str, Any] = {
    "match_threshold": 0.55,
    "duplicate_threshold": 0.60,
    "min_face_px": 70,
    "max_faces_per_frame": 3,
    "debounce_minutes": 3,
    "debounce_scope": "GLOBAL",
    "enroll_angles": {
        "frontal_yaw_deg": 15,
        "frontal_pitch_deg": 15,
        "yaw_min": 10,
        "yaw_max": 25,
        "pitch_up_min": 10,
        "pitch_up_max": 25,
        "pitch_down_min": 10,
        "pitch_down_max": 25,
        "deadzone_yaw": 8,
        "deadzone_pitch": 8,
    },
    "liveness_num_actions": 1,
    "liveness_timeout_sec": 8,
    "liveness_yaw_deg": 20,
    "liveness_pitch_up_deg": 12,
    "liveness_pitch_down_deg": 12,
    "spoof_real_threshold": 0.75,
    "spoof_fake_threshold": 0.45,
    "telegram_alerts": {
        "enabled": True,
        "spoof": True,
        "offline": True,
        "unknown": True,
        "liveness_fail": True,
        "unknown_alert_cooldown_sec": 30,
    },
    "daily_email_report": {
        "enabled": True,
        "send_time": "23:59",
        "recipients": [],
    },
}


def get_spoof_model_name() -> str:
    name = os.getenv("SPOOF_MODEL", "minifasnetv2").strip().lower()
    if name not in ("minifasnetv2", "mobilenetv3_cdc"):
        raise ValueError("SPOOF_MODEL phải là minifasnetv2 hoặc mobilenetv3_cdc.")
    return name


def get_default_settings() -> dict[str, Any]:
    return copy.deepcopy(DEFAULT_SETTINGS)


@dataclass(frozen=True)
class AppConfig:
    tz: str
    log_level: str
    database_url: str

    # Bảo mật
    admin_username: str
    admin_password_hash: str
    jwt_secret: str
    jwt_expire_hours: int
    internal_secret: str
    internal_api_url: str

    # AI weights
    weights_dir: str
    spoof_model: str

    # Chuyển đổi adapter Local <-> AWS
    storage_backend: str
    local_storage_dir: str
    queue_backend: str
    mqtt_backend: str
    mqtt_host: str
    mqtt_port: int
    notify_backend: str

    # AWS Production & cảnh báo (dùng ở GĐ 6)
    aws_region: str
    s3_bucket: str
    sqs_queue_url: str
    iot_endpoint: str
    iot_client_id: str
    iot_root_ca_path: str
    iot_cert_path: str
    iot_private_key_path: str
    telegram_bot_token: str
    telegram_chat_id: str
    ses_sender_email: str
    
    # PolyProtect (IEEE TIFS 2022)
    polyprotect_enabled: bool
    polyprotect_master_key: str
    polyprotect_m: int
    polyprotect_overlap: int


def get_config() -> AppConfig:
    """Đọc biến môi trường trực tiếp mỗi lần gọi để an toàn với pytest monkeypatch."""
    return AppConfig(
        tz=os.getenv("TZ", "Asia/Ho_Chi_Minh"),
        log_level=os.getenv("LOG_LEVEL", "INFO"),
        database_url=os.getenv(
            "DATABASE_URL",
            "postgresql://postgres:postgres@localhost:5432/attendance_db",
        ),
        admin_username=os.getenv("ADMIN_USERNAME", "admin"),
        admin_password_hash=os.getenv("ADMIN_PASSWORD_HASH", ""),
        jwt_secret=os.getenv("JWT_SECRET", "dev-insecure-jwt-secret-change-me"),
        jwt_expire_hours=int(os.getenv("JWT_EXPIRE_HOURS", "24")),
        internal_secret=os.getenv("INTERNAL_SECRET", "dev-internal-secret-change-me"),
        internal_api_url=os.getenv("INTERNAL_API_URL", "http://api:8000"),
        weights_dir=os.getenv("WEIGHTS_DIR", "/app/weights"),
        spoof_model=get_spoof_model_name(),
        storage_backend=os.getenv("STORAGE_BACKEND", "local").strip().lower(),
        local_storage_dir=os.getenv("LOCAL_STORAGE_DIR", "/app/local_storage"),
        queue_backend=os.getenv("QUEUE_BACKEND", "local").strip().lower(),
        mqtt_backend=os.getenv("MQTT_BACKEND", "local").strip().lower(),
        mqtt_host=os.getenv("MQTT_HOST", "mosquitto"),
        mqtt_port=int(os.getenv("MQTT_PORT", "1883")),
        notify_backend=os.getenv("NOTIFY_BACKEND", "console").strip().lower(),
        aws_region=os.getenv("AWS_REGION", "ap-southeast-1"),
        s3_bucket=os.getenv("S3_BUCKET", ""),
        sqs_queue_url=os.getenv("SQS_QUEUE_URL", ""),
        iot_endpoint=os.getenv("IOT_ENDPOINT", ""),
        iot_client_id=os.getenv("IOT_CLIENT_ID", "ec2-backend"),
        iot_root_ca_path=os.getenv("IOT_ROOT_CA_PATH", "/app/certs/AmazonRootCA1.pem"),
        iot_cert_path=os.getenv("IOT_CERT_PATH", "/app/certs/backend.cert.pem"),
        iot_private_key_path=os.getenv("IOT_PRIVATE_KEY_PATH", "/app/certs/backend.private.key"),
        telegram_bot_token=os.getenv("TELEGRAM_BOT_TOKEN", ""),
        telegram_chat_id=os.getenv("TELEGRAM_CHAT_ID", ""),
        ses_sender_email=os.getenv("SES_SENDER_EMAIL", ""),
        
        polyprotect_enabled=os.getenv("POLYPROTECT_ENABLED", "false").strip().lower() in ("1", "true", "yes"),
        polyprotect_master_key=os.getenv(
            "POLYPROTECT_MASTER_KEY",
            os.getenv("JWT_SECRET", "dev-polyprotect-master-key-change-me"),
        ),
        polyprotect_m=int(os.getenv("POLYPROTECT_M", "5")),
        polyprotect_overlap=int(os.getenv("POLYPROTECT_OVERLAP", "2")),
    )