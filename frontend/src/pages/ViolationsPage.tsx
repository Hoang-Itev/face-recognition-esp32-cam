import React, { useCallback, useEffect, useMemo, useState } from "react";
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
    label: "Giả mạo khuôn mặt (Spoof)",
    desc: "MiniFASNetV2 phát hiện điểm thật thấp hơn ngưỡng giả mạo. Công đã bị tạm giữ/hủy.",
    chipKind: "danger",
  },
  NEED_REVIEW: {
    label: "Nghi ngờ — Cần duyệt mắt",
    desc: "Điểm MiniFASNetV2 rơi vào vùng xám giữa ngưỡng giả và thật. Cần quản trị viên đối chiếu ảnh.",
    chipKind: "warn-outline",
  },
  ACTIVE_LIVENESS_FAILED: {
    label: "Trượt thử thách xoay đầu",
    desc: "Người đứng trước camera không hoàn thành thử thách Active Liveness trong thời gian quy định.",
    chipKind: "warn",
  },
  UNKNOWN_FACE: {
    label: "Khuôn mặt người lạ",
    desc: "Không khớp bất kỳ nhân viên nào vượt ngưỡng Cosine trên hệ thống.",
    chipKind: "info",
  },
  MISSING_CHECKOUT: {
    label: "Quên chấm công ra",
    desc: "Nhân viên có lượt vào hợp lệ nhưng không ghi nhận lượt ra trong ca làm việc.",
    chipKind: "warn",
  },
  CAMERA_OFFLINE: {
    label: "Camera mất kết nối",
    desc: "Thiết bị ESP32-CAM quá thời gian heartbeat không gửi tín hiệu về máy chủ.",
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
  const [items, setItems] = useState<Violation[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [reviewNote, setReviewNote] = useState("");
  const [checkoutTime, setCheckoutTime] = useState("17:30");
  const [submitting, setSubmitting] = useState(false);

  const fetchList = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const [filtered, openAll] = await Promise.all([
          api.listViolations({
            status: statusFilter,
            type: typeFilter,
          }),
          api.listViolations({ status: "OPEN" }),
        ]);
        setItems(filtered);
        onOpenCountChange(openAll.length);
        setSelectedId((prev) => {
          if (prev && filtered.some((x) => x.id === prev)) return prev;
          return filtered[0]?.id || "";
        });
      } catch (err) {
        toast.push(
          "error",
          "Không tải được danh sách vi phạm",
          err instanceof ApiError ? err.message : undefined
        );
      } finally {
        setLoading(false);
      }
    },
    [statusFilter, typeFilter, onOpenCountChange, toast]
  );

  useEffect(() => {
    fetchList();
  }, [fetchList]);

  useEffect(() => {
    if (!liveEvent) return;
    if (
      liveEvent.event_type === "VIOLATION_CREATED" ||
      liveEvent.event_type === "SPOOF_UPDATED"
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
          <p className="type-caption text-graphite-3">BÀN SOI ĐỐI CHIẾU & KIỂM DUYỆT · PHÍM J / K</p>
          <h1 className="type-h1 mt-0.5 text-graphite">Vi phạm & Cần duyệt</h1>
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
                onClick={() => setStatusFilter(tab.value)}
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
            onChange={(e) => setTypeFilter(e.target.value as ViolationType | "")}
            className="optical-input py-1.5 text-[13px]"
          >
            <option value="">Tất cả 6 loại vi phạm</option>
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
              J ↓ · K ↑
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
                const meta = VIO_TYPE_META[v.type];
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
                          title={`Mức độ: ${v.severity}`}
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
                          <StatusChip kind={meta.chipKind} label={v.type} />
                          {v.status !== "OPEN" && renderStatusChip(v.status)}
                        </div>
                        <p className="mt-1 font-mono-num text-[11px] text-graphite-3">
                          {v.work_date}
                          {v.device_code ? ` · ${v.device_code}` : ""}
                          {v.spoof_score != null ? ` · Real ${v.spoof_score.toFixed(2)}` : ""}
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
              description="Ảnh hiện trường, chỉ số Cosine, điểm MiniFASNetV2 và các nút quyết định sẽ hiển thị tại đây."
            />
          ) : (
            <div className="space-y-5">
              {/* Thanh tiêu đề mục đang soi */}
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-paper-400 pb-4">
                <div>
                  <div className="flex items-center gap-2">
                    <StatusChip
                      kind={VIO_TYPE_META[selected.type].chipKind}
                      label={VIO_TYPE_META[selected.type].label}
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
                      {selected.severity}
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
                    {VIO_TYPE_META[selected.type].desc}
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

              {/* Khu vực đối chiếu ảnh song song (nếu có ảnh) */}
              {selected.type !== "CAMERA_OFFLINE" && selected.type !== "MISSING_CHECKOUT" ? (
                <div className="grid grid-cols-2 gap-4">
                  <div className="overflow-hidden rounded-md border border-paper-400 bg-paper-200">
                    <div className="flex items-center justify-between border-b border-paper-400 bg-paper-100 px-3 py-1.5">
                      <span className="type-caption text-graphite-2">ẢNH HIỆN TRƯỜNG (CAMERA)</span>
                      <span className="font-mono-num text-[10px] text-graphite-3">
                        {selected.device_code || "ESP32"}
                      </span>
                    </div>
                    <div className="aspect-[4/3] overflow-hidden bg-[#141311]">
                      <AuthImage
                        key={`${selected.id}-img`}
                        src={selected.image_url}
                        alt="Ảnh hiện trường"
                        fallbackText="NO IMG"
                        className="h-full w-full"
                      />
                    </div>
                  </div>

                  <div className="overflow-hidden rounded-md border border-paper-400 bg-paper-200">
                    <div className="flex items-center justify-between border-b border-paper-400 bg-paper-100 px-3 py-1.5">
                      <span className="type-caption text-graphite-2">ẢNH HỒ SƠ GỐC (ENROLL)</span>
                      <span className="font-mono-num text-[10px] text-graphite-3">
                        {selected.employee_code || "UNKNOWN"}
                      </span>
                    </div>
                    <div className="aspect-[4/3] overflow-hidden bg-paper-200">
                      <AuthImage
                        key={`${selected.id}-avatar`}
                        src={selected.avatar_url}
                        alt="Ảnh hồ sơ nhân viên"
                        fallbackText={selected.full_name || "?"}
                        className="h-full w-full"
                      />
                    </div>
                  </div>
                </div>
              ) : (
                <div className="rounded-md border border-paper-400 bg-paper-100 p-4">
                  <div className="flex items-center gap-2 text-graphite">
                    {selected.type === "CAMERA_OFFLINE" ? (
                      <CameraOff className="h-5 w-5 text-danger" />
                    ) : (
                      <Clock className="h-5 w-5 text-warn" />
                    )}
                    <span className="font-semibold">Thông số sự kiện</span>
                  </div>
                  <pre className="mt-2 overflow-x-auto rounded-sm bg-paper-50 p-3 font-mono-num text-[12px] text-graphite-2">
                    {JSON.stringify(selected.details || {}, null, 2)}
                  </pre>
                </div>
              )}

              {/* Khí cụ đo chỉ số AI (Cosine + MiniFASNetV2) */}
              {(selected.match_score != null || selected.spoof_score != null) && (
                <div className="flex flex-wrap items-center justify-around gap-4 rounded-md border border-paper-400 bg-paper-100/70 px-4 py-3">
                  {selected.match_score != null && (
                    <NeedleGauge value={selected.match_score} threshold={0.55} size={92} label="COSINE MATCH" />
                  )}
                  {selected.spoof_score != null && (
                    <SpectrometerBar score={selected.spoof_score} width={260} />
                  )}
                </div>
              )}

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
                                "Lượt chấm công liên quan sẽ bị đánh dấu không hợp lệ (is_valid=false).",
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