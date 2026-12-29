import React, { useCallback, useEffect, useState } from "react";
import {
  Bell,
  CalendarClock,
  CheckCircle2,
  Cpu,
  Edit2,
  History,
  KeyRound,
  Mail,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Sliders,
  Trash2,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import {
  ApiError,
  DebounceScope,
  Device,
  DeviceRole,
  HealthResponse,
  Shift,
  SystemSettings,
  SpoofModel,
  Violation,
  api,
  formatVnDateTime,
} from "../api";
import {
  CopyButton,
  NeedleGauge,
  OpticalEmptyState,
  RelativeTime,
  SkeletonBlock,
  SpectrometerBar,
  StatusChip,
  isSoundEnabled,
  setSoundEnabled,
  useConfirm,
  useToast,
} from "../optical";
import type { PageSharedProps } from "../App";

// ===========================================================================
// TAB 6: QUẢN LÝ CA LÀM VIỆC (ShiftsPage)
// ===========================================================================
const ISO_DAYS: Array<{ num: number; label: string }> = [
  { num: 1, label: "T2" },
  { num: 2, label: "T3" },
  { num: 3, label: "T4" },
  { num: 4, label: "T5" },
  { num: 5, label: "T6" },
  { num: 6, label: "T7" },
  { num: 7, label: "CN" },
];

function timeToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map((x) => Number(x) || 0);
  return h * 60 + m;
}

