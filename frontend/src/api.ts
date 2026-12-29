export type DeviceRole = "AUTO" | "IN_ONLY" | "OUT_ONLY";
export type DeviceMode = "IDLE" | "LIVE_PREVIEW" | "ENROLL" | "ATTENDANCE";
export type PreviewSubMode = "RECOG_TEST" | "SPOOF_TEST";
export type PoseType = "FRONTAL" | "LEFT" | "RIGHT" | "UP" | "DOWN" | "FREE";
export type EventType = "AUTO" | "CHECK_IN" | "CHECK_OUT";
export type SpoofStatus = "PENDING" | "REAL" | "NEED_REVIEW" | "SPOOF_DETECTED" | "SKIPPED";
export type ViolationType =
  | "SPOOF_ATTEMPT"
  | "NEED_REVIEW"
  | "ACTIVE_LIVENESS_FAILED"
  | "UNKNOWN_FACE"
  | "MISSING_CHECKOUT"
  | "CAMERA_OFFLINE";
export type ViolationStatus = "OPEN" | "APPROVED_VALID" | "CONFIRMED_VIOLATION" | "RESOLVED";
export type DebounceScope = "GLOBAL" | "PER_CAMERA";

export type TabKey =
  | "dashboard"
  | "kiosk"
  | "violations"
  | "attendance"
  | "employees"
  | "shifts"
  | "devices"
  | "settings";

export interface TokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  username: string;
}

export interface HealthResponse {
  status: string;
  db_ok: boolean;
  spoof_model?: SpoofModel;
  storage_backend: string;
  queue_backend: string;
  mqtt_backend: string;
  notify_backend: string;
}

export interface Shift {
  id: number;
  name: string;
  start_time: string;
  end_time: string;
  grace_late_minutes: number;
  grace_early_minutes: number;
  ot_threshold_minutes: number;
  min_checkout_gap_minutes: number;
  work_days: number[];
  is_default: boolean;
  created_at: string;
  updated_at: string;
}

