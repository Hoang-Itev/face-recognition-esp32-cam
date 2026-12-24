const API_BASE = import.meta.env.VITE_API_BASE_URL || "";
const WS_BASE = import.meta.env.VITE_WS_BASE_URL || "";

function getToken(): string | null {
  return localStorage.getItem("access_token");
}

export function setToken(t: string | null) {
  if (t) localStorage.setItem("access_token", t);
  else localStorage.removeItem("access_token");
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken();
  const headers: Record<string, string> = {
    ...(init.headers as Record<string, string> || {}),
  };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (!(init.body instanceof FormData) && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(`${API_BASE}${path}`, { ...init, headers });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${res.status}: ${text}`);
  }
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("application/json")) return res.json();
  return res.text() as unknown as T;
}

export const api = {
  login: (username: string, password: string) =>
    request<{ access_token: string; token_type: string }>("/api/v1/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password }),
    }),
  health: () => request<any>("/api/v1/health"),
  dashboardSummary: () => request<any>("/api/v1/dashboard/summary"),

  // Employees
  listEmployees: () => request<any[]>("/api/v1/employees"),
  createEmployee: (body: any) => request<any>("/api/v1/employees", { method: "POST", body: JSON.stringify(body) }),
  updateEmployee: (id: string, body: any) => request<any>(`/api/v1/employees/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  deleteEmployee: (id: string) => request<any>(`/api/v1/employees/${id}`, { method: "DELETE" }),

  // Devices
  listDevices: () => request<any[]>("/api/v1/devices"),
  createDevice: (body: any) => request<any>("/api/v1/devices", { method: "POST", body: JSON.stringify(body) }),
  updateDevice: (id: string, body: any) => request<any>(`/api/v1/devices/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  deleteDevice: (id: string) => request<any>(`/api/v1/devices/${id}`, { method: "DELETE" }),
  deviceCommand: (id: string, action: string, extra: any = {}) =>
    request<any>(`/api/v1/devices/${id}/command`, { method: "POST", body: JSON.stringify({ action, ...extra }) }),

  // Attendance
  attendanceLogs: (params: Record<string, string> = {}) => {
    const q = new URLSearchParams(params).toString();
    return request<any[]>(`/api/v1/attendance/logs${q ? "?" + q : ""}`);
  },
  attendanceTimesheets: (params: Record<string, string> = {}) => {
    const q = new URLSearchParams(params).toString();
    return request<any[]>(`/api/v1/attendance/timesheets${q ? "?" + q : ""}`);
  },
  attendanceAbsent: (work_date: string) =>
    request<any[]>(`/api/v1/attendance/absent?work_date=${work_date}`),
  manualAttendance: (body: any) =>
    request<any>("/api/v1/attendance/manual", { method: "POST", body: JSON.stringify(body) }),

  // Violations
  listViolations: (params: Record<string, string> = {}) => {
    const q = new URLSearchParams(params).toString();
    return request<any[]>(`/api/v1/violations${q ? "?" + q : ""}`);
  },
  reviewViolation: (id: string, body: any) =>
    request<any>(`/api/v1/violations/${id}/review`, { method: "POST", body: JSON.stringify(body) }),

  // Shifts
  listShifts: () => request<any[]>("/api/v1/shifts"),
  createShift: (body: any) => request<any>("/api/v1/shifts", { method: "POST", body: JSON.stringify(body) }),
  updateShift: (id: number, body: any) => request<any>(`/api/v1/shifts/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  deleteShift: (id: number) => request<any>(`/api/v1/shifts/${id}`, { method: "DELETE" }),

  // Settings
  getSettings: () => request<Record<string, any>>("/api/v1/settings"),
  putSettings: (settings: Record<string, any>) =>
    request<any>("/api/v1/settings", { method: "PUT", body: JSON.stringify(settings) }),
};

export function wsUrl(path: string): string {
  const base = WS_BASE || (location.protocol === "https:" ? "wss://" : "ws://") + location.host;
  const token = getToken();
  const sep = path.includes("?") ? "&" : "?";
  return `${base}${path}${token ? `${sep}token=${token}` : ""}`;
}