import { useEffect, useState } from "react";
import { api } from "../api";

/* ================= SHIFTS ================= */
export function ShiftsPage() {
  const [shifts, setShifts] = useState<any[]>([]);
  const [form, setForm] = useState<any>({
    name: "", start_time: "08:00", end_time: "17:00",
    grace_late_minutes: 10, grace_early_minutes: 5,
    ot_threshold_minutes: 30, min_checkout_gap_minutes: 30,
    work_days: [1, 2, 3, 4, 5], is_default: false,
  });

  const load = () => api.listShifts().then(setShifts).catch(() => {});
  useEffect(() => { load(); }, []);

  const create = async () => {
    await api.createShift(form);
    load();
  };
  const remove = async (id: number) => {
    if (!confirm("Xóa ca này?")) return;
    await api.deleteShift(id);
    load();
  };

  return (
    <div className="tilt relative p-5 rounded-2xl bg-gradient-to-br from-smoke-750 to-smoke-800 border border-smoke-700" data-tilt="4">
      <h2 className="text-sm font-semibold mb-4">CA LÀM VIỆC</h2>
      <div className="grid grid-cols-2 gap-4">
        <div className="flex flex-col gap-2.5">
          {shifts.map((s) => (
            <div key={s.id} className="p-3 rounded-lg bg-white/[.03] border border-smoke-700 flex items-center gap-2">
              <div>
                <div className="text-xs font-semibold">{s.name} {s.is_default && <span className="text-[9px] text-neon-pink">DEFAULT</span>}</div>
                <div className="text-[10px] text-ash-500 font-mono">
                  {s.start_time} → {s.end_time} · late grace {s.grace_late_minutes}p · OT≥{s.ot_threshold_minutes}p
                </div>
              </div>
              <button onClick={() => remove(s.id)}
                className="ml-auto px-2 py-1 rounded bg-smoke-700 hover:bg-neon-red/20 hover:text-neon-red text-[10px]">
                Xóa
              </button>
            </div>
          ))}
        </div>
        <div className="flex flex-col gap-2.5">
          <input placeholder="Tên ca" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })}
            className="bg-smoke-900 border border-smoke-700 rounded-lg px-3 py-2 text-xs" />
          <div className="grid grid-cols-2 gap-2">
            <input type="time" value={form.start_time} onChange={(e) => setForm({ ...form, start_time: e.target.value })}
              className="bg-smoke-900 border border-smoke-700 rounded-lg px-3 py-2 text-xs" />
            <input type="time" value={form.end_time} onChange={(e) => setForm({ ...form, end_time: e.target.value })}
              className="bg-smoke-900 border border-smoke-700 rounded-lg px-3 py-2 text-xs" />
          </div>
          <button onClick={create}
            className="px-3 py-2 rounded-lg bg-gradient-to-br from-neon-pink to-neon-orange text-white text-xs font-semibold">
            + Tạo ca
          </button>
        </div>
      </div>
    </div>
  );
}