export interface Employee {
  id: string;
  employee_code: string;
  full_name: string;
  department: string | null;
  email: string | null;
  phone: string | null;
  shift_id: number;
  shift_name?: string;
  avatar_s3_key: string | null;
  avatar_url: string | null;
  is_enrolled: boolean;
  enrolled_count: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface Embedding {
  id: string;
  employee_id: string;
  pose_type: PoseType;
  s3_key: string;
  image_url: string | null;
  yaw_deg: number | null;
  pitch_deg: number | null;
  created_at: string;
}

export interface Device {
  id: string;
  device_id: string;
  name: string;
  location: string | null;
  role: DeviceRole;
  mode: DeviceMode;
  is_online: boolean;
  flash_level: number;
  wifi_rssi: number | null;
  free_heap_kb: number | null;
  avg_fps: number | null;
  avg_latency_ms: number | null;
  last_seen_at: string | null;
  created_at: string;
  updated_at: string;
  device_token_plain?: string;
}

export interface AttendanceLog {
  day_role?: "CHECK_IN" | "CHECK_OUT" | "INTERMEDIATE" | null;
  has_checkout?: boolean;
  review_status?: ViolationStatus | null;
  identity_status?: string | null;
  id: string;
  employee_id: string;
  employee_code?: string;
  full_name?: string;
  device_id: string | null;
  device_code?: string | null;
  scanned_at: string;
  work_date: string;
  event_type: EventType;
  match_score: number | null;
  active_liveness_passed: boolean;
  active_challenges: string[];
  s3_key: string | null;
  image_url: string | null;
  spoof_status: SpoofStatus;
  spoof_score: number | null;
  spoof_retry_count: number;
  spoof_checked_at: string | null;
  is_valid: boolean;
  is_manual: boolean;
  manual_by: string | null;
  manual_note: string | null;
  created_at: string;
}

export interface DailyTimesheet {
  display_status?: string;
  provisional?: boolean;
  employee_id: string;
  employee_code: string;
  full_name: string;
  department: string | null;
  shift_id: number;
  shift_name: string;
  work_date: string;
  is_work_day: boolean;
  check_in_at: string | null;
  check_out_at: string | null;
  punch_count: number;
  has_manual_entry: boolean;
  late_minutes: number;
  early_leave_minutes: number;
  overtime_minutes: number;
  work_minutes: number;
  status: string;
}

export interface AbsentEmployee {
  employee_id: string;
  employee_code: string;
  full_name: string;
  department: string | null;
  shift_id: number;
  shift_name: string;
}

export interface Violation {
  id: string;
  type: ViolationType;
  severity: "LOW" | "MEDIUM" | "HIGH";
  status: ViolationStatus;
  employee_id: string | null;
  employee_code?: string | null;
  full_name?: string | null;
  avatar_s3_key?: string | null;
  avatar_url?: string | null;
  device_id: string | null;
  device_code?: string | null;
  attendance_log_id: string | null;
  match_score?: number | null;
  spoof_score?: number | null;
  spoof_status?: SpoofStatus | null;
  log_is_valid?: boolean | null;
  work_date: string;
  s3_key: string | null;
  image_url: string | null;
  details: Record<string, unknown>;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_note: string | null;
  notified_telegram: boolean;
  created_at: string;
  updated_at?: string;
}

export interface DashboardSummary {
  work_date: string;
  present_count: number;
  late_count: number;
  absent_count: number;
  open_violations_count: number;
  devices: Array<{
    device_id: string;
    name: string;
    mode: DeviceMode;
    is_online: boolean;
    avg_fps: number | null;
    avg_latency_ms: number | null;
    last_seen_at: string | null;
  }>;
  recent_logs: Array<{
    id: string;
    employee_id: string;
    full_name: string;
    employee_code: string;
    scanned_at: string;
    event_type: EventType;
    spoof_status: SpoofStatus;
    identity_status?: string | null;
    is_valid: boolean;
  }>;
  weekly_chart: Array<{
    work_date: string;
    present_count: number;
    late_count: number;
  }>;
}

export interface EnrollAnglesSettings {
  frontal_yaw_deg: number;
  frontal_pitch_deg: number;
  yaw_min: number;
  yaw_max: number;
  pitch_up_min: number;
  pitch_up_max: number;
  pitch_down_min: number;
  pitch_down_max: number;
  deadzone_yaw: number;
  deadzone_pitch: number;
}

export interface TelegramAlertsSettings {
  enabled: boolean;
  spoof: boolean;
  offline: boolean;
  unknown: boolean;
  liveness_fail: boolean;
  unknown_alert_cooldown_sec: number;
}

export interface DailyEmailReportSettings {
  enabled: boolean;
  send_time: string;
  recipients: string[];
}

export type SpoofModel = "minifasnetv2" | "mobilenetv3_cdc";

export interface TelegramStatus {
  enabled: boolean; linked: boolean; label: string | null; binding: string | null;
}
export interface Trial {
  state: "idle"|"clear"|"warning"|"blocked"|"testing"|"passed"|"failed";
  nearest?: {name:string; code:string; score:number};
  results: {own:number; other:number|null; ok:boolean}[];
  hint: string;
}
export interface SystemSettings {
  duplicate_threshold: number;
  identity_margin: number;
  spoof_model?: SpoofModel;
  spoof_profiles?: Record<SpoofModel, { fake: number; real: number }>;
  match_threshold: number;
  min_face_px: number;
  max_faces_per_frame: number;
  debounce_minutes: number;
  debounce_scope: DebounceScope;
  enroll_angles: EnrollAnglesSettings;
  liveness_num_actions: 0 | 1 | 2;
  liveness_timeout_sec: number;
  liveness_yaw_deg: number;
  liveness_pitch_up_deg: number;
  liveness_pitch_down_deg: number;
  spoof_real_threshold: number;
  spoof_fake_threshold: number;
  telegram_alerts: TelegramAlertsSettings;
  daily_email_report: DailyEmailReportSettings;
  [key: string]: unknown;
}

export interface KioskBox {
  employee_id?: string | null;
  track_id?: number;
  bbox: [number, number, number, number];
  state?: string;
  instruction?: string;
  arrow_dir?: string;
  target_action?: string;
  employee_name?: string;
  employee_code?: string;
  match_score?: number;
  real_score?: number;
  spoof_label?: "REAL" | "NEED_REVIEW" | "SPOOF" | string;
  yaw?: number;
  pitch?: number;
  roll?: number;
  message?: string;
  outcome?: string;
  landmarks?: Array<[number, number]>;
}

export interface EnrollGuideOverlay {
  trial?: Trial;
  captured?: boolean;
  pose_type?: PoseType | null;
  captured_count: number;
  target_count?: number;
  counts?: Record<string, number>;
  next_pose?: PoseType | null;
  arrow_dir?: string;
  yaw?: number;
  pitch?: number;
  is_complete?: boolean;
  warning?: string;
  instruction?: string;
  error?: string;
  boxes?: KioskBox[];
}

export interface KioskOverlay {
  face_count?: number;
  preparing?: boolean;
  frame_seq: number;
  mode: DeviceMode;
  preview_submode?: PreviewSubMode;
  fps?: number;
  latency_ms?: number;
  enroll_guide?: EnrollGuideOverlay;
  boxes: KioskBox[];
}

export interface DashboardEvent {
  event_type: "ATTENDANCE_RECORDED" | "SPOOF_UPDATED" | "VIOLATION_CREATED" | "DEVICE_STATUS" | string;
  payload: Record<string, unknown>;
  receivedAt: number;
}

export interface DuplicateConflictDetail {
  message: string;
  duplicate_employee_id: string;
  duplicate_employee_code: string;
  duplicate_full_name: string;
  duplicate_avatar_url: string | null;
  score: number;
  threshold: number;
}

export class ApiError extends Error {
  status: number;
  detail: unknown;

