import { useEffect, useState } from "react";
import { api } from "../api";

export default function EmployeesPage() {
  const [employees, setEmployees] = useState<any[]>([]);
  const [shifts, setShifts] = useState<any[]>([]);
  const [modal, setModal] = useState<"create" | "enroll" | null>(null);
  const [form, setForm] = useState<any>({ employee_code: "", full_name: "", department: "", shift_id: 1 });
  const [enrollTab, setEnrollTab] = useState<"esp32" | "upload">("esp32");
  const [freeMode, setFreeMode] = useState(false);
  const [flash, setFlash] = useState(0);
  const [uploadFiles, setUploadFiles] = useState<FileList | null>(null);
  const [targetEmp, setTargetEmp] = useState<any | null>(null);

  const load = () => {
    api.listEmployees().then(setEmployees).catch(() => {});
    api.listShifts().then(setShifts).catch(() => {});
  };
  useEffect(() => { load(); }, []);

  const create = async () => {
    await api.createEmployee(form);
    setModal(null);
    setForm({ employee_code: "", full_name: "", department: "", shift_id: 1 });
    load();
  };

  const remove = async (id: string) => {
    if (!confirm("Xóa cứng nhân viên này?")) return;
    await api.deleteEmployee(id);
    load();
  };

  const uploadEnroll = async () => {
    if (!targetEmp || !uploadFiles) return;
    const fd = new FormData();
    Array.from(uploadFiles).forEach((f) => fd.append("files", f));
    const token = localStorage.getItem("access_token");
    await fetch(`/api/v1/employees/${targetEmp.id}/enroll/upload`, {
      method: "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: fd,
    });
    setModal(null);
    load();
  };

  return (
    <div className="tilt relative p-5 rounded-2xl bg-gradient-to-br from-smoke-750 to-smoke-800 border border-smoke-700" data-tilt="4">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-sm font-semibold">NHÂN VIÊN & ĐĂNG KÝ MẶT</h2>
        <button onClick={() => setModal("create")}
          className="px-3 py-1.5 rounded-lg bg-gradient-to-br from-neon-pink to-neon-orange text-white text-xs font-semibold">
          + Thêm nhân viên
        </button>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="text-ash-500 text-[10px] tracking-[.1em]">
            <tr className="border-b border-smoke-700">
              <th className="text-left py-2">Mã</th><th className="text-left">Tên</th>
              <th className="text-left">Phòng</th><th className="text-left">Ca</th>
              <th className="text-left">Enrolled</th><th className="text-left">Active</th><th></th>
            </tr>
          </thead>
          <tbody>
            {employees.map((e) => (
              <tr key={e.id} className="border-b border-smoke-700/50 hover:bg-white/[.02]">
                <td className="py-2 font-mono">{e.employee_code}</td>
                <td>{e.full_name}</td>
                <td>{e.department || "—"}</td>
                <td>{shifts.find((s) => s.id === e.shift_id)?.name || e.shift_id}</td>
                <td>{e.enrolled_count}</td>
                <td>{e.is_enrolled ? "✓" : "✗"}</td>
                <td className="text-right">
                  <button onClick={() => { setTargetEmp(e); setModal("enroll"); }}
                    className="px-2 py-1 rounded bg-smoke-700 hover:bg-neon-cyan/20 hover:text-neon-cyan text-[10px] mr-1">
                    Đăng ký mặt
                  </button>
                  <button onClick={() => remove(e.id)}
                    className="px-2 py-1 rounded bg-smoke-700 hover:bg-neon-red/20 hover:text-neon-red text-[10px]">
                    Xóa
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Create modal */}
      {modal === "create" && (
        <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={() => setModal(null)}>
          <div className="bg-smoke-800 border border-smoke-700 rounded-2xl p-5 max-w-md w-full" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-sm font-semibold mb-3">Thêm nhân viên</h3>
            <div className="flex flex-col gap-2.5">
              <input placeholder="Mã NV" value={form.employee_code} onChange={(e) => setForm({ ...form, employee_code: e.target.value })}
                className="bg-smoke-900 border border-smoke-700 rounded-lg px-3 py-2 text-xs" />
              <input placeholder="Họ tên" value={form.full_name} onChange={(e) => setForm({ ...form, full_name: e.target.value })}
                className="bg-smoke-900 border border-smoke-700 rounded-lg px-3 py-2 text-xs" />
              <input placeholder="Phòng ban" value={form.department} onChange={(e) => setForm({ ...form, department: e.target.value })}
                className="bg-smoke-900 border border-smoke-700 rounded-lg px-3 py-2 text-xs" />
              <select value={form.shift_id} onChange={(e) => setForm({ ...form, shift_id: +e.target.value })}
                className="bg-smoke-900 border border-smoke-700 rounded-lg px-3 py-2 text-xs">
                {shifts.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
              <div className="flex gap-2 mt-2">
                <button onClick={() => setModal(null)} className="flex-1 px-3 py-2 rounded-lg bg-smoke-700 text-xs">Hủy</button>
                <button onClick={create} className="flex-1 px-3 py-2 rounded-lg bg-gradient-to-br from-neon-pink to-neon-orange text-white text-xs font-semibold">Lưu</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Enroll modal */}
      {modal === "enroll" && targetEmp && (
        <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={() => setModal(null)}>
          <div className="bg-smoke-800 border border-smoke-700 rounded-2xl p-5 max-w-lg w-full" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold">Đăng ký mặt · {targetEmp.full_name}</h3>
              <button onClick={() => setModal(null)} className="text-ash-500 hover:text-white">✕</button>
            </div>
            <div className="flex gap-1.5 mb-4">
              {(["esp32", "upload"] as const).map((t) => (
                <button key={t} onClick={() => setEnrollTab(t)}
                  className={`flex-1 px-3 py-2 rounded-lg text-xs font-semibold ${
                    enrollTab === t ? "bg-gradient-to-br from-neon-pink to-neon-orange text-white" : "bg-smoke-700 text-ash-400"
                  }`}>
                  {t === "esp32" ? "ESP32-CAM" : "Upload ảnh"}
                </button>
              ))}
            </div>

            {enrollTab === "esp32" && (
              <div className="flex flex-col gap-3">
                <label className="flex items-center gap-2 text-xs">
                  <input type="checkbox" checked={freeMode} onChange={(e) => setFreeMode(e.target.checked)} className="accent-neon-pink" />
                  Chế độ tự do (không ép góc)
                </label>
                <div>
                  <div className="text-[10px] tracking-[.18em] text-ash-500 font-bold mb-1">FLASH · {flash}</div>
                  <input type="range" min={0} max={255} value={flash} onChange={(e) => setFlash(+e.target.value)}
                    className="w-full accent-neon-pink" />
                </div>
                <div className="text-[11px] text-ash-500">Bật đèn, giữ khuôn mặt trong khung. Hệ thống tự chụp đủ 7 góc.</div>
                <button onClick={() => setModal(null)}
                  className="px-3 py-2 rounded-lg bg-smoke-700 text-xs font-semibold">Đóng</button>
              </div>
            )}

            {enrollTab === "upload" && (
              <div className="flex flex-col gap-3">
                <input type="file" multiple accept="image/*" onChange={(e) => setUploadFiles(e.target.files)}
                  className="text-xs" />
                <div className="text-[11px] text-ash-500">Chọn 1–7 ảnh rõ mặt. Hệ thống trích vector và lưu.</div>
                <button onClick={uploadEnroll}
                  className="px-3 py-2 rounded-lg bg-gradient-to-br from-neon-pink to-neon-orange text-white text-xs font-semibold">
                  Tải lên & Đăng ký
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}