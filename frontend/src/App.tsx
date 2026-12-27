import React, { useCallback, useEffect, useRef, useState } from "react";
import {
    Activity,
    Camera,
    CalendarClock,
    ClipboardList,
    Cpu,
    LogOut,
    Search,
    Settings,
    ShieldAlert,
    Users,
    Video,
    WifiOff,
} from "lucide-react";
import {
    ApiError,
    DashboardEvent,
    Device,
    Employee,
    TabKey,
    api,
    buildWsUrl,
    clearAuthSession,
    getStoredUsername,
    getToken,
    onUnauthorized,
    setAuthSession,
} from "./api";
import {
    ApertureIris,
    CommandPalette,
    ConfirmProvider,
    ToastProvider,
    opticalSound,
    useToast,
} from "./optical";
import DashboardPage from "./pages/DashboardPage";
import KioskPage from "./pages/KioskPage";
import AttendancePage from "./pages/AttendancePage";
import ViolationsPage from "./pages/ViolationsPage";
import EmployeesPage from "./pages/EmployeesPage";
import { DevicesPage, SettingsPage, ShiftsPage } from "./pages/AdminPages";

export interface PageSharedProps {
    devices: Device[];
    employees: Employee[];
    selectedCameraId: string;
    onSelectCamera: (deviceId: string) => void;
    onNavigate: (tab: TabKey) => void;
    onRefreshShell: () => Promise<void>;
    liveEvent: DashboardEvent | null;
    setDockSuppressed: (suppressed: boolean) => void;
}

// ---------------------------------------------------------------------------
// Màn hình Đăng nhập (Optical Calibration Plate)
// ---------------------------------------------------------------------------
function LoginScreen({ onSuccess }: { onSuccess: (username: string) => void }) {
    const [username, setUsername] = useState("admin");
    const [password, setPassword] = useState("");
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!username.trim() || !password) {
            setError("Vui lòng nhập đầy đủ tài khoản và mật khẩu");
            return;
        }
        setSubmitting(true);
        setError(null);
        try {
            const res = await api.login(username.trim(), password);
            setAuthSession(res.access_token, res.username);
            onSuccess(res.username);
        } catch (err) {
            setError(err instanceof ApiError ? err.message : "Không thể kết nối máy chủ xác thực");
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <div className="optical-grid-bg relative flex min-h-screen items-center justify-center p-6">
            {/* 4 góc reticle nền màn hình login */}
            <div className="pointer-events-none fixed inset-6 border border-paper-400/70">
                <span className="absolute -left-px -top-px h-6 w-6 border-l-2 border-t-2 border-accent/60" />
                <span className="absolute -right-px -top-px h-6 w-6 border-r-2 border-t-2 border-accent/60" />
                <span className="absolute -bottom-px -left-px h-6 w-6 border-b-2 border-l-2 border-accent/60" />
                <span className="absolute -bottom-px -right-px h-6 w-6 border-b-2 border-r-2 border-accent/60" />
            </div>

            <div className="animate-reticle-in relative w-full max-w-[420px] rounded-lg border border-paper-400 bg-paper-50 p-7 shadow-elev-2">
                <div className="flex items-center justify-between border-b border-paper-400 pb-4">
                    <div className="flex items-center gap-3">
                        <ApertureIris size={32} spinning={submitting} className="text-graphite" />
                        <div>
                            <p className="type-caption text-graphite-3">OPTICAL BENCH · IOT</p>
                            <h1 className="text-[18px] font-bold tracking-tight text-graphite">
                                Daylight Optical Studio
                            </h1>
                        </div>
                    </div>
                    <span className="font-mono-num rounded-xs bg-paper-200 px-2 py-0.5 text-[11px] text-graphite-2">
                        v1.0
                    </span>
                </div>

                <p className="mt-4 text-[13px] text-graphite-2">
                    Đăng nhập bảng điều khiển chấm công nhận diện khuôn mặt ESP32-CAM.
                </p>

                <form onSubmit={handleSubmit} className="mt-5 space-y-4">
                    <div>
                        <label htmlFor="login-user" className="type-caption mb-1.5 block text-graphite-2">
                            Tài khoản quản trị
                        </label>
                        <input
                            id="login-user"
                            type="text"
                            autoComplete="username"
                            value={username}
                            onChange={(e) => setUsername(e.target.value)}
                            className="optical-input w-full py-2"
                            placeholder="admin"
                            disabled={submitting}
                        />
                    </div>

                    <div>
                        <label htmlFor="login-pass" className="type-caption mb-1.5 block text-graphite-2">
                            Mật khẩu
                        </label>
                        <input
                            id="login-pass"
                            type="password"
                            autoComplete="current-password"
                            value={password}
                            onChange={(e) => setPassword(e.target.value)}
                            className="optical-input w-full py-2"
                            placeholder="••••••••"
                            disabled={submitting}
                        />
                    </div>

                    {error && (
                        <div className="rounded-sm border border-danger/35 bg-danger-soft px-3 py-2 text-[13px] text-danger">
                            {error}
                        </div>
                    )}

                    <button
                        type="submit"
                        disabled={submitting}
                        className="btn-primary w-full py-2.5 text-[14px]"
                    >
                        {submitting ? "Đang xác thực..." : "Mở bàn điều khiển"}
                    </button>
                </form>

                <div className="mt-5 flex items-center justify-between border-t border-paper-400 pt-3 font-mono-num text-[11px] text-graphite-3">
                    <span>ESP32-CAM · MQTT · PGVECTOR</span>
                    <span>UTC+07:00</span>
                </div>
            </div>
        </div>
    );
}