  constructor(status: number, message: string, detail?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
  }
}

const TOKEN_KEY = "optical_studio_jwt";
const USER_KEY = "optical_studio_user";

export const API_BASE = (import.meta.env.VITE_API_BASE_URL || "").replace(/\/$/, "");
export const WS_BASE = (import.meta.env.VITE_WS_BASE_URL || "").replace(/\/$/, "");

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function getStoredUsername(): string {
  return localStorage.getItem(USER_KEY) || "admin";
}

export function setAuthSession(token: string, username: string): void {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, username);
}

export function clearAuthSession(): void {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
  clearMediaCache();
}

let unauthorizedHandler: (() => void) | null = null;
export function onUnauthorized(cb: () => void): void {
  unauthorizedHandler = cb;
}

export function buildWsUrl(path: string): string {
  const token = getToken();
  const sep = path.includes("?") ? "&" : "?";
  const authPath = token ? `${path}${sep}token=${encodeURIComponent(token)}` : path;
  if (WS_BASE) {
    return `${WS_BASE}${authPath}`;
  }
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}${authPath}`;
}

export function parseKioskBinaryPacket(buffer: ArrayBuffer): {
  overlay: KioskOverlay;
  jpegBlob: Blob;
} | null {
  if (buffer.byteLength < 8) return null;
  const view = new DataView(buffer);
  const jsonLen = view.getUint32(0, true);
  if (jsonLen <= 0 || 4 + jsonLen > buffer.byteLength) return null;
  const jsonBytes = new Uint8Array(buffer, 4, jsonLen);
  const jsonText = new TextDecoder("utf-8").decode(jsonBytes);
  const overlay = JSON.parse(jsonText) as KioskOverlay;
  const jpegBytes = new Uint8Array(buffer, 4 + jsonLen);
  const jpegBlob = new Blob([jpegBytes], { type: "image/jpeg" });
  return { overlay, jpegBlob };
}

function extractErrorMessage(detail: unknown, fallback: string): string {
  if (typeof detail === "string" && detail.trim()) return detail;
  if (detail && typeof detail === "object") {
    const obj = detail as Record<string, unknown>;
    if (typeof obj.message === "string" && obj.message.trim()) return obj.message;
  }
  if (Array.isArray(detail) && detail.length > 0) {
    const first = detail[0] as Record<string, unknown>;
    if (typeof first?.msg === "string") return first.msg;
  }
  return fallback;
}

async function request<T>(
  path: string,
  options: RequestInit = {},
  { skipAuth = false }: { skipAuth?: boolean } = {}
): Promise<T> {
  const headers = new Headers(options.headers || {});
  if (!skipAuth) {
    const token = getToken();
    if (token) headers.set("Authorization", `Bearer ${token}`);
  }
  if (
    options.body &&
    !(options.body instanceof FormData) &&
    !headers.has("Content-Type")
  ) {
    headers.set("Content-Type", "application/json");
  }

  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
  });

  if (res.status === 401 && !skipAuth) {
    clearAuthSession();
    unauthorizedHandler?.();
  }

  if (!res.ok) {
    let detail: unknown = null;
    try {
      const json = await res.json();
      detail = json?.detail ?? json;
    } catch {
      try {
        detail = await res.text();
      } catch {
        detail = null;
      }
    }
    throw new ApiError(res.status, extractErrorMessage(detail, `Lỗi HTTP ${res.status}`), detail);
  }

  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

async function requestBlob(path: string): Promise<Blob> {
  const headers = new Headers();
  const token = getToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);

  const res = await fetch(`${API_BASE}${path}`, { headers });
  if (res.status === 401) {
    clearAuthSession();
    unauthorizedHandler?.();
  }
  if (!res.ok) {
    let detail: unknown = null;
    try {
      const json = await res.json();
      detail = json?.detail ?? json;
    } catch {
      detail = null;
    }
    throw new ApiError(res.status, extractErrorMessage(detail, `Lỗi tải dữ liệu (${res.status})`), detail);
  }
  return await res.blob();
}

// Cache ObjectURL cho ảnh local có JWT (/api/v1/media/...)
const mediaBlobCache = new Map<string, string>();

// Reuse the same signed URL briefly so the browser can reuse a decoded photo
// on tab changes. Only the signature changes for these immutable object keys.
const signedPhotos = new Map<string, {url: string; until: number}>();

function photoUrl(raw: string): string {
  if (!raw.startsWith("https://")) return raw;
  const url = new URL(raw);
  if (!url.hostname.endsWith(".amazonaws.com") || !url.searchParams.has("X-Amz-Signature")) return raw;
  const now = Date.now();
  const key = url.origin + url.pathname + "|" + (url.searchParams.get("versionId") || "");
  const cached = signedPhotos.get(key);
  if (cached && now < cached.until) return cached.url;
  const time = url.searchParams.get("X-Amz-Date") || "";
  const stamp = Date.parse(time.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"));
  const expires = stamp + Number(url.searchParams.get("X-Amz-Expires")) * 1000;
  if (expires > now + 15000) {
    if (signedPhotos.size >= 256) signedPhotos.delete(signedPhotos.keys().next().value!);
    signedPhotos.set(key, {url: raw, until: Math.min(now+60000, expires-15000)});
  }
  return raw;
}

export function clearMediaCache(): void {
  signedPhotos.clear();
  for (const url of mediaBlobCache.values()) {
    URL.revokeObjectURL(url);
  }
  mediaBlobCache.clear();
}

export async function resolveAuthImageUrl(rawUrl: string): Promise<string> {
  if (!rawUrl) return "";
  // S3 Presigned URL hoặc data URL dùng trực tiếp
  if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://") || rawUrl.startsWith("data:") || rawUrl.startsWith("blob:")) {
    if (!rawUrl.includes("/api/v1/media/")) return photoUrl(rawUrl);
  }
  const cached = mediaBlobCache.get(rawUrl);
  if (cached) return cached;

  const fullPath = rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`;
  const blob = await requestBlob(fullPath);
  const objUrl = URL.createObjectURL(blob);
  mediaBlobCache.set(rawUrl, objUrl);
  return objUrl;
}

