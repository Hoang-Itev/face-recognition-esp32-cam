import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Camera,
  Check,
  Compass,
  Edit2,
  Eye,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  ApiError,
  Device,
  DuplicateConflictDetail,
  Embedding,
  Employee,
  EnrollGuideOverlay,
  PoseType,
  Shift,
  api,
  buildWsUrl,
  formatVnDateTime,
  parseKioskBinaryPacket,
} from "../api";
import {
  ApertureIris,
  AuthImage,
  ChronometerRing,
  OpticalEmptyState,
  ProtractorArc,
  ReticleOverlay,
  SkeletonBlock,
  StatusChip,
  opticalSound,
  useConfirm,
  useToast,
} from "../optical";
import type { PageSharedProps } from "../App";

const POSE_SLOTS: Array<{ key: PoseType; label: string; slotIdx: number }> = [
  { key: "FRONTAL", label: "Chính diện 1", slotIdx: 0 },
  { key: "FRONTAL", label: "Chính diện 2", slotIdx: 1 },
  { key: "FRONTAL", label: "Chính diện 3", slotIdx: 2 },
  { key: "LEFT", label: "Quay Trái", slotIdx: 3 },
  { key: "RIGHT", label: "Quay Phải", slotIdx: 4 },
  { key: "UP", label: "Ngước Lên", slotIdx: 5 },
  { key: "DOWN", label: "Cúi Xuống", slotIdx: 6 },
];

// ---------------------------------------------------------------------------
// Bộ vẽ Box tương phản cao + 106 Landmark + Mũi tên 360° co giãn (đồng bộ Kiosk)
// ---------------------------------------------------------------------------
const PREVIEW_WARMUP_SEC = 4;
const NOSE_ALPHA = 0.45;
const MAX_YAW_DEG = 28.0;
const MAX_PITCH_DEG = 20.0;
const ARROW_DEADZONE = 0.24;

interface EnrollBoxEx {
  track_id?: number;
  bbox: [number, number, number, number];
  yaw?: number | null;
  pitch?: number | null;
  roll?: number | null;
  kps5?: number[][] | null;
  landmarks?: number[][] | null;
}

interface EnrollGuideEx extends EnrollGuideOverlay {
  kps5?: number[][] | null;
  landmarks?: number[][] | null;
  bbox?: [number, number, number, number] | null;
}

interface PoseSmoothState {
  yaw: number;
  pitch: number;
  noseX: number;
  noseY: number;
  lastSeenMs: number;
}

function stabilizeEnrollPose(
  map: Map<string, PoseSmoothState>,
  key: string,
  rawNoseX: number,
  rawNoseY: number,
  rawYaw: number,
  rawPitch: number,
  nowMs: number
): PoseSmoothState {
  const prev = map.get(key);
  if (!prev) {
    const init: PoseSmoothState = {
      yaw: rawYaw,
      pitch: rawPitch,
      noseX: rawNoseX,
      noseY: rawNoseY,
      lastSeenMs: nowMs,
    };
    map.set(key, init);
    return init;
  }

  const dYaw = rawYaw - prev.yaw;
  const dPitch = rawPitch - prev.pitch;
  const speed = Math.hypot(dYaw, dPitch);
  const alpha =
    speed < 3 ? 0.18 : speed > 12 ? 0.48 : 0.18 + ((speed - 3) / 9) * 0.30;

  prev.yaw += alpha * dYaw;
  prev.pitch += alpha * dPitch;

  const jump = Math.hypot(rawNoseX - prev.noseX, rawNoseY - prev.noseY);
  if (jump > 45) {
    prev.noseX = rawNoseX;
    prev.noseY = rawNoseY;
  } else {
    prev.noseX += NOSE_ALPHA * (rawNoseX - prev.noseX);
    prev.noseY += NOSE_ALPHA * (rawNoseY - prev.noseY);
  }
  prev.lastSeenMs = nowMs;
  return prev;
}

function drawHighContrastBox(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  boxColor: string,
  softFill: string
) {
  const bw = Math.max(1, x2 - x1);
  const bh = Math.max(1, y2 - y1);
  const arm = Math.min(26, bw / 3.1, bh / 3.1);

  ctx.fillStyle = softFill;
  ctx.fillRect(x1, y1, bw, bh);

  ctx.save();
  ctx.lineJoin = "miter";
  ctx.strokeStyle = "rgba(0, 0, 0, 0.60)";
  ctx.lineWidth = 4;
  ctx.strokeRect(x1, y1, bw, bh);

  ctx.strokeStyle = boxColor;
  ctx.lineWidth = 1.8;
  ctx.strokeRect(x1, y1, bw, bh);

  const traceCorners = () => {
    ctx.beginPath();
    ctx.moveTo(x1, y1 + arm);
    ctx.lineTo(x1, y1);
    ctx.lineTo(x1 + arm, y1);
    ctx.moveTo(x2 - arm, y1);
    ctx.lineTo(x2, y1);
    ctx.lineTo(x2, y1 + arm);
    ctx.moveTo(x1, y2 - arm);
    ctx.lineTo(x1, y2);
    ctx.lineTo(x1 + arm, y2);
    ctx.moveTo(x2 - arm, y2);
    ctx.lineTo(x2, y2);
    ctx.lineTo(x2, y2 - arm);
  };

  ctx.strokeStyle = "rgba(0, 0, 0, 0.85)";
  ctx.lineWidth = 7.5;
  ctx.lineCap = "square";
  traceCorners();
  ctx.stroke();

  ctx.strokeStyle = boxColor;
  ctx.lineWidth = 4.2;
  traceCorners();
  ctx.stroke();
  ctx.restore();
}

