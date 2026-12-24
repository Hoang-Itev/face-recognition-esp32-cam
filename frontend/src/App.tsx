import { useEffect, useRef, useState } from "react";
import {
  LayoutDashboard, Camera, ShieldAlert, ClipboardList, Users,
  Clock, Cpu, Settings, LogOut, Wifi,
} from "lucide-react";
import DashboardPage from "./pages/DashboardPage";
import KioskPage from "./pages/KioskPage";
import AttendancePage from "./pages/AttendancePage";
import ViolationsPage from "./pages/ViolationsPage";
import EmployeesPage from "./pages/EmployeesPage";
import { ShiftsPage, DevicesPage, SettingsPage } from "./pages/AdminPages";

type Tab =
  | "dashboard" | "kiosk" | "violations" | "attendance"
  | "employees" | "shifts" | "devices" | "settings";

const TABS: { id: Tab; label: string; icon: any }[] = [
  { id: "dashboard", label: "Tổng quan", icon: LayoutDashboard },
  { id: "kiosk", label: "Kiosk", icon: Camera },
  { id: "violations", label: "Vi phạm", icon: ShieldAlert },
  { id: "attendance", label: "Lịch sử & Công", icon: ClipboardList },
  { id: "employees", label: "Nhân viên", icon: Users },
  { id: "shifts", label: "Ca làm", icon: Clock },
  { id: "devices", label: "Thiết bị", icon: Cpu },
  { id: "settings", label: "Cài đặt", icon: Settings },
];

export default function App() {
  const [tab, setTab] = useState<Tab>("dashboard");
  const [clock, setClock] = useState("");
  const glowRef = useRef<HTMLDivElement>(null);
  const dotRef = useRef<HTMLDivElement>(null);
  const ringRef = useRef<HTMLDivElement>(null);

  // Cursor 3 lớp
  useEffect(() => {
    let mx = innerWidth / 2, my = innerHeight / 2;
    let gx = mx, gy = my, rx = mx, ry = my;
    const onMove = (e: MouseEvent) => {
      mx = e.clientX; my = e.clientY;
      if (dotRef.current) dotRef.current.style.transform = `translate(${mx}px,${my}px)`;
    };
    addEventListener("mousemove", onMove);
    let raf = 0;
    const loop = () => {
      gx += (mx - gx) * 0.08; gy += (my - gy) * 0.08;
      rx += (mx - rx) * 0.18; ry += (my - ry) * 0.18;
      if (glowRef.current) glowRef.current.style.transform = `translate(${gx}px,${gy}px)`;
      if (ringRef.current) ringRef.current.style.transform = `translate(${rx}px,${ry}px)`;
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => { removeEventListener("mousemove", onMove); cancelAnimationFrame(raf); };
  }, []);

  // Đồng hồ
  useEffect(() => {
    const tick = () => setClock(new Date().toLocaleTimeString("vi-VN", { hour12: false }));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, []);

  // Tilt cho mọi phần tử .tilt
  useEffect(() => {
    const els = document.querySelectorAll<HTMLElement>(".tilt");
    const cleanups: (() => void)[] = [];
    els.forEach((el) => {
      const max = parseFloat(el.dataset.tilt || "8");
      const onMove = (e: MouseEvent) => {
        const r = el.getBoundingClientRect();
        const px = (e.clientX - r.left) / r.width;
        const py = (e.clientY - r.top) / r.height;
        el.style.setProperty("--mx", px * 100 + "%");
        el.style.setProperty("--my", py * 100 + "%");
        el.style.transform = `rotateX(${(0.5 - py) * max}deg) rotateY(${(px - 0.5) * max}deg)`;
        const g = el.querySelector<HTMLElement>(".glare");
        if (g) g.style.opacity = "0.8";
      };
      const onLeave = () => {
        el.style.transform = "";
        const g = el.querySelector<HTMLElement>(".glare");
        if (g) g.style.opacity = "0";
      };
      el.addEventListener("mousemove", onMove);
      el.addEventListener("mouseleave", onLeave);
      cleanups.push(() => {
        el.removeEventListener("mousemove", onMove);
        el.removeEventListener("mouseleave", onLeave);
      });
    });
    return () => cleanups.forEach((c) => c());
  }, [tab]);

  return (
    <div className="relative min-h-screen">
      <div id="cur-glow" ref={glowRef} />
      <div id="cur-ring" ref={ringRef} />
      <div id="cur-dot" ref={dotRef} />

      <div className="relative z-10 max-w-[1440px] mx-auto px-6 pb-28 pt-5">
        {/* Header */}
        <header className="flex items-center justify-between mb-6">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-xl bg-gradient-to-br from-neon-pink to-neon-orange grid place-items-center shadow-glow-pink">
              <span className="w-4 h-4 rounded-full bg-white shadow-[0_0_12px_#fff]" />
            </div>
            <div>
              <h1 className="text-[13px] font-bold tracking-[.18em] m-0">OPTICAL STUDIO</h1>
              <small className="block text-[9px] tracking-[.24em] text-ash-500 font-semibold">
                3D ATTENDANCE COMMAND CENTER
              </small>
            </div>
          </div>
          <div className="flex items-center gap-4">
            <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-smoke-800/80 border border-smoke-700 text-[11px] font-semibold backdrop-blur">
              <span className="w-2 h-2 rounded-full bg-neon-green animate-pulse-glow" />
              ESP32-CAM ONLINE
            </div>
            <div className="text-xl font-semibold font-mono">{clock}</div>
            <button className="p-2 rounded-lg border border-smoke-700 hover:bg-smoke-750 text-ash-500 hover:text-white transition">
              <LogOut size={16} />
            </button>
          </div>
        </header>

        {/* Page */}
        <main>
          {tab === "dashboard" && <DashboardPage />}
          {tab === "kiosk" && <KioskPage />}
          {tab === "violations" && <ViolationsPage />}
          {tab === "attendance" && <AttendancePage />}
          {tab === "employees" && <EmployeesPage />}
          {tab === "shifts" && <ShiftsPage />}
          {tab === "devices" && <DevicesPage />}
          {tab === "settings" && <SettingsPage />}
        </main>
      </div>

      {/* Nav */}
      <nav className="fixed left-1/2 bottom-5 -translate-x-1/2 z-50 flex gap-1 p-1.5 rounded-full bg-smoke-800/85 border border-smoke-700 backdrop-blur-xl shadow-panel">
        {TABS.map((t) => {
          const Icon = t.icon;
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`flex items-center gap-1.5 px-3.5 py-2 rounded-full text-[11px] font-semibold transition-all ${
                active
                  ? "bg-gradient-to-br from-neon-pink to-neon-orange text-white shadow-glow-pink"
                  : "text-ash-500 hover:text-white hover:bg-white/5"
              }`}
            >
              <Icon size={14} />
              {t.label}
            </button>
          );
        })}
      </nav>
    </div>
  );
}