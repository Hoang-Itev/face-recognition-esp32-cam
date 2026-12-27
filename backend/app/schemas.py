"""Pydantic v2 schemas dùng chung cho REST API, WebSocket & Worker webhook."""

from __future__ import annotations

import uuid
from datetime import date, datetime, time
from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator, model_validator

DeviceRole = Literal["AUTO", "IN_ONLY", "OUT_ONLY"]
DeviceMode = Literal["IDLE", "LIVE_PREVIEW", "ENROLL", "ATTENDANCE"]
PreviewSubMode = Literal["RECOG_TEST", "SPOOF_TEST"]
PoseType = Literal["FRONTAL", "LEFT", "RIGHT", "UP", "DOWN", "FREE"]
EventType = Literal["AUTO", "CHECK_IN", "CHECK_OUT"]
SpoofStatus = Literal["PENDING", "REAL", "NEED_REVIEW", "SPOOF_DETECTED", "SKIPPED"]
ViolationType = Literal[
    "SPOOF_ATTEMPT",
    "NEED_REVIEW",
    "ACTIVE_LIVENESS_FAILED",
    "UNKNOWN_FACE",
    "MISSING_CHECKOUT",
    "CAMERA_OFFLINE",
]
ViolationStatus = Literal["OPEN", "APPROVED_VALID", "CONFIRMED_VIOLATION", "RESOLVED"]
DebounceScope = Literal["GLOBAL", "PER_CAMERA"]


# ---------------------------------------------------------------------------
# Auth & Chung
# ---------------------------------------------------------------------------
class LoginRequest(BaseModel):
    username: str = Field(..., min_length=1, max_length=80)
    password: str = Field(..., min_length=1, max_length=128)


class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    expires_in: int
    username: str


class HealthResponse(BaseModel):
    status: str = "ok"
    db_ok: bool = True
    storage_backend: str
    queue_backend: str
    mqtt_backend: str
    notify_backend: str


class MessageResponse(BaseModel):
    message: str


# ---------------------------------------------------------------------------
# Shifts (chỉ ca trong ngày: end_time > start_time)
# ---------------------------------------------------------------------------
class ShiftBase(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)
    start_time: time
    end_time: time
    grace_late_minutes: int = Field(default=10, ge=0)
    grace_early_minutes: int = Field(default=5, ge=0)
    ot_threshold_minutes: int = Field(default=30, ge=0)
    min_checkout_gap_minutes: int = Field(default=30, ge=1)
    work_days: list[int] = Field(default_factory=lambda: [1, 2, 3, 4, 5])
    is_default: bool = False

    @field_validator("work_days")
    @classmethod
    def validate_work_days(cls, v: list[int]) -> list[int]:
        for d in v:
            if d < 1 or d > 7:
                raise ValueError("work_days chỉ chấp nhận giá trị 1..7 (1=Thứ 2, 7=CN)")
        return sorted(set(v))

    @model_validator(mode="after")
    def validate_same_day(self) -> "ShiftBase":
        if self.end_time <= self.start_time:
            raise ValueError("Chỉ hỗ trợ ca trong ngày (end_time phải lớn hơn start_time)")
        return self


class ShiftCreate(ShiftBase):
    pass


class ShiftUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=80)
    start_time: time | None = None
    end_time: time | None = None
    grace_late_minutes: int | None = Field(default=None, ge=0)
    grace_early_minutes: int | None = Field(default=None, ge=0)
    ot_threshold_minutes: int | None = Field(default=None, ge=0)
    min_checkout_gap_minutes: int | None = Field(default=None, ge=1)
    work_days: list[int] | None = None
    is_default: bool | None = None

    @field_validator("work_days")
    @classmethod
    def validate_work_days(cls, v: list[int] | None) -> list[int] | None:
        if v is None:
            return None
        for d in v:
            if d < 1 or d > 7:
                raise ValueError("work_days chỉ chấp nhận giá trị 1..7")
        return sorted(set(v))


class ShiftOut(ShiftBase):
    id: int
    created_at: datetime
    updated_at: datetime


# ---------------------------------------------------------------------------
# Employees & Embeddings
# ---------------------------------------------------------------------------
class EmployeeCreate(BaseModel):
    employee_code: str = Field(..., min_length=1, max_length=30)
    full_name: str = Field(..., min_length=1, max_length=120)
    department: str | None = Field(default=None, max_length=80)
    email: str | None = Field(default=None, max_length=120)
    phone: str | None = Field(default=None, max_length=20)
    shift_id: int | None = None
    is_active: bool = True


class EmployeeUpdate(BaseModel):
    full_name: str | None = Field(default=None, min_length=1, max_length=120)
    department: str | None = Field(default=None, max_length=80)
    email: str | None = Field(default=None, max_length=120)
    phone: str | None = Field(default=None, max_length=20)
    shift_id: int | None = None
    is_active: bool | None = None


class EmployeeOut(BaseModel):
    id: uuid.UUID
    employee_code: str
    full_name: str
    department: str | None = None
    email: str | None = None
    phone: str | None = None
    shift_id: int
    avatar_s3_key: str | None = None
    avatar_url: str | None = None
    is_enrolled: bool
    enrolled_count: int
    is_active: bool
    created_at: datetime
    updated_at: datetime


class EmbeddingOut(BaseModel):
    id: uuid.UUID
    employee_id: uuid.UUID
    pose_type: PoseType
    s3_key: str
    image_url: str | None = None
    yaw_deg: float | None = None
    pitch_deg: float | None = None
    created_at: datetime