// ---------------------------------------------------------------------------
// Shell chính sau đăng nhập
// ---------------------------------------------------------------------------
function StudioShell({
    username,
    onLogout,
}: {
    username: string;
    onLogout: () => void;
}) {
    const toast = useToast();
    const [activeTab, setActiveTab] = useState<TabKey>("dashboard");
    const [devices, setDevices] = useState<Device[]>([]);
    const onKioskMode = useCallback((id: string, mode: Device["mode"]) => {
        setDevices(prev => prev.map(d => d.device_id === id ? { ...d, mode } : d));
    }, []);
    const [employees, setEmployees] = useState<Employee[]>([]);
    const [openViolationsCount, setOpenViolationsCount] = useState(0);
    const [selectedCameraId, setSelectedCameraId] = useState<string>("");
    const [liveEvent, setLiveEvent] = useState<DashboardEvent | null>(null);
    const [wsConnected, setWsConnected] = useState(true);
    const [paletteOpen, setPaletteOpen] = useState(false);
    const [dockSuppressed, setDockSuppressed] = useState(false);
    const [dockAutoHidden, setDockAutoHidden] = useState(false);
    const [clockText, setClockText] = useState("");

    const lastScrollY = useRef(0);

    // Đồng hồ +07 mono trên Telemetry Rail
    useEffect(() => {
        const updateClock = () => {
            setClockText(
                new Intl.DateTimeFormat("vi-VN", {
                    timeZone: "Asia/Ho_Chi_Minh",
                    hour: "2-digit",
                    minute: "2-digit",
                    second: "2-digit",
                    hour12: false,
                }).format(new Date())
            );
        };
        updateClock();
        const id = window.setInterval(updateClock, 1000);
        return () => window.clearInterval(id);
    }, []);

    // Nạp dữ liệu dùng chung cho Shell (Devices, Employees, Badge Vi phạm)
    const refreshShell = useCallback(async () => {
        const [devsRes, empsRes, sumRes] = await Promise.allSettled([
            api.listDevices(),
            api.listEmployees(),
            api.dashboardSummary(),
        ]);

        if (devsRes.status === "fulfilled") {
            const devs = devsRes.value;
            setDevices(devs);
            setSelectedCameraId((prev) => {
                if (prev && devs.some((d) => d.device_id === prev)) return prev;
                const onlineFirst = devs.find((d) => d.is_online) || devs[0];
                return onlineFirst ? onlineFirst.device_id : "";
            });
        } else if (!(devsRes.reason instanceof ApiError && devsRes.reason.status === 401)) {
            toast.push("error", "Không tải được danh sách thiết bị", devsRes.reason instanceof Error ? devsRes.reason.message : undefined);
        }

        if (empsRes.status === "fulfilled") {
            setEmployees(empsRes.value);
        }

        if (sumRes.status === "fulfilled") {
            setOpenViolationsCount(sumRes.value.open_violations_count || 0);
        }
    }, [toast]);

    useEffect(() => {
        refreshShell();
    }, [refreshShell]);

    // Kết nối /ws/dashboard realtime kèm auto-reconnect
    useEffect(() => {
        let closedByUser = false;
        let ws: WebSocket | null = null;
        let retryTimer = 0;
        let attempt = 0;

        const connect = () => {
            if (closedByUser) return;
            const token = getToken();
            if (!token) return;

            ws = new WebSocket(buildWsUrl("/ws/dashboard"));
            ws.onopen = () => {
                attempt = 0;
                setWsConnected(true);
            };
            ws.onmessage = (ev) => {
                try {
                    const parsed = JSON.parse(ev.data) as { event_type: string; payload?: Record<string, unknown> };
                    const eventObj: DashboardEvent = {
                        event_type: parsed.event_type,
                        payload: parsed.payload || {},
                        receivedAt: Date.now(),
                    };
                    setLiveEvent(eventObj);

                    if (parsed.event_type === "DEVICE_STATUS") {
                        const p = eventObj.payload;
                        const devCode = String(p.device_id || "");
                        if (devCode) {
                            setDevices((prev) =>
                                prev.map((d) =>
                                    d.device_id === devCode
                                        ? {
                                            ...d,
                                            is_online: typeof p.is_online === "boolean" ? p.is_online : d.is_online,
                                            mode: (p.mode as Device["mode"]) || d.mode,
                                            wifi_rssi: p.wifi_rssi !== undefined ? Number(p.wifi_rssi) : d.wifi_rssi,
                                            free_heap_kb: p.free_heap_kb !== undefined ? Number(p.free_heap_kb) : d.free_heap_kb,
                                            flash_level: p.flash_level !== undefined ? Number(p.flash_level) : d.flash_level,
                                            avg_fps: p.avg_fps !== undefined ? Number(p.avg_fps) : d.avg_fps,
                                            avg_latency_ms: p.avg_latency_ms !== undefined ? Number(p.avg_latency_ms) : d.avg_latency_ms,
                                            last_seen_at: (p.last_seen_at as string) || new Date().toISOString(),
                                        }
                                        : d
                                )
                            );
                        }
                    } else if (parsed.event_type === "VIOLATION_CREATED") {
                        setOpenViolationsCount((c) => c + 1);
                        const vtype = String(eventObj.payload.type || "");
                        if (vtype === "SPOOF_ATTEMPT" || vtype === "CAMERA_OFFLINE") {
                            opticalSound.spoofAlert();
                        } else {
                            opticalSound.tick();
                        }
                        toast.push(
                            vtype === "SPOOF_ATTEMPT" || vtype === "CAMERA_OFFLINE" ? "error" : "warn",
                            ({
                                SPOOF_ATTEMPT: "Nghi giả mạo", CAMERA_OFFLINE: "Camera mất kết nối",
                                NEED_REVIEW: "Cần kiểm tra lượt chấm công", UNKNOWN_FACE: "Chưa nhận ra khuôn mặt",
                                MISSING_CHECKOUT: "Thiếu giờ ra", ACTIVE_LIVENESS_FAILED: "Hết thời gian xác thực",
                            } as Record<string, string>)[vtype] || "Cảnh báo mới",
                            eventObj.payload.device_id ? `Camera ${eventObj.payload.device_id}` : undefined
                        );
                    }
                } catch {
                    // Bỏ qua frame text không phải JSON
                }
            };
            ws.onclose = () => {
                if (closedByUser) return;
                setWsConnected(false);
                const delay = Math.min(10000, 1000 * Math.pow(1.6, attempt++));
                retryTimer = window.setTimeout(connect, delay);
            };
            ws.onerror = () => {
                ws?.close();
            };
        };

        connect();
        return () => {
            closedByUser = true;
            window.clearTimeout(retryTimer);
            ws?.close();
        };
    }, [toast]);

    // Auto-hide Floating Dock khi cuộn xuống, hiện khi cuộn lên hoặc chuột sát mép dưới 40px
    useEffect(() => {
        const onScroll = () => {
            const y = window.scrollY;
            if (y > 80 && y > lastScrollY.current + 12) {
                setDockAutoHidden(true);
            } else if (y < lastScrollY.current - 8 || y < 40) {
                setDockAutoHidden(false);
            }
            lastScrollY.current = y;
        };
        const onMouseMove = (e: MouseEvent) => {
            if (window.innerHeight - e.clientY <= 44) {
                setDockAutoHidden(false);
            }
        };
        window.addEventListener("scroll", onScroll, { passive: true });
        window.addEventListener("mousemove", onMouseMove, { passive: true });
        return () => {
            window.removeEventListener("scroll", onScroll);
            window.removeEventListener("mousemove", onMouseMove);
        };
    }, []);

    // Phím tắt Cmd+K / Ctrl+K mở Command Palette
    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
                e.preventDefault();
                setPaletteOpen((prev) => !prev);
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, []);

    // Khi chuyển sang tab khác, nhả trạng thái ẩn dock nếu trang trước để sót
    const navigateTo = useCallback((tab: TabKey) => {
        setDockSuppressed(false);
        setDockAutoHidden(false);
        setActiveTab(tab);
        window.scrollTo({ top: 0, behavior: "smooth" });
    }, []);

    const sharedProps: PageSharedProps = {
        devices,
        employees,
        selectedCameraId,
        onSelectCamera: setSelectedCameraId,
        onNavigate: navigateTo,
        onRefreshShell: refreshShell,
        liveEvent,
        setDockSuppressed,
    };

    const dockClusters: Array<{
        id: string;
        items: Array<{ key: TabKey; label: string; icon: React.ReactNode; badge?: number }>;
    }> = [
            {
                id: "ops",
                items: [
                    { key: "dashboard", label: "Tổng quan", icon: <Activity className="h-[17px] w-[17px]" strokeWidth={1.6} /> },
                    { key: "kiosk", label: "Kiosk", icon: <Video className="h-[17px] w-[17px]" strokeWidth={1.6} /> },
                    {
                        key: "violations",
                        label: "Vi phạm",
                        icon: <ShieldAlert className="h-[17px] w-[17px]" strokeWidth={1.6} />,
                        badge: openViolationsCount,
                    },
                ],
            },
            {
                id: "hr",
                items: [
                    { key: "attendance", label: "Lịch sử & Công", icon: <ClipboardList className="h-[17px] w-[17px]" strokeWidth={1.6} /> },
                    { key: "employees", label: "Nhân viên", icon: <Users className="h-[17px] w-[17px]" strokeWidth={1.6} /> },
                ],
            },
            {
                id: "sys",
                items: [
                    { key: "shifts", label: "Ca làm", icon: <CalendarClock className="h-[17px] w-[17px]" strokeWidth={1.6} /> },
                    { key: "devices", label: "Thiết bị", icon: <Cpu className="h-[17px] w-[17px]" strokeWidth={1.6} /> },
                    { key: "settings", label: "Cài đặt", icon: <Settings className="h-[17px] w-[17px]" strokeWidth={1.6} /> },
                ],
            },
        ];

    const hideDock = dockSuppressed || dockAutoHidden;

    return (
        <div className="optical-grid-bg min-h-screen text-graphite">
            {/* Banner báo rớt WebSocket Realtime (32px) */}
            {!wsConnected && (
                <div className="sticky top-0 z-40 flex h-8 items-center justify-center gap-2 border-b border-warn/30 bg-warn-soft px-4 text-[12px] font-medium text-warn">
                    <span className="h-2 w-2 animate-pulse rounded-full bg-warn" />
                    <WifiOff className="h-3.5 w-3.5" />
                    <span>Mất kết nối realtime tới máy chủ, hệ thống đang tự động thử kết nối lại…</span>
                </div>
            )}

            {/* Telemetry Top Rail — 48px sticky */}
            <header
                className={`sticky z-30 flex h-12 items-center justify-between gap-4 border-b border-paper-400 bg-paper-200/95 px-5 backdrop-blur-sm ${wsConnected ? "top-0" : "top-8"
                    }`}
            >
                {/* Trái: Brand Mark + Caption */}
                <button
                    type="button"
                    onClick={() => navigateTo("dashboard")}
                    className="flex shrink-0 items-center gap-2.5 rounded-sm py-1 pr-2 text-left hover:opacity-85"
                >
                    <ApertureIris size={24} className="text-graphite" />
                    <div className="leading-none">
                        <span className="block text-[10px] font-semibold tracking-[0.12em] text-graphite-2 uppercase">
                            OPTICAL STUDIO
                        </span>
                        <span className="font-mono-num text-[10px] text-graphite-3">IOT ATTENDANCE</span>
                    </div>
                </button>

                {/* Giữa: Camera dots cuộn ngang có fade 2 mép */}
                <div className="relative flex min-w-0 flex-1 items-center justify-center overflow-hidden">
                    <div className="pointer-events-none absolute inset-y-0 left-0 z-10 w-6 bg-gradient-to-r from-paper-200 to-transparent" />
                    <div className="pointer-events-none absolute inset-y-0 right-0 z-10 w-6 bg-gradient-to-l from-paper-200 to-transparent" />
                    <div className="no-scrollbar flex items-center gap-2 overflow-x-auto px-6 py-1">
                        {devices.length === 0 ? (
                            <button
                                type="button"
                                onClick={() => navigateTo("devices")}
                                className="font-mono-num rounded-pill border border-dashed border-paper-500 px-3 py-0.5 text-[11px] text-graphite-3 hover:border-accent hover:text-accent"
                            >
                                + Chưa có ESP32-CAM
                            </button>
                        ) : (
                            devices.map((cam) => {
                                const isSelected = activeTab === "kiosk" && selectedCameraId === cam.device_id;
                                const isStreaming = cam.is_online && (cam.mode === "ATTENDANCE" || cam.mode === "LIVE_PREVIEW");
                                return (
                                    <button
                                        key={cam.device_id}
                                        type="button"
                                        onClick={() => {
                                            setSelectedCameraId(cam.device_id);
                                            navigateTo("kiosk");
                                        }}
                                        title={`${cam.name} (${cam.device_id}) · ${cam.is_online ? `ONLINE · ${cam.mode}` : "OFFLINE"}`}
                                        className={`flex shrink-0 items-center gap-2 rounded-pill border px-2.5 py-1 text-[12px] transition-all duration-fast ${isSelected
                                                ? "border-accent bg-paper-50 text-graphite shadow-elev-1"
                                                : "border-paper-400 bg-paper-50/75 text-graphite-2 hover:border-paper-500 hover:bg-paper-50 hover:text-graphite"
                                            }`}
                                    >
                                        <span
                                            className={`h-2 w-2 rounded-full ${!cam.is_online
                                                    ? "border border-graphite-3 bg-transparent"
                                                    : isStreaming
                                                        ? "bg-accent animate-lens-flare"
                                                        : "bg-success"
                                                }`}
                                        />
                                        <span className="font-mono-num text-[11px] font-medium">{cam.device_id}</span>
                                        {cam.is_online && cam.mode !== "IDLE" && (
                                            <span className="rounded-xs bg-paper-200 px-1 font-mono-num text-[9px] text-graphite-2">
                                                {cam.mode === "ATTENDANCE" ? "ATT" : cam.mode === "LIVE_PREVIEW" ? "PRV" : "ENR"}
                                            </span>
                                        )}
                                    </button>
                                );
                            })
                        )}
                    </div>
                </div>

                {/* Phải: Cmd+K, Đồng hồ +07, Kiosk quick button, Admin + Logout */}
                <div className="flex shrink-0 items-center gap-2.5">
                    <button
                        type="button"
                        onClick={() => setPaletteOpen(true)}
                        className="flex items-center gap-2 rounded-sm border border-paper-400 bg-paper-50 px-2.5 py-1 text-[12px] text-graphite-2 hover:border-paper-500 hover:text-graphite"
                        title="Tìm kiếm nhanh (Ctrl+K)"
                    >
                        <Search className="h-3.5 w-3.5" />
                        <span className="font-mono-num text-[11px]">Ctrl K</span>
                    </button>

                    <div className="hidden items-center gap-1.5 border-l border-paper-400 pl-2.5 sm:flex">
                        <span className="font-mono-num text-[14px] font-semibold text-graphite">{clockText || "--:--:--"}</span>
                        <span className="font-mono-num text-[10px] text-graphite-3">+07</span>
                    </div>

                    <button
                        type="button"
                        onClick={() => navigateTo("kiosk")}
                        title="Mở nhanh Kiosk Live View"
                        className={`flex h-8 w-8 items-center justify-center rounded-sm border transition-colors ${activeTab === "kiosk"
                                ? "border-accent bg-accent text-paper-50"
                                : "border-paper-400 bg-paper-50 text-graphite hover:border-paper-500"
                            }`}
                    >
                        <Camera className="h-4 w-4" strokeWidth={1.7} />
                    </button>

                    <div className="flex items-center gap-2 border-l border-paper-400 pl-2.5">
                        <div
                            className="flex h-7 w-7 items-center justify-center rounded-pill bg-graphite font-mono-num text-[11px] font-bold text-paper-50"
                            title={`Quản trị viên: ${username}`}
                        >
                            {username.slice(0, 2).toUpperCase()}
                        </div>
                        <button
                            type="button"
                            onClick={() => { window.dispatchEvent(new Event("kiosk:leave")); onLogout(); }}
                            title="Đăng xuất"
                            className="flex h-7 w-7 items-center justify-center rounded-sm text-graphite-2 hover:bg-paper-300 hover:text-danger"
                        >
                            <LogOut className="h-4 w-4" />
                        </button>
                    </div>
                </div>
            </header>

            {/* Nội dung chính — chừa padding-bottom 104px để không bị Floating Dock đè */}
            <main className="mx-auto max-w-[1440px] px-6 pb-28 pt-5">
                {activeTab === "dashboard" && <DashboardPage {...sharedProps} />}
                {activeTab === "kiosk" && <KioskPage {...sharedProps} onMode={onKioskMode} />}
                {activeTab === "attendance" && <AttendancePage {...sharedProps} />}
                {activeTab === "violations" && (
                    <ViolationsPage
                        {...sharedProps}
                        onOpenCountChange={setOpenViolationsCount}
                    />
                )}
                {activeTab === "employees" && <EmployeesPage {...sharedProps} />}
                {activeTab === "shifts" && <ShiftsPage {...sharedProps} />}
                {activeTab === "devices" && <DevicesPage {...sharedProps} />}
                {activeTab === "settings" && <SettingsPage {...sharedProps} />}
            </main>

            {/* Floating Dock 3 cụm — bottom-center, 24px từ mép dưới, 56px cao */}
            <nav
                aria-label="Điều hướng chính"
                className={`fixed bottom-6 left-1/2 z-30 flex -translate-x-1/2 items-center gap-2 transition-all duration-std ease-std ${hideDock ? "pointer-events-none translate-y-24 opacity-0" : "translate-y-0 opacity-100"
                    }`}
            >
                {dockClusters.map((cluster) => (
                    <div
                        key={cluster.id}
                        className="flex h-14 items-center gap-0.5 rounded-pill bg-paper-50/95 px-1.5 shadow-elev-2 backdrop-blur-md"
                    >
                        {cluster.items.map((item) => {
                            const active = activeTab === item.key;
                            return (
                                <button
                                    key={item.key}
                                    type="button"
                                    onClick={() => navigateTo(item.key)}
                                    title={
                                        item.badge && item.badge > 0
                                            ? `${item.label} (${item.badge} mục chờ duyệt)`
                                            : item.label
                                    }
                                    className={`group relative flex items-center gap-2 rounded-pill px-3 py-2 text-[12px] font-medium transition-all duration-fast ${active
                                            ? "bg-paper-200 text-graphite font-semibold"
                                            : "text-graphite-2 hover:-translate-y-px hover:bg-paper-100 hover:text-graphite"
                                        }`}
                                >
                                    <span className="relative">
                                        {item.icon}
                                        {item.badge !== undefined && item.badge > 0 && (
                                            <span
                                                className="absolute -right-1 -top-1 flex h-2 w-2 rounded-full bg-danger ring-2 ring-paper-50"
                                                aria-label={`${item.badge} vi phạm chờ duyệt`}
                                            />
                                        )}
                                    </span>
                                    <span className="whitespace-nowrap">{item.label}</span>
                                    {item.badge !== undefined && item.badge > 0 && (
                                        <span className="font-mono-num rounded-pill bg-danger-soft px-1.5 py-0 text-[10px] font-bold text-danger">
                                            {item.badge > 99 ? "99+" : item.badge}
                                        </span>
                                    )}
                                    {active && (
                                        <span className="absolute bottom-0.5 left-3 right-3 h-[2px] rounded-full bg-accent" />
                                    )}
                                </button>
                            );
                        })}
                    </div>
                ))}
            </nav>

            {/* Command Palette (Ctrl+K / Cmd+K) */}
            <CommandPalette
                open={paletteOpen}
                onClose={() => setPaletteOpen(false)}
                onNavigate={navigateTo}
                onSelectCamera={setSelectedCameraId}
                devices={devices}
                employees={employees}
            />
        </div>
    );
}

export default function App() {
    const [authed, setAuthed] = useState<boolean>(() => Boolean(getToken()));
    const [username, setUsername] = useState<string>(() => getStoredUsername());

    useEffect(() => {
        onUnauthorized(() => {
            setAuthed(false);
        });
    }, []);

    const handleLogout = useCallback(() => {
        clearAuthSession();
        setAuthed(false);
    }, []);

    return (
        <ToastProvider>
            <ConfirmProvider>
                {authed ? (
                    <StudioShell username={username} onLogout={handleLogout} />
                ) : (
                    <LoginScreen
                        onSuccess={(u) => {
                            setUsername(u);
                            setAuthed(true);
                        }}
                    />
                )}
            </ConfirmProvider>
        </ToastProvider>
    );
}