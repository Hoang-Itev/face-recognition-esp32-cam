import { useEffect, useState } from "react";
import { api } from "../api";

export default function AttendancePage() {
  const [tab, setTab] = useState<"logs" | "timesheets" | "absent">("logs");
  const [logs, setLogs] = useState<any[]>([]);
  const [timesheets, setTimesheets] = useState<any[]>([]);
  const [absent, setAbsent] = useState<any[]>([]);
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));

  useEffect(() => {
    if (tab === "logs") api.attendanceLogs().then(setLogs).catch(() => {});
    if (tab === "timesheets") api.attendanceTimesheets({ work_date: date }).then(setTimesheets).catch(() => {});
    if (tab === "absent") api.attendanceAbsent(date).then(setAbsent).catch(() => {});
  }, [tab, date]);

  const exportCsv = async () => {
    const token = localStorage.getItem("access_token");
    const res = await fetch(`/api/v1/attendance/export.csv`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    const blob = await res.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `attendance_${date}.csv`;
    a.click();
  };

  return (
    <div className="tilt relative p-5 rounded-2xl bg-gradient-to-br from-smoke-750 to-smoke-800 border border-smoke-700" data-tilt="4">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-sm font-semibold">LỊCH SỬ & BẢNG CÔNG</h2>
        <div className="flex items-center gap-2">
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)}
            className="bg-smoke-800 border border-smoke-700 rounded-lg px-3 py-1.5 text-xs" />
          <button onClick={exportCsv}
            className="px-3 py-1.5 rounded-lg bg-gradient-to-br from-neon-pink to-neon-orange text-white text-xs font-semibold">
            Export CSV
          </button>
        </div>
      </div>

      <div className="flex gap-1.5 mb-4">
        {(["logs", "timesheets", "absent"] as const).map((t) => (
          <button key={t} onClick={() => setTab(t)}
            className={`px-3 py-1.5 rounded-lg text-[11px] font-semibold transition ${
              tab === t ? "bg-gradient-to-br from-neon-pink to-neon-orange text-white" : "bg-smoke-700 text-ash-400"
            }`}>
            {t === "logs" ? "Attendance Logs" : t === "timesheets" ? "Bảng công" : "Vắng mặt"}
          </button>
        ))}
      </div>

      <div className="overflow-x-auto">
        {tab === "logs" && (
          <table className="w-full text-xs">
            <thead className="text-ash-500 text-[10px] tracking-[.1em]">
              <tr className="border-b border-smoke-700">
                <th className="text-left py-2">Thời gian</th><th className="text-left">NV</th>
                <th className="text-left">Loại</th><th className="text-left">Score</th>
                <th className="text-left">Spoof</th><th className="text-left">Valid</th>
              </tr>
            </thead>
            <tbody>
              {logs.map((l) => (
                <tr key={l.id} className="border-b border-smoke-700/50 hover:bg-white/[.02]">
                  <td className="py-2 font-mono">{new Date(l.scanned_at).toLocaleString("vi-VN")}</td>
                  <td>{l.full_name || l.employee_id}</td>
                  <td>{l.event_type}</td>
                  <td className="font-mono">{l.match_score?.toFixed(2)}</td>
                  <td>{l.spoof_status}</td>
                  <td>{l.is_valid ? "✓" : "✗"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {tab === "timesheets" && (
          <table className="w-full text-xs">
            <thead className="text-ash-500 text-[10px] tracking-[.1em]">
              <tr className="border-b border-smoke-700">
                <th className="text-left py-2">NV</th><th className="text-left">In</th><th className="text-left">Out</th>
                <th className="text-left">Late</th><th className="text-left">Early</th>
                <th className="text-left">OT</th><th className="text-left">Work</th><th className="text-left">Status</th>
              </tr>
            </thead>
            <tbody>
              {timesheets.map((t) => (
                <tr key={t.employee_id + t.work_date} className="border-b border-smoke-700/50 hover:bg-white/[.02]">
                  <td className="py-2">{t.full_name}</td>
                  <td className="font-mono">{t.check_in_at ? new Date(t.check_in_at).toLocaleTimeString("vi-VN") : "—"}</td>
                  <td className="font-mono">{t.check_out_at ? new Date(t.check_out_at).toLocaleTimeString("vi-VN") : "—"}</td>
                  <td className="font-mono text-neon-orange">{t.late_minutes}</td>
                  <td className="font-mono text-neon-yellow">{t.early_leave_minutes}</td>
                  <td className="font-mono text-neon-green">{t.overtime_minutes}</td>
                  <td className="font-mono">{t.work_minutes}</td>
                  <td>{t.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {tab === "absent" && (
          <div className="grid grid-cols-3 gap-2.5">
            {absent.map((a) => (
              <div key={a.employee_id} className="p-3 rounded-lg bg-white/[.03] border border-smoke-700">
                <div className="text-xs font-semibold">{a.full_name}</div>
                <div className="text-[10px] text-ash-500">{a.employee_code} · {a.department}</div>
              </div>
            ))}
            {absent.length === 0 && <div className="text-xs text-ash-500">Không có nhân viên vắng.</div>}
          </div>
        )}
      </div>
    </div>
  );
}