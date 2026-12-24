import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  Download,
  Plus,
  RefreshCw,
  Search,
  UserX,
  X,
  XCircle,
} from "lucide-react";
import {
  AbsentEmployee,
  ApiError,
  AttendanceLog,
  DailyTimesheet,
  EventType,
  api,
  formatMinutes,
  formatVnTime,
  todayVnIso,
} from "../api";
import {
  AuthImage,
  OpticalEmptyState,
  SkeletonBlock,
  StatusChip,
  useConfirm,
  useToast,
} from "../optical";
import type { PageSharedProps } from "../App";

export default function AttendancePage({
  devices,
  employees,
  setDockSuppressed,
}: PageSharedProps) {
  const toast = useToast();
  const { confirm } = useConfirm();
  const searchRef = useRef<HTMLInputElement | null>(null);

  const [subTab, setSubTab] = useState<"logs" | "timesheets">("logs");
  const [fromDate, setFromDate] = useState<string>(todayVnIso());
  const [toDate, setToDate] = useState<string>(todayVnIso());
  const [empFilter, setEmpFilter] = useState<string>("");
  const [camFilter, setCamFilter] = useState<string>("");
  const [deptFilter, setDeptFilter] = useState<string>("");
  const [searchText, setSearchText] = useState<string>("");

  const [logs, setLogs] = useState<AttendanceLog[]>([]);
  const [timesheets, setTimesheets] = useState<DailyTimesheet[]>([]);
  const [absents, setAbsents] = useState<AbsentEmployee[]>([]);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);

  // Bulk selection trên sub-tab Nhật ký
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);

  // Modal Bổ sung chấm công tay
  const [manualOpen, setManualOpen] = useState(false);
  const [manualEmpId, setManualEmpId] = useState("");
  const [manualDate, setManualDate] = useState(todayVnIso());
  const [manualTime, setManualTime] = useState("17:00");
  const [manualType, setManualType] = useState<EventType>("CHECK_OUT");
  const [manualNote, setManualNote] = useState("");
  const [manualSaving, setManualSaving] = useState(false);

  const departments = useMemo(() => {
    const s = new Set<string>();
    employees.forEach((e) => {
      if (e.department) s.add(e.department);
    });
    return Array.from(s).sort();
  }, [employees]);

  const fetchData = useCallback(async () => {
    setLoading(true);
    try {
      if (subTab === "logs") {
        const res = await api.listAttendanceLogs({
          from_date: fromDate,
          to_date: toDate,
          employee_id: empFilter || undefined,
        });
        setLogs(res);
      } else {
        const [ts, ab] = await Promise.all([
          api.listTimesheets({
            from_date: fromDate,
            to_date: toDate,
            department: deptFilter || undefined,
          }),
          api.listAbsent(toDate),
        ]);
        setTimesheets(ts);
        setAbsents(ab);
      }
    } catch (err) {
      toast.push("error", "Không tải được dữ liệu chấm công", err instanceof ApiError ? err.message : undefined);
    } finally {
      setLoading(false);
    }
  }, [subTab, fromDate, toDate, empFilter, deptFilter, toast]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Bulk bar thế chỗ Floating Dock khi có dòng được chọn
  useEffect(() => {
    setDockSuppressed(subTab === "logs" && selectedIds.size > 0);
    return () => setDockSuppressed(false);
  }, [subTab, selectedIds.size, setDockSuppressed]);

  // Phím tắt `/` focus tìm kiếm, `ESC` đóng modal
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "/" && !manualOpen && document.activeElement?.tagName !== "INPUT" && document.activeElement?.tagName !== "TEXTAREA") {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === "Escape" && manualOpen) {
        setManualOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [manualOpen]);

  const filteredLogs = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return logs.filter((r) => {
      if (camFilter === "__MANUAL__" && !r.is_manual) return false;
      if (camFilter && camFilter !== "__MANUAL__" && r.device_code !== camFilter) return false;
      if (!q) return true;
      return `${r.full_name || ""} ${r.employee_code || ""} ${r.device_code || ""} ${r.manual_note || ""}`
        .toLowerCase()
        .includes(q);
    });
  }, [logs, camFilter, searchText]);

  const autoScanHintById = useMemo(() => {
    const groups = new Map<string, AttendanceLog[]>();
    for (const r of logs) {
      if (r.event_type !== "AUTO" || !r.is_valid) continue;
      const key = `${r.employee_code || r.full_name || "unknown"}__${r.work_date}`;
      const list = groups.get(key) ?? [];
      list.push(r);
      groups.set(key, list);
    }

    const result = new Map<string, { isCheckIn: boolean; order: number }>();
    groups.forEach((list) => {
      list.sort(
        (a, b) => new Date(a.scanned_at).getTime() - new Date(b.scanned_at).getTime()
      );
      list.forEach((item, idx) => {
        const order = idx + 1;
        result.set(item.id, { isCheckIn: order % 2 === 1, order });
      });
    });
    return result;
  }, [logs]);

  
  const filteredTimesheets = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    if (!q) return timesheets;
    return timesheets.filter((r) =>
      `${r.full_name} ${r.employee_code} ${r.department || ""} ${r.shift_name}`
        .toLowerCase()
        .includes(q)
    );
  }, [timesheets, searchText]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selectedIds.size === filteredLogs.length && filteredLogs.length > 0) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filteredLogs.map((l) => l.id)));
    }
  };

  const hasBlockingCheckout = useCallback(
    (target: AttendanceLog, ignoreIds: Set<string> = new Set()): boolean => {
      if (!target.is_valid || target.event_type === "CHECK_OUT") return false;
      const empKey = target.employee_code || target.full_name || "";
      const sameDayValid = logs
        .filter(
          (l) =>
            l.is_valid &&
            !ignoreIds.has(l.id) &&
            l.work_date === target.work_date &&
            (l.employee_code || l.full_name || "") === empKey
        )
        .sort((a, b) => new Date(a.scanned_at).getTime() - new Date(b.scanned_at).getTime());

      if (target.event_type === "CHECK_IN") {
        return sameDayValid.some(
          (l) =>
            l.id !== target.id &&
            (l.event_type === "CHECK_OUT" ||
              (l.event_type === "AUTO" &&
                new Date(l.scanned_at).getTime() > new Date(target.scanned_at).getTime()))
        );
      }

      // Trường hợp AUTO: lần lẻ (0, 2, ...) là Check-in, chỉ được hủy khi không còn lượt hợp lệ nào sau nó
      const idx = sameDayValid.findIndex((l) => l.id === target.id);
      return idx >= 0 && idx % 2 === 0 && idx < sameDayValid.length - 1;
    },
    [logs]
  );

  const handleBulkValidity = async (isValid: boolean) => {
    const ids = Array.from(selectedIds);
    if (!ids.length) return;

    // Nếu hủy hàng loạt: kiểm tra xem có Check-in nào còn giữ lại Check-out ngoài danh sách chọn không
    if (!isValid) {
      const selectedSet = new Set(ids);
      const blocked = logs.find(
        (l) => selectedSet.has(l.id) && hasBlockingCheckout(l, selectedSet)
      );
      if (blocked) {
        toast.push(
          "error",
          "Không thể hủy Check-in khi còn Check-out",
          `Vui lòng chọn hủy lượt Check-out ngày ${blocked.work_date} của ${blocked.full_name || blocked.employee_code} trước.`
        );
        return;
      }
    }

    const ok = await confirm({
      title: isValid ? `Khôi phục ${ids.length} lượt chấm công?` : `Hủy hiệu lực ${ids.length} lượt chấm công?`,
      body: isValid
        ? "Các bản ghi được chọn sẽ được tính lại vào bảng công v_daily_timesheets."
        : "Các bản ghi bị hủy sẽ bị loại khỏi bảng công động (vẫn giữ lịch sử để kiểm toán).",
      confirmLabel: isValid ? "Đánh dấu hợp lệ" : "Hủy hiệu lực",
      destructive: !isValid,
    });
    if (!ok) return;

    // Khi hủy: xử lý theo thời gian giảm dần (hủy Check-out trước, Check-in sau)
    const orderedIds = [...ids].sort((idA, idB) => {
      const a = logs.find((x) => x.id === idA);
      const b = logs.find((x) => x.id === idB);
      const tA = a ? new Date(a.scanned_at).getTime() : 0;
      const tB = b ? new Date(b.scanned_at).getTime() : 0;
      return isValid ? tA - tB : tB - tA;
    });

    setBulkBusy(true);
    let done = 0;
    for (const id of orderedIds) {
      try {
        await api.updateLogValidity(id, {
          is_valid: isValid,
          manual_note: isValid ? "Duyệt hợp lệ hàng loạt" : "Hủy hiệu lực hàng loạt",
        });
        done++;
      } catch {
        // tiếp tục các dòng còn lại
      }
    }
    setBulkBusy(false);
    setSelectedIds(new Set());
    toast.push("success", `Đã cập nhật ${done}/${ids.length} bản ghi`);
    fetchData();
  };

  const openManualModal = (prefillEmpId?: string, prefillDate?: string) => {
    setManualEmpId(prefillEmpId || employees[0]?.id || "");
    setManualDate(prefillDate || toDate || todayVnIso());
    setManualTime("17:00");
    setManualType("CHECK_OUT");
    setManualNote("");
    setManualOpen(true);
  };

  const submitManual = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!manualEmpId) {
      toast.push("error", "Chưa chọn nhân viên");
      return;
    }
    if (!manualNote.trim()) {
      toast.push("error", "Bắt buộc nhập lý do bổ sung chấm công tay");
      return;
    }
    setManualSaving(true);
    try {
      const scannedIso = `${manualDate}T${manualTime}:00+07:00`;
      await api.createManualAttendance({
        employee_id: manualEmpId,
        work_date: manualDate,
        scanned_at: scannedIso,
        event_type: manualType,
        manual_note: manualNote.trim(),
      });
      toast.push("success", "Đã bổ sung chấm công tay", `Loại ${manualType} · ${manualDate} ${manualTime}`);
      setManualOpen(false);
      fetchData();
    } catch (err) {
      toast.push("error", "Không thể bổ sung chấm công", err instanceof ApiError ? err.message : undefined);
    } finally {
      setManualSaving(false);
    }
  };

  const handleExportCsv = async () => {
    setExporting(true);
    try {
      const blob = await api.exportTimesheetsCsvBlob(fromDate, toDate);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `bang_cong_${fromDate}_${toDate}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast.push("success", "Đã xuất file CSV (UTF-8 BOM)", "Mở trực tiếp bằng Microsoft Excel không lỗi dấu.");
    } catch (err) {
      toast.push("error", "Xuất CSV thất bại", err instanceof ApiError ? err.message : undefined);
    } finally {
      setExporting(false);
    }
  };

  const renderSpoofChip = (status: AttendanceLog["spoof_status"], score: number | null) => {
    const scoreTxt = score != null ? ` ${score.toFixed(2)}` : "";
    if (status === "REAL") return <StatusChip kind="success" label={`REAL${scoreTxt}`} />;
    if (status === "NEED_REVIEW") return <StatusChip kind="warn-outline" label={`CẦN DUYỆT${scoreTxt}`} />;
    if (status === "SPOOF_DETECTED") return <StatusChip kind="danger" label={`SPOOF${scoreTxt}`} />;
    if (status === "SKIPPED") return <StatusChip kind="manual" label="BỎ QUA" />;
    return <StatusChip kind="muted" label="CHỜ HẬU KIỂM" />;
  };

  const renderTsStatus = (st: string) => {
    if (st === "PRESENT") return <StatusChip kind="success" label="ĐỦ CÔNG" />;
    if (st === "LATE") return <StatusChip kind="warn" label="ĐI TRỄ" />;
    if (st === "EARLY_LEAVE") return <StatusChip kind="warn-outline" label="VỀ SỚM" />;
    if (st === "LATE_AND_EARLY") return <StatusChip kind="danger" label="TRỄ & SỚM" />;
    if (st === "MISSING_CHECKOUT") return <StatusChip kind="danger" label="QUÊN RA" />;
    return <StatusChip kind="muted" label={st} />;
  };

  return (
    <div className="space-y-5 animate-reticle-in">
      {/* Header + Sub-tab switcher */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="type-caption text-graphite-3">HỒ SƠ CÔNG & KIỂM TOÁN · UTC+07</p>
          <h1 className="type-h1 mt-0.5 text-graphite">Lịch sử & Bảng công</h1>
        </div>

        <div className="flex items-center gap-2.5">
          <div className="flex rounded-pill border border-paper-400 bg-paper-50 p-1">
            <button
              type="button"
              onClick={() => {
                setSelectedIds(new Set());
                setSubTab("logs");
              }}
              className={`rounded-pill px-4 py-1.5 text-[12px] font-semibold transition-all duration-std ${
                subTab === "logs" ? "bg-graphite text-paper-50" : "text-graphite-2 hover:text-graphite"
              }`}
            >
              (a) Nhật ký chấm công
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectedIds(new Set());
                setSubTab("timesheets");
              }}
              className={`rounded-pill px-4 py-1.5 text-[12px] font-semibold transition-all duration-std ${
                subTab === "timesheets" ? "bg-graphite text-paper-50" : "text-graphite-2 hover:text-graphite"
              }`}
            >
              (b) Bảng công & Vắng mặt
            </button>
          </div>

          <button
            type="button"
            onClick={() => openManualModal()}
            className="btn-primary px-3.5 py-2 text-[13px]"
          >
            <Plus className="h-4 w-4" />
            Bổ sung chấm công tay
          </button>

          {subTab === "timesheets" && (
            <button
              type="button"
              disabled={exporting}
              onClick={handleExportCsv}
              className="btn-secondary px-3.5 py-2 text-[13px]"
            >
              <Download className="h-4 w-4" />
              {exporting ? "Đang xuất..." : "Xuất CSV"}
            </button>
          )}
        </div>
      </div>

      {/* Thanh bộ lọc */}
      <div className="optical-card flex flex-wrap items-center gap-3 p-3.5">
        <div className="flex items-center gap-2">
          <label className="type-caption text-graphite-3">TỪ</label>
          <input
            type="date"
            value={fromDate}
            onChange={(e) => setFromDate(e.target.value)}
            className="optical-input font-mono-num py-1.5 text-[13px]"
          />
          <label className="type-caption text-graphite-3">ĐẾN</label>
          <input
            type="date"
            value={toDate}
            onChange={(e) => setToDate(e.target.value)}
            className="optical-input font-mono-num py-1.5 text-[13px]"
          />
        </div>

        {subTab === "logs" ? (
          <>
            <select
              value={empFilter}
              onChange={(e) => setEmpFilter(e.target.value)}
              className="optical-input py-1.5 text-[13px]"
            >
              <option value="">Tất cả nhân viên</option>
              {employees.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.employee_code} — {e.full_name}
                </option>
              ))}
            </select>

            <select
              value={camFilter}
              onChange={(e) => setCamFilter(e.target.value)}
              className="optical-input py-1.5 text-[13px]"
            >
              <option value="">Tất cả nguồn</option>
              <option value="__MANUAL__">Chỉ chấm công tay</option>
              {devices.map((d) => (
                <option key={d.device_id} value={d.device_id}>
                  Camera {d.device_id}
                </option>
              ))}
            </select>
          </>
        ) : (
          <select
            value={deptFilter}
            onChange={(e) => setDeptFilter(e.target.value)}
            className="optical-input py-1.5 text-[13px]"
          >
            <option value="">Tất cả phòng ban</option>
            {departments.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        )}

        <div className="relative ml-auto min-w-[220px]">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-graphite-3" />
          <input
            ref={searchRef}
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder="Tìm tên, mã NV... (/)"
            className="optical-input w-full py-1.5 pl-8 text-[13px]"
          />
        </div>

        <button type="button" onClick={fetchData} className="btn-secondary px-2.5 py-1.5 text-[12px]">
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
        </button>
      </div>

      {/* Nội dung Sub-tab A: Nhật ký attendance_logs */}
      {subTab === "logs" && (
        <div className="optical-card overflow-hidden">
          {loading ? (
            <div className="space-y-3 p-5">
              {[0, 1, 2, 3, 4].map((i) => (
                <SkeletonBlock key={i} className="h-12 w-full" />
              ))}
            </div>
          ) : filteredLogs.length === 0 ? (
            <OpticalEmptyState
              variant="prism"
              title="Không có lượt chấm công nào"
              description="Chưa ghi nhận dữ liệu trong khoảng ngày và bộ lọc hiện tại."
              actionLabel="Bổ sung chấm công tay"
              onAction={() => openManualModal()}
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-[13px]">
                <thead>
                  <tr className="border-b border-paper-400 bg-paper-100/80 text-graphite-2">
                    <th className="w-10 px-3 py-2.5">
                      <input
                        type="checkbox"
                        aria-label="Chọn tất cả bản ghi"
                        checked={selectedIds.size === filteredLogs.length && filteredLogs.length > 0}
                        onChange={toggleSelectAll}
                        className="accent-accent"
                      />
                    </th>
                    <th className="type-caption px-3 py-2.5">Ảnh</th>
                    <th className="type-caption px-3 py-2.5">Nhân viên</th>
                    <th className="type-caption px-3 py-2.5">Thời gian</th>
                    <th className="type-caption px-3 py-2.5">Nguồn / Loại</th>
                    <th className="type-caption px-3 py-2.5">Cosine</th>
                    <th className="type-caption px-3 py-2.5">Hậu kiểm Spoof</th>
                    <th className="type-caption px-3 py-2.5">Hiệu lực</th>
                    <th className="type-caption px-3 py-2.5 text-right">Thao tác</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-paper-400/70">
                  {filteredLogs.map((log) => {
                    const checked = selectedIds.has(log.id);
                    return (
                      <tr
                        key={log.id}
                        className={`transition-colors ${
                          checked ? "bg-paper-100 border-l-[3px] border-l-accent" : "hover:bg-paper-100/70"
                        }`}
                      >
                        <td className="px-3 py-2.5">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleSelect(log.id)}
                            className="accent-accent"
                          />
                        </td>
                        <td className="px-3 py-2.5">
                          <AuthImage
                            src={log.image_url}
                            alt={log.full_name || "Ảnh chấm công"}
                            fallbackText={log.full_name || "NV"}
                            className="h-10 w-10 rounded-sm border border-paper-400"
                          />
                        </td>
                        <td className="px-3 py-2.5">
                          <p className="font-semibold text-graphite">{log.full_name || "—"}</p>
                          <p className="font-mono-num text-[11px] text-graphite-3">{log.employee_code}</p>
                        </td>
                        <td className="px-3 py-2.5 font-mono-num">
                          <p className="font-semibold text-graphite">{formatVnTime(log.scanned_at)}</p>
                          <p className="text-[11px] text-graphite-3">{log.work_date}</p>
                        </td>
                        <td className="px-3 py-2.5">
                          {(() => {
                            const autoHint = autoScanHintById.get(log.id);
                            return (
                              <>
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <StatusChip
                                    kind={
                                      log.event_type === "CHECK_IN"
                                        ? "success"
                                        : log.event_type === "CHECK_OUT"
                                          ? "accent"
                                          : "info"
                                    }
                                    label={log.event_type}
                                  />
                                  {autoHint && (
                                    <span
                                      className={`rounded-xs px-1.5 py-0.5 text-[10px] font-semibold ${
                                        autoHint.isCheckIn
                                          ? "bg-success-soft text-success"
                                          : "bg-accent-soft text-accent"
                                      }`}
                                    >
                                      {autoHint.isCheckIn ? "Check-in" : "Check-out"} · Lần {autoHint.order}
                                    </span>
                                  )}
                                  {log.is_manual ? (
                                    <StatusChip kind="manual" label="THỦ CÔNG" />
                                  ) : (
                                    <span className="font-mono-num text-[11px] text-graphite-2">
                                      {log.device_code || "—"}
                                    </span>
                                  )}
                                </div>
                                {log.manual_note && (
                                  <p className="mt-0.5 max-w-[220px] truncate text-[11px] text-manual" title={log.manual_note}>
                                    Ghi chú: {log.manual_note}
                                  </p>
                                )}
                              </>
                            );
                          })()}
                        </td>
                        <td className="px-3 py-2.5 font-mono-num font-semibold text-graphite">
                          {log.match_score != null ? log.match_score.toFixed(3) : "—"}
                        </td>
                        <td className="px-3 py-2.5">
                          {renderSpoofChip(log.spoof_status, log.spoof_score)}
                        </td>
                        <td className="px-3 py-2.5">
                          {log.is_valid ? (
                            <StatusChip kind="success" label="HỢP LỆ" />
                          ) : (
                            <StatusChip kind="danger" label="ĐÃ HỦY" />
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          <button
                            type="button"
                            onClick={async () => {
                              if (log.is_valid && hasBlockingCheckout(log)) {
                                toast.push(
                                  "error",
                                  "Không thể hủy Check-in trước",
                                  "Cần hủy lượt Check-out hợp lệ trong ngày trước khi hủy Check-in."
                                );
                                return;
                              }
                              const ok = await confirm({
                                title: log.is_valid ? "Hủy hiệu lực lượt chấm công?" : "Khôi phục lượt chấm công?",
                                body: `${log.full_name} lúc ${formatVnTime(log.scanned_at)} ngày ${log.work_date}.`,
                                confirmLabel: log.is_valid ? "Hủy hiệu lực" : "Khôi phục",
                                destructive: log.is_valid,
                              });
                              if (!ok) return;
                              try {
                                await api.updateLogValidity(log.id, { is_valid: !log.is_valid });
                                toast.push("success", "Đã cập nhật trạng thái hiệu lực");
                                fetchData();
                              } catch (err) {
                                toast.push("error", "Cập nhật thất bại", err instanceof ApiError ? err.message : undefined);
                              }
                            }}
                            className="text-[12px] font-medium text-graphite-2 hover:text-accent"
                          >
                            {log.is_valid ? "Hủy" : "Khôi phục"}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Nội dung Sub-tab B: Bảng công v_daily_timesheets + Danh sách ABSENT */}
      {subTab === "timesheets" && (
        <div className="space-y-5">
          <div className="optical-card overflow-hidden">
            {loading ? (
              <div className="space-y-3 p-5">
                {[0, 1, 2, 3].map((i) => (
                  <SkeletonBlock key={i} className="h-11 w-full" />
                ))}
              </div>
            ) : filteredTimesheets.length === 0 ? (
              <OpticalEmptyState
                variant="prism"
                title="Bảng công trống"
                description="Không có nhân viên nào phát sinh công hợp lệ trong khoảng ngày đã chọn."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-[13px]">
                  <thead>
                    <tr className="border-b border-paper-400 bg-paper-100/80 text-graphite-2">
                      <th className="type-caption px-3 py-2.5">Ngày</th>
                      <th className="type-caption px-3 py-2.5">Nhân viên</th>
                      <th className="type-caption px-3 py-2.5">Ca làm</th>
                      <th className="type-caption px-3 py-2.5">Giờ vào</th>
                      <th className="type-caption px-3 py-2.5">Giờ ra</th>
                      <th className="type-caption px-3 py-2.5">Đi trễ</th>
                      <th className="type-caption px-3 py-2.5">Về sớm</th>
                      <th className="type-caption px-3 py-2.5">OT</th>
                      <th className="type-caption px-3 py-2.5">Tổng công</th>
                      <th className="type-caption px-3 py-2.5">Trạng thái</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-paper-400/70">
                    {filteredTimesheets.map((ts) => (
                      <tr key={`${ts.employee_id}-${ts.work_date}`} className="hover:bg-paper-100/70">
                        <td className="px-3 py-2.5 font-mono-num text-[12px] text-graphite-2">
                          {ts.work_date}
                          {!ts.is_work_day && (
                            <span className="ml-1.5 rounded-xs bg-info-soft px-1 text-[10px] font-semibold text-info">
                              NGHỈ
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2.5">
                          <p className="font-semibold text-graphite">{ts.full_name}</p>
                          <p className="font-mono-num text-[11px] text-graphite-3">
                            {ts.employee_code} · {ts.department || "—"}
                          </p>
                        </td>
                        <td className="px-3 py-2.5 text-graphite-2">{ts.shift_name}</td>
                        <td className="px-3 py-2.5 font-mono-num font-semibold text-graphite">
                          {formatVnTime(ts.check_in_at)}
                        </td>
                        <td className="px-3 py-2.5 font-mono-num font-semibold text-graphite">
                          {formatVnTime(ts.check_out_at)}
                        </td>
                        <td className="px-3 py-2.5 font-mono-num">
                          {ts.late_minutes > 0 ? (
                            <span className="font-semibold text-warn">{ts.late_minutes}p</span>
                          ) : (
                            <span className="text-graphite-3">0</span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 font-mono-num">
                          {ts.early_leave_minutes > 0 ? (
                            <span className="font-semibold text-warn">{ts.early_leave_minutes}p</span>
                          ) : (
                            <span className="text-graphite-3">0</span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 font-mono-num">
                          {ts.overtime_minutes > 0 ? (
                            <span className="font-semibold text-info">+{ts.overtime_minutes}p</span>
                          ) : (
                            <span className="text-graphite-3">0</span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 font-mono-num font-bold text-graphite">
                          {formatMinutes(ts.work_minutes)}
                        </td>
                        <td className="px-3 py-2.5">
                          <div className="flex items-center gap-1.5">
                            {renderTsStatus(ts.status)}
                            {ts.has_manual_entry && <StatusChip kind="manual" label="TAY" />}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Danh sách Vắng mặt động (ABSENT) của ngày toDate */}
          <section className="optical-card p-5">
            <div className="mb-3 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <UserX className="h-4 w-4 text-graphite-2" />
                <h2 className="type-h2 text-graphite">Vắng mặt (ABSENT) ngày {toDate}</h2>
                <span className="font-mono-num rounded-pill bg-paper-200 px-2 py-0.5 text-[11px] font-semibold text-graphite-2">
                  {absents.length}
                </span>
              </div>
              <span className="text-[12px] text-graphite-3">
                Truy vấn động: Nhân viên hoạt động + đã enroll + có ca làm hôm nay nhưng chưa chấm
              </span>
            </div>

            {absents.length === 0 ? (
              <p className="rounded-sm border border-dashed border-paper-400 bg-paper-100 px-4 py-4 text-center text-[13px] text-graphite-2">
                Không có nhân viên vắng mặt trong ngày {toDate}.
              </p>
            ) : (
              <div className="grid grid-cols-3 gap-3">
                {absents.map((a) => (
                  <div
                    key={a.employee_id}
                    className="flex items-center justify-between rounded-sm border border-paper-400 bg-paper-50 px-3.5 py-2.5"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-semibold text-graphite">{a.full_name}</p>
                      <p className="font-mono-num text-[11px] text-graphite-3">
                        {a.employee_code} · {a.shift_name}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => openManualModal(a.employee_id, toDate)}
                      className="btn-secondary ml-2 shrink-0 px-2.5 py-1 text-[11px]"
                    >
                      Bổ sung công
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {/* Bulk Action Bar nổi dưới cùng (thế chỗ Floating Dock) */}
      {subTab === "logs" && selectedIds.size > 0 && (
        <div className="animate-reticle-in fixed bottom-6 left-1/2 z-40 flex h-14 -translate-x-1/2 items-center gap-3 rounded-pill bg-graphite px-5 text-paper-50 shadow-elev-3">
          <span className="font-mono-num text-[13px] font-semibold">
            Đã chọn {selectedIds.size} lượt
          </span>
          <span className="h-4 w-px bg-paper-50/20" />
          <button
            type="button"
            disabled={bulkBusy}
            onClick={() => handleBulkValidity(true)}
            className="flex items-center gap-1.5 rounded-pill bg-success px-3.5 py-1.5 text-[12px] font-semibold text-paper-50 hover:opacity-90"
          >
            <CheckCircle2 className="h-3.5 w-3.5" /> Đánh dấu hợp lệ
          </button>
          <button
            type="button"
            disabled={bulkBusy}
            onClick={() => handleBulkValidity(false)}
            className="flex items-center gap-1.5 rounded-pill bg-danger px-3.5 py-1.5 text-[12px] font-semibold text-paper-50 hover:opacity-90"
          >
            <XCircle className="h-3.5 w-3.5" /> Hủy hiệu lực
          </button>
          <button
            type="button"
            onClick={() => setSelectedIds(new Set())}
            className="rounded-pill px-2.5 py-1 text-[12px] text-paper-300 hover:bg-paper-50/10"
          >
            Bỏ chọn
          </button>
        </div>
      )}

      {/* Modal Bổ sung chấm công tay */}
      {manualOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-graphite/35 p-4 backdrop-blur-[2px]"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setManualOpen(false);
          }}
        >
          <form
            onSubmit={submitManual}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                submitManual();
              }
            }}
            className="animate-reticle-in w-full max-w-[460px] rounded-lg bg-paper-50 p-5 shadow-elev-3"
          >
            <div className="flex items-center justify-between border-b border-paper-400 pb-3">
              <div>
                <p className="type-caption text-manual">MANUAL OVERRIDE · AUDIT TRAIL</p>
                <h3 className="type-h2 text-graphite">Bổ sung chấm công thủ công</h3>
              </div>
              <button
                type="button"
                onClick={() => setManualOpen(false)}
                className="rounded-sm p-1 text-graphite-2 hover:bg-paper-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 space-y-3.5">
              <div>
                <label className="type-caption mb-1 block text-graphite-2">Nhân viên</label>
                <select
                  value={manualEmpId}
                  onChange={(e) => setManualEmpId(e.target.value)}
                  className="optical-input w-full py-2"
                  required
                >
                  <option value="" disabled>
                    Chọn nhân viên...
                  </option>
                  {employees.map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.employee_code} — {e.full_name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="type-caption mb-1 block text-graphite-2">Ngày công</label>
                  <input
                    type="date"
                    value={manualDate}
                    onChange={(e) => setManualDate(e.target.value)}
                    className="optical-input font-mono-num w-full py-2"
                    required
                  />
                </div>
                <div>
                  <label className="type-caption mb-1 block text-graphite-2">Giờ chấm (+07)</label>
                  <input
                    type="time"
                    value={manualTime}
                    onChange={(e) => setManualTime(e.target.value)}
                    className="optical-input font-mono-num w-full py-2"
                    required
                  />
                </div>
              </div>

              <div>
                <label className="type-caption mb-1 block text-graphite-2">Loại chấm công</label>
                <div className="grid grid-cols-2 gap-2">
                  {(["CHECK_IN", "CHECK_OUT"] as EventType[]).map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setManualType(t)}
                      className={`rounded-sm border py-2 font-mono-num text-[12px] font-semibold transition-colors ${
                        manualType === t
                          ? "border-manual bg-manual-soft text-manual"
                          : "border-paper-400 bg-paper-50 text-graphite-2 hover:bg-paper-100"
                      }`}
                    >
                      {t === "CHECK_IN" ? "CHECK_IN (Vào)" : "CHECK_OUT (Ra)"}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="type-caption mb-1 block text-graphite-2">
                  Lý do bổ sung <span className="text-danger">*</span>
                </label>
                <textarea
                  rows={3}
                  value={manualNote}
                  onChange={(e) => setManualNote(e.target.value)}
                  placeholder="Ví dụ: Nhân viên quên chấm ra, đã xác nhận qua bảo vệ..."
                  className="optical-input w-full"
                  required
                />
              </div>
            </div>

            <div className="mt-5 flex items-center justify-between border-t border-paper-400 pt-3.5">
              <span className="font-mono-num text-[11px] text-graphite-3">Ctrl+Enter để lưu</span>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setManualOpen(false)}
                  className="btn-secondary px-4 py-2 text-[13px]"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={manualSaving}
                  className="btn-primary px-4 py-2 text-[13px]"
                >
                  {manualSaving ? "Đang lưu..." : "Xác nhận bổ sung"}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}