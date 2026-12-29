import React, { useCallback, useEffect, useMemo, useState, useRef } from "react";
import {
  AlertTriangle,
  CameraOff,
  CheckCircle2,
  Clock,
  RefreshCw,
  ShieldAlert,
  UserCheck,
  XCircle,
} from "lucide-react";
import {
  ApiError,
  Violation,
  ViolationStatus,
  ViolationType,
  api,
  formatVnDateTime,
} from "../api";
import {
  AuthImage,
  NeedleGauge,
  OpticalEmptyState,
  RelativeTime,
  SkeletonBlock,
  SpectrometerBar,
  StatusChip,
  useConfirm,
  useToast,
} from "../optical";
import type { PageSharedProps } from "../App";

const VIO_TYPE_META: Record<
  ViolationType,
  { label: string; desc: string; chipKind: "danger" | "warn-outline" | "warn" | "info" | "muted" }
> = {
  SPOOF_ATTEMPT: {
    label: "Nghi giả mạo",
    desc: "Đối chiếu ảnh camera với hồ sơ nhân viên trước khi quyết định tính công.",
    chipKind: "danger",
  },
  NEED_REVIEW: {
    label: "Cần kiểm tra",
    desc: "Chưa thể kết luận từ ảnh camera. Vui lòng kiểm tra lượt chấm công.",
    chipKind: "warn-outline",
  },
  ACTIVE_LIVENESS_FAILED: {
    label: "Hết thời gian xác thực",
    desc: "Người đứng trước camera không hoàn thành động tác được yêu cầu trong thời gian quy định.",
    chipKind: "warn",
  },
  UNKNOWN_FACE: {
    label: "Khuôn mặt người lạ",
    desc: "Chưa tìm thấy nhân viên phù hợp trong danh sách đã đăng ký.",
    chipKind: "info",
  },
  MISSING_CHECKOUT: {
    label: "Thiếu giờ ra",
    desc: "Nhân viên có lượt vào hợp lệ nhưng không ghi nhận lượt ra trong ca làm việc.",
    chipKind: "warn",
  },
  CAMERA_OFFLINE: {
    label: "Camera mất kết nối",
    desc: "Máy chủ mất liên lạc với camera. Hãy kiểm tra nguồn và Wi-Fi.",
    chipKind: "muted",
  },
};

function renderStatusChip(st: ViolationStatus) {
  if (st === "OPEN") return <StatusChip kind="danger" label="CHỜ DUYỆT" />;
  if (st === "APPROVED_VALID") return <StatusChip kind="success" label="ĐÃ DUYỆT HỢP LỆ" />;
  if (st === "CONFIRMED_VIOLATION") return <StatusChip kind="warn" label="ĐÃ XÁC NHẬN VI PHẠM" />;
  return <StatusChip kind="muted" label="ĐÃ ĐÓNG" />;
}