export function ShiftsPage(_props: PageSharedProps) {
  const toast = useToast();
  const { confirm } = useConfirm();

  const [shifts, setShifts] = useState<Shift[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Shift | null>(null);
  const [saving, setSaving] = useState(false);

  const [name, setName] = useState("");
  const [startTime, setStartTime] = useState("08:00");
  const [endTime, setEndTime] = useState("17:00");
  const [graceLate, setGraceLate] = useState(15);
  const [graceEarly, setGraceEarly] = useState(15);
  const [otThreshold, setOtThreshold] = useState(30);
  const [minGap, setMinGap] = useState(60);
  const [workDays, setWorkDays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [isDefault, setIsDefault] = useState(false);

  const fetchShifts = useCallback(async () => {
    setLoading(true);
    try {
      setShifts(await api.listShifts());
    } catch (err) {
      toast.push("error", "Không tải được danh sách ca làm việc", err instanceof ApiError ? err.message : undefined);
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    fetchShifts();
  }, [fetchShifts]);

  const openCreate = () => {
    setEditing(null);
    setName("");
    setStartTime("08:00");
    setEndTime("17:00");
    setGraceLate(15);
    setGraceEarly(15);
    setOtThreshold(30);
    setMinGap(60);
    setWorkDays([1, 2, 3, 4, 5]);
    setIsDefault(false);
    setModalOpen(true);
  };

  const openEdit = (s: Shift) => {
    setEditing(s);
    setName(s.name);
    setStartTime(s.start_time.slice(0, 5));
    setEndTime(s.end_time.slice(0, 5));
    setGraceLate(s.grace_late_minutes);
    setGraceEarly(s.grace_early_minutes);
    setOtThreshold(s.ot_threshold_minutes);
    setMinGap(s.min_checkout_gap_minutes);
    setWorkDays(s.work_days || [1, 2, 3, 4, 5]);
    setIsDefault(s.is_default);
    setModalOpen(true);
  };

  const toggleDay = (d: number) => {
    setWorkDays((prev) =>
      prev.includes(d) ? prev.filter((x) => x !== d) : [...prev, d].sort((a, b) => a - b)
    );
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      toast.push("error", "Vui lòng nhập tên ca làm việc");
      return;
    }
    if (timeToMinutes(endTime) <= timeToMinutes(startTime)) {
      toast.push("error", "Giờ kết thúc phải lớn hơn giờ bắt đầu (ca trong ngày)");
      return;
    }
    if (workDays.length === 0) {
      toast.push("error", "Chọn ít nhất 1 ngày làm việc trong tuần");
      return;
    }
    setSaving(true);
    const payload = {
      name: name.trim(),
      start_time: startTime,
      end_time: endTime,
      grace_late_minutes: graceLate,
      grace_early_minutes: graceEarly,
      ot_threshold_minutes: otThreshold,
      min_checkout_gap_minutes: minGap,
      work_days: workDays,
      is_default: isDefault,
    };
    try {
      if (editing) {
        await api.updateShift(editing.id, payload);
        toast.push("success", "Đã cập nhật ca làm việc");
      } else {
        await api.createShift(payload);
        toast.push("success", "Đã tạo ca làm việc mới");
      }
      setModalOpen(false);
      await fetchShifts();
    } catch (err) {
      toast.push("error", "Lưu ca làm việc thất bại", err instanceof ApiError ? err.message : undefined);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (s: Shift) => {
    const ok = await confirm({
      title: `Xóa ca "${s.name}"?`,
      body: "Không thể xóa ca mặc định hoặc ca đang được gán cho nhân viên.",
      confirmLabel: "Xóa ca",
      destructive: true,
    });
    if (!ok) return;
    try {
      await api.deleteShift(s.id);
      toast.push("success", `Đã xóa ca ${s.name}`);
      await fetchShifts();
    } catch (err) {
      toast.push("error", "Không thể xóa ca làm việc", err instanceof ApiError ? err.message : undefined);
    }
  };

  return (
    <div className="space-y-5 animate-reticle-in">
      <div className="flex items-end justify-between">
        <div>
          <p className="type-caption text-graphite-3">THƯỚC GIỜ CA LÀM VIỆC TRONG NGÀY · VIEW V_DAILY_TIMESHEETS</p>
          <h1 className="type-h1 mt-0.5 text-graphite">Quản lý Ca làm việc</h1>
        </div>
        <button type="button" onClick={openCreate} className="btn-primary px-4 py-2 text-[13px]">
          <Plus className="h-4 w-4" />
          Tạo ca mới
        </button>
      </div>

      {loading ? (
        <div className="grid grid-cols-2 gap-4">
          {[0, 1].map((i) => (
            <div key={i} className="optical-card p-5">
              <SkeletonBlock className="h-6 w-40" />
              <SkeletonBlock className="mt-4 h-12 w-full" />
            </div>
          ))}
        </div>
      ) : shifts.length === 0 ? (
        <div className="optical-card p-8">
          <OpticalEmptyState
            variant="prism"
            title="Chưa có ca làm việc nào"
            description="Tạo ca hành chính mặc định để hệ thống tự tính giờ đi trễ, về sớm và tăng ca."
            actionLabel="Tạo ca đầu tiên"
            onAction={openCreate}
          />
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-4">
          {shifts.map((s) => {
            const startMin = timeToMinutes(s.start_time.slice(0, 5));
            const endMin = timeToMinutes(s.end_time.slice(0, 5));
            const leftPct = (startMin / 1440) * 100;
            const widthPct = Math.max(2, ((endMin - startMin) / 1440) * 100);
            const lateWidthPct = (s.grace_late_minutes / 1440) * 100;

            return (
              <div key={s.id} className="optical-card optical-card-hover flex flex-col justify-between p-5">
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <CalendarClock className="h-4 w-4 text-accent" />
                      <h2 className="type-h2 text-graphite">{s.name}</h2>
                      {s.is_default && <StatusChip kind="accent" label="MẶC ĐỊNH" />}
                    </div>
                    <div className="flex items-center gap-1">
                      <button type="button" onClick={() => openEdit(s)} className="btn-secondary p-1.5">
                        <Edit2 className="h-3.5 w-3.5" />
                      </button>
                      {!s.is_default && (
                        <button
                          type="button"
                          onClick={() => handleDelete(s)}
                          className="btn-secondary p-1.5 text-danger"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Thước giờ 24h quang học */}
                  <div className="mt-4">
                    <div className="mb-1 flex justify-between font-mono-num text-[12px] font-semibold text-graphite">
                      <span>{s.start_time.slice(0, 5)}</span>
                      <span className="text-graphite-3">
                        {Math.round(((endMin - startMin) / 60) * 10) / 10} giờ
                      </span>
                      <span>{s.end_time.slice(0, 5)}</span>
                    </div>
                    <div className="relative h-6 w-full overflow-hidden rounded-xs border border-paper-400 bg-paper-200">
                      {/* Vạch chia 0h, 6h, 12h, 18h */}
                      {[25, 50, 75].map((p) => (
                        <div key={p} className="absolute inset-y-0 w-px bg-paper-400" style={{ left: `${p}%` }} />
                      ))}
                      {/* Dải giờ làm chính */}
                      <div
                        className="absolute inset-y-0 bg-graphite/85"
                        style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                      />
                      {/* Vùng ân hạn đi trễ */}
                      <div
                        className="absolute inset-y-0 bg-warn/80"
                        style={{ left: `${leftPct}%`, width: `${Math.min(widthPct, lateWidthPct)}%` }}
                        title={`Ân hạn đi trễ: ${s.grace_late_minutes} phút`}
                      />
                    </div>
                    <div className="mt-1 flex justify-between font-mono-num text-[10px] text-graphite-3">
                      <span>00:00</span>
                      <span>06:00</span>
                      <span>12:00</span>
                      <span>18:00</span>
                      <span>24:00</span>
                    </div>
                  </div>

                  {/* Thông số chi tiết */}
                  <div className="mt-4 grid grid-cols-4 gap-2 rounded-sm bg-paper-100 p-2.5 font-mono-num text-[11px]">
                    <div>
                      <span className="block text-graphite-3">ÂN HẠN TRỄ</span>
                      <span className="font-bold text-graphite">{s.grace_late_minutes}p</span>
                    </div>
                    <div>
                      <span className="block text-graphite-3">ÂN HẠN SỚM</span>
                      <span className="font-bold text-graphite">{s.grace_early_minutes}p</span>
                    </div>
                    <div>
                      <span className="block text-graphite-3">NGƯỠNG OT</span>
                      <span className="font-bold text-info">+{s.ot_threshold_minutes}p</span>
                    </div>
                    <div>
                      <span className="block text-graphite-3">CÁCH RA TỐI THIỂU</span>
                      <span className="font-bold text-graphite">{s.min_checkout_gap_minutes}p</span>
                    </div>
                  </div>
                </div>

                {/* Ngày làm việc */}
                <div className="mt-3 flex items-center gap-1.5 border-t border-paper-400 pt-3">
                  {ISO_DAYS.map((d) => {
                    const active = (s.work_days || []).includes(d.num);
                    return (
                      <span
                        key={d.num}
                        className={`rounded-xs px-2 py-0.5 font-mono-num text-[11px] font-semibold ${
                          active
                            ? "bg-graphite text-paper-50"
                            : "bg-paper-200 text-graphite-3"
                        }`}
                      >
                        {d.label}
                      </span>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Modal tạo/sửa Ca */}
      {modalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-graphite/35 p-4 backdrop-blur-[2px]"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setModalOpen(false);
          }}
        >
          <form
            onSubmit={handleSave}
            className="animate-reticle-in w-full max-w-[500px] rounded-lg bg-paper-50 p-5 shadow-elev-3"
          >
            <div className="flex items-center justify-between border-b border-paper-400 pb-3">
              <h3 className="type-h2 text-graphite">
                {editing ? `Sửa ca: ${editing.name}` : "Tạo ca làm việc mới"}
              </h3>
              <button type="button" onClick={() => setModalOpen(false)} className="rounded-sm p-1 text-graphite-2">
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 space-y-3.5">
              <div>
                <label className="type-caption mb-1 block text-graphite-2">Tên ca *</label>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Ca Hành chính"
                  className="optical-input w-full py-2"
                  required
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="type-caption mb-1 block text-graphite-2">Giờ bắt đầu</label>
                  <input
                    type="time"
                    value={startTime}
                    onChange={(e) => setStartTime(e.target.value)}
                    className="optical-input font-mono-num w-full py-2"
                    required
                  />
                </div>
                <div>
                  <label className="type-caption mb-1 block text-graphite-2">Giờ kết thúc</label>
                  <input
                    type="time"
                    value={endTime}
                    onChange={(e) => setEndTime(e.target.value)}
                    className="optical-input font-mono-num w-full py-2"
                    required
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="type-caption mb-1 block text-graphite-2">Ân hạn đi trễ (phút)</label>
                  <input
                    type="number"
                    min={0}
                    max={120}
                    value={graceLate}
                    onChange={(e) => setGraceLate(Number(e.target.value))}
                    className="optical-input font-mono-num w-full py-2"
                  />
                </div>
                <div>
                  <label className="type-caption mb-1 block text-graphite-2">Ân hạn về sớm (phút)</label>
                  <input
                    type="number"
                    min={0}
                    max={120}
                    value={graceEarly}
                    onChange={(e) => setGraceEarly(Number(e.target.value))}
                    className="optical-input font-mono-num w-full py-2"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="type-caption mb-1 block text-graphite-2">Ngưỡng tính OT (phút)</label>
                  <input
                    type="number"
                    min={0}
                    max={240}
                    value={otThreshold}
                    onChange={(e) => setOtThreshold(Number(e.target.value))}
                    className="optical-input font-mono-num w-full py-2"
                  />
                </div>
                <div>
                  <label className="type-caption mb-1 block text-graphite-2">Khoảng cách ra tối thiểu (phút)</label>
                  <input
                    type="number"
                    min={5}
                    max={480}
                    value={minGap}
                    onChange={(e) => setMinGap(Number(e.target.value))}
                    className="optical-input font-mono-num w-full py-2"
                  />
                </div>
              </div>

              <div>
                <label className="type-caption mb-1.5 block text-graphite-2">Ngày làm việc trong tuần</label>
                <div className="flex gap-1.5">
                  {ISO_DAYS.map((d) => {
                    const selected = workDays.includes(d.num);
                    return (
                      <button
                        key={d.num}
                        type="button"
                        onClick={() => toggleDay(d.num)}
                        className={`flex-1 rounded-sm border py-1.5 font-mono-num text-[12px] font-semibold transition-colors ${
                          selected
                            ? "border-accent bg-accent text-paper-50"
                            : "border-paper-400 bg-paper-50 text-graphite-2 hover:bg-paper-100"
                        }`}
                      >
                        {d.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <label className="flex cursor-pointer items-center gap-2 text-[13px] font-medium text-graphite">
                <input
                  type="checkbox"
                  checked={isDefault}
                  onChange={(e) => setIsDefault(e.target.checked)}
                  className="accent-accent"
                />
                Đặt làm ca mặc định cho nhân viên mới
              </label>
            </div>

            <div className="mt-5 flex justify-end gap-2 border-t border-paper-400 pt-3.5">
              <button type="button" onClick={() => setModalOpen(false)} className="btn-secondary px-4 py-2 text-[13px]">
                Hủy
              </button>
              <button type="submit" disabled={saving} className="btn-primary px-4 py-2 text-[13px]">
                {saving ? "Đang lưu..." : "Lưu ca làm việc"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

// ===========================================================================
// TAB 7: QUẢN LÝ THIẾT BỊ ESP32-CAM (DevicesPage)
// ===========================================================================
export function DevicesPage({
  devices,
  onSelectCamera,
  onNavigate,
  onRefreshShell,
}: PageSharedProps) {
  const toast = useToast();
  const { confirm } = useConfirm();

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Device | null>(null);
  const [fDeviceId, setFDeviceId] = useState("");
  const [fName, setFName] = useState("");
  const [fLocation, setFLocation] = useState("");
  const [fRole, setFRole] = useState<DeviceRole>("AUTO");
  const [saving, setSaving] = useState(false);

  // Modal hiện Token 1 lần duy nhất
  const [tokenReveal, setTokenReveal] = useState<{ deviceId: string; token: string } | null>(null);

  // Modal lịch sử rớt mạng
  const [offlineModalDev, setOfflineModalDev] = useState<Device | null>(null);
  const [offlineLogs, setOfflineLogs] = useState<Violation[]>([]);
  const [loadingOffline, setLoadingOffline] = useState(false);

  const openCreate = () => {
    setEditing(null);
    setFDeviceId("");
    setFName("");
    setFLocation("");
    setFRole("AUTO");
    setFormOpen(true);
  };

  const openEdit = (d: Device) => {
    setEditing(d);
    setFDeviceId(d.device_id);
    setFName(d.name);
    setFLocation(d.location || "");
    setFRole(d.role);
    setFormOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fName.trim() || (!editing && !fDeviceId.trim())) {
      toast.push("error", "Nhập đủ mã thiết bị và tên camera");
      return;
    }
    setSaving(true);
    try {
      if (editing) {
        await api.updateDevice(editing.device_id, {
          name: fName.trim(),
          location: fLocation.trim() || null,
          role: fRole,
        });
        toast.push("success", `Đã cập nhật camera ${editing.device_id}`);
      } else {
        const created = await api.createDevice({
          device_id: fDeviceId.trim().toUpperCase(),
          name: fName.trim(),
          location: fLocation.trim() || null,
          role: fRole,
        });
        toast.push("success", `Đã đăng ký camera ${created.device_id}`);
        if (created.device_token_plain) {
          setTokenReveal({
            deviceId: created.device_id,
            token: created.device_token_plain,
          });
        }
      }
      setFormOpen(false);
      await onRefreshShell();
    } catch (err) {
      toast.push("error", "Lưu thiết bị thất bại", err instanceof ApiError ? err.message : undefined);
    } finally {
      setSaving(false);
    }
  };

  const handleRotateToken = async (d: Device) => {
    const ok = await confirm({
      title: `Xoay (Rotate) Token của ${d.device_id}?`,
      body: "Token cũ sẽ lập tức mất hiệu lực. Bạn cần nạp Token mới vào firmware ESP32-CAM.",
      confirmLabel: "Tạo Token mới",
      destructive: true,
    });
    if (!ok) return;
    try {
      const res = await api.rotateDeviceToken(d.device_id);
      setTokenReveal({ deviceId: res.device_id, token: res.device_token_plain });
      toast.push("success", "Đã xoay Device Token thành công");
    } catch (err) {
      toast.push("error", "Xoay Token thất bại", err instanceof ApiError ? err.message : undefined);
    }
  };

  const handleReboot = async (d: Device) => {
    const ok = await confirm({
      title: `Khởi động lại từ xa ${d.device_id}?`,
      body: "Lệnh REBOOT sẽ được gửi qua MQTT tới ESP32-CAM. Camera sẽ ngoại tuyến khoảng 5–10 giây.",
      confirmLabel: "Gửi lệnh REBOOT",
    });
    if (!ok) return;
    try {
      await api.sendDeviceCommand(d.device_id, { action: "REBOOT" });
      toast.push("info", `Đã gửi lệnh REBOOT tới ${d.device_id}`);
    } catch (err) {
      toast.push("error", "Gửi lệnh REBOOT thất bại", err instanceof ApiError ? err.message : undefined);
    }
  };

  const handleDelete = async (d: Device) => {
    const ok = await confirm({
      title: `Xóa thiết bị ${d.device_id}?`,
      body: `Camera "${d.name}" sẽ bị xóa khỏi hệ thống. Nhật ký chấm công cũ vẫn giữ nguyên.`,
      confirmLabel: "Xóa thiết bị",
      destructive: true,
    });
    if (!ok) return;
    try {
      await api.deleteDevice(d.device_id);
      toast.push("success", `Đã xóa thiết bị ${d.device_id}`);
      await onRefreshShell();
    } catch (err) {
      toast.push("error", "Xóa thiết bị thất bại", err instanceof ApiError ? err.message : undefined);
    }
  };

  const openOfflineHistory = async (d: Device) => {
    setOfflineModalDev(d);
    setOfflineLogs([]);
    setLoadingOffline(true);
    try {
      setOfflineLogs(await api.deviceOfflineHistory(d.device_id));
    } catch (err) {
      toast.push("error", "Không tải được lịch sử rớt mạng", err instanceof ApiError ? err.message : undefined);
    } finally {
      setLoadingOffline(false);
    }
  };

  return (
    <div className="space-y-5 animate-reticle-in">
      <div className="flex items-end justify-between">
        <div>
          <p className="type-caption text-graphite-3">HẠ TẦNG BIÊN ESP32-CAM · MQTT TELEMETRY & BẢO MẬT TOKEN</p>
          <h1 className="type-h1 mt-0.5 text-graphite">Thiết bị ESP32-CAM</h1>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={onRefreshShell} className="btn-secondary px-3 py-2 text-[13px]">
            <RefreshCw className="h-3.5 w-3.5" />
            Làm mới
          </button>
          <button type="button" onClick={openCreate} className="btn-primary px-4 py-2 text-[13px]">
            <Plus className="h-4 w-4" />
            Khai báo ESP32-CAM
          </button>
        </div>
      </div>

      {devices.length === 0 ? (
        <div className="optical-card p-10">
          <OpticalEmptyState
            variant="viewfinder"
            title="Chưa có camera nào được khai báo"
            description="Khai báo thiết bị để nhận Device Token cấu hình cho firmware ESP32-CAM."
            actionLabel="Thêm thiết bị đầu tiên"
            onAction={openCreate}
          />
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-4">
          {devices.map((d) => {
            const rssiQuality =
              d.wifi_rssi == null
                ? "text-graphite-3"
                : d.wifi_rssi >= -65
                  ? "text-success"
                  : d.wifi_rssi >= -80
                    ? "text-warn"
                    : "text-danger";

            return (
              <div key={d.device_id} className="optical-card optical-card-hover flex flex-col justify-between p-5">
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2.5">
                      <div
                        className={`flex h-9 w-9 items-center justify-center rounded-sm border ${
                          d.is_online
                            ? "border-success/40 bg-success-soft text-success"
                            : "border-paper-400 bg-paper-200 text-graphite-3"
                        }`}
                      >
                        <Cpu className="h-4 w-4" />
                      </div>
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono-num text-[14px] font-bold text-graphite">
                            {d.device_id}
                          </span>
                          <StatusChip kind={d.is_online ? "success" : "muted"} label={d.is_online ? "ONLINE" : "OFFLINE"} />
                          <StatusChip kind="info" label={d.mode} />
                        </div>
                        <p className="mt-0.5 text-[13px] text-graphite-2">
                          {d.name} {d.location ? `· ${d.location}` : ""} · Role{" "}
                          <span className="font-mono-num font-semibold">{d.role}</span>
                        </p>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        onSelectCamera(d.device_id);
                        onNavigate("kiosk");
                      }}
                      className="btn-secondary px-2.5 py-1 text-[11px]"
                    >
                      Mở Kiosk →
                    </button>
                  </div>

                  {/* Khối thông số Telemetry */}
                  <div className="mt-4 grid grid-cols-4 gap-2 rounded-sm border border-paper-400 bg-paper-100 p-3 font-mono-num text-[12px]">
                    <div>
                      <span className="type-caption block text-[9px] text-graphite-3">WI-FI RSSI</span>
                      <span className={`mt-0.5 flex items-center gap-1 font-bold ${rssiQuality}`}>
                        {d.is_online ? <Wifi className="h-3 w-3" /> : <WifiOff className="h-3 w-3" />}
                        {d.wifi_rssi != null ? `${d.wifi_rssi} dBm` : "—"}
                      </span>
                    </div>
                    <div>
                      <span className="type-caption block text-[9px] text-graphite-3">FREE HEAP</span>
                      <span className="mt-0.5 block font-bold text-graphite">
                        {d.free_heap_kb != null ? `${d.free_heap_kb} KB` : "—"}
                      </span>
                    </div>
                    <div>
                      <span className="type-caption block text-[9px] text-graphite-3">FPS / LATENCY</span>
                      <span className="mt-0.5 block font-bold text-graphite">
                        {d.avg_fps != null ? d.avg_fps.toFixed(1) : "—"} /{" "}
                        {d.avg_latency_ms != null ? `${Math.round(d.avg_latency_ms)}ms` : "—"}
                      </span>
                    </div>
                    <div>
                      <span className="type-caption block text-[9px] text-graphite-3">FLASH / SEEN</span>
                      <span className="mt-0.5 block text-[11px] font-semibold text-graphite-2">
                        {d.flash_level}/255 · <RelativeTime iso={d.last_seen_at} />
                      </span>
                    </div>
                  </div>
                </div>

                {/* Hành động thiết bị */}
                <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-paper-400 pt-3">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => handleRotateToken(d)}
                      className="btn-secondary px-2.5 py-1.5 text-[11px]"
                    >
                      <KeyRound className="h-3.5 w-3.5" />
                      Xoay Token
                    </button>
                    <button
                      type="button"
                      onClick={() => openOfflineHistory(d)}
                      className="btn-secondary px-2.5 py-1.5 text-[11px]"
                    >
                      <History className="h-3.5 w-3.5" />
                      Lịch sử rớt mạng
                    </button>
                    <button
                      type="button"
                      onClick={() => handleReboot(d)}
                      className="btn-secondary px-2.5 py-1.5 text-[11px]"
                    >
                      <Power className="h-3.5 w-3.5" />
                      Reboot
                    </button>
                  </div>
                  <div className="flex items-center gap-1">
                    <button type="button" onClick={() => openEdit(d)} className="btn-secondary p-1.5">
                      <Edit2 className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDelete(d)}
                      className="btn-secondary p-1.5 text-danger"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Modal Khai báo / Sửa thiết bị */}
      {formOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-graphite/35 p-4 backdrop-blur-[2px]"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setFormOpen(false);
          }}
        >
          <form
            onSubmit={handleSave}
            className="animate-reticle-in w-full max-w-[460px] rounded-lg bg-paper-50 p-5 shadow-elev-3"
          >
            <div className="flex items-center justify-between border-b border-paper-400 pb-3">
              <h3 className="type-h2 text-graphite">
                {editing ? `Cập nhật ${editing.device_id}` : "Khai báo ESP32-CAM mới"}
              </h3>
              <button type="button" onClick={() => setFormOpen(false)} className="rounded-sm p-1 text-graphite-2">
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 space-y-3.5">
              <div>
                <label className="type-caption mb-1 block text-graphite-2">Mã thiết bị (DEVICE_ID) *</label>
                <input
                  value={fDeviceId}
                  onChange={(e) => setFDeviceId(e.target.value)}
                  disabled={Boolean(editing)}
                  placeholder="CAM_LOBBY_01"
                  className="optical-input font-mono-num w-full py-2 uppercase"
                  required
                />
              </div>

              <div>
                <label className="type-caption mb-1 block text-graphite-2">Tên hiển thị *</label>
                <input
                  value={fName}
                  onChange={(e) => setFName(e.target.value)}
                  placeholder="Camera Cổng chính"
                  className="optical-input w-full py-2"
                  required
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="type-caption mb-1 block text-graphite-2">Vị trí lắp đặt</label>
                  <input
                    value={fLocation}
                    onChange={(e) => setFLocation(e.target.value)}
                    placeholder="Tầng 1 — Sảnh lễ tân"
                    className="optical-input w-full py-2"
                  />
                </div>
                <div>
                  <label className="type-caption mb-1 block text-graphite-2">Vai trò chấm công</label>
                  <select
                    value={fRole}
                    onChange={(e) => setFRole(e.target.value as DeviceRole)}
                    className="optical-input font-mono-num w-full py-2"
                  >
                    <option value="AUTO">AUTO (Tự động Vào/Ra)</option>
                    <option value="IN_ONLY">IN_ONLY (Chỉ chấm Vào)</option>
                    <option value="OUT_ONLY">OUT_ONLY (Chỉ chấm Ra)</option>
                  </select>
                </div>
              </div>
            </div>

            <div className="mt-5 flex justify-end gap-2 border-t border-paper-400 pt-3.5">
              <button type="button" onClick={() => setFormOpen(false)} className="btn-secondary px-4 py-2 text-[13px]">
                Hủy
              </button>
              <button type="submit" disabled={saving} className="btn-primary px-4 py-2 text-[13px]">
                {saving ? "Đang lưu..." : editing ? "Cập nhật" : "Tạo & Sinh Token"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Modal hiển thị Device Token 1 lần duy nhất */}
      {tokenReveal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-graphite/45 p-4 backdrop-blur-[2px]">
          <div className="animate-reticle-in w-full max-w-[540px] rounded-lg bg-paper-50 p-5 shadow-elev-3">
            <div className="flex items-center gap-2 text-accent">
              <KeyRound className="h-5 w-5" />
              <h3 className="type-h2 text-graphite">
                Device Token — {tokenReveal.deviceId}
              </h3>
            </div>
            <p className="mt-2 rounded-sm border border-warn/40 bg-warn-soft/60 px-3 py-2 text-[12px] text-warn">
              Token này chỉ hiển thị <strong>duy nhất 1 lần</strong> (máy chủ chỉ lưu mã băm SHA-256). Hãy sao chép và nạp vào firmware ESP32-CAM ngay bây giờ.
            </p>

            <div className="mt-3 flex items-center justify-between gap-2 rounded-sm border border-paper-400 bg-paper-200 px-3 py-2.5">
              <code className="font-mono-num break-all text-[12px] font-bold text-graphite">
                {tokenReveal.token}
              </code>
              <CopyButton value={tokenReveal.token} />
            </div>

            <pre className="mt-3 overflow-x-auto rounded-sm bg-graphite p-3 font-mono-num text-[11px] text-paper-50">
{`// esp32_firmware/config.h
#define DEVICE_ID    "${tokenReveal.deviceId}"
#define DEVICE_TOKEN "${tokenReveal.token}"`}
            </pre>

            <div className="mt-5 flex justify-end">
              <button
                type="button"
                onClick={() => setTokenReveal(null)}
                className="btn-primary px-4 py-2 text-[13px]"
              >
                Tôi đã lưu Token
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal lịch sử rớt mạng */}
      {offlineModalDev && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-graphite/35 p-4 backdrop-blur-[2px]"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setOfflineModalDev(null);
          }}
        >
          <div className="animate-reticle-in w-full max-w-[560px] rounded-lg bg-paper-50 p-5 shadow-elev-3">
            <div className="flex items-center justify-between border-b border-paper-400 pb-3">
              <div>
                <p className="type-caption text-graphite-3">LỊCH SỬ MẤT KẾT NỐI (CAMERA_OFFLINE)</p>
                <h3 className="type-h2 text-graphite">{offlineModalDev.device_id}</h3>
              </div>
              <button
                type="button"
                onClick={() => setOfflineModalDev(null)}
                className="rounded-sm p-1 text-graphite-2"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 max-h-[360px] overflow-y-auto">
              {loadingOffline ? (
                <div className="space-y-2">
                  <SkeletonBlock className="h-10 w-full" />
                  <SkeletonBlock className="h-10 w-full" />
                </div>
              ) : offlineLogs.length === 0 ? (
                <p className="py-8 text-center text-[13px] text-graphite-3">
                  Thiết bị chưa từng ghi nhận sự cố rớt mạng nào.
                </p>
              ) : (
                <ul className="divide-y divide-paper-400">
                  {offlineLogs.map((v) => (
                    <li key={v.id} className="flex items-center justify-between py-2.5 text-[13px]">
                      <div>
                        <p className="font-mono-num font-semibold text-graphite">
                          {formatVnDateTime(v.created_at)}
                        </p>
                        <p className="text-[12px] text-graphite-2">
                          Ngày {v.work_date} · {v.review_note || "Mất heartbeat quá ngưỡng"}
                        </p>
                      </div>
                      <StatusChip
                        kind={v.status === "OPEN" ? "danger" : "muted"}
                        label={v.status}
                      />
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ===========================================================================
// TAB 8: CÀI ĐẶT HỆ THỐNG (SettingsPage)
// ===========================================================================
const modelLabels: Record<SpoofModel, string> = {
  minifasnetv2: "MiniFASNetV2",
  mobilenetv3_cdc: "MobileNetV3 + CDC",
};

export function SettingsPage(_props: PageSharedProps) {
  const toast = useToast();
  const [settings, setSettings] = useState<SystemSettings | null>(null);
  const [initialJson, setInitialJson] = useState("");
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [newRecipient, setNewRecipient] = useState("");
  const [soundOn, setSoundOn] = useState(() => isSoundEnabled());

  const fetchSettings = useCallback(async () => {
    setLoading(true);
    try {
      const [s, h] = await Promise.all([api.getSettings(), api.health()]);
      setSettings(s);
      setInitialJson(JSON.stringify(s));
      setHealth(h);
    } catch (err) {
      toast.push("error", "Không tải được cấu hình hệ thống", err instanceof ApiError ? err.message : undefined);
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    fetchSettings();
  }, [fetchSettings]);

  const isDirty = settings ? JSON.stringify(settings) !== initialJson : false;

  const handleSave = useCallback(async () => {
    if (!settings) return;
    if (settings.duplicate_threshold > settings.match_threshold) {
      toast.push("error","Ngưỡng chặn trùng không được cao hơn ngưỡng nhận diện");
      return;
    }
    if (settings.spoof_fake_threshold >= settings.spoof_real_threshold) {
      toast.push("error", "Ngưỡng giả mạo phải nhỏ hơn ngưỡng người thật");
      return;
    }
    setSaving(true);
    try {
      const initial: SystemSettings = JSON.parse(initialJson);
      const changes = Object.fromEntries(
        Object.entries(settings).filter(([key, value]) =>
          key !== "spoof_profiles" && JSON.stringify(value) !== JSON.stringify(initial[key as keyof SystemSettings])
        )
      );
      if (settings.spoof_model && ("spoof_model" in changes ||
          "spoof_fake_threshold" in changes || "spoof_real_threshold" in changes)) {
        changes.expected_spoof_model = initial.spoof_model;
        changes.spoof_model = settings.spoof_model;
        changes.spoof_fake_threshold = settings.spoof_fake_threshold;
        changes.spoof_real_threshold = settings.spoof_real_threshold;
      }
      const updated = await api.putSettings(changes);
      setSettings(updated);
      setInitialJson(JSON.stringify(updated));
      toast.push("success", "Đã lưu cấu hình hệ thống",
        updated.spoof_model && updated.spoof_model !== initial.spoof_model
          ? `${modelLabels[updated.spoof_model]} sẽ áp dụng từ khung hình và lô hậu kiểm tiếp theo.`
          : undefined);
    } catch (err) {
      toast.push("error", "Lưu cài đặt thất bại", err instanceof ApiError ? err.message : undefined);
    } finally {
      setSaving(false);
    }
  }, [settings, initialJson, toast]);

  // Ctrl+S lưu nhanh
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (isDirty && !saving) handleSave();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isDirty, saving, handleSave]);

  const toggleSound = () => {
    const next = !soundOn;
    setSoundOn(next);
    setSoundEnabled(next);
    toast.push("info", next ? "Đã bật âm thanh phản hồi quang học" : "Đã tắt âm thanh phản hồi");
  };

  if (loading || !settings) {
    return (
      <div className="space-y-4">
        <SkeletonBlock className="h-10 w-64" />
        <SkeletonBlock className="h-48 w-full" />
        <SkeletonBlock className="h-48 w-full" />
      </div>
    );
  }

  const updateTop = <K extends keyof SystemSettings>(k: K, v: SystemSettings[K]) => {
    setSettings((prev) => (prev ? { ...prev, [k]: v } : prev));
  };

  const activeModel = (JSON.parse(initialJson) as SystemSettings).spoof_model;
  const selectModel = (model: SpoofModel) => {
    const profile = settings.spoof_profiles?.[model];
    if (!profile) return;
    setSettings({
      ...settings,
      spoof_model: model,
      spoof_fake_threshold: profile.fake,
      spoof_real_threshold: profile.real,
    });
  };

  const addRecipient = () => {
    const email = newRecipient.trim();
    if (!email || !email.includes("@")) {
      toast.push("warn", "Địa chỉ email không hợp lệ");
      return;
    }
    const list = settings.daily_email_report.recipients || [];
    if (list.includes(email)) return;
    updateTop("daily_email_report", {
      ...settings.daily_email_report,
      recipients: [...list, email],
    });
    setNewRecipient("");
  };

  const removeRecipient = (email: string) => {
    updateTop("daily_email_report", {
      ...settings.daily_email_report,
      recipients: (settings.daily_email_report.recipients || []).filter((x) => x !== email),
    });
  };

  return (
    <div className="space-y-5 animate-reticle-in">
      {/* Header + Lưu */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="type-caption text-graphite-3">HIỆU CHUẨN QUANG HỌC & BỘ LỌC AI · CTRL+S ĐỂ LƯU</p>
          <h1 className="type-h1 mt-0.5 text-graphite">Cài đặt hệ thống</h1>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={toggleSound} className="btn-secondary px-3 py-2 text-[12px]">
            {soundOn ? <Volume2 className="h-4 w-4 text-accent" /> : <VolumeX className="h-4 w-4 text-graphite-3" />}
            <span>{soundOn ? "Âm thanh: Bật" : "Âm thanh: Tắt"}</span>
          </button>
          {isDirty && (
            <button
              type="button"
              onClick={() => setSettings(JSON.parse(initialJson) as SystemSettings)}
              className="btn-secondary px-3 py-2 text-[12px]"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Hoàn tác
            </button>
          )}
          <button
            type="button"
            disabled={!isDirty || saving}
            onClick={handleSave}
            className="btn-primary px-4 py-2 text-[13px]"
          >
            <Save className="h-4 w-4" />
            {saving ? "Đang lưu..." : isDirty ? "Lưu thay đổi *" : "Đã đồng bộ"}
          </button>
        </div>
      </div>

      {/* Dải Health Check Backend */}
      {health && (
        <div className="optical-card flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-[12px]">
          <div className="flex items-center gap-2">
            <CheckCircle2 className={`h-4 w-4 ${health.db_ok ? "text-success" : "text-danger"}`} />
            <span className="font-semibold text-graphite">Trạng thái hạ tầng máy chủ:</span>
            <StatusChip kind={health.db_ok ? "success" : "danger"} label={health.db_ok ? "DB OK" : "DB ERR"} />
          </div>
          <div className="flex flex-wrap items-center gap-2 font-mono-num text-[11px] text-graphite-2">
            <span className="rounded-xs bg-paper-200 px-2 py-0.5">STORAGE: {health.storage_backend}</span>
            <span className="rounded-xs bg-paper-200 px-2 py-0.5">QUEUE: {health.queue_backend}</span>
            <span className="rounded-xs bg-paper-200 px-2 py-0.5">MQTT: {health.mqtt_backend}</span>
            <span className="rounded-xs bg-paper-200 px-2 py-0.5">NOTIFY: {health.notify_backend}</span>
          </div>
        </div>
      )}

      {/* Khối 1: Nhận diện & Chống lặp */}
      <section className="optical-card p-5">
        <div className="mb-4 flex items-center gap-2 border-b border-paper-400 pb-3">
          <Sliders className="h-4 w-4 text-accent" />
          <h2 className="type-h2 text-graphite">1. Nhận diện Khuôn mặt & Chống chấm lặp</h2>
        </div>

        <div className="grid grid-cols-12 items-center gap-5">
          <div className="col-span-9 grid grid-cols-3 gap-4">
            <div>
              <label className="type-caption mb-1 block text-graphite-2">
                Ngưỡng Cosine ({settings.match_threshold.toFixed(2)})
              </label>
              <input
                type="range"
                min={0.3}
                max={0.85}
                step={0.01}
                value={settings.match_threshold}
                onChange={(e) => updateTop("match_threshold", Number(e.target.value))}
                className="optical-slider mt-2 w-full"
              />
              <div className="mt-1 flex justify-between font-mono-num text-[10px] text-graphite-3">
                <span>0.30 (Nới)</span>
                <span>0.55</span>
                <span>0.85 (Chặt)</span>
              </div>
            </div>

            <div>
              <label className="type-caption mb-1 block text-graphite-2">Kích thước mặt tối thiểu (px)</label>
              <input
                type="number"
                min={32}
                max={240}
                value={settings.min_face_px}
                onChange={(e) => updateTop("min_face_px", Number(e.target.value))}
                className="optical-input font-mono-num w-full py-2"
              />
            </div>

            <div>
              <label className="type-caption mb-1 block text-graphite-2">Số mặt tối đa / khung hình</label>
              <input
                type="number"
                min={1}
                max={10}
                value={settings.max_faces_per_frame}
                onChange={(e) => updateTop("max_faces_per_frame", Number(e.target.value))}
                className="optical-input font-mono-num w-full py-2"
              />
            </div>

            <div>
              <label className="type-caption mb-1 block text-graphite-2">Thời gian chống chấm lặp (phút)</label>
              <input
                type="number"
                min={0}
                max={120}
                value={settings.debounce_minutes}
                onChange={(e) => updateTop("debounce_minutes", Number(e.target.value))}
                className="optical-input font-mono-num w-full py-2"
              />
            </div>

            <div className="col-span-2">
              <label className="type-caption mb-1 block text-graphite-2">Phạm vi chống lặp (Debounce Scope)</label>
              <select
                value={settings.debounce_scope}
                onChange={(e) => updateTop("debounce_scope", e.target.value as DebounceScope)}
                className="optical-input w-full py-2"
              >
                <option value="GLOBAL">GLOBAL — Chặn lặp trên toàn bộ các camera</option>
                <option value="PER_CAMERA">PER_CAMERA — Chỉ chặn lặp trên cùng 1 camera</option>
              </select>
            </div>
          </div>

          <div className="col-span-3 flex flex-col items-center justify-center rounded-md border border-paper-400 bg-paper-100 p-3">
            <NeedleGauge
              value={settings.match_threshold}
              threshold={settings.match_threshold}
              size={104}
              label="NGƯỠNG HIỆN TẠI"
            />
          </div>
        </div>
        <div className="mt-5 grid gap-6 border-t border-paper-400 pt-4 md:grid-cols-2">
          <label className="text-sm">
            Chặn đăng ký trùng · <b>{settings.duplicate_threshold.toFixed(2)}</b>
            <input className="mt-2 w-full accent-accent" type="range" min={0.30} max={0.85} step={0.01}
              value={settings.duplicate_threshold} onChange={e=>updateTop("duplicate_threshold",Number(e.target.value))}/>
            <span className={settings.duplicate_threshold > settings.match_threshold?"text-danger":"text-graphite-2"}>
              Không vượt ngưỡng nhận diện. Kiểm tra thêm từ {(settings.duplicate_threshold-0.10).toFixed(2)} đến dưới {settings.duplicate_threshold.toFixed(2)}.
            </span>
          </label>
          <label className="text-sm">
            Chênh lệch Top 1 và Top 2 · <b>{settings.identity_margin.toFixed(2)}</b>
            <input className="mt-2 w-full accent-accent" type="range" min={0} max={0.5} step={0.01}
              value={settings.identity_margin} onChange={e=>updateTop("identity_margin",Number(e.target.value))}/>
            <span className="text-graphite-2">Dưới mức này, cần xác nhận qua Telegram. Đặt 0 để tắt. Nếu chưa liên kết, lượt cần xác nhận sẽ không được tính.</span>
          </label>
        </div>
      </section>

      {/* Khối 2: Active Liveness & Passive Anti-Spoof */}
      <div className="grid grid-cols-12 gap-5">
        <section className="optical-card col-span-6 p-5">
          <div className="mb-4 flex items-center gap-2 border-b border-paper-400 pb-3">
            <ShieldCheck className="h-4 w-4 text-accent" />
            <h2 className="type-h2 text-graphite">2. Active Liveness (Xoay đầu trực tiếp)</h2>
          </div>

          <div className="grid grid-cols-2 gap-3.5">
            <div>
              <label className="type-caption mb-1 block text-graphite-2">Số thử thách mỗi lượt</label>
              <select
                value={settings.liveness_num_actions}
                onChange={(e) => updateTop("liveness_num_actions", Number(e.target.value) as 0 | 1 | 2)}
                className="optical-input font-mono-num w-full py-2"
              >
                <option value={0}>0 — Tắt Active Liveness</option>
                <option value={1}>1 — 1 động tác ngẫu nhiên</option>
                <option value={2}>2 — 2 động tác liên tiếp</option>
              </select>
            </div>
            <div>
              <label className="type-caption mb-1 block text-graphite-2">Hết hạn thử thách (giây)</label>
              <input
                type="number"
                min={3}
                max={30}
                value={settings.liveness_timeout_sec}
                onChange={(e) => updateTop("liveness_timeout_sec", Number(e.target.value))}
                className="optical-input font-mono-num w-full py-2"
              />
            </div>
            <div>
              <label className="type-caption mb-1 block text-graphite-2">Ngưỡng Yaw trái/phải (°)</label>
              <input
                type="number"
                min={5}
                max={45}
                value={settings.liveness_yaw_deg}
                onChange={(e) => updateTop("liveness_yaw_deg", Number(e.target.value))}
                className="optical-input font-mono-num w-full py-2"
              />
            </div>
            <div>
              <label className="type-caption mb-1 block text-graphite-2">Ngưỡng Pitch Ngước / Cúi (°)</label>
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="number"
                  min={5}
                  max={40}
                  value={settings.liveness_pitch_up_deg}
                  onChange={(e) => updateTop("liveness_pitch_up_deg", Number(e.target.value))}
                  title="Ngước lên"
                  className="optical-input font-mono-num w-full py-2"
                />
                <input
                  type="number"
                  min={5}
                  max={40}
                  value={settings.liveness_pitch_down_deg}
                  onChange={(e) => updateTop("liveness_pitch_down_deg", Number(e.target.value))}
                  title="Cúi xuống"
                  className="optical-input font-mono-num w-full py-2"
                />
              </div>
            </div>
          </div>
        </section>

        <section className="optical-card col-span-6 p-5">
          <div className="mb-4 flex items-center gap-2 border-b border-paper-400 pb-3">
            <ShieldCheck className="h-4 w-4 text-success" />
            <h2 className="type-h2 text-graphite">3. Chống giả mạo</h2>
          </div>

          <div className="space-y-4">
            {activeModel && settings.spoof_profiles && (
              <div>
                <label htmlFor="spoof-model" className="type-caption mb-1 block text-graphite-3">
                  Mô hình hậu kiểm
                </label>
                <select
                  id="spoof-model"
                  className="optical-input w-full py-2"
                  value={settings.spoof_model}
                  disabled={saving}
                  onChange={(e) => selectModel(e.target.value as SpoofModel)}
                >
                  <option value="minifasnetv2">{modelLabels.minifasnetv2}</option>
                  <option value="mobilenetv3_cdc">{modelLabels.mobilenetv3_cdc}</option>
                </select>
                <p className="mt-1.5 text-xs text-graphite-3" aria-live="polite">
                  {activeModel !== settings.spoof_model
                    ? `Đang dùng ${modelLabels[activeModel]}. Bấm “Lưu thay đổi” để chuyển.`
                    : "Kiosk và hậu kiểm dùng chung mô hình. Mỗi mô hình lưu ngưỡng riêng."}
                </p>
              </div>
            )}
            <div className="flex justify-center rounded-md border border-paper-400 bg-paper-100 py-3">
              <SpectrometerBar
                score={(settings.spoof_fake_threshold + settings.spoof_real_threshold) / 2}
                fakeThreshold={settings.spoof_fake_threshold}
                realThreshold={settings.spoof_real_threshold}
                width={320}
              />
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="type-caption mb-1 block text-danger">
                  Giả mạo &lt; {settings.spoof_fake_threshold.toFixed(2)}
                </label>
                <input
                  type="range"
                  min={0.1}
                  max={0.7}
                  step={0.01}
                  value={settings.spoof_fake_threshold}
                  onChange={(e) => updateTop("spoof_fake_threshold", Number(e.target.value))}
                  className="optical-slider w-full"
                />
              </div>
              <div>
                <label className="type-caption mb-1 block text-success">
                  Người thật ≥ {settings.spoof_real_threshold.toFixed(2)}
                </label>
                <input
                  type="range"
                  min={0.4}
                  max={0.95}
                  step={0.01}
                  value={settings.spoof_real_threshold}
                  onChange={(e) => updateTop("spoof_real_threshold", Number(e.target.value))}
                  className="optical-slider w-full"
                />
              </div>
            </div>
          </div>
        </section>
      </div>

      {/* Khối 4: Góc La Bàn Enroll */}
      <section className="optical-card p-5">
        <div className="mb-4 flex items-center justify-between border-b border-paper-400 pb-3">
          <h2 className="type-h2 text-graphite">4. Cửa sổ Góc Đăng ký La Bàn (độ)</h2>
          <span className="font-mono-num text-[11px] text-graphite-3">enroll_angles</span>
        </div>
        <div className="grid grid-cols-5 gap-3">
          {(
            [
              ["frontal_yaw_deg", "Thẳng Yaw (±°)"],
              ["frontal_pitch_deg", "Thẳng Pitch (±°)"],
              ["yaw_min", "Quay ngang Min"],
              ["yaw_max", "Quay ngang Max"],
              ["deadzone_yaw", "Deadzone Yaw"],
              ["pitch_up_min", "Ngước lên Min"],
              ["pitch_up_max", "Ngước lên Max"],
              ["pitch_down_min", "Cúi xuống Min"],
              ["pitch_down_max", "Cúi xuống Max"],
              ["deadzone_pitch", "Deadzone Pitch"],
            ] as const
          ).map(([key, label]) => (
            <div key={key}>
              <label className="type-caption mb-1 block text-graphite-2">{label}</label>
              <input
                type="number"
                value={settings.enroll_angles[key]}
                onChange={(e) =>
                  updateTop("enroll_angles", {
                    ...settings.enroll_angles,
                    [key]: Number(e.target.value),
                  })
                }
                className="optical-input font-mono-num w-full py-1.5"
              />
            </div>
          ))}
        </div>
      </section>

      {/* Khối 5 & 6: Cảnh báo Telegram + Báo cáo Email hàng ngày */}
      <div className="grid grid-cols-12 gap-5">
        <section className="optical-card col-span-6 p-5">
          <div className="mb-4 flex items-center justify-between border-b border-paper-400 pb-3">
            <div className="flex items-center gap-2">
              <Bell className="h-4 w-4 text-accent" />
              <h2 className="type-h2 text-graphite">5. Cảnh báo Telegram</h2>
            </div>
            <label className="flex cursor-pointer items-center gap-2 text-[13px] font-semibold">
              <input
                type="checkbox"
                checked={settings.telegram_alerts.enabled}
                onChange={(e) =>
                  updateTop("telegram_alerts", {
                    ...settings.telegram_alerts,
                    enabled: e.target.checked,
                  })
                }
                className="accent-accent"
              />
              Kích hoạt
            </label>
          </div>

          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-2.5 text-[13px]">
              {(
                [
                  ["spoof", "Cảnh báo Giả mạo (Spoof)"],
                  ["offline", "Cảnh báo Camera Offline"],
                  ["unknown", "Cảnh báo Người lạ"],
                  ["liveness_fail", "Cảnh báo Trượt Liveness"],
                ] as const
              ).map(([k, label]) => (
                <label
                  key={k}
                  className="flex cursor-pointer items-center gap-2 rounded-sm border border-paper-400 bg-paper-100/70 px-3 py-2"
                >
                  <input
                    type="checkbox"
                    checked={settings.telegram_alerts[k]}
                    disabled={!settings.telegram_alerts.enabled}
                    onChange={(e) =>
                      updateTop("telegram_alerts", {
                        ...settings.telegram_alerts,
                        [k]: e.target.checked,
                      })
                    }
                    className="accent-accent"
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>

            <div>
              <label className="type-caption mb-1 block text-graphite-2">
                Cooldown chống spam cảnh báo Người lạ (giây)
              </label>
              <input
                type="number"
                min={10}
                max={3600}
                disabled={!settings.telegram_alerts.enabled}
                value={settings.telegram_alerts.unknown_alert_cooldown_sec}
                onChange={(e) =>
                  updateTop("telegram_alerts", {
                    ...settings.telegram_alerts,
                    unknown_alert_cooldown_sec: Number(e.target.value),
                  })
                }
                className="optical-input font-mono-num w-44 py-1.5"
              />
            </div>
          </div>
        </section>

        <section className="optical-card col-span-6 p-5">
          <div className="mb-4 flex items-center justify-between border-b border-paper-400 pb-3">
            <div className="flex items-center gap-2">
              <Mail className="h-4 w-4 text-info" />
              <h2 className="type-h2 text-graphite">6. Báo cáo Email hàng ngày</h2>
            </div>
            <label className="flex cursor-pointer items-center gap-2 text-[13px] font-semibold">
              <input
                type="checkbox"
                checked={settings.daily_email_report.enabled}
                onChange={(e) =>
                  updateTop("daily_email_report", {
                    ...settings.daily_email_report,
                    enabled: e.target.checked,
                  })
                }
                className="accent-accent"
              />
              Kích hoạt
            </label>
          </div>

          <div className="space-y-3">
            <div>
              <label className="type-caption mb-1 block text-graphite-2">Giờ gửi tự động (+07)</label>
              <input
                type="time"
                disabled={!settings.daily_email_report.enabled}
                value={settings.daily_email_report.send_time}
                onChange={(e) =>
                  updateTop("daily_email_report", {
                    ...settings.daily_email_report,
                    send_time: e.target.value,
                  })
                }
                className="optical-input font-mono-num w-36 py-1.5"
              />
            </div>

            <div>
              <label className="type-caption mb-1 block text-graphite-2">Danh sách người nhận</label>
              <div className="flex gap-2">
                <input
                  type="email"
                  disabled={!settings.daily_email_report.enabled}
                  value={newRecipient}
                  onChange={(e) => setNewRecipient(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addRecipient();
                    }
                  }}
                  placeholder="hr@company.vn"
                  className="optical-input flex-1 py-1.5"
                />
                <button
                  type="button"
                  disabled={!settings.daily_email_report.enabled}
                  onClick={addRecipient}
                  className="btn-secondary px-3 py-1.5 text-[12px]"
                >
                  Thêm
                </button>
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {(settings.daily_email_report.recipients || []).map((em) => (
                  <span
                    key={em}
                    className="inline-flex items-center gap-1.5 rounded-pill border border-paper-400 bg-paper-200 px-2.5 py-0.5 font-mono-num text-[11px] text-graphite"
                  >
                    {em}
                    <button
                      type="button"
                      onClick={() => removeRecipient(em)}
                      className="text-graphite-3 hover:text-danger"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}