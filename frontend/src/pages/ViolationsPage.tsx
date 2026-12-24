import { useEffect, useState } from "react";
import { api } from "../api";

const TYPES = ["SPOOF_ATTEMPT", "NEED_REVIEW", "ACTIVE_LIVENESS_FAILED", "UNKNOWN_FACE", "MISSING_CHECKOUT", "CAMERA_OFFLINE"];

export default function ViolationsPage() {
  const [violations, setViolations] = useState<any[]>([]);
  const [filter, setFilter] = useState<string>("");
  const [selected, setSelected] = useState<any | null>(null);

  const load = () => api.listViolations(filter ? { type: filter } : {}).then(setViolations).catch(() => {});
  useEffect(() => { load(); }, [filter]);

  const review = async (id: string, action: string, extra: any = {}) => {
    await api.reviewViolation(id, { action, review_note: "Reviewed via UI", ...extra });
    setSelected(null);
    load();
  };

  const actionsFor = (type: string): { action: string; label: string; color: string }[] => {
    if (type === "SPOOF_ATTEMPT" || type === "NEED_REVIEW") {
      return [
        { action: "APPROVE_VALID", label: "Duyệt hợp lệ", color: "from-neon-green to-[#8AF5C0]" },
        { action: "CONFIRM_VIOLATION", label: "Xác nhận giả mạo", color: "from-neon-red to-[#FF8A8A]" },
      ];
    }
    if (type === "MISSING_CHECKOUT") {
      return [
        { action: "MANUAL_OVERRIDE", label: "Bổ sung giờ ra", color: "from-neon-cyan to-[#7DF9FF]" },
        { action: "CONFIRM_VIOLATION", label: "Đóng không bổ sung", color: "from-neon-orange to-[#FFB38A]" },
      ];
    }
    return [{ action: "RESOLVED", label: "Đã xem / Đóng", color: "from-smoke-600 to-smoke-500" }];
  };

  return (
    <div className="tilt relative p-5 rounded-2xl bg-gradient-to-br from-smoke-750 to-smoke-800 border border-smoke-700" data-tilt="4">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-sm font-semibold">VI PHẠM & CẦN DUYỆT</h2>
        <select value={filter} onChange={(e) => setFilter(e.target.value)}
          className="bg-smoke-800 border border-smoke-700 rounded-lg px-3 py-1.5 text-xs">
          <option value="">Tất cả loại</option>
          {TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
      </div>

      <div className="grid grid-cols-2 gap-2.5">
        {violations.map((v) => (
          <div key={v.id} onClick={() => setSelected(v)}
            className="p-3 rounded-lg bg-white/[.03] border border-smoke-700 hover:border-neon-pink/40 cursor-pointer transition">
            <div className="flex items-center gap-2 mb-1">
              <span className={`px-2 py-0.5 rounded text-[9px] font-bold ${
                v.severity === "HIGH" ? "bg-neon-red/20 text-neon-red" :
                v.severity === "MEDIUM" ? "bg-neon-yellow/20 text-neon-yellow" :
                "bg-neon-cyan/20 text-neon-cyan"
              }`}>{v.severity}</span>
              <span className="text-xs font-semibold">{v.type}</span>
              <span className="ml-auto text-[10px] text-ash-500">{v.status}</span>
            </div>
            <div className="text-[10px] text-ash-500">
              {new Date(v.created_at).toLocaleString("vi-VN")} · {v.employee_id || "—"}
            </div>
          </div>
        ))}
        {violations.length === 0 && <div className="text-xs text-ash-500 col-span-2">Không có vi phạm.</div>}
      </div>

      {selected && (
        <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={() => setSelected(null)}>
          <div className="bg-smoke-800 border border-smoke-700 rounded-2xl p-5 max-w-lg w-full" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold">{selected.type}</h3>
              <button onClick={() => setSelected(null)} className="text-ash-500 hover:text-white">✕</button>
            </div>
            <div className="text-xs text-ash-400 mb-4">
              <div>Trạng thái: <span className="text-white font-semibold">{selected.status}</span></div>
              <div>Thiết bị: {selected.device_id || "—"}</div>
              <div>Ngày: {selected.work_date}</div>
            </div>
            <div className="flex gap-2">
              {actionsFor(selected.type).map((a) => (
                <button key={a.action} onClick={() => review(selected.id, a.action)}
                  className={`flex-1 px-3 py-2 rounded-lg bg-gradient-to-br ${a.color} text-white text-xs font-semibold`}>
                  {a.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}