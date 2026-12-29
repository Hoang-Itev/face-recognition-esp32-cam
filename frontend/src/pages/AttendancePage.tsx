import { createPortal } from "react-dom";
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
  liveEvent,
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

  const [page, setPage] = useState(0);
  const [more, setMore] = useState(false);
  const requestId = useRef(0);
  const pageSize = 50;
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

  const fetchData = useCallback(async (silent = false) => {
    const id = ++requestId.current;
    if (!fromDate || !toDate || fromDate > toDate) {
      setLogs([]); setTimesheets([]); setAbsents([]); setMore(false); setLoading(false);
      return;
    }
    if (!silent) setLoading(true);
    try {
      if (subTab === "logs") {
        const res = await api.listAttendanceLogs({
          from_date: fromDate,
          to_date: toDate,
          employee_id: empFilter || undefined,
          camera: camFilter || undefined, search: searchText.trim() || undefined,
          offset: pageSize * page, limit: pageSize + 1,
        });
        if (id !== requestId.current) return;
        setMore(res.length > pageSize);
        setLogs(res.slice(0, pageSize));
      } else {
        const [ts, ab] = await Promise.all([
          api.listTimesheets({
            from_date: fromDate,
            to_date: toDate,
            department: deptFilter || undefined,
          }),
          api.listAbsent(toDate),
        ]);
        if (id !== requestId.current) return;
        setTimesheets(ts);
        setAbsents(ab);
      }
    } catch (err) {
      if (id !== requestId.current) return;
      if (!silent) { setLogs([]); setTimesheets([]); setAbsents([]); setMore(false); }
      toast.push("error", "Không tải được dữ liệu chấm công", err instanceof ApiError ? err.message : undefined);
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, [subTab, fromDate, toDate, empFilter, deptFilter, toast, searchText, camFilter, page]);

  useEffect(() => {
    setPage(0);
  }, [subTab, fromDate, toDate, empFilter, camFilter, searchText, deptFilter]);
  useEffect(() => {
    setSelectedIds(new Set());
    void fetchData();
  }, [fetchData]);
  useEffect(() => {
    if (!liveEvent || !["ATTENDANCE_RECORDED","ATTENDANCE_UPDATED","SPOOF_UPDATED",
      "VIOLATION_REVIEWED","VIOLATION_CREATED"].includes(liveEvent.event_type)) return;
    void fetchData(true);
  }, [liveEvent, fetchData]);
  useEffect(() => {
    const visible = new Set(logs.map(r => r.id));
    setSelectedIds(ids => new Set([...ids].filter(id => visible.has(id))));
  }, [logs]);

  // Bulk bar thế chỗ Floating Dock khi có dòng được chọn
  useEffect(() => {
    setDockSuppressed(subTab === "logs" && selectedIds.size > 0);
    return () => setDockSuppressed(false);
  }, [subTab, selectedIds.size, setDockSuppressed]);

  useEffect(() => {
    if (!manualOpen) return;
    const previous = document.body.style.overflow;
    const focus = document.activeElement as HTMLElement | null;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previous; focus?.focus({ preventScroll: true }); };
  }, [manualOpen]);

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

  const filteredLogs = logs;
  const visibleAbsent = absents.filter(a => (!deptFilter || deptFilter === a.department) &&
    `${a.full_name} ${a.employee_code} ${a.department || ""} ${a.shift_name}`
      .toLowerCase().includes(searchText.trim().toLowerCase()));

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

  const hasBlockingCheckout = (log: AttendanceLog) =>
    log.day_role === "CHECK_IN" && log.has_checkout;

  const handleBulkValidity = async (isValid: boolean) => {
    const ids = logs.filter(r => selectedIds.has(r.id) && r.is_valid !== isValid).map(r => r.id);
    if (!ids.length) {
      toast.push("info", "Các lượt đã chọn đều ở trạng thái này");
      return;
    }
    const ok = await confirm({
      title: isValid ? `Khôi phục ${ids.length} lượt chấm công?` : `Hủy hiệu lực ${ids.length} lượt chấm công?`,
      body: isValid
        ? "Các lượt được chọn sẽ được tính lại vào bảng công."
        : "Các bản ghi bị hủy sẽ bị loại khỏi bảng công động (vẫn giữ lịch sử để kiểm toán).",
      confirmLabel: isValid ? "Đánh dấu hợp lệ" : "Hủy hiệu lực",
      destructive: !isValid,
    });
    if (!ok) return;

    // Khi hủy: xử lý theo thời gian giảm dần (hủy lượt ra trước, lượt vào sau)
    const orderedIds = [...ids].sort((idA, idB) => {
      const a = logs.find((x) => x.id === idA);
      const b = logs.find((x) => x.id === idB);
      const tA = a ? new Date(a.scanned_at).getTime() : 0;
      const tB = b ? new Date(b.scanned_at).getTime() : 0;
      return isValid ? tA - tB : tB - tA;
    });

    setBulkBusy(true);
    let done = 0;
    let firstError = "";
    for (const id of orderedIds) {
      try {
        await api.updateLogValidity(id, {
          is_valid: isValid,
          manual_note: isValid ? "Duyệt hợp lệ hàng loạt" : "Hủy hiệu lực hàng loạt",
        });
        done++;
      } catch (err) {
        firstError ||= err instanceof ApiError ? err.message : "Không cập nhật được một số lượt";
      }
    }
    setBulkBusy(false);
    setSelectedIds(new Set());
    toast.push(done === ids.length ? "success" : "warn", `Đã cập nhật ${done}/${ids.length} lượt`, firstError || undefined);
    fetchData();
  };

  const openManualModal = (prefillEmpId?: string, prefillDate?: string) => {
    setManualEmpId(prefillEmpId || employees[0]?.id || "");
    setManualDate(prefillDate || toDate || todayVnIso());
    setManualTime(prefillEmpId ? "08:00" : "17:00");
    setManualType(prefillEmpId ? "CHECK_IN" : "CHECK_OUT");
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
      toast.push("success", "Đã bổ sung chấm công tay", `${manualType === "CHECK_IN" ? "Vào" : "Ra"} · ${manualDate} ${manualTime}`);
      setManualOpen(false);
      fetchData();
    } catch (err) {
      toast.push("error", "Không thể bổ sung chấm công", err instanceof ApiError ? err.message : undefined);
    } finally {
      setManualSaving(false);
    }
  };

  const handleExportExcel = async () => {
    setExporting(true);
    try {
      const blob = await api.exportTimesheetsExcel(fromDate, toDate, deptFilter || undefined, searchText.trim() || undefined);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `bang_cong_${fromDate}_${toDate}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast.push("success", "Đã xuất bảng công", "Chi tiết theo ngày và tổng hợp trọn tháng.");
    } catch (err) {
      toast.push("error", "Xuất Excel thất bại", err instanceof ApiError ? err.message : undefined);
    } finally {
      setExporting(false);
    }
  };

  const renderCheck = (log: AttendanceLog) => {
    if (log.spoof_status === "SKIPPED") return <StatusChip kind="manual" label="Thủ công" />;
    if (log.review_status === "APPROVED_VALID") return <StatusChip kind="success" label="Đã duyệt" />;
    if (log.review_status === "CONFIRMED_VIOLATION") return <StatusChip kind="danger" label="Đã xác nhận vi phạm" />;
    if (log.spoof_status === "REAL") return <StatusChip kind="success" label="Người thật" />;
    if (log.spoof_status === "SPOOF_DETECTED") return <StatusChip kind="danger" label="Nghi giả mạo" />;
    if (log.spoof_status === "NEED_REVIEW") return <StatusChip kind="warn-outline" label="Cần duyệt" />;
    return <StatusChip kind="muted" label="Đang kiểm tra" />;
  };

  const renderTsStatus = (st: string) => {
    if (st === "IN_PROGRESS") return <StatusChip kind="info" label="Chưa ghi nhận giờ ra" />;
    if (st === "MISSING_CHECKIN") return <StatusChip kind="danger" label="Thiếu giờ vào" />;
    if (st === "WEEKEND_OT") return <StatusChip kind="info" label="Tăng ca ngày nghỉ" />;
    if (st === "PRESENT") return <StatusChip kind="success" label="Đủ lượt" />;
    if (st === "LATE") return <StatusChip kind="warn" label="ĐI TRỄ" />;
    if (st === "EARLY_LEAVE") return <StatusChip kind="warn-outline" label="VỀ SỚM" />;
    if (st === "LATE_AND_EARLY") return <StatusChip kind="danger" label="TRỄ & SỚM" />;
    if (st === "MISSING_CHECKOUT") return <StatusChip kind="danger" label="Thiếu giờ ra" />;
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
              Nhật ký chấm công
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
              Bảng công & Vắng mặt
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
              disabled={exporting || loading || !fromDate || !toDate || fromDate > toDate}
              title="Chi tiết theo ngày đã chọn và tổng hợp trọn từng tháng" onClick={handleExportExcel}
              className="btn-secondary px-3.5 py-2 text-[13px]"
            >
              <Download className="h-4 w-4" />
              {exporting ? "Đang xuất..." : "Xuất Excel"}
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
          <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-graphite-3" />
          <input
            ref={searchRef}
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder="Tìm tên, mã NV... (/)"
            className="optical-input optical-search w-full text-[13px]"
          />
        </div>

        <button type="button" onClick={() => fetchData()} className="btn-secondary px-2.5 py-1.5 text-[12px]">
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
        </button>
      </div>

      {(!fromDate || !toDate || fromDate > toDate) && <p className="text-danger">Vui lòng chọn khoảng ngày hợp lệ.</p>}
      {subTab === "logs" && (page > 0 || more) && <div className="flex justify-end items-center gap-3 text-sm">
        <button className="btn-secondary" disabled={!page || loading} onClick={() => setPage(page-1)}>Trước</button>
        Trang {page+1}
        <button className="btn-secondary" disabled={!more || loading} onClick={() => setPage(page+1)}>Sau</button>
      </div>}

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
                    <th className="type-caption px-3 py-2.5">Tương đồng</th>
                    <th className="type-caption px-3 py-2.5">Hậu kiểm</th>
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
                            const role = log.day_role;
                            return (
                              <>
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <StatusChip kind={role === "CHECK_IN" ? "success" : role === "CHECK_OUT" ? "accent" : "muted"}
                                    label={role === "CHECK_IN" ? "Vào" : role === "CHECK_OUT" ? "Ra"
                                      : role === "INTERMEDIATE" ? "Lượt giữa ngày"
                                      : log.event_type === "CHECK_IN" ? "Vào" : log.event_type === "CHECK_OUT" ? "Ra" : "Tự động"} />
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
                          {renderCheck(log)}
                        </td>
                        <td className="px-3 py-2.5">
                          {log.identity_status === "WAITING" ? <StatusChip kind="warn-outline" label="Chờ Telegram" />
                           : log.identity_status === "CONFIRMED" ? <StatusChip kind="warn-outline" label="Chờ hậu kiểm" />
                           : log.identity_status === "DISPUTED" ? <StatusChip kind="danger" label="Báo nhầm" />
                           : log.identity_status === "EXPIRED" ? <StatusChip kind="muted" label="Quá hạn" />
                           : log.is_valid ? (
                            !log.manual_by && (log.spoof_status === "PENDING" || (log.spoof_status === "NEED_REVIEW" &&
                                log.review_status !== "APPROVED_VALID"))
                              ? <StatusChip kind="warn-outline" label="Tạm tính" />
                              : <StatusChip kind="success" label="Tính công" />
                          ) : (
                            <StatusChip kind="danger" label="ĐÃ HỦY" />
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          <button
                            type="button"
                            disabled={["WAITING","CONFIRMED","DISPUTED","EXPIRED","FAILED"].includes(log.identity_status ?? "")}
                            onClick={async () => {
                              if (log.is_valid && hasBlockingCheckout(log)) {
                                toast.push(
                                  "error",
                                  "Không thể hủy lượt vào trước",
                                  "Cần hủy lượt lượt ra hợp lệ trong ngày trước khi hủy lượt vào."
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
                            {renderTsStatus(ts.display_status || ts.status)}
                            {ts.provisional && <StatusChip kind="warn-outline" label="Tạm tính" />}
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
                <h2 className="type-h2 text-graphite">Chưa chấm công ngày {toDate}</h2>
                <span className="font-mono-num rounded-pill bg-paper-200 px-2 py-0.5 text-[11px] font-semibold text-graphite-2">
                  {visibleAbsent.length}
                </span>
              </div>
              <span className="text-[12px] text-graphite-3">
                Chỉ xét ngày cuối của khoảng đã chọn, với nhân viên đã đăng ký và có lịch làm.
              </span>
            </div>

            {visibleAbsent.length === 0 ? (
              <p className="rounded-sm border border-dashed border-paper-400 bg-paper-100 px-4 py-4 text-center text-[13px] text-graphite-2">
                Không có nhân viên vắng mặt trong ngày {toDate}.
              </p>
            ) : (
              <div className="grid grid-cols-3 gap-3">
                {visibleAbsent.map((a) => (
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
      {manualOpen && createPortal(
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center bg-graphite/35 p-4 backdrop-blur-[2px]"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setManualOpen(false);
          }}
        >
          <form role="dialog" aria-modal="true" aria-label="Bổ sung chấm công"
            onSubmit={submitManual}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                submitManual();
              }
            }}
            className="animate-reticle-in flex max-h-[calc(100dvh-2rem)] flex-col w-full max-w-[460px] rounded-lg bg-paper-50 p-5 shadow-elev-3"
          >
            <div className="flex items-center justify-between border-b border-paper-400 pb-3">
              <div>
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

            <div className="mt-4 min-h-0 space-y-3.5 overflow-y-auto overscroll-contain px-1 pb-1">
              <div>
                <label className="type-caption mb-1 block text-graphite-2">Nhân viên</label>
                <select
                  autoFocus value={manualEmpId}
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
                      {t === "CHECK_IN" ? "Giờ vào" : "Giờ ra"}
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
        </div>, document.body
      )}
    </div>
  );
}