# ---------------------------------------------------------------------------
# Devices (ESP32-CAM)
# ---------------------------------------------------------------------------
class DeviceCreate(BaseModel):
    device_id: str = Field(..., min_length=2, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")
    name: str = Field(..., min_length=1, max_length=100)
    location: str | None = Field(default=None, max_length=120)
    role: DeviceRole = "AUTO"


class DeviceUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    location: str | None = Field(default=None, max_length=120)
    role: DeviceRole | None = None


class DeviceCommandRequest(BaseModel):
    kiosk_session: str | None = Field(default=None, min_length=8, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")
    release: bool = False
    mode: DeviceMode | None = None
    preview_submode: PreviewSubMode | None = None
    flash_level: int | None = Field(default=None, ge=0, le=255)
    action: Literal["SET_MODE", "SET_FLASH", "FLASH", "SNAPSHOT", "REBOOT"] = "SET_MODE"

class DeviceOut(BaseModel):
    id: uuid.UUID
    device_id: str
    name: str
    location: str | None = None
    role: DeviceRole
    mode: DeviceMode
    is_online: bool
    flash_level: int
    wifi_rssi: int | None = None
    free_heap_kb: int | None = None
    avg_fps: float | None = None
    avg_latency_ms: float | None = None
    last_seen_at: datetime | None = None
    created_at: datetime
    updated_at: datetime


# ---------------------------------------------------------------------------
# Attendance & Timesheets
# ---------------------------------------------------------------------------
class ManualAttendanceCreate(BaseModel):
    employee_id: uuid.UUID
    work_date: date | None = None
    scanned_at: datetime
    event_type: EventType = "CHECK_OUT"
    manual_note: str = Field(..., min_length=1, max_length=500)

    @field_validator("manual_note")
    @classmethod
    def validate_note_not_blank(cls, v: str) -> str:
        s = v.strip()
        if not s:
            raise ValueError("manual_note bắt buộc và không được để trống")
        return s


class AttendanceValidityUpdate(BaseModel):
    is_valid: bool
    manual_note: str | None = Field(default=None, max_length=500)


class AttendanceLogOut(BaseModel):
    id: uuid.UUID
    employee_id: uuid.UUID
    device_id: uuid.UUID | None = None
    scanned_at: datetime
    work_date: date
    event_type: EventType
    match_score: float | None = None
    active_liveness_passed: bool
    active_challenges: list[str] = Field(default_factory=list)
    s3_key: str | None = None
    image_url: str | None = None
    spoof_status: SpoofStatus
    spoof_score: float | None = None
    spoof_retry_count: int = 0
    spoof_checked_at: datetime | None = None
    is_valid: bool
    is_manual: bool
    manual_by: str | None = None
    manual_note: str | None = None
    created_at: datetime


class DailyTimesheetOut(BaseModel):
    employee_id: uuid.UUID
    employee_code: str
    full_name: str
    department: str | None = None
    shift_id: int
    shift_name: str
    work_date: date
    is_work_day: bool
    check_in_at: datetime | None = None
    check_out_at: datetime | None = None
    punch_count: int
    has_manual_entry: bool
    late_minutes: int
    early_leave_minutes: int
    overtime_minutes: int
    work_minutes: int
    status: str


# ---------------------------------------------------------------------------
# Violations
# ---------------------------------------------------------------------------
class ViolationReviewRequest(BaseModel):
    action: str = Field(..., min_length=1, max_length=32)
    review_note: str | None = Field(default=None, max_length=500)
    checkout_time: str | None = None

class ViolationOut(BaseModel):
    id: uuid.UUID
    type: ViolationType
    severity: Literal["LOW", "MEDIUM", "HIGH"]
    status: ViolationStatus
    employee_id: uuid.UUID | None = None
    device_id: uuid.UUID | None = None
    attendance_log_id: uuid.UUID | None = None
    work_date: date
    s3_key: str | None = None
    image_url: str | None = None
    details: dict[str, Any] = Field(default_factory=dict)
    reviewed_by: str | None = None
    reviewed_at: datetime | None = None
    review_note: str | None = None
    notified_telegram: bool = False
    created_at: datetime
    updated_at: datetime


# ---------------------------------------------------------------------------
# Settings & Internal Event Webhook
# ---------------------------------------------------------------------------
class SettingsUpdateRequest(BaseModel):
    updates: dict[str, Any] = Field(..., min_length=1)

    @field_validator("updates")
    @classmethod
    def validate_known_ranges(cls, v: dict[str, Any]) -> dict[str, Any]:
        if "liveness_num_actions" in v and v["liveness_num_actions"] not in (0, 1, 2):
            raise ValueError("liveness_num_actions chỉ nhận 0, 1 hoặc 2")
        if "debounce_scope" in v and v["debounce_scope"] not in ("GLOBAL", "PER_CAMERA"):
            raise ValueError("debounce_scope chỉ nhận GLOBAL hoặc PER_CAMERA")
        if "match_threshold" in v and not (0.0 < float(v["match_threshold"]) <= 1.0):
            raise ValueError("match_threshold phải nằm trong (0, 1]")
        if "duplicate_threshold" in v and not (0.0 < float(v["duplicate_threshold"]) <= 1.0):
            raise ValueError("duplicate_threshold phải nằm trong (0, 1]")
        return v


class InternalEventPayload(BaseModel):
    event_type: str
    device_id: str | None = None
    payload: dict[str, Any] = Field(default_factory=dict)
    data: dict[str, Any] = Field(default_factory=dict)