/* ================= DEVICES ================= */
export function DevicesPage() {
  const [devices, setDevices] = useState<any[]>([]);
  const [form, setForm] = useState<any>({ device_id: "", name: "", location: "", role: "AUTO" });
  const [flash, setFlash] = useState<Record<string, number>>({});

  const load = () => api.listDevices().then(setDevices).catch(() => {});
  useEffect(() => { load(); }, []);

  const create = async () => {
    await api.createDevice(form);
    setForm({ device_id: "", name: "", location: "", role: "AUTO" });
    load();
  };
  const remove = async (id: string) => {
    if (!confirm("Xóa thiết bị?")) return;
    await api.deleteDevice(id);
    load();
  };
  const setFlashCmd = async (devId: string, v: number) => {
    setFlash((f) => ({ ...f, [devId]: v }));
    await api.deviceCommand(devId, "SET_FLASH", { flash_level: v });
  };

  return (
    <div className="tilt relative p-5 rounded-2xl bg-gradient-to-br from-smoke-750 to-smoke-800 border border-smoke-700" data-tilt="4">
      <h2 className="text-sm font-semibold mb-4">THIẾT BỊ ESP32-CAM</h2>
      <div className="grid grid-cols-2 gap-4">
        <div className="flex flex-col gap-2.5">
          {devices.map((d) => (
            <div key={d.id} className="p-3 rounded-lg bg-white/[.03] border border-smoke-700">
              <div className="flex items-center gap-2">
                <span className={`w-2 h-2 rounded-full ${d.is_online ? "bg-neon-green" : "bg-neon-red"}`} />
                <span className="text-xs font-semibold">{d.name}</span>
                <span className="text-[10px] text-ash-500 font-mono ml-auto">{d.device_id}</span>
              </div>
              <div className="text-[10px] text-ash-500 mt-1">
                {d.location || "—"} · {d.role} · {d.is_online ? "ONLINE" : "OFFLINE"}
              </div>
              <div className="flex items-center gap-2 mt-2">
                <input type="range" min={0} max={255} value={flash[d.device_id] ?? d.flash_level ?? 0}
                  onChange={(e) => setFlashCmd(d.device_id, +e.target.value)}
                  className="flex-1 accent-neon-pink" />
                <button onClick={() => api.deviceCommand(d.device_id, "SNAPSHOT")}
                  className="px-2 py-1 rounded bg-smoke-700 hover:bg-neon-cyan/20 text-[10px]">Snapshot</button>
                <button onClick={() => remove(d.id)}
                  className="px-2 py-1 rounded bg-smoke-700 hover:bg-neon-red/20 hover:text-neon-red text-[10px]">Xóa</button>
              </div>
            </div>
          ))}
        </div>
        <div className="flex flex-col gap-2.5">
          <input placeholder="Device ID (vd cam01)" value={form.device_id} onChange={(e) => setForm({ ...form, device_id: e.target.value })}
            className="bg-smoke-900 border border-smoke-700 rounded-lg px-3 py-2 text-xs" />
          <input placeholder="Tên" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })}
            className="bg-smoke-900 border border-smoke-700 rounded-lg px-3 py-2 text-xs" />
          <input placeholder="Vị trí" value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })}
            className="bg-smoke-900 border border-smoke-700 rounded-lg px-3 py-2 text-xs" />
          <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}
            className="bg-smoke-900 border border-smoke-700 rounded-lg px-3 py-2 text-xs">
            <option value="AUTO">AUTO</option><option value="IN_ONLY">IN_ONLY</option><option value="OUT_ONLY">OUT_ONLY</option>
          </select>
          <button onClick={create}
            className="px-3 py-2 rounded-lg bg-gradient-to-br from-neon-pink to-neon-orange text-white text-xs font-semibold">
            + Thêm thiết bị
          </button>
        </div>
      </div>
    </div>
  );
}

/* ================= SETTINGS ================= */
export function SettingsPage() {
  const [settings, setSettings] = useState<Record<string, any>>({});
  const [dirty, setDirty] = useState<Record<string, any>>({});

  useEffect(() => { api.getSettings().then(setSettings).catch(() => {}); }, []);

  const save = async () => {
    await api.putSettings(dirty);
    setDirty({});
    api.getSettings().then(setSettings).catch(() => {});
  };

  const setVal = (k: string, v: any) => setDirty((d) => ({ ...d, [k]: v }));

  return (
    <div className="tilt relative p-5 rounded-2xl bg-gradient-to-br from-smoke-750 to-smoke-800 border border-smoke-700" data-tilt="4">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-sm font-semibold">CÀI ĐẶT HỆ THỐNG</h2>
        {Object.keys(dirty).length > 0 && (
          <button onClick={save}
            className="px-3 py-1.5 rounded-lg bg-gradient-to-br from-neon-pink to-neon-orange text-white text-xs font-semibold">
            Lưu thay đổi
          </button>
        )}
      </div>
      <div className="grid grid-cols-2 gap-3">
        {Object.entries(settings).map(([k, v]) => {
          const isObj = typeof v === "object" && v !== null;
          return (
            <div key={k} className="p-3 rounded-lg bg-white/[.03] border border-smoke-700">
              <div className="text-[10px] tracking-[.18em] text-ash-500 font-bold mb-1">{k}</div>
              {isObj ? (
                <textarea
                  defaultValue={JSON.stringify(v, null, 2)}
                  onChange={(e) => { try { setVal(k, JSON.parse(e.target.value)); } catch {} }}
                  className="w-full bg-smoke-900 border border-smoke-700 rounded px-2 py-1.5 text-[11px] font-mono h-24"
                />
              ) : typeof v === "number" ? (
                <input type="number" defaultValue={v} onChange={(e) => setVal(k, +e.target.value)}
                  className="w-full bg-smoke-900 border border-smoke-700 rounded px-2 py-1.5 text-xs font-mono" />
              ) : typeof v === "boolean" ? (
                <input type="checkbox" defaultChecked={v} onChange={(e) => setVal(k, e.target.checked)}
                  className="accent-neon-pink" />
              ) : (
                <input defaultValue={String(v)} onChange={(e) => setVal(k, e.target.value)}
                  className="w-full bg-smoke-900 border border-smoke-700 rounded px-2 py-1.5 text-xs font-mono" />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}