export default function ViolationsPage({
  liveEvent,
  onOpenCountChange,
}: PageSharedProps & { onOpenCountChange: (count: number) => void }) {
  const toast = useToast();
  const { confirm } = useConfirm();

  const [statusFilter, setStatusFilter] = useState<ViolationStatus | "">("OPEN");
  const [typeFilter, setTypeFilter] = useState<ViolationType | "">("");
  const [page, setPage] = useState(0);
  const [more, setMore] = useState(false);
  const [zoom, setZoom] = useState("");
  const requestId = useRef(0);
  const [items, setItems] = useState<Violation[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [reviewNote, setReviewNote] = useState("");
  const [checkoutTime, setCheckoutTime] = useState("17:30");
  const [submitting, setSubmitting] = useState(false);

  const fetchList = useCallback(
    async (silent = false) => {
      const id = ++requestId.current;
      if (!silent) setLoading(true);
      try {
        const [filtered, openAll] = await Promise.all([
          api.listViolations({
            status: statusFilter,
            type: typeFilter, offset: page * 50, limit: 51,
          }),
          api.countOpen(),
        ]);
        if (id !== requestId.current) return;
        setMore(filtered.length > 50);
        const rows = filtered.slice(0,50);
        setItems(rows);
        onOpenCountChange(openAll);
        setSelectedId(prev => rows.some(x => x.id === prev) ? prev : rows[0]?.id || "");
      } catch (err) {
        toast.push(
          "error",
          "Không tải được danh sách vi phạm",
          err instanceof ApiError ? err.message : undefined
        );
      } finally {
        if (id === requestId.current) setLoading(false);
      }
    },
    [statusFilter, typeFilter, onOpenCountChange, toast, page]
  );

  useEffect(() => {
    fetchList();
  }, [fetchList]);

  useEffect(() => {
    if (!liveEvent) return;
    if (
      liveEvent.event_type === "VIOLATION_CREATED" ||
      liveEvent.event_type === "VIOLATION_REVIEWED" || liveEvent.event_type === "DEVICE_STATUS"
    ) {
      fetchList(true);
    }
  }, [liveEvent, fetchList]);

  const selected = useMemo(
    () => items.find((x) => x.id === selectedId) || null,
    [items, selectedId]
  );

  // Reset ghi chú khi đổi mục đang xem
  useEffect(() => {
    setZoom("");
    setReviewNote(selected?.review_note || "");
    setCheckoutTime("17:30");
  }, [selected?.id]);

  // Phím tắt J/K di chuyển trong hàng đợi
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = document.activeElement?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (!items.length) return;
      const idx = items.findIndex((x) => x.id === selectedId);
      if (e.key.toLowerCase() === "j") {
        const next = items[Math.min(items.length - 1, idx + 1)];
        if (next) setSelectedId(next.id);
      } else if (e.key.toLowerCase() === "k") {
        const prev = items[Math.max(0, idx - 1)];
        if (prev) setSelectedId(prev.id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [items, selectedId]);

  const handleReview = async (
    action: string,
    opts?: {
      confirmTitle?: string;
      confirmBody?: string;
      destructive?: boolean;
      needCheckoutTime?: boolean;
    }
  ) => {
    if (!selected) return;
    if (opts?.confirmTitle) {
      const ok = await confirm({
        title: opts.confirmTitle,
        body: opts.confirmBody || "Thao tác này sẽ ghi nhận lịch sử kiểm toán.",
        confirmLabel: "Xác nhận",
        destructive: opts.destructive,
      });
      if (!ok) return;
    }

    setSubmitting(true);
    try {
      await api.reviewViolation(selected.id, {
        action,
        review_note: reviewNote.trim() || undefined,
        checkout_time: opts?.needCheckoutTime ? checkoutTime : undefined,
      });
      toast.push("success", "Đã xử lý vi phạm", `${VIO_TYPE_META[selected.type].label}`);
      await fetchList(true);
    } catch (err) {
      toast.push(
        "error",
        "Xử lý vi phạm thất bại",
        err instanceof ApiError ? err.message : undefined
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-4 animate-reticle-in">
      {/* Header + Bộ lọc */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="type-caption text-graphite-3">ĐỐI CHIẾU HÌNH ẢNH</p>
          <h1 className="type-h1 mt-0.5 text-graphite">Cảnh báo và xét duyệt</h1>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {/* Lọc trạng thái */}
          <div className="flex rounded-pill border border-paper-400 bg-paper-50 p-1">
            {(
              [
                { value: "OPEN", label: "Chờ duyệt" },
                { value: "", label: "Tất cả" },
                { value: "APPROVED_VALID", label: "Đã duyệt hợp lệ" },
                { value: "CONFIRMED_VIOLATION", label: "Vi phạm" },
                { value: "RESOLVED", label: "Đã đóng" },
              ] as Array<{ value: ViolationStatus | ""; label: string }>
            ).map((tab) => (
              <button
                key={tab.label}
                type="button"
                onClick={() => {setPage(0); setStatusFilter(tab.value);}}
                className={`rounded-pill px-3 py-1 text-[12px] font-semibold transition-all duration-fast ${
                  statusFilter === tab.value
                    ? "bg-graphite text-paper-50"
                    : "text-graphite-2 hover:text-graphite"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <select
            aria-label="Lọc theo loại vi phạm"
            value={typeFilter}
            onChange={(e) => {setPage(0); setTypeFilter(e.target.value as ViolationType | "");}}
            className="optical-input py-1.5 text-[13px]"
          >
            <option value="">Tất cả cảnh báo</option>
            {(Object.keys(VIO_TYPE_META) as ViolationType[]).map((k) => (
              <option key={k} value={k}>
                {VIO_TYPE_META[k].label}
              </option>
            ))}
          </select>

          <button type="button" onClick={() => fetchList()} className="btn-secondary px-3 py-1.5 text-[12px]">
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Làm mới
          </button>
        </div>
      </div>

      {/* Bố cục 2 cột: Queue bên trái (5/12) + Bàn soi bên phải (7/12) */}
      <div className="grid grid-cols-12 gap-5">
        {/* Cột trái: Hàng đợi */}
        <section className="optical-card col-span-5 flex max-h-[calc(100vh-220px)] flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-paper-400 px-4 py-3">
            <span className="type-caption text-graphite-2">
              HÀNG ĐỢI ({items.length})
            </span>
            <span className="font-mono-num text-[11px] text-graphite-3">
              <button className="mr-3 disabled:opacity-40" disabled={!page || loading} onClick={() => setPage(page-1)}>Trước</button>
              Trang {page+1}
              <button className="ml-3 disabled:opacity-40" disabled={!more || loading} onClick={() => setPage(page+1)}>Sau</button>
            </span>
          </div>

          {loading ? (
            <div className="space-y-3 p-4">
              {[0, 1, 2, 3, 4].map((i) => (
                <SkeletonBlock key={i} className="h-16 w-full" />
              ))}
            </div>
          ) : items.length === 0 ? (
            <OpticalEmptyState
              variant="aperture"
              title="Hàng đợi sạch bóng"
              description={
                statusFilter === "OPEN"
                  ? "Không còn vi phạm hay cảnh báo nào đang chờ duyệt."
                  : "Không tìm thấy bản ghi phù hợp bộ lọc."
              }
            />
          ) : (
            <ul className="divide-y divide-paper-400/70 overflow-y-auto">
              {items.map((v) => {
                const active = v.id === selectedId;
                const meta = v.details?.reason === "NOT_ME" ? {...VIO_TYPE_META[v.type],label:"Nhân viên báo nhầm"} : VIO_TYPE_META[v.type];
                const sevColor =
                  v.severity === "HIGH"
                    ? "bg-danger"
                    : v.severity === "MEDIUM"
                      ? "bg-warn"
                      : "bg-info";

                return (
                  <li key={v.id}>
                    <button
                      type="button"
                      onClick={() => setSelectedId(v.id)}
                      className={`flex w-full items-start gap-3 px-4 py-3 text-left transition-colors ${
                        active
                          ? "border-l-[3px] border-l-accent bg-paper-100 pl-[13px]"
                          : "hover:bg-paper-100/70"
                      }`}
                    >
                      <div className="relative shrink-0">
                        {v.type === "CAMERA_OFFLINE" ? (
                          <div className="flex h-11 w-11 items-center justify-center rounded-sm border border-paper-400 bg-paper-200 text-graphite-2">
                            <CameraOff className="h-5 w-5" />
                          </div>
                        ) : (
                          <AuthImage
                            src={v.image_url || v.avatar_url}
                            alt={meta.label}
                            fallbackText={v.full_name || v.type.slice(0, 2)}
                            className="h-11 w-11 rounded-sm border border-paper-400"
                          />
                        )}
                        <span
                          className={`absolute -right-1 -top-1 h-2.5 w-2.5 rounded-full ring-2 ring-paper-50 ${sevColor}`}
                          title={meta.label}
                        />
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-[13px] font-semibold text-graphite">
                            {v.full_name || v.device_code || "Không xác định"}
                          </span>
                          <RelativeTime iso={v.created_at} className="shrink-0 text-[11px] text-graphite-3" />
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          <StatusChip kind={meta.chipKind} label={meta.label} />
                          {v.status !== "OPEN" && renderStatusChip(v.status)}
                        </div>
                        <p className="mt-1 font-mono-num text-[11px] text-graphite-3">
                          {v.work_date}
                          {v.device_code ? ` · ${v.device_code}` : ""}

                        </p>
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* Cột phải: Bàn soi chi tiết */}
        <section className="optical-card col-span-7 flex flex-col justify-between p-5">
          {!selected ? (
            <OpticalEmptyState
              variant="viewfinder"
              title="Chọn một mục để đối chiếu"
              description="Chọn cảnh báo trong danh sách để xem thông tin chi tiết."
            />
          ) : (
            <div className="space-y-5">
              {/* Thanh tiêu đề mục đang soi */}
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-paper-400 pb-4">
                <div>
                  <div className="flex items-center gap-2">
                    <StatusChip
                      kind={VIO_TYPE_META[selected.type].chipKind}
                      label={selected.details?.reason === "NOT_ME" ? "Nhân viên báo nhầm" : VIO_TYPE_META[selected.type].label}
                    />
                    {renderStatusChip(selected.status)}
                    <span
                      className={`font-mono-num rounded-xs px-1.5 py-0.5 text-[10px] font-bold ${
                        selected.severity === "HIGH"
                          ? "bg-danger-soft text-danger"
                          : selected.severity === "MEDIUM"
                            ? "bg-warn-soft text-warn"
                            : "bg-info-soft text-info"
                      }`}
                    >
                      {selected.severity === "HIGH" ? "Cao" : selected.severity === "MEDIUM" ? "Vừa" : "Thấp"}
                    </span>
                  </div>
                  <h2 className="type-h2 mt-2 text-graphite">
                    {selected.full_name
                      ? `${selected.full_name} (${selected.employee_code || "—"})`
                      : selected.device_code
                        ? `Thiết bị ${selected.device_code}`
                        : "Đối tượng chưa định danh"}
                  </h2>
                  <p className="mt-1 text-[13px] text-graphite-2">
                    {selected.details?.reason === "NOT_ME" ? "Nhân viên đã báo không thực hiện lượt này. Hãy đối chiếu ảnh và thời gian trước khi duyệt." : VIO_TYPE_META[selected.type].desc}
                  </p>
                </div>

                <div className="text-right font-mono-num text-[12px] text-graphite-2">
                  <p>{formatVnDateTime(selected.created_at)}</p>
                  <p className="text-graphite-3">
                    Ngày công: {selected.work_date}
                    {selected.device_code ? ` · ${selected.device_code}` : ""}
                  </p>
                </div>
              </div>

              {selected.type === "CAMERA_OFFLINE" || selected.type === "MISSING_CHECKOUT" ? (
                <div className="rounded-md border border-paper-400 bg-paper-100 p-4">
                  {selected.type === "CAMERA_OFFLINE" ? (
                    <p>{selected.status === "RESOLVED" ? "Sự cố đã đóng" : "Mất kết nối"} · {selected.device_code || "Camera"}</p>
                  ) : (
                    <p>{String(selected.details?.shift_name || "Ca làm việc")} · Giờ vào {selected.details?.check_in_at
                      ? formatVnDateTime(String(selected.details.check_in_at)) : "chưa rõ"}</p>
                  )}
                </div>
              ) : (
                <div className={selected.avatar_url ? "grid grid-cols-2 gap-4" : "grid grid-cols-1"}>
                  {[[selected.image_url, "Ảnh camera"], [selected.avatar_url, "Ảnh hồ sơ"]].map(([src, title], index) =>
                    !src && index === 1 ? null : (
                      <button key={String(title)} type="button" disabled={!src} onClick={() => setZoom(src || "")}
                        className="overflow-hidden rounded-md border border-paper-400 bg-paper-100 text-left">
                        <p className="p-2 text-xs">{title}{src ? " · Xem ảnh lớn" : " · Không có ảnh"}</p>
                        {src && <div className="flex h-64 items-center justify-center bg-graphite">
                          <AuthImage key={src} src={src} alt={title || "Ảnh"} className="max-h-full max-w-full !object-contain" />
                        </div>}
                      </button>
                    ))}
                </div>
              )}
              {zoom && (
                <div className="fixed inset-0 z-[150] flex items-center justify-center bg-black/85"
                  role="dialog" aria-label="Ảnh đối chiếu" onClick={() => setZoom("")}
                  onKeyDown={e => { if (e.key === "Escape") setZoom(""); }}>
                  <button type="button" autoFocus className="absolute right-6 top-6 text-white" onClick={() => setZoom("")}>Đóng</button>
                  <AuthImage key={zoom} src={zoom} alt="Ảnh đối chiếu" className="max-h-[85vh] max-w-[95vw] !object-contain" />
                </div>
              )}
              {selected.log_is_valid != null && <p className="text-sm">
                {!selected.log_is_valid ? "Lượt này không được tính công." :
                  selected.status === "OPEN" ? "Lượt này đang được tạm tính." : "Lượt này được tính công."}
              </p>}

              {/* Nếu đã duyệt trước đó, hiển thị nhật ký kiểm toán */}
              {selected.status !== "OPEN" ? (
                <div className="rounded-md border border-paper-400 bg-paper-100 p-4 text-[13px]">
                  <p className="font-semibold text-graphite">
                    Đã xử lý bởi{" "}
                    <span className="font-mono-num text-accent">{selected.reviewed_by || "admin"}</span>{" "}
                    lúc {formatVnDateTime(selected.reviewed_at)}
                  </p>
                  {selected.review_note && (
                    <p className="mt-1 text-graphite-2">Ghi chú: {selected.review_note}</p>
                  )}
                </div>
              ) : (
                /* Khối thao tác theo Ma trận 6 loại vi phạm */
                <div className="space-y-3 border-t border-paper-400 pt-4">
                  {selected.type === "MISSING_CHECKOUT" && (
                    <div className="flex items-center gap-3 rounded-sm border border-warn/40 bg-warn-soft/50 px-3.5 py-2.5">
                      <Clock className="h-4 w-4 text-warn shrink-0" />
                      <label className="text-[13px] font-medium text-graphite">
                        Giờ ra bổ sung cho ngày {selected.work_date}:
                      </label>
                      <input
                        type="time"
                        value={checkoutTime}
                        onChange={(e) => setCheckoutTime(e.target.value)}
                        className="optical-input font-mono-num ml-auto py-1 text-[13px]"
                      />
                    </div>
                  )}

                  <div>
                    <label className="type-caption mb-1 block text-graphite-2">
                      Ghi chú kiểm duyệt (tùy chọn)
                    </label>
                    <input
                      type="text"
                      value={reviewNote}
                      onChange={(e) => setReviewNote(e.target.value)}
                      placeholder="Nhập lý do duyệt / xác nhận để lưu nhật ký kiểm toán..."
                      className="optical-input w-full py-2"
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-2.5 pt-1">
                    {(selected.type === "SPOOF_ATTEMPT" || selected.type === "NEED_REVIEW") && (
                      <>
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() =>
                            handleReview("CONFIRM_VIOLATION", {
                              confirmTitle: "Xác nhận giả mạo & hủy công?",
                              confirmBody:
                                "Lượt chấm công liên quan sẽ bị đánh dấu không hợp lệ.",
                              destructive: true,
                            })
                          }
                          className="inline-flex items-center gap-1.5 rounded-sm bg-danger px-4 py-2 text-[13px] font-semibold text-paper-50 hover:bg-danger/90 disabled:opacity-40"
                        >
                          <XCircle className="h-4 w-4" />
                          Xác nhận Spoof (Hủy công)
                        </button>
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => handleReview("APPROVE_VALID")}
                          className="inline-flex items-center gap-1.5 rounded-sm bg-success px-4 py-2 text-[13px] font-semibold text-paper-50 hover:bg-success/90 disabled:opacity-40"
                        >
                          <CheckCircle2 className="h-4 w-4" />
                          Duyệt hợp lệ (Giữ/Khôi phục công)
                        </button>
                      </>
                    )}

                    {selected.type === "MISSING_CHECKOUT" && (
                      <>
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => handleReview("RESOLVE")}
                          className="btn-secondary px-4 py-2 text-[13px]"
                        >
                          Đóng (Không bổ sung)
                        </button>
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() =>
                            handleReview("ADD_CHECKOUT", { needCheckoutTime: true })
                          }
                          className="btn-primary px-4 py-2 text-[13px]"
                        >
                          <UserCheck className="h-4 w-4" />
                          Bổ sung giờ ra ({checkoutTime})
                        </button>
                      </>
                    )}

                    {(selected.type === "ACTIVE_LIVENESS_FAILED" ||
                      selected.type === "UNKNOWN_FACE") && (
                      <>
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => handleReview("CONFIRM_VIOLATION")}
                          className="inline-flex items-center gap-1.5 rounded-sm bg-warn px-4 py-2 text-[13px] font-semibold text-paper-50 hover:bg-warn/90 disabled:opacity-40"
                        >
                          <AlertTriangle className="h-4 w-4" />
                          Ghi nhận vi phạm
                        </button>
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => handleReview("RESOLVE")}
                          className="btn-primary px-4 py-2 text-[13px]"
                        >
                          <ShieldAlert className="h-4 w-4" />
                          Đánh dấu đã xem / Đóng
                        </button>
                      </>
                    )}

                    {selected.type === "CAMERA_OFFLINE" && (
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={() => handleReview("RESOLVE")}
                        className="btn-primary px-4 py-2 text-[13px]"
                      >
                        <CheckCircle2 className="h-4 w-4" />
                        Xác nhận đã kiểm tra thiết bị
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}