function drawLandmarks(
  ctx: CanvasRenderingContext2D,
  landmarks: number[][] | null | undefined,
  kps5: number[][] | null | undefined,
  color: string
) {
  if (Array.isArray(landmarks) && landmarks.length > 0) {
    ctx.beginPath();
    for (let i = 0; i < landmarks.length; i++) {
      const pt = landmarks[i];
      if (!pt || pt.length < 2) continue;
      ctx.moveTo(pt[0] + 2.6, pt[1]);
      ctx.arc(pt[0], pt[1], 2.6, 0, Math.PI * 2);
    }
    ctx.fillStyle = "rgba(0, 0, 0, 0.65)";
    ctx.fill();

    ctx.beginPath();
    for (let i = 0; i < landmarks.length; i++) {
      const pt = landmarks[i];
      if (!pt || pt.length < 2) continue;
      ctx.moveTo(pt[0] + 1.8, pt[1]);
      ctx.arc(pt[0], pt[1], 1.8, 0, Math.PI * 2);
    }
    ctx.fillStyle = color;
    ctx.fill();
  }

  if (Array.isArray(kps5) && kps5.length >= 5) {
    for (const idx of [0, 1, 3, 4]) {
      const pt = kps5[idx];
      if (!pt || pt.length < 2) continue;
      ctx.beginPath();
      ctx.arc(pt[0], pt[1], 3.2, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(0,0,0,0.8)";
      ctx.fill();
      ctx.beginPath();
      ctx.arc(pt[0], pt[1], 2.1, 0, Math.PI * 2);
      ctx.fillStyle = "#FFFFFF";
      ctx.fill();
    }
  }
}

function drawNoseArrow(
  ctx: CanvasRenderingContext2D,
  nx: number,
  ny: number,
  yaw: number,
  pitch: number,
  bw: number,
  canvasW: number,
  canvasH: number
) {
  ctx.save();
  const vx = yaw / MAX_YAW_DEG;
  const vy = -pitch / MAX_PITCH_DEG;
  const mag = Math.hypot(vx, vy);

  const drawCenterDot = () => {
    ctx.beginPath();
    ctx.arc(nx, ny, 7.5, 0, Math.PI * 2);
    ctx.strokeStyle = "rgba(0, 0, 0, 0.85)";
    ctx.lineWidth = 4;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(nx, ny, 7.5, 0, Math.PI * 2);
    ctx.strokeStyle = "#00E5FF";
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(nx, ny, 2.6, 0, Math.PI * 2);
    ctx.fillStyle = "#FFFFFF";
    ctx.fill();
  };

  if (mag <= ARROW_DEADZONE) {
    drawCenterDot();
    ctx.restore();
    return;
  }

  const t = Math.min(1, (mag - ARROW_DEADZONE) / (1 - ARROW_DEADZONE));
  const stretch = Math.pow(t, 0.85);
  const maxLen = Math.max(60, Math.min(128, bw * 0.54));
  const targetLen = stretch * maxLen;

  if (targetLen < 6) {
    drawCenterDot();
    ctx.restore();
    return;
  }

  const ux = vx / mag;
  const uy = vy / mag;
  const ex = Math.max(14, Math.min(canvasW - 14, nx + ux * targetLen));
  const ey = Math.max(14, Math.min(canvasH - 14, ny + uy * targetLen));

  const dx = ex - nx;
  const dy = ey - ny;
  const actualLen = Math.hypot(dx, dy);
  if (actualLen < 5) {
    ctx.restore();
    return;
  }

  const dux = dx / actualLen;
  const duy = dy / actualLen;
  const px = -duy;
  const py = dux;

  const headLen = Math.min(18, Math.max(7.5, actualLen * 0.30));
  const headHalfW = headLen * 0.62;
  const shaftEndX = ex - dux * (headLen * 0.72);
  const shaftEndY = ey - duy * (headLen * 0.72);

  ctx.globalAlpha = Math.min(1, (actualLen - 4) / 14);
  const tipColor = stretch > 0.72 ? "#FF9100" : "#FFD600";
  const grad = ctx.createLinearGradient(nx, ny, ex, ey);
  grad.addColorStop(0, "#FFF176");
  grad.addColorStop(0.55, "#FFD600");
  grad.addColorStop(1, tipColor);

  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(nx, ny);
  ctx.lineTo(shaftEndX, shaftEndY);
  ctx.strokeStyle = "rgba(10, 10, 10, 0.90)";
  ctx.lineWidth = 8.4;
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(nx, ny);
  ctx.lineTo(shaftEndX, shaftEndY);
  ctx.strokeStyle = grad;
  ctx.lineWidth = 4.4;
  ctx.stroke();

  const w1x = ex - dux * headLen + px * headHalfW;
  const w1y = ey - duy * headLen + py * headHalfW;
  const w2x = ex - dux * headLen - px * headHalfW;
  const w2y = ey - duy * headLen - py * headHalfW;

  ctx.beginPath();
  ctx.moveTo(ex, ey);
  ctx.lineTo(w1x, w1y);
  ctx.lineTo(w2x, w2y);
  ctx.closePath();
  ctx.lineJoin = "round";
  ctx.strokeStyle = "rgba(10, 10, 10, 0.92)";
  ctx.lineWidth = 3.8;
  ctx.stroke();
  ctx.fillStyle = tipColor;
  ctx.fill();

  ctx.globalAlpha = 1;
  ctx.beginPath();
  ctx.arc(nx, ny, 5.0, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(10, 10, 10, 0.92)";
  ctx.fill();
  ctx.beginPath();
  ctx.arc(nx, ny, 3.0, 0, Math.PI * 2);
  ctx.fillStyle = "#FFF59D";
  ctx.fill();
  ctx.restore();
}

// ---------------------------------------------------------------------------
// Modal Đăng ký khuôn mặt qua Camera ESP32-CAM (Preview 4s + La Bàn 7 góc)
// ---------------------------------------------------------------------------
type EnrollPhase = "IDLE" | "PREVIEW" | "ENROLLING";

function CameraEnrollModal({
  employee,
  devices,
  onClose,
  onCompleted,
}: {
  employee: Employee;
  devices: Device[];
  onClose: () => void;
  onCompleted: () => void;
}) {
  const toast = useToast();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const prevCountRef = useRef(0);
  const frameSizeRef = useRef({ w: 640, h: 480 });
  const poseSmoothRef = useRef(new Map<string, PoseSmoothState>());
  const enrollTriggeredRef = useRef(false);
  const forceEnrollRef = useRef(false);

  const onlineDevices = useMemo(() => devices.filter((d) => d.is_online), [devices]);
  const [deviceId, setDeviceId] = useState<string>(onlineDevices[0]?.device_id || devices[0]?.device_id || "");
  const [freeMode, setFreeMode] = useState(false);
  const [phase, setPhase] = useState<EnrollPhase>("IDLE");
  const [previewSec, setPreviewSec] = useState(PREVIEW_WARMUP_SEC);
  const [starting, setStarting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [remainingSec, setRemainingSec] = useState(90);
  const [totalSec, setTotalSec] = useState(90);
  const [guide, setGuide] = useState<EnrollGuideEx | null>(null);
  const [liveAngles, setLiveAngles] = useState<{ yaw: number; pitch: number }>({ yaw: 0, pitch: 0 });
  const [lastOverlayMode, setLastOverlayMode] = useState<string | null>(null);
  const [enrollError, setEnrollError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<DuplicateConflictDetail | null>(null);

  const isStreamActive = phase === "PREVIEW" || phase === "ENROLLING";

  const stopWs = useCallback(() => {
    wsRef.current?.close();
    wsRef.current = null;
  }, []);

  const startEnrollSession = useCallback(
    async (force = false) => {
      if (!deviceId) return;
      setStarting(true);
      setConflict(null);
      setEnrollError(null);
      try {
        const res = await api.enrollStart(employee.id, {
          device_id: deviceId,
          free_mode: freeMode,
          force,
        });
        setTotalSec(res.timeout_sec || 90);
        setRemainingSec(res.timeout_sec || 90);
        setGuide(null);
        prevCountRef.current = 0;
        poseSmoothRef.current?.clear();
        setPhase("ENROLLING");
        toast.push("info", "Bắt đầu thu mẫu khuôn mặt (ENROLL)", `Camera ${deviceId}`);
      } catch (err) {
        if (err instanceof ApiError && err.status === 409 && err.detail && typeof err.detail === "object") {
          setConflict(err.detail as DuplicateConflictDetail);
        } else {
          const msg = err instanceof ApiError ? err.message : "Không mở được phiên đăng ký";
          setEnrollError(msg);
          toast.push("error", "Không mở được phiên đăng ký", msg);
        }
        setPhase("IDLE");
        api.sendDeviceCommand(deviceId, { action: "SET_MODE", mode: "IDLE" }).catch(() => {});
      } finally {
        setStarting(false);
      }
    },
    [deviceId, employee.id, freeMode, toast]
  );

  // Đếm ngược 4 giây Preview căn chỉnh trước khi vào ENROLL
  useEffect(() => {
    if (phase !== "PREVIEW") return;
    if (previewSec <= 0) {
      if (!enrollTriggeredRef.current) {
        enrollTriggeredRef.current = true;
        startEnrollSession(forceEnrollRef.current);
      }
      return;
    }
    const id = window.setTimeout(() => {
      setPreviewSec((s) => Math.max(0, s - 1));
    }, 1000);
    return () => window.clearTimeout(id);
  }, [phase, previewSec, startEnrollSession]);

  // Đếm ngược TTL phiên enroll
  useEffect(() => {
    if (phase !== "ENROLLING") return;
    const id = window.setInterval(() => {
      setRemainingSec((s) => Math.max(0, s - 1));
    }, 1000);
    return () => window.clearInterval(id);
  }, [phase]);

  // Kết nối WS /ws/kiosk/{device_id} trong suốt pha PREVIEW và ENROLLING
  useEffect(() => {
    if (!isStreamActive || !deviceId) return;
    let disposed = false;
    poseSmoothRef.current?.clear();

    const ws = new WebSocket(buildWsUrl(`/ws/kiosk/${encodeURIComponent(deviceId)}`));
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;

    ws.onopen = () => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "set_preview_submode", submode: "RECOG_TEST" }));
      }
    };

    ws.onmessage = async (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      const parsed = parseKioskBinaryPacket(ev.data);
      if (!parsed) return;

      setLastOverlayMode(parsed.overlay.mode || null);

      const g = parsed.overlay.enroll_guide as EnrollGuideEx | undefined;
      if (g) {
        setGuide(g);
        if (typeof g.yaw === "number" || typeof g.pitch === "number") {
          setLiveAngles({
            yaw: typeof g.yaw === "number" ? g.yaw : 0,
            pitch: typeof g.pitch === "number" ? g.pitch : 0,
          });
        }
        if (g.captured_count > prevCountRef.current) {
          prevCountRef.current = g.captured_count;
          if (g.is_complete) {
            opticalSound.ding();
          } else {
            opticalSound.shutter();
          }
        }
      }

      try {
        const bmp = await createImageBitmap(parsed.jpegBlob);
        const canvas = canvasRef.current;
        if (!disposed && canvas) {
          const ctx = canvas.getContext("2d");
          if (ctx) {
            const w = bmp.width || 640;
            const h = bmp.height || 480;
            if (canvas.width !== w || canvas.height !== h) {
              canvas.width = w;
              canvas.height = h;
            }
            frameSizeRef.current = { w, h };
            ctx.drawImage(bmp, 0, 0, w, h);

            const nowMs = performance.now();
            if (!poseSmoothRef.current) poseSmoothRef.current = new Map();
            const smoothMap = poseSmoothRef.current;
            smoothMap.forEach((st, k) => {
              if (nowMs - st.lastSeenMs > 2000) smoothMap.delete(k);
            });

            const rawBoxes = (parsed.overlay.boxes || []) as unknown as EnrollBoxEx[];
            const boxesToDraw: EnrollBoxEx[] =
              rawBoxes.length > 0
                ? rawBoxes
                : g?.bbox
                  ? [
                      {
                        track_id: 1,
                        bbox: g.bbox,
                        yaw: g.yaw,
                        pitch: g.pitch,
                        kps5: g.kps5,
                        landmarks: g.landmarks,
                      },
                    ]
                  : [];

            for (let idx = 0; idx < boxesToDraw.length; idx++) {
              const b = boxesToDraw[idx];
              const [x1, y1, x2, y2] = b.bbox;
              const bw = Math.max(1, x2 - x1);
              const bh = Math.max(1, y2 - y1);

              const capturedNow = Boolean(g?.captured);
              const boxColor = capturedNow
                ? "#00E676"
                : parsed.overlay.mode === "ENROLL"
                  ? "#FF6B2C"
                  : "#00D4FF";
              const lmkColor = capturedNow ? "#5DF2A7" : "#6EE7FF";
              const softFill = capturedNow
                ? "rgba(0, 230, 118, 0.09)"
                : "rgba(0, 212, 255, 0.05)";

              const lmkPts = b.landmarks || g?.landmarks;
              const kpsPts = b.kps5 || g?.kps5;
              const yawVal = typeof b.yaw === "number" ? b.yaw : typeof g?.yaw === "number" ? g.yaw : null;
              const pitchVal =
                typeof b.pitch === "number" ? b.pitch : typeof g?.pitch === "number" ? g.pitch : null;

              if (idx === 0 && yawVal != null && pitchVal != null) {
                setLiveAngles({ yaw: yawVal, pitch: pitchVal });
              }

              // 1. Vẽ 106 điểm landmark + mắt/miệng
              drawLandmarks(ctx, lmkPts, kpsPts, lmkColor);

              // 2. Vẽ khung mặt tương phản cao
              drawHighContrastBox(ctx, x1, y1, x2, y2, boxColor, softFill);

              // 3. Vẽ mũi tên 360° co giãn tại chóp mũi
              if (yawVal != null && pitchVal != null) {
                const nosePt = kpsPts && kpsPts.length >= 3 && kpsPts[2]?.length >= 2 ? kpsPts[2] : null;
                const rawNoseX = nosePt ? nosePt[0] : (x1 + x2) / 2;
                const rawNoseY = nosePt ? nosePt[1] : y1 + bh * 0.56;
                const key = `enroll:${b.track_id ?? idx}`;
                const smoothed = stabilizeEnrollPose(
                  smoothMap,
                  key,
                  rawNoseX,
                  rawNoseY,
                  yawVal,
                  pitchVal,
                  nowMs
                );
                drawNoseArrow(ctx, smoothed.noseX, smoothed.noseY, smoothed.yaw, smoothed.pitch, bw, w, h);
              }
            }
          }
        }
        bmp.close();
      } catch {
        // bỏ qua frame lỗi
      }
    };

    return () => {
      disposed = true;
      ws.close();
    };
  }, [isStreamActive, deviceId]);

  const beginPreviewThenEnroll = async (force = false) => {
    if (!deviceId) {
      toast.push("error", "Chưa chọn camera ESP32-CAM");
      return;
    }
    setStarting(true);
    setConflict(null);
    setEnrollError(null);
    forceEnrollRef.current = force;
    enrollTriggeredRef.current = false;

    try {
      await api.sendDeviceCommand(deviceId, {
        action: "SET_MODE",
        mode: "LIVE_PREVIEW",
        preview_submode: "RECOG_TEST",
      });
      setPreviewSec(PREVIEW_WARMUP_SEC);
      setPhase("PREVIEW");
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : "Không kết nối được camera ESP32-CAM";
      setEnrollError(msg);
      toast.push("error", "Không mở được preview camera", msg);
    } finally {
      setStarting(false);
    }
  };

  const handleConfirm = async () => {
    setConfirming(true);
    try {
      const res = await api.enrollConfirm(employee.id, deviceId);
      opticalSound.ding();
      toast.push("success", "Đăng ký khuôn mặt thành công", `Đã lưu ${res.enrolled_count} vector đặc trưng`);
      stopWs();
      onCompleted();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.detail && typeof err.detail === "object") {
        setConflict(err.detail as DuplicateConflictDetail);
      } else {
        const msg = err instanceof ApiError ? err.message : "Lưu khuôn mặt thất bại";
        setEnrollError(msg);
        toast.push("error", "Lưu khuôn mặt thất bại", msg);
      }
    } finally {
      setConfirming(false);
    }
  };

  const handleCancel = async () => {
    stopWs();
    if (deviceId) {
      if (phase === "ENROLLING") {
        try {
          await api.enrollCancel(employee.id, deviceId);
        } catch {
          // bỏ qua lỗi khi đóng
        }
      } else if (phase === "PREVIEW") {
        try {
          await api.sendDeviceCommand(deviceId, { action: "SET_MODE", mode: "IDLE" });
        } catch {
          // bỏ qua lỗi khi đóng
        }
      }
    }
    onClose();
  };

  const capturedCount = guide?.captured_count ?? 0;
  const targetCount = guide?.target_count ?? 7;
  const counts = guide?.counts || {};

  const isSlotFilled = (pose: PoseType, idx: number): boolean => {
    if (freeMode) return idx < capturedCount;
    if (pose === "FRONTAL") return (counts.FRONTAL || 0) > idx;
    return (counts[pose] || 0) >= 1;
  };

  const modalNode = (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-graphite/55 p-4 backdrop-blur-[2px]">
      <div className="flex max-h-[90vh] w-full max-w-[1040px] flex-col overflow-hidden rounded-lg bg-paper-50 shadow-elev-3">
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-paper-400 px-5 py-3.5">
          <div>
            <p className="type-caption text-accent">
              CAMERA ENROLLMENT · {freeMode ? "CHẾ ĐỘ TỰ DO" : "LA BÀN 7 GÓC"}
            </p>
            <h3 className="type-h2 text-graphite">
              Đăng ký khuôn mặt: {employee.full_name} ({employee.employee_code})
            </h3>
          </div>
          <button type="button" onClick={handleCancel} className="rounded-sm p-1.5 text-graphite-2 hover:bg-paper-200">
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Nội dung chính */}
        <div className="grid min-h-0 flex-1 grid-cols-12 gap-5 overflow-y-auto p-5">
          {/* Cột trái: Viewfinder 4:3 */}
          <div className="col-span-7 flex flex-col gap-3">
            <div className="relative aspect-[4/3] w-full overflow-hidden rounded-md bg-[#0D0C0A] p-1.5">
              <div className="relative h-full w-full overflow-hidden rounded-xs bg-[#141311]">
                <canvas ref={canvasRef} width={640} height={480} className="h-full w-full object-contain" />
                <ReticleOverlay arm={22} showCrosshair />

                {phase === "IDLE" && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#141311]/90 p-6 text-center">
                    <Compass className="h-10 w-10 text-accent" strokeWidth={1.5} />
                    <p className="mt-3 text-[14px] font-semibold text-paper-50">
                      Chọn camera và nhấn Bắt đầu để xem trước & đăng ký
                    </p>
                    <p className="mt-1 max-w-sm text-[12px] text-paper-400">
                      Hệ thống sẽ mở {PREVIEW_WARMUP_SEC} giây xem trước kèm landmark & mũi tên để bạn căn mặt rồi mới tự động chụp.
                    </p>
                  </div>
                )}

                {/* Banner đếm ngược chuẩn bị căn chỉnh */}
                {phase === "PREVIEW" && (
                  <>
                    <div className="pointer-events-none absolute left-1/2 top-3 z-20 flex -translate-x-1/2 items-center gap-2.5 rounded-pill border border-[#00D4FF]/60 bg-graphite/90 px-4 py-1.5 text-paper-50 shadow-elev-2 backdrop-blur-sm">
                      <span className="h-2 w-2 rounded-full bg-[#00D4FF] animate-pulse" />
                      <span className="text-[12px] font-semibold">
                        Chuẩn bị căn chỉnh khuôn mặt · Bắt đầu sau{" "}
                        <span className="font-mono-num text-[14px] font-bold text-[#FFD600]">
                          {previewSec}s
                        </span>
                      </span>
                    </div>
                    <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                      <span className="font-mono-num text-[68px] font-extrabold text-white/85 drop-shadow-[0_4px_14px_rgba(0,0,0,0.9)]">
                        {previewSec > 0 ? previewSec : "..."}
                      </span>
                    </div>
                  </>
                )}

                {phase === "ENROLLING" && guide?.instruction && (
                  <div className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-pill bg-graphite/92 px-4 py-1.5 text-[13px] font-semibold text-paper-50 shadow-elev-2">
                    {guide.instruction}
                  </div>
                )}
              </div>
            </div>

            {/* Contact sheet 7 ô trạng thái */}
            <div className="grid grid-cols-7 gap-2">
              {POSE_SLOTS.map((slot, i) => {
                const filled = isSlotFilled(slot.key, i);
                const isNext = !freeMode && guide?.next_pose === slot.key && !filled;
                return (
                  <div
                    key={`${slot.key}-${i}`}
                    className={`flex flex-col items-center justify-center rounded-sm border px-1.5 py-2 text-center transition-all ${
                      filled
                        ? "border-success bg-success-soft text-success"
                        : isNext
                          ? "border-accent bg-accent-soft text-accent"
                          : "border-paper-400 bg-paper-100 text-graphite-3"
                    }`}
                  >
                    <span className="font-mono-num text-[11px] font-bold">
                      {filled ? <Check className="h-3.5 w-3.5" /> : `#${i + 1}`}
                    </span>
                    <span className="mt-0.5 text-[10px] font-medium leading-tight">
                      {freeMode ? `Ảnh ${i + 1}` : slot.label}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Cột phải: Cấu hình + Khí cụ góc + Chronometer */}
          <div className="col-span-5 flex flex-col justify-between space-y-4">
            <div className="space-y-4">
              {phase === "IDLE" ? (
                <>
                  <div>
                    <label className="type-caption mb-1.5 block text-graphite-2">Camera ESP32-CAM</label>
                    <select
                      value={deviceId}
                      onChange={(e) => setDeviceId(e.target.value)}
                      className="optical-input font-mono-num w-full py-2"
                    >
                      {devices.map((d) => (
                        <option key={d.device_id} value={d.device_id}>
                          {d.device_id} — {d.name} ({d.is_online ? "ONLINE" : "OFFLINE"})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="type-caption mb-1.5 block text-graphite-2">Chế độ thu mẫu</label>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setFreeMode(false)}
                        className={`rounded-sm border p-3 text-left transition-colors ${
                          !freeMode
                            ? "border-accent bg-accent-soft/50 text-graphite"
                            : "border-paper-400 bg-paper-50 text-graphite-2"
                        }`}
                      >
                        <p className="text-[13px] font-semibold">La Bàn 7 góc</p>
                        <p className="mt-0.5 text-[11px] text-graphite-2">
                          3 thẳng + trái + phải + ngước + cúi (khuyên dùng)
                        </p>
                      </button>
                      <button
                        type="button"
                        onClick={() => setFreeMode(true)}
                        className={`rounded-sm border p-3 text-left transition-colors ${
                          freeMode
                            ? "border-accent bg-accent-soft/50 text-graphite"
                            : "border-paper-400 bg-paper-50 text-graphite-2"
                        }`}
                      >
                        <p className="text-[13px] font-semibold">Tự do (Free Mode)</p>
                        <p className="mt-0.5 text-[11px] text-graphite-2">
                          Chụp liên tiếp 7 khung hình không ràng buộc góc
                        </p>
                      </button>
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div className="flex items-center justify-between rounded-md border border-paper-400 bg-paper-100 p-4">
                    <div>
                      <span className="type-caption text-graphite-3">
                        {phase === "PREVIEW" ? "XEM TRƯỚC CĂN CHỈNH" : "TIẾN ĐỘ THU MẪU"}
                      </span>
                      <p className="font-mono-num mt-1 text-[28px] font-bold text-graphite">
                        {phase === "PREVIEW" ? `${previewSec}s` : `${capturedCount} / ${targetCount}`}
                      </p>
                      <p className="mt-1 text-[12px] text-graphite-2">
                        {phase === "PREVIEW"
                          ? "Đưa mặt vào giữa khung, chỉnh ánh sáng trước khi hệ thống tự chụp."
                          : guide?.is_complete
                            ? "Đã thu đủ ảnh! Nhấn Lưu để hoàn tất."
                            : guide?.warning || "Giữ yên đầu trong khung ngắm..."}
                      </p>
                    </div>
                    <ChronometerRing
                      remainingSec={phase === "PREVIEW" ? previewSec : remainingSec}
                      totalSec={phase === "PREVIEW" ? PREVIEW_WARMUP_SEC : totalSec}
                      size={92}
                    />
                  </div>

                  {/* Protractor Yaw & Pitch realtime */}
                  <div className="flex items-center justify-around rounded-md border border-paper-400 bg-paper-50 p-3">
                    <ProtractorArc angle={liveAngles.yaw} label="YAW (TRÁI/PHẢI)" size={110} />
                    <ProtractorArc angle={liveAngles.pitch} label="PITCH (LÊN/XUỐNG)" size={110} />
                  </div>

                  {phase === "ENROLLING" && !guide && lastOverlayMode && lastOverlayMode !== "ENROLL" && (
                    <div className="rounded-md border border-warning/50 bg-warning-soft/60 p-3 text-[12px] text-graphite">
                      Backend đang trả mode <strong className="font-mono-num">{lastOverlayMode}</strong> thay vì{" "}
                      <strong className="font-mono-num">ENROLL</strong> — cần đồng bộ <code>device_modes</code> ở backend.
                    </div>
                  )}
                </>
              )}

              {enrollError && (
                <div className="rounded-md border border-danger/50 bg-danger-soft/60 p-3 text-[12px] text-danger">
                  <strong>Lỗi:</strong> {enrollError}
                </div>
              )}

              {/* Cảnh báo HTTP 409 trùng khuôn mặt */}
              {conflict && (
                <div className="rounded-md border border-danger/50 bg-danger-soft/60 p-3.5">
                  <div className="flex items-center gap-2 text-danger">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <span className="text-[13px] font-semibold">Phát hiện khuôn mặt trùng khớp (409)</span>
                  </div>
                  <p className="mt-1 text-[12px] text-graphite">
                    Trùng với{" "}
                    <strong>
                      {conflict.duplicate_full_name} ({conflict.duplicate_employee_code})
                    </strong>{" "}
                    — Cosine{" "}
                    <span className="font-mono-num font-bold text-danger">
                      {conflict.score.toFixed(3)}
                    </span>{" "}
                    (ngưỡng {conflict.threshold.toFixed(2)}).
                  </p>
                  <div className="mt-2.5 flex items-center gap-3">
                    <AuthImage
                      src={conflict.duplicate_avatar_url}
                      alt={conflict.duplicate_full_name}
                      fallbackText={conflict.duplicate_full_name}
                      className="h-12 w-12 rounded-sm border border-danger/40"
                    />
                    <button
                      type="button"
                      disabled={starting}
                      onClick={() => beginPreviewThenEnroll(true)}
                      className="btn-primary px-3 py-1.5 text-[12px]"
                    >
                      Bỏ qua cảnh báo & Tiếp tục (Force)
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Footer nút bấm */}
            <div className="flex items-center justify-end gap-2 border-t border-paper-400 pt-3">
              <button type="button" onClick={handleCancel} className="btn-secondary px-4 py-2 text-[13px]">
                Hủy phiên
              </button>
              {phase === "IDLE" ? (
                <button
                  type="button"
                  disabled={starting || !deviceId}
                  onClick={() => beginPreviewThenEnroll(false)}
                  className="btn-primary px-4 py-2 text-[13px]"
                >
                  {starting ? <ApertureIris size={16} spinning /> : <Camera className="h-4 w-4" />}
                  {starting ? "Đang bật camera..." : "Bắt đầu chụp"}
                </button>
              ) : phase === "PREVIEW" ? (
                <button
                  type="button"
                  disabled={starting}
                  onClick={() => setPreviewSec(0)}
                  className="btn-primary px-4 py-2 text-[13px]"
                >
                  <Camera className="h-4 w-4" />
                  Chụp ngay
                </button>
              ) : (
                <button
                  type="button"
                  disabled={confirming || capturedCount === 0}
                  onClick={handleConfirm}
                  className="btn-primary px-4 py-2 text-[13px]"
                >
                  {confirming ? "Đang lưu vector..." : `Lưu ${capturedCount} mẫu khuôn mặt`}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  return createPortal(modalNode, document.body);
}

// ---------------------------------------------------------------------------
// Trang chính Tab 5: Nhân viên & Đăng ký khuôn mặt
// ---------------------------------------------------------------------------
export default function EmployeesPage({
  devices,
  onRefreshShell,
}: PageSharedProps) {
  const toast = useToast();
  const { confirm } = useConfirm();

  const [employees, setEmployees] = useState<Employee[]>([]);
  const [shifts, setShifts] = useState<Shift[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [deptFilter, setDeptFilter] = useState("");
  const [enrollFilter, setEnrollFilter] = useState<"ALL" | "ENROLLED" | "NOT_ENROLLED">("ALL");

  // Modal tạo/sửa nhân viên
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Employee | null>(null);
  const [fCode, setFCode] = useState("");
  const [fName, setFName] = useState("");
  const [fDept, setFDept] = useState("");
  const [fEmail, setFEmail] = useState("");
  const [fPhone, setFPhone] = useState("");
  const [fShiftId, setFShiftId] = useState<number>(1);
  const [fActive, setFActive] = useState(true);
  const [savingForm, setSavingForm] = useState(false);

  // Modal Camera Enroll
  const [cameraEnrollEmp, setCameraEnrollEmp] = useState<Employee | null>(null);

  // Modal Upload Enroll
  const [uploadEmp, setUploadEmp] = useState<Employee | null>(null);
  const [uploadFiles, setUploadFiles] = useState<File[]>([]);
  const [uploading, setUploading] = useState(false);

  // Modal xem Embeddings đã lưu
  const [embEmp, setEmbEmp] = useState<Employee | null>(null);
  const [embeddings, setEmbeddings] = useState<Embedding[]>([]);
  const [loadingEmb, setLoadingEmb] = useState(false);
  const [embError, setEmbError] = useState<string | null>(null);

  const fetchAll = useCallback(async () => {
    setLoading(true);
    try {
      const [emps, shs] = await Promise.all([api.listEmployees(), api.listShifts()]);
      setEmployees(emps);
      setShifts(shs);
    } catch (err) {
      toast.push("error", "Không tải được danh sách nhân viên", err instanceof ApiError ? err.message : undefined);
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    fetchAll();
  }, [fetchAll]);

  const departments = useMemo(() => {
    const set = new Set<string>();
    employees.forEach((e) => {
      if (e.department) set.add(e.department);
    });
    return Array.from(set).sort();
  }, [employees]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return employees.filter((e) => {
      if (deptFilter && e.department !== deptFilter) return false;
      if (enrollFilter === "ENROLLED" && !e.is_enrolled) return false;
      if (enrollFilter === "NOT_ENROLLED" && e.is_enrolled) return false;
      if (!q) return true;
      return `${e.employee_code} ${e.full_name} ${e.department || ""} ${e.email || ""}`
        .toLowerCase()
        .includes(q);
    });
  }, [employees, deptFilter, enrollFilter, search]);

  const openCreate = () => {
    const defShift = shifts.find((s) => s.is_default) || shifts[0];
    setEditing(null);
    setFCode("");
    setFName("");
    setFDept("");
    setFEmail("");
    setFPhone("");
    setFShiftId(defShift?.id || 1);
    setFActive(true);
    setFormOpen(true);
  };

  const openEdit = (emp: Employee) => {
    setEditing(emp);
    setFCode(emp.employee_code);
    setFName(emp.full_name);
    setFDept(emp.department || "");
    setFEmail(emp.email || "");
    setFPhone(emp.phone || "");
    setFShiftId(emp.shift_id);
    setFActive(emp.is_active);
    setFormOpen(true);
  };

  const submitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fName.trim() || (!editing && !fCode.trim())) {
      toast.push("error", "Vui lòng nhập đủ mã nhân viên và họ tên");
      return;
    }
    setSavingForm(true);
    try {
      if (editing) {
        await api.updateEmployee(editing.id, {
          full_name: fName.trim(),
          department: fDept.trim() || null,
          email: fEmail.trim() || null,
          phone: fPhone.trim() || null,
          shift_id: fShiftId,
          is_active: fActive,
        });
        toast.push("success", "Đã cập nhật thông tin nhân viên");
      } else {
        await api.createEmployee({
          employee_code: fCode.trim().toUpperCase(),
          full_name: fName.trim(),
          department: fDept.trim() || null,
          email: fEmail.trim() || null,
          phone: fPhone.trim() || null,
          shift_id: fShiftId,
          is_active: fActive,
        });
        toast.push("success", "Đã thêm nhân viên mới");
      }
      setFormOpen(false);
      await fetchAll();
      await onRefreshShell();
    } catch (err) {
      toast.push("error", "Lưu nhân viên thất bại", err instanceof ApiError ? err.message : undefined);
    } finally {
      setSavingForm(false);
    }
  };

  const handleDelete = async (emp: Employee) => {
    const ok = await confirm({
      title: `Xóa nhân viên ${emp.full_name}?`,
      body: `Mã ${emp.employee_code}. Thao tác này sẽ xóa toàn bộ ảnh mẫu (embeddings) và các tệp liên quan.`,
      confirmLabel: "Xóa vĩnh viễn",
      destructive: true,
    });
    if (!ok) return;
    try {
      await api.deleteEmployee(emp.id);
      toast.push("success", `Đã xóa nhân viên ${emp.employee_code}`);
      await fetchAll();
      await onRefreshShell();
    } catch (err) {
      toast.push("error", "Xóa thất bại", err instanceof ApiError ? err.message : undefined);
    }
  };

  const openEmbeddings = async (emp: Employee) => {
    setEmbEmp(emp);
    setEmbeddings([]);
    setEmbError(null);
    setLoadingEmb(true);
    try {
      const list = await api.listEmbeddings(emp.id);
      setEmbeddings(Array.isArray(list) ? list : []);
    } catch (err) {
      const msg = err instanceof ApiError ? `${err.status}: ${err.message}` : "Không tải được danh sách ảnh mẫu";
      setEmbError(msg);
      toast.push("error", "Không tải được ảnh mẫu", msg);
    } finally {
      setLoadingEmb(false);
    }
  };

  const submitUpload = async () => {
    if (!uploadEmp || uploadFiles.length === 0) return;
    setUploading(true);
    try {
      const res = await api.enrollUpload(uploadEmp.id, uploadFiles);
      opticalSound.ding();
      toast.push("success", "Tải ảnh đăng ký thành công", `Đã trích xuất ${res.enrolled_count} vector khuôn mặt`);
      setUploadEmp(null);
      setUploadFiles([]);
      await fetchAll();
      await onRefreshShell();
    } catch (err) {
      toast.push("error", "Upload ảnh thất bại", err instanceof ApiError ? err.message : undefined);
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="space-y-5 animate-reticle-in">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="type-caption text-graphite-3">HỒ SƠ SINH TRẮC HỌC · PGVECTOR 512-D</p>
          <h1 className="type-h1 mt-0.5 text-graphite">Nhân viên & Đăng ký mặt</h1>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={fetchAll} className="btn-secondary px-3 py-2 text-[13px]">
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Làm mới
          </button>
          <button type="button" onClick={openCreate} className="btn-primary px-4 py-2 text-[13px]">
            <Plus className="h-4 w-4" />
            Thêm nhân viên
          </button>
        </div>
      </div>

      {/* Bộ lọc */}
      <div className="optical-card flex flex-wrap items-center gap-3 p-3.5">
        <div className="relative min-w-[260px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-graphite-3" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Tìm theo mã NV, họ tên, phòng ban, email..."
            className="optical-input w-full py-1.5 pl-8 text-[13px]"
          />
        </div>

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

        <div className="flex rounded-pill border border-paper-400 bg-paper-200 p-0.5">
          {(
            [
              { v: "ALL", l: `Tất cả (${employees.length})` },
              { v: "ENROLLED", l: `Đã đăng ký (${employees.filter((e) => e.is_enrolled).length})` },
              { v: "NOT_ENROLLED", l: `Chưa đăng ký (${employees.filter((e) => !e.is_enrolled).length})` },
            ] as const
          ).map((item) => (
            <button
              key={item.v}
              type="button"
              onClick={() => setEnrollFilter(item.v)}
              className={`rounded-pill px-3 py-1 text-[12px] font-semibold transition-colors ${
                enrollFilter === item.v ? "bg-paper-50 text-graphite shadow-elev-1" : "text-graphite-2"
              }`}
            >
              {item.l}
            </button>
          ))}
        </div>
      </div>

      {/* Bảng nhân viên */}
      <div className="optical-card overflow-hidden">
        {loading ? (
          <div className="space-y-3 p-5">
            {[0, 1, 2, 3, 4].map((i) => (
              <SkeletonBlock key={i} className="h-14 w-full" />
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <OpticalEmptyState
            variant="viewfinder"
            title="Chưa có nhân viên nào"
            description="Thêm hồ sơ nhân sự rồi tiến hành đăng ký khuôn mặt bằng Camera ESP32 hoặc Upload ảnh."
            actionLabel="Thêm nhân viên đầu tiên"
            onAction={openCreate}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-[13px]">
              <thead>
                <tr className="border-b border-paper-400 bg-paper-100/80 text-graphite-2">
                  <th className="type-caption px-4 py-2.5">Nhân viên</th>
                  <th className="type-caption px-3 py-2.5">Phòng ban</th>
                  <th className="type-caption px-3 py-2.5">Ca làm việc</th>
                  <th className="type-caption px-3 py-2.5">Dữ liệu khuôn mặt</th>
                  <th className="type-caption px-3 py-2.5">Trạng thái</th>
                  <th className="type-caption px-4 py-2.5 text-right">Đăng ký & Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-paper-400/70">
                {filtered.map((emp) => {
                  const shiftName =
                    emp.shift_name || shifts.find((s) => s.id === emp.shift_id)?.name || `Ca #${emp.shift_id}`;
                  return (
                    <tr key={emp.id} className="hover:bg-paper-100/70">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-3">
                          <AuthImage
                            src={emp.avatar_url}
                            alt={emp.full_name}
                            fallbackText={emp.full_name}
                            className="h-10 w-10 shrink-0 rounded-sm border border-paper-400"
                          />
                          <div>
                            <p className="font-semibold text-graphite">{emp.full_name}</p>
                            <p className="font-mono-num text-[11px] text-graphite-3">
                              {emp.employee_code}
                              {emp.email ? ` · ${emp.email}` : ""}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td className="px-3 py-3 text-graphite-2">{emp.department || "—"}</td>
                      <td className="px-3 py-3 text-graphite-2">{shiftName}</td>
                      <td className="px-3 py-3">
                        {emp.is_enrolled ? (
                          <button
                            type="button"
                            onClick={() => openEmbeddings(emp)}
                            className="inline-flex items-center gap-1.5 rounded-xs bg-success-soft px-2 py-0.5 text-[11px] font-semibold text-success hover:underline"
                          >
                            <Eye className="h-3 w-3" />
                            <span>{emp.enrolled_count} ảnh mẫu</span>
                          </button>
                        ) : (
                          <StatusChip kind="warn-outline" label="CHƯA ĐĂNG KÝ" />
                        )}
                      </td>
                      <td className="px-3 py-3">
                        {emp.is_active ? (
                          <StatusChip kind="success" label="HOẠT ĐỘNG" />
                        ) : (
                          <StatusChip kind="muted" label="TẠM KHÓA" />
                        )}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setCameraEnrollEmp(emp)}
                            title="Đăng ký mặt trực tiếp qua ESP32-CAM"
                            className="btn-primary px-2.5 py-1.5 text-[11px]"
                          >
                            <Camera className="h-3.5 w-3.5" />
                            Camera
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setUploadEmp(emp);
                              setUploadFiles([]);
                            }}
                            title="Tải ảnh khuôn mặt từ máy tính (1-7 ảnh)"
                            className="btn-secondary px-2.5 py-1.5 text-[11px]"
                          >
                            <Upload className="h-3.5 w-3.5" />
                            Upload
                          </button>
                          <button
                            type="button"
                            onClick={() => openEdit(emp)}
                            title="Chỉnh sửa thông tin"
                            className="btn-secondary p-1.5"
                          >
                            <Edit2 className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDelete(emp)}
                            title="Xóa nhân viên"
                            className="btn-secondary p-1.5 text-danger hover:border-danger/40"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Modal Thêm / Sửa nhân viên (Portal ra document.body để không bị lệch) */}
      {formOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-[100] flex items-center justify-center bg-graphite/45 p-4 backdrop-blur-[2px]"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setFormOpen(false);
            }}
          >
            <form
              onSubmit={submitForm}
              className="w-full max-w-[480px] rounded-lg bg-paper-50 p-5 shadow-elev-3"
            >
              <div className="flex items-center justify-between border-b border-paper-400 pb-3">
                <h3 className="type-h2 text-graphite">
                  {editing ? `Sửa nhân viên ${editing.employee_code}` : "Thêm nhân viên mới"}
                </h3>
                <button type="button" onClick={() => setFormOpen(false)} className="rounded-sm p-1 text-graphite-2">
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="mt-4 space-y-3.5">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="type-caption mb-1 block text-graphite-2">Mã nhân viên *</label>
                    <input
                      value={fCode}
                      onChange={(e) => setFCode(e.target.value)}
                      disabled={Boolean(editing)}
                      placeholder="NV001"
                      className="optical-input font-mono-num w-full py-2 uppercase"
                      required
                    />
                  </div>
                  <div>
                    <label className="type-caption mb-1 block text-graphite-2">Phòng ban</label>
                    <input
                      value={fDept}
                      onChange={(e) => setFDept(e.target.value)}
                      placeholder="Kỹ thuật"
                      className="optical-input w-full py-2"
                    />
                  </div>
                </div>

                <div>
                  <label className="type-caption mb-1 block text-graphite-2">Họ và tên *</label>
                  <input
                    value={fName}
                    onChange={(e) => setFName(e.target.value)}
                    placeholder="Nguyễn Văn A"
                    className="optical-input w-full py-2"
                    required
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="type-caption mb-1 block text-graphite-2">Email</label>
                    <input
                      type="email"
                      value={fEmail}
                      onChange={(e) => setFEmail(e.target.value)}
                      placeholder="a@company.vn"
                      className="optical-input w-full py-2"
                    />
                  </div>
                  <div>
                    <label className="type-caption mb-1 block text-graphite-2">Số điện thoại</label>
                    <input
                      value={fPhone}
                      onChange={(e) => setFPhone(e.target.value)}
                      placeholder="0901234567"
                      className="optical-input font-mono-num w-full py-2"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="type-caption mb-1 block text-graphite-2">Ca làm việc</label>
                    <select
                      value={fShiftId}
                      onChange={(e) => setFShiftId(Number(e.target.value))}
                      className="optical-input w-full py-2"
                    >
                      {shifts.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name} ({s.start_time.slice(0, 5)}–{s.end_time.slice(0, 5)})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="flex items-end pb-2">
                    <label className="flex cursor-pointer items-center gap-2 text-[13px] font-medium text-graphite">
                      <input
                        type="checkbox"
                        checked={fActive}
                        onChange={(e) => setFActive(e.target.checked)}
                        className="accent-accent"
                      />
                      Đang hoạt động
                    </label>
                  </div>
                </div>
              </div>

              <div className="mt-5 flex justify-end gap-2 border-t border-paper-400 pt-3.5">
                <button type="button" onClick={() => setFormOpen(false)} className="btn-secondary px-4 py-2 text-[13px]">
                  Hủy
                </button>
                <button type="submit" disabled={savingForm} className="btn-primary px-4 py-2 text-[13px]">
                  {savingForm ? "Đang lưu..." : editing ? "Cập nhật" : "Tạo nhân viên"}
                </button>
              </div>
            </form>
          </div>,
          document.body
        )}

      {/* Modal Đăng ký qua Camera ESP32 */}
      {cameraEnrollEmp && (
        <CameraEnrollModal
          employee={cameraEnrollEmp}
          devices={devices}
          onClose={() => setCameraEnrollEmp(null)}
          onCompleted={async () => {
            setCameraEnrollEmp(null);
            await fetchAll();
            await onRefreshShell();
          }}
        />
      )}

      {/* Modal Upload ảnh từ máy tính */}
      {uploadEmp &&
        createPortal(
          <div
            className="fixed inset-0 z-[100] flex items-center justify-center bg-graphite/45 p-4 backdrop-blur-[2px]"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget && !uploading) setUploadEmp(null);
            }}
          >
            <div className="w-full max-w-[500px] rounded-lg bg-paper-50 p-5 shadow-elev-3">
              <div className="flex items-center justify-between border-b border-paper-400 pb-3">
                <div>
                  <p className="type-caption text-graphite-3">UPLOAD FACE ENROLLMENT</p>
                  <h3 className="type-h2 text-graphite">
                    Tải ảnh mẫu: {uploadEmp.full_name}
                  </h3>
                </div>
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => setUploadEmp(null)}
                  className="rounded-sm p-1 text-graphite-2"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="mt-4 space-y-3">
                <label className="flex cursor-pointer flex-col items-center justify-center rounded-md border-2 border-dashed border-paper-500 bg-paper-100 px-4 py-8 text-center transition-colors hover:border-accent">
                  <Upload className="h-7 w-7 text-accent" />
                  <p className="mt-2 text-[13px] font-semibold text-graphite">
                    Chọn 1 đến 7 ảnh khuôn mặt rõ nét (JPG / PNG)
                  </p>
                  <p className="mt-0.5 text-[12px] text-graphite-3">
                    Mỗi ảnh chỉ chứa 1 khuôn mặt nhìn rõ mắt, mũi, miệng.
                  </p>
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      const picked = Array.from(e.target.files || []).slice(0, 7);
                      setUploadFiles(picked);
                    }}
                  />
                </label>

                {uploadFiles.length > 0 && (
                  <div className="space-y-1.5 rounded-sm border border-paper-400 bg-paper-50 p-3">
                    <p className="type-caption text-graphite-2">Đã chọn {uploadFiles.length} ảnh:</p>
                    <ul className="max-h-32 space-y-1 overflow-y-auto font-mono-num text-[12px] text-graphite">
                      {uploadFiles.map((f, i) => (
                        <li key={`${f.name}-${i}`} className="flex items-center justify-between">
                          <span className="truncate">{f.name}</span>
                          <span className="text-graphite-3">{Math.round(f.size / 1024)} KB</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>

              <div className="mt-5 flex justify-end gap-2 border-t border-paper-400 pt-3.5">
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => setUploadEmp(null)}
                  className="btn-secondary px-4 py-2 text-[13px]"
                >
                  Hủy
                </button>
                <button
                  type="button"
                  disabled={uploading || uploadFiles.length === 0}
                  onClick={submitUpload}
                  className="btn-primary px-4 py-2 text-[13px]"
                >
                  {uploading ? "Đang trích xuất..." : `Tải lên & Trích xuất (${uploadFiles.length})`}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* Modal xem bộ Embeddings đã lưu */}
      {embEmp &&
        createPortal(
          <div
            className="fixed inset-0 z-[100] flex items-center justify-center bg-graphite/45 p-4 backdrop-blur-[2px]"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setEmbEmp(null);
            }}
          >
            <div className="flex max-h-[88vh] w-full max-w-[740px] flex-col overflow-hidden rounded-lg bg-paper-50 p-5 shadow-elev-3">
              <div className="flex shrink-0 items-center justify-between border-b border-paper-400 pb-3">
                <div>
                  <p className="type-caption text-graphite-3">BỘ ẢNH MẪU ĐÃ LƯU ({embeddings.length})</p>
                  <h3 className="type-h2 text-graphite">
                    {embEmp.full_name} ({embEmp.employee_code})
                  </h3>
                </div>
                <button type="button" onClick={() => setEmbEmp(null)} className="rounded-sm p-1 text-graphite-2">
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="mt-4 min-h-0 flex-1 overflow-y-auto">
                {loadingEmb ? (
                  <div className="grid grid-cols-4 gap-3">
                    {[0, 1, 2, 3].map((i) => (
                      <SkeletonBlock key={i} className="aspect-square w-full" />
                    ))}
                  </div>
                ) : embError ? (
                  <div className="rounded-md border border-danger/40 bg-danger-soft/60 p-4 text-[13px] text-danger">
                    <strong>Lỗi tải ảnh mẫu:</strong> {embError}
                  </div>
                ) : embeddings.length === 0 ? (
                  <p className="py-8 text-center text-[13px] text-graphite-3">
                    Chưa có ảnh mẫu nào được lưu.
                  </p>
                ) : (
                  <div className="grid grid-cols-4 gap-3">
                    {embeddings.map((emb) => {
                      const raw = emb as unknown as Record<string, unknown>;
                      const imgSrc =
                        (emb.image_url ||
                          (typeof raw.crop_url === "string" ? raw.crop_url : "") ||
                          (typeof raw.url === "string" ? raw.url : "")) || undefined;
                      return (
                        <div key={emb.id} className="overflow-hidden rounded-sm border border-paper-400 bg-paper-100">
                          <div className="aspect-square bg-[#141311]">
                            <AuthImage
                              src={imgSrc}
                              alt={emb.pose_type}
                              fallbackText={emb.pose_type}
                              className="h-full w-full"
                            />
                          </div>
                          <div className="p-2 font-mono-num text-[11px]">
                            <p className="font-bold text-graphite">{emb.pose_type}</p>
                            <p className="text-graphite-3">
                              Y:{emb.yaw_deg != null ? emb.yaw_deg.toFixed(0) : "—"}° · P:
                              {emb.pitch_deg != null ? emb.pitch_deg.toFixed(0) : "—"}°
                            </p>
                            <p className="text-[10px] text-graphite-3">{formatVnDateTime(emb.created_at)}</p>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}