function toQuery(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v).trim() !== "") {
      sp.set(k, String(v));
    }
  }
  const str = sp.toString();
  return str ? `?${str}` : "";
}

export const api = {
  telegramStatus: (id:string) => request<TelegramStatus>(`/api/v1/employees/${id}/telegram`),
  startTelegram: (id:string) => request<{qr:string;binding:string}>(`/api/v1/employees/${id}/telegram/start`,{method:"POST"}),
  manageTelegram: (id:string,op:"confirm"|"remove",binding:string) =>
    request<TelegramStatus>(`/api/v1/employees/${id}/telegram/${op}?binding=${binding}`,{method:"POST"}),
  checkEnrollment: (id:string,device_id:string,preview_token:string,test=false) =>
    request<Trial>(`/api/v1/employees/${id}/enroll/check?test=${test}`,{
      method:"POST",body:JSON.stringify({device_id,preview_token})}),
  verification: (id:string) => request<{status:string;spoof_status:string;is_valid:boolean;seconds:number}>(
    `/api/v1/attendance/verification/${id}`),
  // Public & Auth
  health: () => request<HealthResponse>("/api/v1/health", {}, { skipAuth: true }),
  login: (username: string, password: string) =>
    request<TokenResponse>(
      "/api/v1/auth/login",
      { method: "POST", body: JSON.stringify({ username, password }) },
      { skipAuth: true }
    ),

  // Tab 1: Dashboard
  dashboardSummary: (targetDate?: string) =>
    request<DashboardSummary>(`/api/v1/dashboard/summary${toQuery({ target_date: targetDate })}`),

  // Tab 5: Employees & Enroll
  listEmployees: () => request<Employee[]>("/api/v1/employees"),
  createEmployee: (body: {
    employee_code: string;
    full_name: string;
    department?: string | null;
    email?: string | null;
    phone?: string | null;
    shift_id?: number | null;
    is_active?: boolean;
  }) => request<Employee>("/api/v1/employees", { method: "POST", body: JSON.stringify(body) }),
  updateEmployee: (
    id: string,
    body: Partial<{
      full_name: string;
      department: string | null;
      email: string | null;
      phone: string | null;
      shift_id: number;
      is_active: boolean;
    }>
  ) => request<Employee>(`/api/v1/employees/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  deleteEmployee: (id: string) =>
    request<{ deleted: boolean; removed_files: number }>(`/api/v1/employees/${id}`, {
      method: "DELETE",
    }),
  listEmbeddings: (employeeId: string) =>
    request<Embedding[]>(`/api/v1/employees/${employeeId}/embeddings`),
  enrollPreview: (employeeId: string, device_id: string, force: boolean, preview_token?: string) =>
    request<{preview_token: string; previous: DeviceMode}>(`/api/v1/employees/${employeeId}/enroll/preview`,
      {method: "POST", body: JSON.stringify({device_id, force, preview_token})}),
  enrollSamples: (employeeId: string, device_id: string, preview_token: string) =>
    request<string[]>(`/api/v1/employees/${employeeId}/enroll/samples`,
      {method: "POST", body: JSON.stringify({device_id, preview_token})}),
  enrollStart: (employeeId: string, body: { device_id: string; free_mode: boolean; force?: boolean; preview_token?: string }) =>
    request<{ status: string; device_id: string; employee_id: string; free_mode: boolean; timeout_sec: number }>(
      `/api/v1/employees/${employeeId}/enroll/start`,
      { method: "POST", body: JSON.stringify(body) }
    ),
  enrollConfirm: (employeeId: string, deviceId: string, preview_token?: string) =>
    request<{ status: string; employee_id: string; enrolled_count: number; avatar_url: string | null }>(
      `/api/v1/employees/${employeeId}/enroll/confirm`,
      { method: "POST", body: JSON.stringify({ device_id: deviceId, preview_token }) }
    ),
  enrollCancel: (employeeId: string, deviceId: string, preview_token?: string) =>
    request<{ status: string; device_id: string }>(
      `/api/v1/employees/${employeeId}/enroll/cancel`,
      { method: "POST", body: JSON.stringify({ device_id: deviceId, preview_token }) }
    ),
  enrollUpload: (employeeId: string, files: File[]) => {
    const fd = new FormData();
    files.forEach((f) => fd.append("files", f));
    return request<{ status: string; employee_id: string; enrolled_count: number; avatar_url: string | null }>(
      `/api/v1/employees/${employeeId}/enroll/upload`,
      { method: "POST", body: fd }
    );
  },

  // Tab 7: Devices
  listDevices: () => request<Device[]>("/api/v1/devices"),
  createDevice: (body: { device_id: string; name: string; location?: string | null; role: DeviceRole }) =>
    request<Device>("/api/v1/devices", { method: "POST", body: JSON.stringify(body) }),
  updateDevice: (
    deviceRef: string,
    body: Partial<{ name: string; location: string | null; role: DeviceRole }>
  ) => request<Device>(`/api/v1/devices/${encodeURIComponent(deviceRef)}`, { method: "PUT", body: JSON.stringify(body) }),
  deleteDevice: (deviceRef: string) =>
    request<{ deleted: boolean }>(`/api/v1/devices/${encodeURIComponent(deviceRef)}`, { method: "DELETE" }),
  rotateDeviceToken: (deviceRef: string) =>
    request<{ device_id: string; device_token_plain: string }>(
      `/api/v1/devices/${encodeURIComponent(deviceRef)}/rotate-token`,
      { method: "POST" }
    ),
  sendDeviceCommand: (
    deviceRef: string,
    body: {
      action: "SET_MODE" | "SET_FLASH" | "SNAPSHOT" | "REBOOT";
      mode?: DeviceMode;
      preview_submode?: PreviewSubMode;
      kiosk_session?: string;
      release?: boolean;
      flash_level?: number;
    }
  ) =>
    request<{ cmd_id: string; device_id: string; action: string; mode?: DeviceMode; flash_level?: number; confirmed?: boolean; released?: boolean }>(
      `/api/v1/devices/${encodeURIComponent(deviceRef)}/command`,
      { method: "POST", keepalive: !!body.release, body: JSON.stringify(body) }
    ),
  getDeviceSnapshotBlob: (deviceId: string) =>
    requestBlob(`/api/v1/devices/${encodeURIComponent(deviceId)}/snapshot`),
  deviceOfflineHistory: (deviceRef: string) =>
    request<Violation[]>(`/api/v1/devices/${encodeURIComponent(deviceRef)}/history-offline`),

  // Tab 3: Attendance & Timesheets
  listAttendanceLogs: (params?: { from_date?: string; to_date?: string; employee_id?: string; offset?: number; limit?: number; search?: string; camera?: string }) =>
    request<AttendanceLog[]>(`/api/v1/attendance/logs${toQuery(params || {})}`),
  listTimesheets: (params?: {
    work_date?: string;
    from_date?: string;
    to_date?: string;
    department?: string;
  }) => request<DailyTimesheet[]>(`/api/v1/attendance/timesheets${toQuery(params || {})}`),
  listAbsent: (workDate?: string) =>
    request<AbsentEmployee[]>(`/api/v1/attendance/absent${toQuery({ work_date: workDate })}`),
  createManualAttendance: (body: {
    employee_id: string;
    work_date?: string;
    scanned_at: string;
    event_type: EventType;
    manual_note: string;
  }) =>
    request<AttendanceLog>("/api/v1/attendance/manual", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateLogValidity: (logId: string, body: { is_valid: boolean; manual_note?: string }) =>
    request<AttendanceLog>(`/api/v1/attendance/logs/${logId}/validity`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  exportTimesheetsExcel: (fromDate: string, toDate: string, department?: string, search?: string) =>
    requestBlob(`/api/v1/attendance/export.xlsx${toQuery({ from_date: fromDate, to_date: toDate, department, search })}`),

  // Tab 4: Violations
  countOpen: () => request<number>("/api/v1/violations/count-open"),
  listViolations: (params?: { offset?: number; limit?: number; status?: ViolationStatus | ""; type?: ViolationType | "" }) =>
    request<Violation[]>(`/api/v1/violations${toQuery(params || {})}`),
  reviewViolation: (
    violationId: string,
    body: { action: string; review_note?: string; checkout_time?: string }
  ) =>
    request<Violation>(`/api/v1/violations/${violationId}/review`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  // Tab 6: Shifts
  listShifts: () => request<Shift[]>("/api/v1/shifts"),
  createShift: (body: Omit<Shift, "id" | "created_at" | "updated_at">) =>
    request<Shift>("/api/v1/shifts", { method: "POST", body: JSON.stringify(body) }),
  updateShift: (id: number, body: Partial<Omit<Shift, "id" | "created_at" | "updated_at">>) =>
    request<Shift>(`/api/v1/shifts/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  deleteShift: (id: number) => request<{ deleted: boolean }>(`/api/v1/shifts/${id}`, { method: "DELETE" }),

  // Tab 8: Settings
  getSettings: () => request<SystemSettings>("/api/v1/settings"),
  putSettings: (updates: Partial<SystemSettings> & { expected_spoof_model?: SpoofModel }) =>
    request<SystemSettings>("/api/v1/settings", { method: "PUT", body: JSON.stringify(updates) }),
};

export function todayVnIso(): string {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return fmt.format(now);
}

export function formatVnTime(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(d);
}

export function formatVnDateTime(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(d);
}

export function formatRelativeVi(iso?: string | null): string {
  if (!iso) return "Chưa thấy";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const diffSec = Math.floor((Date.now() - d.getTime()) / 1000);
  if (diffSec < 10) return "Vừa xong";
  if (diffSec < 60) return `${diffSec} giây trước`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} phút trước`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} giờ trước`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay} ngày trước`;
}

export function formatMinutes(mins: number): string {
  const m = Math.max(0, Math.round(mins));
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (h === 0) return `${r}p`;
  return `${h}g ${String(r).padStart(2, "0")}p`;
}