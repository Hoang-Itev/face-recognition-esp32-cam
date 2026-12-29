import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Camera,
  RefreshCw,
  ShieldAlert,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import {
  ApiError,
  DashboardSummary,
  Violation,
  api,
  formatVnTime,
  todayVnIso,
} from "../api";
import {
  AuthImage,
  CountUpNumber,
  MeasurementTicks,
  OpticalEmptyState,
  RelativeTime,
  SkeletonBlock,
  StatusChip,
} from "../optical";
import type { PageSharedProps } from "../App";

function buildLast7Dates(endIso: string): string[] {
  const base = new Date(`${endIso}T00:00:00+07:00`);
  const out: string[] = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(base.getTime() - i * 86400 * 1000);
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Ho_Chi_Minh",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(d);
    out.push(fmt);
  }
  return out;
}

function Sparkline({ values, color = "#D94E28" }: { values: number[]; color?: string }) {
  const w = 68;
  const h = 26;
  const max = Math.max(1, ...values);
  const pts = values
    .map((v, i) => {
      const x = values.length <= 1 ? w : (i / (values.length - 1)) * (w - 4) + 2;
      const y = h - 3 - (v / max) * (h - 6);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="shrink-0" aria-hidden="true">
      <polyline
        fill="none"
        stroke={color}
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={pts}
      />
      {values.length > 0 && (() => {
        const lastVal = values[values.length - 1];
        const y = h - 3 - (lastVal / max) * (h - 6);
        return <circle cx={w - 2} cy={y} r="2.2" fill={color} />;
      })()}
    </svg>
  );
}

export default function DashboardPage({
  devices,
  employees,
  onSelectCamera,
  onNavigate,
  liveEvent,
}: PageSharedProps) {
  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [openViolations, setOpenViolations] = useState<Violation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [hoveredDayIdx, setHoveredDayIdx] = useState<number | null>(null);
  const [freshLogId, setFreshLogId] = useState<string | null>(null);

  const empAvatarMap = useMemo(() => {
    const m = new Map<string, string | null>();
    employees.forEach((e) => m.set(e.id, e.avatar_url));
    return m;
  }, [employees]);

  const fetchData = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const [sum, openVios] = await Promise.all([
        api.dashboardSummary(),
        api.listViolations({ status: "OPEN" }),
      ]);
      setSummary(sum);
      setOpenViolations(openVios);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Không tải được dữ liệu tổng quan");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Cập nhật realtime theo sự kiện từ /ws/dashboard
  useEffect(() => {
    if (!liveEvent) return;
    if (liveEvent.event_type === "ATTENDANCE_RECORDED") {
      const p = liveEvent.payload;
      const newId = String(p.attendance_id || `live-${liveEvent.receivedAt}`);
      setFreshLogId(newId);
      setSummary((prev) => {
        if (!prev) return prev;
        const entry = {
          id: newId,
          employee_id: String(p.employee_id || ""),
          full_name: String(p.full_name || "Nhân viên"),
          employee_code: String(p.employee_code || ""),
          scanned_at: String(p.scanned_at || new Date().toISOString()),
          event_type: (p.event_type as DashboardSummary["recent_logs"][0]["event_type"]) || "AUTO",
          spoof_status: "PENDING" as const,
          is_valid: true,
        };
        const deduped = prev.recent_logs.filter((r) => r.id !== newId);
        return {
          ...prev,
          recent_logs: [entry, ...deduped].slice(0, 20),
        };
      });
      fetchData(true);
    } else if (
      liveEvent.event_type === "ATTENDANCE_UPDATED" ||
      liveEvent.event_type === "SPOOF_UPDATED" ||
      liveEvent.event_type === "VIOLATION_CREATED"
    ) {
      fetchData(true);
    }
  }, [liveEvent, fetchData]);

  // Chuẩn hóa chuỗi 7 ngày cho biểu đồ & delta hôm nay vs hôm qua
  const chartDays = useMemo(() => {
    const endDate = summary?.work_date || todayVnIso();
    const dates = buildLast7Dates(endDate);
    const byDate = new Map(
      (summary?.weekly_chart || []).map((w) => [w.work_date, w])
    );
    return dates.map((d) => {
      const row = byDate.get(d);
      const present = row?.present_count || 0;
      const late = row?.late_count || 0;
      const onTimePct = present > 0 ? Math.round(((present - late) / present) * 100) : 0;
      return {
        date: d,
        label: `${d.slice(8, 10)}/${d.slice(5, 7)}`,
        present,
        late,
        onTimePct,
      };
    });
  }, [summary]);

  const presentSeries = chartDays.map((d) => d.present);
  const lateSeries = chartDays.map((d) => d.late);
  const deltaPresent =
    chartDays.length >= 2
      ? chartDays[chartDays.length - 1].present - chartDays[chartDays.length - 2].present
      : 0;
  const deltaLate =
    chartDays.length >= 2
      ? chartDays[chartDays.length - 1].late - chartDays[chartDays.length - 2].late
      : 0;

  const highVioCount = openViolations.filter((v) => v.severity === "HIGH").length;
  const medVioCount = openViolations.filter((v) => v.severity !== "HIGH").length;

  const totalExpected = (summary?.present_count || 0) + (summary?.absent_count || 0);
  const attendanceRate =
    totalExpected > 0 ? Math.round(((summary?.present_count || 0) / totalExpected) * 100) : 100;

  if (loading && !summary) {
    return (
      <div className="space-y-5 animate-reticle-in">
        <div className="grid grid-cols-4 gap-4">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="optical-card h-[142px] p-4">
              <SkeletonBlock className="h-3 w-24" />
              <SkeletonBlock className="mt-4 h-12 w-20" />
              <SkeletonBlock className="mt-4 h-3 w-32" />
            </div>
          ))}
        </div>
        <div className="grid grid-cols-12 gap-5">
          <div className="optical-card col-span-7 p-5">
            <SkeletonBlock className="h-5 w-40" />
            <div className="mt-4 space-y-3">
              {[0, 1, 2, 3, 4].map((i) => (
                <SkeletonBlock key={i} className="h-14 w-full" />
              ))}
            </div>
          </div>
          <div className="optical-card col-span-5 p-5">
            <SkeletonBlock className="h-5 w-48" />
            <SkeletonBlock className="mt-4 h-[280px] w-full" />
          </div>
        </div>
      </div>
    );
  }

  if (error && !summary) {
    return (
      <div className="optical-card p-8">
        <OpticalEmptyState
          variant="viewfinder"
          title="Không kết nối được dữ liệu tổng quan"
          description={error}
          actionLabel="Thử tải lại"
          onAction={() => fetchData()}
        />
      </div>
    );
  }

  // Tham số hình học cho biểu đồ SVG 7 ngày
  const svgW = 540;
  const svgH = 260;
  const padL = 36;
  const padR = 18;
  const padT = 20;
  const padB = 34;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;
  const chartPts = chartDays.map((d, idx) => {
    const x = padL + (idx / Math.max(1, chartDays.length - 1)) * plotW;
    const y = padT + (1 - d.onTimePct / 100) * plotH;
    return { ...d, x, y };
  });
  const linePath = chartPts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
  const areaPath =
    chartPts.length > 0
      ? `${linePath} L ${chartPts[chartPts.length - 1].x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${chartPts[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`
      : "";

  return (
    <div className="space-y-5 animate-reticle-in">
      {/* Tiêu đề trang */}
      <div className="flex items-end justify-between">
        <div>
          <p className="type-caption text-graphite-3">BẢNG ĐO VẬN HÀNH NGÀY · {summary?.work_date || todayVnIso()}</p>
          <h1 className="type-h1 mt-0.5 text-graphite">Tổng quan Chấm công</h1>
        </div>
        <button
          type="button"
          onClick={() => fetchData()}
          className="btn-secondary px-3 py-1.5 text-[12px]"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          <span>Làm mới</span>
        </button>
      </div>

      {/* 4 Thẻ KPI thước đo */}
      <section className="grid grid-cols-4 gap-4" aria-label="Chỉ số trong ngày">
        {/* KPI 1: Có mặt */}
        <div className="optical-card optical-card-hover flex h-[144px] flex-col justify-between p-4">
          <div className="flex items-center justify-between">
            <span className="type-caption text-graphite-2">Có mặt hôm nay</span>
            <Sparkline values={presentSeries} color="#16794C" />
          </div>
          <div className="flex items-stretch">
            <MeasurementTicks count={9} />
            <CountUpNumber value={summary?.present_count || 0} className="type-display-xl text-graphite" />
          </div>
          <div className="flex items-center gap-1.5 text-[12px]">
            {deltaPresent >= 0 ? (
              <TrendingUp className="h-3.5 w-3.5 text-success" />
            ) : (
              <TrendingDown className="h-3.5 w-3.5 text-danger" />
            )}
            <span className={deltaPresent >= 0 ? "font-medium text-success" : "font-medium text-danger"}>
              {deltaPresent >= 0 ? `+${deltaPresent}` : deltaPresent} so với hôm qua
            </span>
          </div>
        </div>

        {/* KPI 2: Đi trễ */}
        <div className="optical-card optical-card-hover flex h-[144px] flex-col justify-between p-4">
          <div className="flex items-center justify-between">
            <span className="type-caption text-graphite-2">Đi trễ hôm nay</span>
            <Sparkline values={lateSeries} color="#B86B00" />
          </div>
          <div className="flex items-stretch">
            <MeasurementTicks count={9} />
            <CountUpNumber value={summary?.late_count || 0} className="type-display-xl text-warn" />
          </div>
          <div className="flex items-center gap-1.5 text-[12px]">
            <span className={deltaLate <= 0 ? "font-medium text-success" : "font-medium text-danger"}>
              {deltaLate > 0 ? `+${deltaLate}` : deltaLate} lượt so với hôm qua
            </span>
          </div>
        </div>

        {/* KPI 3: Vắng mặt (tính động) */}
        <button
          type="button"
          onClick={() => onNavigate("attendance")}
          className="optical-card optical-card-hover flex h-[144px] flex-col justify-between p-4 text-left"
        >
          <div className="flex items-center justify-between">
            <span className="type-caption text-graphite-2">Vắng mặt (tính động)</span>
            <span className="font-mono-num rounded-xs bg-paper-200 px-1.5 py-0.5 text-[11px] font-semibold text-graphite-2">
              {attendanceRate}% đi làm
            </span>
          </div>
          <div className="flex items-stretch">
            <MeasurementTicks count={9} />
            <CountUpNumber value={summary?.absent_count || 0} className="type-display-xl text-graphite" />
          </div>
          <div className="flex items-center justify-between text-[12px] text-graphite-2">
            <span>Nhân viên đã enroll có ca hôm nay</span>
            <ArrowRight className="h-3.5 w-3.5 text-graphite-3" />
          </div>
        </button>

        {/* KPI 4: Vi phạm chờ duyệt */}
        <button
          type="button"
          onClick={() => onNavigate("violations")}
          className="optical-card optical-card-hover flex h-[144px] flex-col justify-between p-4 text-left"
        >
          <div className="flex items-center justify-between">
            <span className="type-caption text-graphite-2">Vi phạm chờ duyệt</span>
            <ShieldAlert
              className={`h-4 w-4 ${(summary?.open_violations_count || 0) > 0 ? "text-danger" : "text-success"}`}
            />
          </div>
          <div className="flex items-stretch">
            <MeasurementTicks count={9} />
            <CountUpNumber
              value={summary?.open_violations_count || 0}
              className={`type-display-xl ${(summary?.open_violations_count || 0) > 0 ? "text-danger" : "text-success"}`}
            />
          </div>
          <div className="flex items-center justify-between font-mono-num text-[11px] text-graphite-2">
            <span>
              {highVioCount} HIGH · {medVioCount} MED/LOW
            </span>
            <span className="font-sans text-[12px] font-medium text-accent">Mở hàng đợi →</span>
          </div>
        </button>
      </section>

      {/* Dải trạng thái thiết bị ESP32-CAM */}
      <section className="optical-card px-4 py-3">
        <div className="mb-2.5 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Camera className="h-4 w-4 text-graphite-2" />
            <h2 className="type-h3 text-graphite">Trạng thái ESP32-CAM</h2>
            <span className="font-mono-num rounded-xs bg-paper-200 px-1.5 py-0.5 text-[11px] text-graphite-2">
              {devices.filter((d) => d.is_online).length}/{devices.length} ONLINE
            </span>
          </div>
          <button
            type="button"
            onClick={() => onNavigate("devices")}
            className="text-[12px] font-medium text-accent hover:underline"
          >
            Quản lý thiết bị →
          </button>
        </div>

        {devices.length === 0 ? (
          <div className="flex items-center justify-between rounded-sm border border-dashed border-paper-400 bg-paper-100 px-4 py-3 text-[13px] text-graphite-2">
            <span>Chưa đăng ký camera ESP32-CAM nào trong hệ thống.</span>
            <button type="button" onClick={() => onNavigate("devices")} className="btn-primary px-3 py-1 text-[12px]">
              Thêm camera đầu tiên
            </button>
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {devices.map((cam) => (
              <button
                key={cam.device_id}
                type="button"
                onClick={() => {
                  onSelectCamera(cam.device_id);
                  onNavigate("kiosk");
                }}
                className="flex items-center gap-2.5 rounded-sm border border-paper-400 bg-paper-50 px-3 py-2 text-left transition-all duration-fast hover:-translate-y-px hover:border-paper-500 hover:shadow-elev-1"
              >
                <span
                  className={`h-2.5 w-2.5 rounded-full ${
                    !cam.is_online
                      ? "border border-graphite-3 bg-transparent"
                      : cam.mode === "ATTENDANCE"
                        ? "bg-accent animate-lens-flare"
                        : "bg-success"
                  }`}
                />
                <div className="leading-tight">
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono-num text-[12px] font-semibold text-graphite">
                      {cam.device_id}
                    </span>
                    <span className="rounded-xs bg-paper-200 px-1 font-mono-num text-[10px] text-graphite-2">
                      {{IDLE:"Tạm dừng", LIVE_PREVIEW:"Xem thử", ATTENDANCE:"Chấm công", ENROLL:"Đăng ký"}[cam.mode]}
                    </span>
                  </div>
                  <div className="mt-0.5 flex items-center gap-2 text-[11px] text-graphite-3">
                    <span>{cam.name}</span>
                    <span>·</span>
                    <RelativeTime iso={cam.last_seen_at} />
                  </div>
                </div>
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Lưới chính 2 cột: Feed chấm công realtime (7/12) + Biểu đồ 7 ngày (5/12) */}
      <div className="grid grid-cols-12 gap-5">
        {/* Feed chấm công mới */}
        <section className="optical-card col-span-7 flex flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-paper-400 px-5 py-3.5">
            <div className="flex items-center gap-2">
              <h2 className="type-h2 text-graphite">Chấm công mới nhất</h2>
              <span className="font-mono-num rounded-pill bg-paper-200 px-2 py-0.5 text-[11px] font-semibold text-graphite-2">
                {summary?.recent_logs.length || 0}
              </span>
            </div>
            <button
              type="button"
              onClick={() => onNavigate("attendance")}
              className="text-[12px] font-medium text-accent hover:underline"
            >
              Xem toàn bộ nhật ký →
            </button>
          </div>

          {!summary?.recent_logs.length ? (
            <OpticalEmptyState
              variant="viewfinder"
              title="Chưa có lượt chấm công nào"
              description="Các lượt mới sẽ hiển thị khi camera ở chế độ chấm công."
              actionLabel="Mở màn hình Kiosk"
              onAction={() => onNavigate("kiosk")}
            />
          ) : (
            <ul className="divide-y divide-paper-400/70">
              {summary.recent_logs.map((log) => {
                const borderAccent = !log.is_valid
                  ? "border-l-danger"
                  : log.event_type === "CHECK_IN"
                    ? "border-l-success"
                    : log.event_type === "CHECK_OUT"
                      ? "border-l-accent"
                      : "border-l-info";

                const spoofChip =
                  log.spoof_status === "REAL" ? (
                    <StatusChip kind="success" label="Người thật" />
                  ) : log.spoof_status === "NEED_REVIEW" ? (
                    <StatusChip kind="warn-outline" label="CẦN DUYỆT" />
                  ) : log.spoof_status === "SPOOF_DETECTED" ? (
                    <StatusChip kind="danger" label="Nghi giả mạo" />
                  ) : log.spoof_status === "SKIPPED" ? (
                    <StatusChip kind="manual" label="THỦ CÔNG" />
                  ) : (
                    <StatusChip kind="muted" label="CHỜ HẬU KIỂM" />
                  );

                return (
                  <li
                    key={log.id}
                    className={`flex h-16 items-center justify-between border-l-[3px] px-4 transition-all duration-fast hover:bg-paper-100 ${borderAccent} ${
                      freshLogId === log.id ? "animate-feed-in bg-accent-soft/40" : ""
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <AuthImage
                        src={empAvatarMap.get(log.employee_id)}
                        alt={log.full_name}
                        fallbackText={log.full_name}
                        className="h-9 w-9 shrink-0 rounded-sm border border-paper-400"
                      />
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-[14px] font-semibold text-graphite">
                            {log.full_name}
                          </span>
                          <span className="font-mono-num text-[11px] text-graphite-3">
                            {log.employee_code}
                          </span>
                        </div>
                        <div className="mt-0.5 flex items-center gap-2">
                          <StatusChip
                            kind={
                              log.event_type === "CHECK_IN"
                                ? "success"
                                : log.event_type === "CHECK_OUT"
                                  ? "accent"
                                  : "info"
                            }
                            label={log.event_type === "CHECK_IN" ? "Vào" : log.event_type === "CHECK_OUT" ? "Ra" : "Tự động"}
                          />
                          {spoofChip}
                          {log.identity_status === "WAITING" ? <StatusChip kind="warn-outline" label="Chờ Telegram" />
                          : log.identity_status === "CONFIRMED" ? <StatusChip kind="warn-outline" label="Đã xác nhận" />
                          : log.identity_status === "EXPIRED" ? <StatusChip kind="muted" label="Quá hạn" />
                          : log.identity_status === "DISPUTED" ? <StatusChip kind="danger" label="Báo nhầm" />
                          : !log.is_valid && (
                            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-danger">
                              <AlertTriangle className="h-3 w-3" /> Đã hủy công
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="text-right">
                      <p className="font-mono-num text-[13px] font-semibold text-graphite">
                        {formatVnTime(log.scanned_at)}
                      </p>
                      <RelativeTime
                        iso={log.scanned_at}
                        className="text-[11px] text-graphite-3"
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* Biểu đồ SVG 7 ngày: Tỷ lệ đi làm đúng giờ */}
        <section className="optical-card col-span-5 flex flex-col justify-between p-5">
          <div>
            <div className="flex items-baseline justify-between">
              <div>
                <p className="type-caption text-graphite-3">QUANG PHỔ CHUYÊN CẦN · 7 NGÀY</p>
                <h2 className="type-h2 mt-0.5 text-graphite">Tỷ lệ đi làm đúng giờ (%)</h2>
              </div>
              <span className="font-mono-num text-[12px] text-graphite-2">
                {chartDays[chartDays.length - 1]?.onTimePct ?? 0}% hôm nay
              </span>
            </div>

            <div className="relative mt-4">
              <svg
                viewBox={`0 0 ${svgW} ${svgH}`}
                className="h-[268px] w-full overflow-visible"
                role="img"
                aria-label="Biểu đồ tỷ lệ đi làm đúng giờ 7 ngày gần nhất"
              >
                {/* 4 Đường hairline ngang 25 / 50 / 75 / 100% */}
                {[0, 25, 50, 75, 100].map((pct) => {
                  const y = padT + (1 - pct / 100) * plotH;
                  return (
                    <g key={pct}>
                      <line
                        x1={padL}
                        y1={y}
                        x2={svgW - padR}
                        y2={y}
                        stroke={pct === 0 ? "#C9C1B2" : "#DFD9CE"}
                        strokeDasharray={pct === 0 ? undefined : "3 3"}
                        strokeWidth="1"
                      />
                      <text
                        x={padL - 8}
                        y={y + 3.5}
                        textAnchor="end"
                        className="font-mono-num fill-graphite-3 text-[10px]"
                      >
                        {pct}%
                      </text>
                    </g>
                  );
                })}

                {/* Vùng tô 8% opacity */}
                {areaPath && <path d={areaPath} fill="#D94E28" fillOpacity="0.08" />}

                {/* Đường vermilion 1.6px */}
                {linePath && (
                  <path
                    d={linePath}
                    fill="none"
                    stroke="#D94E28"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                )}

                {/* Điểm dữ liệu & vùng hover */}
                {chartPts.map((pt, idx) => {
                  const hovered = hoveredDayIdx === idx;
                  return (
                    <g
                      key={pt.date}
                      onMouseEnter={() => setHoveredDayIdx(idx)}
                      onMouseLeave={() => setHoveredDayIdx(null)}
                      className="cursor-pointer"
                    >
                      {hovered && (
                        <line
                          x1={pt.x}
                          y1={padT}
                          x2={pt.x}
                          y2={padT + plotH}
                          stroke="#D94E28"
                          strokeOpacity="0.35"
                          strokeDasharray="2 2"
                        />
                      )}
                      <circle
                        cx={pt.x}
                        cy={pt.y}
                        r={hovered ? 5.5 : 4}
                        fill={hovered ? "#D94E28" : "#FFFDF9"}
                        stroke="#D94E28"
                        strokeWidth="1.8"
                      />
                      <circle cx={pt.x} cy={pt.y} r="18" fill="transparent" />
                      <text
                        x={pt.x}
                        y={svgH - 10}
                        textAnchor="middle"
                        className={`font-mono-num text-[10px] ${
                          hovered ? "fill-graphite font-semibold" : "fill-graphite-3"
                        }`}
                      >
                        {pt.label}
                      </text>
                    </g>
                  );
                })}
              </svg>

              {/* Tooltip chi tiết ngày đang rê chuột */}
              {hoveredDayIdx !== null && chartPts[hoveredDayIdx] && (
                <div className="pointer-events-none absolute right-2 top-2 rounded-sm border border-paper-400 bg-paper-50/95 px-3 py-2 text-[12px] shadow-elev-2">
                  <p className="font-mono-num font-semibold text-graphite">
                    {chartPts[hoveredDayIdx].date}
                  </p>
                  <p className="mt-0.5 text-graphite-2">
                    Đúng giờ:{" "}
                    <span className="font-mono-num font-semibold text-accent">
                      {chartPts[hoveredDayIdx].onTimePct}%
                    </span>
                  </p>
                  <p className="text-graphite-2">
                    Có mặt:{" "}
                    <span className="font-mono-num font-semibold text-graphite">
                      {chartPts[hoveredDayIdx].present}
                    </span>{" "}
                    · Đi trễ:{" "}
                    <span className="font-mono-num font-semibold text-warn">
                      {chartPts[hoveredDayIdx].late}
                    </span>
                  </p>
                </div>
              )}
            </div>
          </div>

          <div className="mt-4 grid grid-cols-3 gap-2 border-t border-paper-400 pt-3">
            <div className="rounded-sm bg-paper-200/70 px-3 py-2">
              <span className="type-caption text-graphite-3">TỔNG 7 NGÀY</span>
              <p className="font-mono-num mt-0.5 text-[15px] font-bold text-graphite">
                {presentSeries.reduce((a, b) => a + b, 0)} lượt
              </p>
            </div>
            <div className="rounded-sm bg-paper-200/70 px-3 py-2">
              <span className="type-caption text-graphite-3">ĐI TRỄ 7 NGÀY</span>
              <p className="font-mono-num mt-0.5 text-[15px] font-bold text-warn">
                {lateSeries.reduce((a, b) => a + b, 0)} lượt
              </p>
            </div>
            <div className="rounded-sm bg-paper-200/70 px-3 py-2">
              <span className="type-caption text-graphite-3">CAMERA HOẠT ĐỘNG</span>
              <p className="font-mono-num mt-0.5 text-[15px] font-bold text-success">
                {devices.filter((d) => d.is_online).length}/{devices.length}
              </p>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}