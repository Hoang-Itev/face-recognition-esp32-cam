import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Camera,
  Download,
  Flashlight,
  LayoutGrid,
  Maximize2,
  Minimize2,
  ScanFace,
  ShieldCheck,
  Square,
  X,
} from "lucide-react";
import {
  ApiError,
  DeviceMode,
  KioskBox,
  KioskOverlay,
  PreviewSubMode,
  api,
  buildWsUrl,
  parseKioskBinaryPacket,
} from "../api";
import {
  ApertureIris,
  NeedleGauge,
  OpticalEmptyState,
  ProtractorArc,
  ReticleOverlay,
  SpectrometerBar,
  opticalSound,
  useToast,
} from "../optical";
import type { PageSharedProps } from "../App";

// ---------------------------------------------------------------------------
// Cấu hình mũi tên 360° co giãn & làm mượt góc quay đầu
// ---------------------------------------------------------------------------
type ArrowDir = "STRAIGHT" | "LEFT" | "RIGHT" | "UP" | "DOWN";

const NOSE_ALPHA = 0.45; // độ bám tọa độ chóp mũi
const MAX_YAW_DEG = 28.0; // góc quay trái/phải để mũi tên dãn hết cỡ
const MAX_PITCH_DEG = 20.0; // góc ngước/cúi để mũi tên dãn hết cỡ
const ARROW_DEADZONE = 0.24; // vùng nhìn thẳng (~6.7° ngang / ~4.8° dọc) -> giữ tâm ngắm, không chỉ lung tung

// Ngưỡng chữ trạng thái (ưu tiên LÊN/XUỐNG)
const YAW_ENTER_DEG = 10.5;
const YAW_EXIT_DEG = 6.5;
const PITCH_ENTER_DEG = 10.0;
const PITCH_EXIT_DEG = 6.5;
const DIR_HOLD_FRAMES = 2;

const DIR_LABEL_VI: Record<ArrowDir, string> = {
  STRAIGHT: "THẲNG",
  LEFT: "TRÁI",
  RIGHT: "PHẢI",
  UP: "LÊN",
  DOWN: "XUỐNG",
};

interface KioskBoxEx {
  track_id?: number;
  bbox: [number, number, number, number];
  state?: string;
  outcome?: string;
  arrow_dir?: string;
  target_action?: string;
  instruction?: string;
  message?: string;
  employee_name?: string | null;
  match_score?: number | null;
  spoof_score?: number | null;
  real_score?: number | null;
  spoof_label?: string | null;
  spoof_real_threshold?: number | null;
  spoof_fake_threshold?: number | null;
  yaw?: number | null;
  pitch?: number | null;
  roll?: number | null;
  kps5?: number[][] | null;
  landmarks?: number[][] | null;
  remaining_sec?: number | null;
  timeout_sec?: number | null;
  attendance_status?: string | null;
}

interface PoseSmoothState {
  yaw: number;
  pitch: number;
  noseX: number;
  noseY: number;
  dir: ArrowDir;
  candidateDir: ArrowDir;
  candidateFrames: number;
  lastSeenMs: number;
}

interface BoxTheme {
  box: string;
  lmk: string;
  softFill: string;
}

function asBoxEx(box: KioskBox): KioskBoxEx {
  return box as unknown as KioskBoxEx;
}

function getSpoofScore(b: KioskBoxEx): number | null {
  if (typeof b.spoof_score === "number" && Number.isFinite(b.spoof_score)) return b.spoof_score;
  if (typeof b.real_score === "number" && Number.isFinite(b.real_score)) return b.real_score;
  return null;
}

function normalizeSpoofLabel(label?: string | null): "REAL" | "SPOOF" | "REVIEW" | null {
  if (!label) return null;
  const up = label.toUpperCase();
  if (up.includes("REAL")) return "REAL";
  if (up.includes("SPOOF") || up.includes("FAKE")) return "SPOOF";
  if (up.includes("REVIEW")) return "REVIEW";
  return null;
}

/** Bảng màu độ tương phản cao cho trình chiếu slide */
function getBoxTheme(b: KioskBoxEx, submode?: PreviewSubMode): BoxTheme {
  const spoofKind = normalizeSpoofLabel(b.spoof_label);
  if (submode === "SPOOF_TEST" || spoofKind) {
    if (spoofKind === "REAL") {
      return { box: "#00E676", lmk: "#5DF2A7", softFill: "rgba(0, 230, 118, 0.06)" };
    }
    if (spoofKind === "SPOOF") {
      return { box: "#FF3B30", lmk: "#FF8A80", softFill: "rgba(255, 59, 48, 0.09)" };
    }
    if (spoofKind === "REVIEW") {
      return { box: "#FFB300", lmk: "#FFE082", softFill: "rgba(255, 179, 0, 0.08)" };
    }
  }
  const st = (b.state || "").toUpperCase();
  if (st === "WAIT_FRONTAL") {
    return { box: "#00D4FF", lmk: "#6EE7FF", softFill: "rgba(0, 212, 255, 0.05)" };
  }
  if (st === "LIVENESS_CHALLENGE" || st === "RECOGNITION") {
    return { box: "#FF6B2C", lmk: "#FFD180", softFill: "rgba(255, 107, 44, 0.06)" };
  }
  if (st === "RECOG_TEST") {
    if (b.employee_name) {
      return { box: "#00E676", lmk: "#5DF2A7", softFill: "rgba(0, 230, 118, 0.06)" };
    }
    return { box: "#FFB300", lmk: "#6EE7FF", softFill: "rgba(255, 179, 0, 0.05)" };
  }
  if (st === "DONE") {
    const out = (b.outcome || "").toUpperCase();
    if (out.includes("FAIL") || out.includes("SPOOF")) {
      return { box: "#FF3B30", lmk: "#FF8A80", softFill: "rgba(255, 59, 48, 0.08)" };
    }
    if (out.includes("UNKNOWN") || !b.employee_name) {
      return { box: "#FFB300", lmk: "#FFE082", softFill: "rgba(255, 179, 0, 0.07)" };
    }
    return { box: "#00E676", lmk: "#5DF2A7", softFill: "rgba(0, 230, 118, 0.06)" };
  }
  return { box: "#00D4FF", lmk: "#6EE7FF", softFill: "rgba(0, 212, 255, 0.05)" };
}

/** Làm mượt góc thích ứng (Adaptive EMA) + tính nhãn hướng ưu tiên LÊN/XUỐNG */
function stabilizePose(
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
      dir: "STRAIGHT",
      candidateDir: "STRAIGHT",
      candidateFrames: 0,
      lastSeenMs: nowMs,
    };
    map.set(key, init);
    return init;
  }

  // Adaptive EMA: đứng yên lọc mạnh cho hết rung (0.18), xoay nhanh bám mượt không trễ (0.48)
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

  // Nhãn hướng chữ: Hysteresis + ưu tiên Pitch (LÊN/XUỐNG) trước Yaw (TRÁI/PHẢI)
  const p = prev.pitch;
  const y = prev.yaw;
  let desired: ArrowDir = "STRAIGHT";

  const upThresh = prev.dir === "UP" ? PITCH_EXIT_DEG : PITCH_ENTER_DEG;
  const downThresh = prev.dir === "DOWN" ? PITCH_EXIT_DEG : PITCH_ENTER_DEG;
  const leftThresh = prev.dir === "LEFT" ? YAW_EXIT_DEG : YAW_ENTER_DEG;
  const rightThresh = prev.dir === "RIGHT" ? YAW_EXIT_DEG : YAW_ENTER_DEG;

  if (p >= upThresh) {
    desired = "UP";
  } else if (p <= -downThresh) {
    desired = "DOWN";
  } else if (y <= -leftThresh) {
    desired = "LEFT";
  } else if (y >= rightThresh) {
    desired = "RIGHT";
  } else {
    desired = "STRAIGHT";
  }

  if (desired === prev.dir) {
    prev.candidateDir = desired;
    prev.candidateFrames = 0;
  } else if (desired === prev.candidateDir) {
    prev.candidateFrames += 1;
    if (prev.candidateFrames >= DIR_HOLD_FRAMES) {
      prev.dir = desired;
      prev.candidateFrames = 0;
    }
  } else {
    prev.candidateDir = desired;
    prev.candidateFrames = 1;
  }

  return prev;
}

/** Khung mặt độ tương phản cao: viền mảnh + 4 góc dày có halo đen */
function drawHighContrastBox(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  theme: BoxTheme
) {
  const bw = Math.max(1, x2 - x1);
  const bh = Math.max(1, y2 - y1);
  const arm = Math.min(26, bw / 3.1, bh / 3.1);

  ctx.fillStyle = theme.softFill;
  ctx.fillRect(x1, y1, bw, bh);

  ctx.save();
  ctx.lineJoin = "miter";
  ctx.strokeStyle = "rgba(0, 0, 0, 0.60)";
  ctx.lineWidth = 4;
  ctx.strokeRect(x1, y1, bw, bh);

  ctx.strokeStyle = theme.box;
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

  ctx.strokeStyle = theme.box;
  ctx.lineWidth = 4.2;
  traceCorners();
  ctx.stroke();
  ctx.restore();
}

/** Vẽ 106 điểm landmark + 4 điểm mắt/miệng từ kps5 */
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

/**
 * Mũi tên 360° mượt & tự kéo dãn độ dài theo độ quay/nghiêng đầu.
 * - Nhìn thẳng (trong deadzone): chỉ hiện tâm tròn nhỏ tại chóp mũi.
 * - Quay mọi hướng (ngang, dọc, chéo): mũi tên vươn dài mượt tỷ lệ với góc quay.
 */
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

  // Nếu camera bị lật gương trái/phải, chỉ cần đổi thành: const vx = -yaw / MAX_YAW_DEG;
  const vx = yaw / MAX_YAW_DEG;
  const vy = -pitch / MAX_PITCH_DEG;
  const mag = Math.hypot(vx, vy);

  // Luôn vẽ tâm neo ở chóp mũi để cảm giác liền mạch khi nhú mũi tên ra
  if (mag <= ARROW_DEADZONE) {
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
    ctx.restore();
    return;
  }

  // Độ kéo dãn mượt từ 0 -> 1 (không nhảy khựng ở biên deadzone)
  const t = Math.min(1, (mag - ARROW_DEADZONE) / (1 - ARROW_DEADZONE));
  const stretch = Math.pow(t, 0.85);
  const maxLen = Math.max(60, Math.min(128, bw * 0.54));
  const targetLen = stretch * maxLen;

  if (targetLen < 6) {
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

  // Đầu mũi tên cũng co giãn nhẹ theo chiều dài thân
  const headLen = Math.min(18, Math.max(7.5, actualLen * 0.30));
  const headHalfW = headLen * 0.62;
  const shaftEndX = ex - dux * (headLen * 0.72);
  const shaftEndY = ey - duy * (headLen * 0.72);

  // Độ mờ vào mượt lúc mới bắt đầu quay khỏi vị trí thẳng
  ctx.globalAlpha = Math.min(1, (actualLen - 4) / 14);

  // Màu chuyển từ vàng sáng sang cam-vàng khi kéo dãn sâu
  const tipColor = stretch > 0.72 ? "#FF9100" : "#FFD600";
  const grad = ctx.createLinearGradient(nx, ny, ex, ey);
  grad.addColorStop(0, "#FFF176");
  grad.addColorStop(0.55, "#FFD600");
  grad.addColorStop(1, tipColor);

  // 1. Thân mũi tên (viền đen halo + ruột gradient)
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

  // 2. Đầu mũi tên tam giác đặc sắc nét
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

  // 3. Điểm gốc ngay chóp mũi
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

/** Mũi tên thử thách + đồng hồ đếm ngược cỡ lớn đặt trên box (chế độ ATTENDANCE) */
function LivenessArrowWidget({
  dir,
  instruction,
  remainingSec,
  timeoutSec,
  compact = false,
}: {
  dir?: string;
  instruction?: string;
  remainingSec?: number | null;
  timeoutSec?: number | null;
  compact?: boolean;
}) {
  const d = (dir || "STRAIGHT").toUpperCase();
  const isPitch = d === "UP" || d === "DOWN" || d === "LOOK_UP" || d === "LOOK_DOWN";
  const isStraight = d === "STRAIGHT";

  const rotationDeg: Record<string, number> = {
    RIGHT: 0,
    TURN_RIGHT: 0,
    DOWN: 90,
    LOOK_DOWN: 90,
    LEFT: 180,
    TURN_LEFT: 180,
    UP: -90,
    LOOK_UP: -90,
  };
  const deg = rotationDeg[d] ?? 0;

  // Tách số giây dự phòng nếu backend đã ghép "(8s)" vào instruction
  const parsedFromText = instruction?.match(/\((\d+)s\)\s*$/);
  const secsLeft =
    typeof remainingSec === "number" && Number.isFinite(remainingSec)
      ? Math.max(1, Math.ceil(remainingSec))
      : parsedFromText
        ? Number(parsedFromText[1])
        : null;
  const cleanInstruction = instruction ? instruction.replace(/\s*\(\d+s\)\s*$/, "") : "";
  const progressPct =
    typeof remainingSec === "number" && typeof timeoutSec === "number" && timeoutSec > 0
      ? Math.max(0, Math.min(100, (remainingSec / timeoutSec) * 100))
      : null;
  const urgent = secsLeft != null && secsLeft <= 3;

  return (
    <div className="pointer-events-none flex flex-col items-center">
      {isStraight ? (
        <div className="flex items-center gap-1.5 rounded-pill border border-paper-50/20 bg-graphite/90 px-3 py-1 text-[12px] font-semibold text-paper-50 shadow-elev-1 backdrop-blur-sm">
          <span className="h-2 w-2 rounded-full bg-accent" />
          <span>{cleanInstruction || "Nhìn thẳng"}</span>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-1">
          <div className="flex items-center gap-2">
            <div
              className={`flex items-center justify-center rounded-full border-2 bg-graphite/95 shadow-elev-2 backdrop-blur-sm ${
                compact ? "h-10 w-10" : "h-14 w-14"
              } ${urgent ? "border-[#FF3B30] text-[#FF3B30]" : "border-[#FFD600] text-[#FFD600]"}`}
              style={{
                transform: `rotate(${deg}deg)`,
                transition: "transform 400ms cubic-bezier(0.34, 1.56, 0.64, 1)",
              }}
            >
              {isPitch ? (
                <svg width={compact ? 22 : 30} height={compact ? 22 : 30} viewBox="0 0 28 28" fill="none">
                  <path d="M6 7L13 14L6 21" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
                  <path d="M14 7L21 14L14 21" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              ) : (
                <svg width={compact ? 22 : 30} height={compact ? 22 : 30} viewBox="0 0 28 28" fill="none">
                  <path d="M6 14H22M22 14L15 7M22 14L15 21" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              )}
            </div>

            {secsLeft != null && (
              <div
                className={`flex flex-col items-center justify-center rounded-md border-2 bg-[#0D0C0A]/95 shadow-elev-2 backdrop-blur-sm ${
                  compact ? "min-w-[54px] px-2 py-1" : "min-w-[74px] px-3 py-1.5"
                } ${
                  urgent
                    ? "border-[#FF3B30] text-[#FF5252] animate-pulse"
                    : "border-[#FFD600] text-[#FFD600]"
                }`}
              >
                <span
                  className={`font-mono-num font-black leading-none tracking-tight ${
                    compact ? "text-[22px]" : "text-[32px]"
                  }`}
                >
                  {secsLeft}s
                </span>
                {progressPct != null && (
                  <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-white/15">
                    <div
                      className={`h-full transition-all duration-150 ${
                        urgent ? "bg-[#FF3B30]" : "bg-[#FFD600]"
                      }`}
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                )}
              </div>
            )}
          </div>

          {cleanInstruction && (
            <span
              className={`rounded-xs bg-[#0D0C0A]/92 font-bold text-paper-50 shadow-elev-1 ${
                compact ? "px-2 py-0.5 text-[11px]" : "px-3 py-1 text-[14px]"
              }`}
            >
              {cleanInstruction}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/** Ô camera độc lập dùng trong chế độ xem lưới nhiều camera cùng lúc */
function KioskGridTile({
  device,
  onExpand,
  onRefreshShell,
}: {
  device: PageSharedProps["devices"][number];
  onExpand: () => void;
  onRefreshShell: () => Promise<void>;
}) {
  const toast = useToast();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const frameSizeRef = useRef({ w: 640, h: 480 });
  const poseSmoothRef = useRef(new Map<string, PoseSmoothState>());
  const [overlay, setOverlay] = useState<KioskOverlay | null>(null);
  const [wsStatus, setWsStatus] = useState<"connecting" | "open" | "closed">("closed");
  const [sending, setSending] = useState(false);

  const drawFrame = useCallback((bitmap: ImageBitmap, ov: KioskOverlay) => {
    const canvas = canvasRef.current;
    if (!canvas) {
      bitmap.close();
      return;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      bitmap.close();
      return;
    }
    const w = bitmap.width || 640;
    const h = bitmap.height || 480;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    frameSizeRef.current = { w, h };
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();

    const nowMs = performance.now();
    const smoothMap = poseSmoothRef.current;
    smoothMap.forEach((st, k) => {
      if (nowMs - st.lastSeenMs > 2000) smoothMap.delete(k);
    });

    const boxes = ov.boxes || [];
    for (let idx = 0; idx < boxes.length; idx++) {
      const b = asBoxEx(boxes[idx]);
      const [x1, y1, x2, y2] = b.bbox;
      const bw = Math.max(1, x2 - x1);
      const bh = Math.max(1, y2 - y1);
      const stUpper = (b.state || "").toUpperCase();
      const theme = getBoxTheme(b, ov.preview_submode);

      if (stUpper !== "DONE") {
        drawLandmarks(ctx, b.landmarks, b.kps5, theme.lmk);
      }
      drawHighContrastBox(ctx, x1, y1, x2, y2, theme);

      if (stUpper !== "DONE" && typeof b.yaw === "number" && typeof b.pitch === "number") {
        const nosePt = b.kps5 && b.kps5.length >= 3 && b.kps5[2]?.length >= 2 ? b.kps5[2] : null;
        const rawNoseX = nosePt ? nosePt[0] : (x1 + x2) / 2;
        const rawNoseY = nosePt ? nosePt[1] : y1 + bh * 0.56;
        const key = `${ov.mode || ""}:${b.track_id ?? idx}`;
        const smoothed = stabilizePose(smoothMap, key, rawNoseX, rawNoseY, b.yaw, b.pitch, nowMs);
        drawNoseArrow(ctx, smoothed.noseX, smoothed.noseY, smoothed.yaw, smoothed.pitch, bw, w, h);
      }

      let bottomText = b.message || "";
      if (!bottomText) {
        if (b.employee_name) {
          bottomText = `${b.employee_name}${b.match_score != null ? ` (${b.match_score.toFixed(2)})` : ""}`;
        } else if (stUpper === "DONE" || stUpper === "RECOG_TEST") {
          bottomText = "Người lạ (UNKNOWN)";
        }
      }
      if (bottomText) {
        ctx.font = '700 15px "Plus Jakarta Sans", sans-serif';
        const botH = 28;
        const botW = ctx.measureText(bottomText).width + 20;
        const bx = Math.max(4, Math.min(w - botW - 4, x1));
        const by = Math.min(h - botH - 4, y2 + 6);
        ctx.fillStyle = "rgba(13, 12, 10, 0.92)";
        ctx.fillRect(bx, by, botW, botH);
        ctx.fillStyle = theme.box;
        ctx.fillRect(bx, by, 5, botH);
        ctx.fillStyle = "#FFFFFF";
        ctx.fillText(bottomText, bx + 12, by + 19.5);
      }
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    let retryTimer = 0;
    let ws: WebSocket | null = null;
    poseSmoothRef.current.clear();
    setOverlay(null);

    const connect = () => {
      if (disposed) return;
      setWsStatus("connecting");
      ws = new WebSocket(buildWsUrl(`/ws/kiosk/${encodeURIComponent(device.device_id)}`));
      ws.binaryType = "arraybuffer";
      ws.onopen = () => setWsStatus("open");
      ws.onmessage = async (ev) => {
        if (!(ev.data instanceof ArrayBuffer)) return;
        const parsed = parseKioskBinaryPacket(ev.data);
        if (!parsed) return;
        setOverlay(parsed.overlay);
        try {
          const bmp = await createImageBitmap(parsed.jpegBlob);
          if (!disposed) drawFrame(bmp, parsed.overlay);
          else bmp.close();
        } catch {
          // bỏ qua frame lỗi
        }
      };
      ws.onclose = () => {
        if (disposed) return;
        setWsStatus("closed");
        retryTimer = window.setTimeout(connect, 2500);
      };
      ws.onerror = () => ws?.close();
    };

    connect();
    return () => {
      disposed = true;
      window.clearTimeout(retryTimer);
      ws?.close();
    };
  }, [device.device_id, drawFrame]);

  const currentMode: DeviceMode = overlay?.mode || device.mode || "IDLE";
  const isStreaming = currentMode === "ATTENDANCE" || currentMode === "LIVE_PREVIEW" || currentMode === "ENROLL";

  const quickMode = async (mode: DeviceMode) => {
    setSending(true);
    try {
      await api.sendDeviceCommand(device.device_id, { action: "SET_MODE", mode });
      if (mode === "IDLE") setOverlay(null);
      await onRefreshShell();
    } catch (err) {
      toast.push("error", "Đổi chế độ thất bại", err instanceof ApiError ? err.message : undefined);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="optical-card flex flex-col overflow-hidden bg-[#0D0C0A]">
      <div className="flex items-center justify-between gap-2 border-b border-paper-400/20 bg-graphite px-3 py-2 text-paper-50">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${
              device.is_online ? "bg-success" : "border border-paper-400 bg-transparent"
            }`}
          />
          <span className="truncate font-mono-num text-[12px] font-bold">{device.device_id}</span>
          <span className="truncate text-[11px] text-paper-300">{device.name}</span>
        </div>

        <div className="flex items-center gap-1">
          {(
            [
              { mode: "IDLE", label: "IDLE" },
              { mode: "LIVE_PREVIEW", label: "LIVE" },
              { mode: "ATTENDANCE", label: "ATT" },
            ] as Array<{ mode: DeviceMode; label: string }>
          ).map((item) => (
            <button
              key={item.mode}
              type="button"
              disabled={sending}
              onClick={() => quickMode(item.mode)}
              className={`rounded-xs px-2 py-0.5 font-mono-num text-[10px] font-bold transition-colors ${
                currentMode === item.mode
                  ? item.mode === "ATTENDANCE"
                    ? "bg-accent text-paper-50"
                    : item.mode === "LIVE_PREVIEW"
                      ? "bg-info text-paper-50"
                      : "bg-paper-50/20 text-paper-50"
                  : "text-paper-300 hover:bg-paper-50/10"
              }`}
            >
              {item.label}
            </button>
          ))}
          <button
            type="button"
            onClick={onExpand}
            title="Phóng to camera này"
            className="ml-1 rounded-xs p-1 text-paper-300 hover:bg-paper-50/15 hover:text-paper-50"
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div className="relative aspect-[4/3] w-full overflow-hidden bg-[#141311]">
        <canvas ref={canvasRef} width={640} height={480} className="h-full w-full object-contain" />

        {(!isStreaming || !overlay) && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#141311]/90 p-4 text-center">
            <ApertureIris size={30} spinning={isStreaming && wsStatus === "open"} className="text-paper-300" />
            <p className="mt-2 font-mono-num text-[11px] font-semibold text-paper-100">
              {currentMode === "IDLE"
                ? "CHẾ ĐỘ CHỜ (IDLE)"
                : device.is_online
                  ? "ĐANG KẾT NỐI LUỒNG..."
                  : "NGOẠI TUYẾN (OFFLINE)"}
            </p>
          </div>
        )}

        {(overlay?.boxes || []).map((box, idx) => {
          const b = asBoxEx(box);
          if (currentMode !== "ATTENDANCE") return null;
          if (b.state !== "LIVENESS_CHALLENGE" && b.state !== "WAIT_FRONTAL") return null;
          const [x1, y1, x2] = b.bbox;
          const { w, h } = frameSizeRef.current;
          const cxPct = (((x1 + x2) / 2) / w) * 100;
          const topPct = (Math.max(6, y1 - 76) / h) * 100;
          return (
            <div
              key={`${b.track_id ?? idx}`}
              className="pointer-events-none absolute z-10 -translate-x-1/2"
              style={{ left: `${cxPct}%`, top: `${topPct}%` }}
            >
              <LivenessArrowWidget
                compact
                dir={b.arrow_dir || b.target_action || "STRAIGHT"}
                instruction={b.instruction}
                remainingSec={b.remaining_sec}
                timeoutSec={b.timeout_sec}
              />
            </div>
          );
        })}

        <div className="pointer-events-none absolute bottom-2 left-2 rounded-xs bg-graphite/80 px-2 py-0.5 font-mono-num text-[10px] text-paper-50">
          FPS {overlay?.fps != null ? overlay.fps.toFixed(1) : "—"} ·{" "}
          {overlay?.latency_ms != null ? `${Math.round(overlay.latency_ms)}ms` : "—"}
        </div>
        <div className="pointer-events-none absolute bottom-2 right-2 rounded-xs bg-graphite/80 px-2 py-0.5 font-mono-num text-[10px] text-paper-50">
          {overlay?.boxes?.length ?? 0}/3 mặt
        </div>
      </div>
    </div>
  );
}

export default function KioskPage({
  devices,
  selectedCameraId,
  onSelectCamera,
  onNavigate,
  onRefreshShell,
  setDockSuppressed,
}: PageSharedProps) {
  const toast = useToast();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const hasFrameRef = useRef(false);
  const frameSizeRef = useRef({ w: 640, h: 480 });
  const poseSmoothRef = useRef(new Map<string, PoseSmoothState>());

  const selectedDevice = useMemo(
    () => devices.find((d) => d.device_id === selectedCameraId) || devices[0] || null,
    [devices, selectedCameraId]
  );
  const activeDeviceId = selectedDevice?.device_id || "";

  const [viewMode, setViewMode] = useState<"single" | "grid">("single");
  const [gridDeviceIds, setGridDeviceIds] = useState<string[]>([]);
  const [overlay, setOverlay] = useState<KioskOverlay | null>(null);
  const [submode, setSubmode] = useState<PreviewSubMode>("RECOG_TEST");
  const [wsStatus, setWsStatus] = useState<"connecting" | "open" | "closed">("closed");
  const [rttWebMs, setRttWebMs] = useState<number | null>(null);
  const [renderMs, setRenderMs] = useState<number | null>(null);
  const [primaryArrowDir, setPrimaryArrowDir] = useState<ArrowDir>("STRAIGHT");
  const [flashSlider, setFlashSlider] = useState<number>(0);
  const [flashPopoverOpen, setFlashPopoverOpen] = useState(false);
  const [sendingCmd, setSendingCmd] = useState(false);
  const [shutterFlash, setShutterFlash] = useState(false);
  const [snapshotUrl, setSnapshotUrl] = useState<string | null>(null);
  const [snapshotLoading, setSnapshotLoading] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fsHoverTop, setFsHoverTop] = useState(false);
  const [cursorHidden, setCursorHidden] = useState(false);
  const [timecode, setTimecode] = useState("00:00:00");

  useEffect(() => {
    if (selectedDevice) {
      setFlashSlider(selectedDevice.flash_level ?? 0);
    }
  }, [selectedDevice?.device_id, selectedDevice?.flash_level]);

  useEffect(() => {
    const id = window.setInterval(() => {
      setTimecode(
        new Intl.DateTimeFormat("vi-VN", {
          timeZone: "Asia/Ho_Chi_Minh",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hour12: false,
        }).format(new Date())
      );
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    setDockSuppressed(isFullscreen);
    return () => setDockSuppressed(false);
  }, [isFullscreen, setDockSuppressed]);

  useEffect(() => {
    const onFsChange = () => {
      if (!document.fullscreenElement) {
        setIsFullscreen(false);
        setCursorHidden(false);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (snapshotUrl) {
          setSnapshotUrl((prev) => {
            if (prev?.startsWith("blob:")) URL.revokeObjectURL(prev);
            return null;
          });
        } else if (isFullscreen) {
          document.exitFullscreen?.().catch(() => {});
          setIsFullscreen(false);
        }
      }
    };
    document.addEventListener("fullscreenchange", onFsChange);
    window.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("fullscreenchange", onFsChange);
      window.removeEventListener("keydown", onEsc);
    };
  }, [isFullscreen, snapshotUrl]);

  useEffect(() => {
    if (!isFullscreen) {
      setCursorHidden(false);
      return;
    }
    let timer = 0;
    const onMove = (e: MouseEvent) => {
      setCursorHidden(false);
      setFsHoverTop(e.clientY <= 28);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setCursorHidden(true), 2000);
    };
    window.addEventListener("mousemove", onMove);
    timer = window.setTimeout(() => setCursorHidden(true), 2000);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.clearTimeout(timer);
    };
  }, [isFullscreen]);

  // Vẽ khung hình + Box tương phản cao + Landmark 106 + Mũi tên 360° co giãn
  const drawFrame = useCallback((bitmap: ImageBitmap, ov: KioskOverlay) => {
    const canvas = canvasRef.current;
    if (!canvas) {
      bitmap.close();
      return;
    }
    const t0 = performance.now();
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      bitmap.close();
      return;
    }

    const w = bitmap.width || 640;
    const h = bitmap.height || 480;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    frameSizeRef.current = { w, h };

    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    hasFrameRef.current = true;

    const nowMs = performance.now();
    if (!poseSmoothRef.current) poseSmoothRef.current = new Map();
    const smoothMap = poseSmoothRef.current;
    smoothMap.forEach((st, k) => {
      if (nowMs - st.lastSeenMs > 2000) {
        smoothMap.delete(k);
      }
    });

    const boxes = ov.boxes || [];
    let firstDir: ArrowDir | null = null;

    for (let idx = 0; idx < boxes.length; idx++) {
      const b = asBoxEx(boxes[idx]);
      const [x1, y1, x2, y2] = b.bbox;
      const bw = Math.max(1, x2 - x1);
      const bh = Math.max(1, y2 - y1);
      const stUpper = (b.state || "").toUpperCase();
      const theme = getBoxTheme(b, ov.preview_submode);

      // 1. Landmark 106
      if (stUpper !== "DONE") {
        drawLandmarks(ctx, b.landmarks, b.kps5, theme.lmk);
      }

      // 2. Bounding box dày rõ nét khi trình chiếu
      drawHighContrastBox(ctx, x1, y1, x2, y2, theme);

      // 3. Mũi tên 360° co giãn tại chóp mũi
      let dirForTag: ArrowDir | null = null;
      if (stUpper !== "DONE" && typeof b.yaw === "number" && typeof b.pitch === "number") {
        const nosePt = b.kps5 && b.kps5.length >= 3 && b.kps5[2]?.length >= 2 ? b.kps5[2] : null;
        const rawNoseX = nosePt ? nosePt[0] : (x1 + x2) / 2;
        const rawNoseY = nosePt ? nosePt[1] : y1 + bh * 0.56;
        const key = `${ov.mode || ""}:${ov.preview_submode || ""}:${b.track_id ?? idx}`;
        const smoothed = stabilizePose(smoothMap, key, rawNoseX, rawNoseY, b.yaw, b.pitch, nowMs);
        dirForTag = smoothed.dir;
        if (firstDir === null) firstDir = smoothed.dir;
        drawNoseArrow(ctx, smoothed.noseX, smoothed.noseY, smoothed.yaw, smoothed.pitch, bw, w, h);
      }

      // 4. Nhãn trên box
      const spoofScore = getSpoofScore(b);
      const spoofKind = normalizeSpoofLabel(b.spoof_label);
      const realTh = b.spoof_real_threshold ?? 0.75;
      const fakeTh = b.spoof_fake_threshold ?? 0.45;

      let topLabel = `#${b.track_id ?? idx + 1}`;
      if (ov.preview_submode === "SPOOF_TEST" || spoofKind) {
        const tag = spoofKind || "CHECK";
        topLabel = spoofScore != null ? `${tag} · ${spoofScore.toFixed(2)}` : tag;
      } else if (ov.mode === "LIVE_PREVIEW" && ov.preview_submode === "RECOG_TEST") {
        topLabel = `#${b.track_id ?? idx + 1} · ${Math.round(bw)}×${Math.round(bh)}px`;
        if (dirForTag) topLabel += ` · ${DIR_LABEL_VI[dirForTag]}`;
      } else if (dirForTag) {
        topLabel = `ID #${b.track_id ?? idx + 1} · ${DIR_LABEL_VI[dirForTag]}`;
      }

      ctx.font = '700 13px "JetBrains Mono", monospace';
      const topH = 22;
      const topW = ctx.measureText(topLabel).width + 18;
      const tx = Math.max(4, Math.min(w - topW - 4, x1));
      const ty = Math.max(4, y1 - topH - 4);
      ctx.fillStyle = "rgba(13, 12, 10, 0.90)";
      ctx.fillRect(tx, ty, topW, topH);
      ctx.fillStyle = theme.box;
      ctx.fillRect(tx, ty, 4, topH);
      ctx.fillStyle = "#FFFFFF";
      ctx.fillText(topLabel, tx + 10, ty + 15.5);

      // 5. Nhãn dưới box
      let bottomText = b.message || "";
      if (!bottomText) {
        if (ov.preview_submode === "SPOOF_TEST" || spoofKind) {
          if (spoofScore != null) {
            if (spoofKind === "REAL") {
              bottomText = `NGƯỜI THẬT · ${spoofScore.toFixed(2)} (≥ ${realTh.toFixed(2)})`;
            } else if (spoofKind === "SPOOF") {
              bottomText = `GIẢ MẠO (SPOOF) · ${spoofScore.toFixed(2)} (< ${fakeTh.toFixed(2)})`;
            } else {
              bottomText = `CẦN XEM XÉT · ${spoofScore.toFixed(2)} (${fakeTh.toFixed(2)}–${realTh.toFixed(2)})`;
            }
          } else {
            bottomText = "Chưa có điểm Anti-Spoof";
          }
        } else if (b.employee_name) {
          bottomText = `${b.employee_name}${b.match_score != null ? ` (${b.match_score.toFixed(2)})` : ""}`;
        } else if (stUpper === "RECOG_TEST") {
          bottomText =
            b.match_score != null
              ? `Người lạ (${b.match_score.toFixed(2)})`
              : "Người lạ (UNKNOWN)";
        } else if (stUpper === "DONE") {
          bottomText = "Người lạ (UNKNOWN)";
        }
      }

      if (bottomText) {
        ctx.font = '700 15px "Plus Jakarta Sans", sans-serif';
        const botH = 28;
        const botW = ctx.measureText(bottomText).width + 20;
        const bx = Math.max(4, Math.min(w - botW - 4, x1));
        const by = Math.min(h - botH - 4, y2 + 6);
        ctx.fillStyle = "rgba(13, 12, 10, 0.92)";
        ctx.fillRect(bx, by, botW, botH);
        ctx.fillStyle = theme.box;
        ctx.fillRect(bx, by, 5, botH);
        ctx.fillStyle = "#FFFFFF";
        ctx.fillText(bottomText, bx + 12, by + 19.5);
      }
    }

    if (firstDir !== null) {
      setPrimaryArrowDir((prev) => (prev === firstDir ? prev : firstDir));
    }
    setRenderMs(Number((performance.now() - t0).toFixed(1)));
  }, []);

  // Kết nối /ws/kiosk/{device_id} (chỉ mở khi đang xem chế độ 1 camera)
  useEffect(() => {
    if (!activeDeviceId || viewMode !== "single") return;
    let disposed = false;
    let retryTimer = 0;
    let pingTimer = 0;
    hasFrameRef.current = false;
    poseSmoothRef.current?.clear();
    setOverlay(null);
    setPrimaryArrowDir("STRAIGHT");

    const connect = () => {
      if (disposed) return;
      setWsStatus("connecting");
      const ws = new WebSocket(buildWsUrl(`/ws/kiosk/${encodeURIComponent(activeDeviceId)}`));
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;

      ws.onopen = () => {
        setWsStatus("open");
        pingTimer = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "ping", client_ts: performance.now() }));
          }
        }, 2000);
      };

      ws.onmessage = async (ev) => {
        if (typeof ev.data === "string") {
          try {
            const msg = JSON.parse(ev.data) as { type?: string; client_ts?: number };
            if (msg.type === "pong" && typeof msg.client_ts === "number") {
              setRttWebMs(Math.max(0, Math.round(performance.now() - msg.client_ts)));
            }
          } catch {
            // bỏ qua
          }
          return;
        }
        if (ev.data instanceof ArrayBuffer) {
          const parsed = parseKioskBinaryPacket(ev.data);
          if (!parsed) return;
          setOverlay(parsed.overlay);
          if (parsed.overlay.preview_submode) {
            setSubmode(parsed.overlay.preview_submode);
          }
          try {
            const bmp = await createImageBitmap(parsed.jpegBlob);
            if (!disposed) {
              drawFrame(bmp, parsed.overlay);
            } else {
              bmp.close();
            }
          } catch {
            // bỏ qua frame lỗi
          }
        }
      };

      ws.onclose = () => {
        window.clearInterval(pingTimer);
        if (disposed) return;
        setWsStatus("closed");
        retryTimer = window.setTimeout(connect, 2500);
      };
      ws.onerror = () => ws.close();
    };

    connect();
    return () => {
      disposed = true;
      window.clearInterval(pingTimer);
      window.clearTimeout(retryTimer);
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [activeDeviceId, drawFrame, viewMode]);

  const sendMode = async (mode: DeviceMode) => {
    if (!activeDeviceId) return;
    setSendingCmd(true);
    try {
      await api.sendDeviceCommand(activeDeviceId, {
        action: "SET_MODE",
        mode,
        preview_submode: mode === "LIVE_PREVIEW" ? submode : undefined,
      });
      toast.push("info", `Đã gửi lệnh chuyển sang ${mode}`, `Camera ${activeDeviceId}`);
      poseSmoothRef.current?.clear();
      if (mode === "IDLE") {
        hasFrameRef.current = false;
        setOverlay(null);
      }
      await onRefreshShell();
    } catch (err) {
      toast.push("error", "Đổi chế độ thất bại", err instanceof ApiError ? err.message : undefined);
    } finally {
      setSendingCmd(false);
    }
  };

  const changeSubmode = async (next: PreviewSubMode) => {
    setSubmode(next);
    poseSmoothRef.current?.clear();
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "set_preview_submode", submode: next }));
    }
    if (activeDeviceId && currentMode === "LIVE_PREVIEW") {
      try {
        await api.sendDeviceCommand(activeDeviceId, {
          action: "SET_MODE",
          mode: "LIVE_PREVIEW",
          preview_submode: next,
        });
      } catch {
        // WS đã đổi ngay lập tức
      }
    }
  };

  const applyFlash = async (level: number) => {
    if (!activeDeviceId) return;
    const clamped = Math.max(0, Math.min(255, Math.round(level)));
    setFlashSlider(clamped);
    try {
      await api.sendDeviceCommand(activeDeviceId, {
        action: "SET_FLASH",
        flash_level: clamped,
      });
      await onRefreshShell();
    } catch (err) {
      toast.push("error", "Chỉnh đèn Flash thất bại", err instanceof ApiError ? err.message : undefined);
    }
  };

  const handleSnapshot = async () => {
    if (!activeDeviceId) return;
    opticalSound.shutter();
    setShutterFlash(true);
    window.setTimeout(() => setShutterFlash(false), 140);

    const modeNow = overlay?.mode || selectedDevice?.mode || "IDLE";
    if ((modeNow === "LIVE_PREVIEW" || modeNow === "ATTENDANCE") && hasFrameRef.current && canvasRef.current) {
      const dataUrl = canvasRef.current.toDataURL("image/jpeg", 0.92);
      setSnapshotUrl(dataUrl);
      return;
    }

    setSnapshotLoading(true);
    try {
      await api.sendDeviceCommand(activeDeviceId, { action: "SNAPSHOT" });
      let blob: Blob | null = null;
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 700));
        try {
          blob = await api.getDeviceSnapshotBlob(activeDeviceId);
          break;
        } catch {
          // đợi ESP32 POST lên RAM
        }
      }
      if (!blob) {
        toast.push("warn", "Chưa nhận được ảnh chụp thử từ ESP32", "Kiểm tra camera có đang ONLINE không.");
      } else {
        const objUrl = URL.createObjectURL(blob);
        setSnapshotUrl(objUrl);
      }
    } catch (err) {
      toast.push("error", "Gửi lệnh Snapshot thất bại", err instanceof ApiError ? err.message : undefined);
    } finally {
      setSnapshotLoading(false);
    }
  };

  const toggleFullscreen = async () => {
    if (!isFullscreen) {
      try {
        await containerRef.current?.requestFullscreen?.();
      } catch {
        // fallback chế độ fixed overlay
      }
      setIsFullscreen(true);
    } else {
      document.exitFullscreen?.().catch(() => {});
      setIsFullscreen(false);
    }
  };

  if (devices.length === 0) {
    return (
      <div className="optical-card p-10">
        <OpticalEmptyState
          variant="viewfinder"
          title="Chưa có camera ESP32-CAM"
          description="Hãy khai báo ít nhất 1 thiết bị ESP32-CAM để mở ống ngắm trực tiếp và chấm công."
          actionLabel="Thêm camera đầu tiên"
          onAction={() => onNavigate("devices")}
        />
      </div>
    );
  }

  const currentMode: DeviceMode = overlay?.mode || selectedDevice?.mode || "IDLE";
  const isStreaming = currentMode === "ATTENDANCE" || currentMode === "LIVE_PREVIEW" || currentMode === "ENROLL";
  const primaryBox = overlay?.boxes?.[0] ? asBoxEx(overlay.boxes[0]) : null;
  const primarySpoofScore = primaryBox ? getSpoofScore(primaryBox) : null;
  const primarySpoofKind = primaryBox ? normalizeSpoofLabel(primaryBox.spoof_label) : null;
  const primaryRealTh = primaryBox?.spoof_real_threshold ?? 0.75;
  const primaryFakeTh = primaryBox?.spoof_fake_threshold ?? 0.45;
  const faceCount = overlay?.boxes?.length ?? 0;

  const openGridMode = () => {
    if (gridDeviceIds.length === 0) {
      const onlineIds = devices.filter((d) => d.is_online).map((d) => d.device_id);
      setGridDeviceIds(
        onlineIds.length > 0 ? onlineIds.slice(0, 4) : devices.slice(0, 4).map((d) => d.device_id)
      );
    }
    setViewMode("grid");
  };

  const toggleGridDevice = (id: string) => {
    setGridDeviceIds((prev) =>
      prev.includes(id) ? (prev.length > 1 ? prev.filter((x) => x !== id) : prev) : [...prev, id]
    );
  };

  if (viewMode === "grid") {
    const visibleDevices = devices.filter((d) => gridDeviceIds.includes(d.device_id));
    const listToShow = visibleDevices.length > 0 ? visibleDevices : devices.slice(0, 4);
    return (
      <div className="space-y-4 animate-reticle-in">
        <div className="optical-card flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="type-caption text-graphite-2">CHỌN CAMERA HIỂN THỊ:</span>
            {devices.map((d) => {
              const checked = gridDeviceIds.includes(d.device_id);
              return (
                <button
                  key={d.device_id}
                  type="button"
                  onClick={() => toggleGridDevice(d.device_id)}
                  className={`flex items-center gap-1.5 rounded-pill border px-3 py-1 font-mono-num text-[11px] font-semibold transition-colors ${
                    checked
                      ? "border-accent bg-accent-soft text-accent"
                      : "border-paper-400 bg-paper-50 text-graphite-2 hover:text-graphite"
                  }`}
                >
                  <span
                    className={`h-2 w-2 rounded-full ${
                      d.is_online ? "bg-success" : "border border-graphite-3 bg-transparent"
                    }`}
                  />
                  {d.device_id}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => setViewMode("single")}
            className="btn-secondary flex items-center gap-1.5 px-3 py-1.5 text-[12px]"
          >
            <Square className="h-3.5 w-3.5" />
            Xem 1 Camera
          </button>
        </div>

        <div
          className={`grid gap-4 ${
            listToShow.length === 1
              ? "mx-auto max-w-[920px] grid-cols-1"
              : "grid-cols-1 lg:grid-cols-2"
          }`}
        >
          {listToShow.map((dev) => (
            <KioskGridTile
              key={dev.device_id}
              device={dev}
              onRefreshShell={onRefreshShell}
              onExpand={() => {
                onSelectCamera(dev.device_id);
                setViewMode("single");
              }}
            />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className={`${
        isFullscreen
          ? `fixed inset-0 z-50 flex flex-col items-center justify-center bg-[#0D0C0A] p-3 ${cursorHidden ? "cursor-none" : ""}`
          : "flex flex-col items-center space-y-2.5 animate-reticle-in"
      }`}
    >
      {/* Thanh điều khiển trượt xuống khi ở Fullscreen */}
      {isFullscreen && (
        <div
          className={`fixed left-1/2 top-3 z-50 flex -translate-x-1/2 items-center gap-3 rounded-pill border border-paper-400/25 bg-graphite/90 px-4 py-2 text-paper-50 shadow-elev-3 backdrop-blur-md transition-all duration-std ease-std ${
            fsHoverTop ? "translate-y-0 opacity-100" : "-translate-y-20 opacity-0 pointer-events-none"
          }`}
        >
          <span className="font-mono-num text-[12px] font-semibold">{activeDeviceId}</span>
          <span className="h-3 w-px bg-paper-50/20" />
          {(["IDLE", "LIVE_PREVIEW", "ATTENDANCE"] as DeviceMode[]).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => sendMode(m)}
              className={`rounded-pill px-2.5 py-1 text-[11px] font-semibold ${
                currentMode === m ? "bg-accent text-paper-50" : "text-paper-300 hover:bg-paper-50/10"
              }`}
            >
              {m}
            </button>
          ))}
          <button
            type="button"
            onClick={toggleFullscreen}
            className="ml-2 flex items-center gap-1 rounded-pill bg-paper-50/15 px-2.5 py-1 text-[11px] hover:bg-paper-50/25"
          >
            <Minimize2 className="h-3.5 w-3.5" /> Thoát (ESC)
          </button>
        </div>
      )}

      {/* Khung ống ngắm quang học 4:3 */}
      <div
        className={`relative overflow-hidden rounded-md bg-[#0D0C0A] p-2 shadow-elev-2 ${
          isFullscreen
            ? "aspect-[4/3] h-[94vh] max-w-[96vw]"
            : currentMode === "LIVE_PREVIEW"
              ? "aspect-[4/3] h-[calc(100vh-286px)] min-h-[320px] max-w-[1280px]"
              : "aspect-[4/3] h-[calc(100vh-204px)] min-h-[380px] max-w-[1280px]"
        }`}
      >
        <div className="relative h-full w-full overflow-hidden rounded-[2px] bg-[#141311]">
          <canvas
            ref={canvasRef}
            width={640}
            height={480}
            aria-label={`Luồng video trực tiếp từ camera ${activeDeviceId}`}
            className="h-full w-full object-contain"
          />

          {/* Màn chờ khi IDLE hoặc chưa có frame */}
          {(!isStreaming || !overlay) && (
            <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#141311]/90 text-center">
              <ApertureIris size={42} spinning={isStreaming && wsStatus === "open"} className="text-paper-300" />
              <p className="mt-3 font-mono-num text-[13px] font-semibold tracking-wider text-paper-50">
                {currentMode === "IDLE"
                  ? "CAMERA ĐANG Ở CHẾ ĐỘ CHỜ (IDLE)"
                  : selectedDevice?.is_online
                    ? "ĐANG KẾT NỐI LUỒNG HÌNH ẢNH VGA..."
                    : "THIẾT BỊ ĐANG NGOẠI TUYẾN (OFFLINE)"}
              </p>
              <p className="mt-1 max-w-sm text-[12px] text-paper-400">
                {currentMode === "IDLE"
                  ? "Chọn LIVE_PREVIEW để căn chỉnh góc máy & test AI, hoặc ATTENDANCE để bắt đầu chấm công."
                  : "Đang chờ khung hình đầu tiên qua WebSocket /ws/kiosk."}
              </p>
            </div>
          )}

          {shutterFlash && <div className="pointer-events-none absolute inset-0 bg-white animate-shutter" />}

          <ReticleOverlay arm={24} showCrosshair />

          {/* Công tắc Sub-mode (LIVE_PREVIEW) */}
          {currentMode === "LIVE_PREVIEW" && (
            <div className="absolute left-1/2 top-3 z-20 flex -translate-x-1/2 items-center rounded-pill border border-paper-400/80 bg-paper-50/92 p-0.5 shadow-elev-2 backdrop-blur-md">
              <button
                type="button"
                onClick={() => changeSubmode("RECOG_TEST")}
                className={`flex items-center gap-1.5 rounded-pill px-3 py-1 text-[11px] font-semibold transition-all duration-std ease-std ${
                  submode === "RECOG_TEST"
                    ? "bg-accent text-paper-50"
                    : "text-graphite-2 hover:text-graphite"
                }`}
              >
                <ScanFace className="h-3.5 w-3.5" />
                Test Nhận diện
              </button>
              <button
                type="button"
                onClick={() => changeSubmode("SPOOF_TEST")}
                className={`flex items-center gap-1.5 rounded-pill px-3 py-1 text-[11px] font-semibold transition-all duration-std ease-std ${
                  submode === "SPOOF_TEST"
                    ? "bg-accent text-paper-50"
                    : "text-graphite-2 hover:text-graphite"
                }`}
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                Test Anti-Spoof
              </button>
            </div>
          )}

          {/* Overlay hướng dẫn thử thách (chỉ khi ATTENDANCE) & kim đo Cosine */}
          {(overlay?.boxes || []).map((box, idx) => {
            const b = asBoxEx(box);
            const [x1, y1, x2] = b.bbox;
            const { w, h } = frameSizeRef.current || { w: 640, h: 480 };
            const cxPct = (((x1 + x2) / 2) / w) * 100;
            const topPct = (Math.max(8, y1 - 102) / h) * 100;
            const rightPct = (Math.min(w - 16, x2 + 8) / w) * 100;
            const boxTopPct = (Math.max(8, y1) / h) * 100;

            return (
              <React.Fragment key={`${b.track_id ?? idx}`}>
                {currentMode === "ATTENDANCE" &&
                  (b.state === "LIVENESS_CHALLENGE" || b.state === "WAIT_FRONTAL") && (
                    <div
                      className="pointer-events-none absolute z-10 -translate-x-1/2"
                      style={{ left: `${cxPct}%`, top: `${topPct}%` }}
                    >
                      <LivenessArrowWidget
                        dir={b.arrow_dir || b.target_action || "STRAIGHT"}
                        instruction={b.instruction}
                        remainingSec={b.remaining_sec}
                        timeoutSec={b.timeout_sec}
                      />
                    </div>
                  )}
                {b.match_score != null && (b.state === "DONE" || currentMode === "LIVE_PREVIEW") && (
                  <div
                    className="pointer-events-none absolute z-10 rounded-sm border border-paper-400/90 bg-paper-50/92 px-1.5 py-0.5 shadow-elev-1 backdrop-blur-sm"
                    style={{ left: `${Math.min(82, rightPct)}%`, top: `${boxTopPct}%` }}
                  >
                    <NeedleGauge value={b.match_score} size={56} label="" />
                  </div>
                )}
              </React.Fragment>
            );
          })}

          {/* HUD 4 GÓC */}
          <div className="pointer-events-none absolute left-4 top-3 z-10 flex items-center gap-2 rounded-xs bg-graphite/80 px-2.5 py-1 text-paper-50 backdrop-blur-sm">
            <span
              className={`h-2 w-2 rounded-full ${
                currentMode === "ATTENDANCE"
                  ? "bg-accent animate-lens-flare"
                  : currentMode === "LIVE_PREVIEW"
                    ? "bg-info"
                    : "border border-paper-300 bg-transparent"
              }`}
            />
            <span className="font-mono-num text-[11px] font-bold tracking-wider uppercase">
              {currentMode === "ATTENDANCE"
                ? "REC"
                : currentMode === "LIVE_PREVIEW"
                  ? "PREVIEW"
                  : currentMode}
            </span>
            <span className="font-mono-num text-[12px] text-paper-300">{timecode}</span>
          </div>

          <div className="pointer-events-none absolute right-4 top-3 z-10 rounded-xs bg-graphite/80 px-2.5 py-1 font-mono-num text-[12px] text-paper-50 backdrop-blur-sm">
            FPS {overlay?.fps != null ? overlay.fps.toFixed(1) : "—"} ·{" "}
            {overlay?.latency_ms != null ? `${Math.round(overlay.latency_ms)}ms` : "—"} · {faceCount}/3 mặt
          </div>

          <div className="pointer-events-none absolute bottom-3 left-4 z-10 rounded-xs bg-graphite/80 px-2.5 py-1 font-mono-num text-[12px] text-paper-50 backdrop-blur-sm">
            {activeDeviceId} · {selectedDevice?.wifi_rssi != null ? `${selectedDevice.wifi_rssi} dBm` : "RSSI —"}
          </div>

          <div className="pointer-events-none absolute bottom-3 right-4 z-10 rounded-xs bg-graphite/80 px-2.5 py-1 font-mono-num text-[12px] text-paper-50 backdrop-blur-sm">
            RTT {rttWebMs != null ? `${rttWebMs}ms` : "—"} · Render {renderMs != null ? `${renderMs}ms` : "—"}
          </div>

          {/* Fullscreen: giữ dải đo nhỏ sát đáy */}
          {isFullscreen && currentMode === "LIVE_PREVIEW" && primaryBox && (
            <div className="pointer-events-none absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-4 rounded-md border border-paper-400/90 bg-paper-50/92 px-3.5 py-1.5 shadow-elev-2 backdrop-blur-md">
              {submode === "RECOG_TEST" ? (
                <>
                  <span className="font-mono-num text-[12px] font-bold text-graphite">
                    YAW {(primaryBox.yaw ?? 0).toFixed(1)}° · PITCH {(primaryBox.pitch ?? 0).toFixed(1)}°
                  </span>
                  <span className="rounded-xs bg-graphite px-2 py-0.5 font-mono-num text-[11px] font-bold text-[#FFD600]">
                    {DIR_LABEL_VI[primaryArrowDir]}
                  </span>
                </>
              ) : (
                <>
                  <SpectrometerBar score={primarySpoofScore ?? undefined} width={180} />
                  <span className="font-mono-num text-[13px] font-bold text-graphite">
                    {primarySpoofScore != null ? primarySpoofScore.toFixed(3) : "—"}
                  </span>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Dải khí cụ đo RIÊNG dưới ống ngắm khi LIVE_PREVIEW */}
      {!isFullscreen && currentMode === "LIVE_PREVIEW" && (
        <div className="optical-card flex min-h-[70px] w-full max-w-[1040px] flex-wrap items-center justify-between gap-4 px-5 py-2">
          {!primaryBox ? (
            <div className="flex w-full items-center justify-between text-[13px] text-graphite-2">
              <span>Đưa khuôn mặt vào khung hình (hỗ trợ tối đa 3 người cùng lúc, mặt ≥ 70×70px).</span>
              <span className="font-mono-num text-[11px] text-graphite-3">
                {submode === "SPOOF_TEST"
                  ? `Ngưỡng: Fake < ${primaryFakeTh.toFixed(2)} · Real ≥ ${primaryRealTh.toFixed(2)}`
                  : "Mũi tên 360° co giãn mượt · Deadzone ổn định"}
              </span>
            </div>
          ) : submode === "RECOG_TEST" ? (
            <>
              <div className="flex items-center gap-5">
                <ProtractorArc angle={primaryBox.yaw ?? 0} label="YAW" size={84} />
                <ProtractorArc angle={primaryBox.pitch ?? 0} label="PITCH" size={84} />
              </div>
              <div className="flex items-center gap-3">
                <div className="rounded-sm border border-paper-400 bg-paper-200 px-3 py-1.5 text-center">
                  <div className="font-mono-num text-[10px] font-semibold uppercase tracking-wider text-graphite-3">
                    Hướng mũi
                  </div>
                  <div className="font-mono-num text-[15px] font-bold text-graphite">
                    {DIR_LABEL_VI[primaryArrowDir]}
                  </div>
                </div>
                <div className="text-right font-mono-num text-[11px] text-graphite-2">
                  <div>Match: {primaryBox.match_score != null ? primaryBox.match_score.toFixed(3) : "—"}</div>
                  <div className="text-graphite-3">Landmark: {primaryBox.landmarks?.length ?? 0} pts</div>
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="flex items-center gap-4">
                <SpectrometerBar score={primarySpoofScore ?? undefined} width={240} />
                <div className="flex flex-col">
                  <span className="font-mono-num text-[10px] font-semibold uppercase tracking-wider text-graphite-3">
                    Độ tin cậy Anti-Spoof (Real)
                  </span>
                  <div className="flex items-baseline gap-2">
                    <span className="font-mono-num text-[20px] font-bold text-graphite">
                      {primarySpoofScore != null ? primarySpoofScore.toFixed(3) : "--"}
                    </span>
                    <span className="font-mono-num text-[12px] text-graphite-2">
                      {primarySpoofScore != null ? `(${Math.round(primarySpoofScore * 100)}%)` : ""}
                    </span>
                    {primarySpoofKind && (
                      <span
                        className={`rounded-xs px-2 py-0.5 font-mono-num text-[11px] font-bold text-white ${
                          primarySpoofKind === "REAL"
                            ? "bg-[#16794C]"
                            : primarySpoofKind === "SPOOF"
                              ? "bg-[#C2272D]"
                              : "bg-[#B86B00]"
                        }`}
                      >
                        {primarySpoofKind}
                      </span>
                    )}
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-3 font-mono-num text-[12px] text-graphite-2">
                <div className="rounded-sm border border-paper-400 bg-paper-200 px-3 py-1.5 text-center">
                  <div className="text-[10px] uppercase tracking-wider text-graphite-3">Ngưỡng chỉnh</div>
                  <div className="font-semibold text-graphite">
                    Fake &lt; {primaryFakeTh.toFixed(2)} · Real ≥ {primaryRealTh.toFixed(2)}
                  </div>
                </div>
                <div className="rounded-sm border border-paper-400 bg-paper-200 px-3 py-1.5 text-center">
                  <div className="text-[10px] uppercase tracking-wider text-graphite-3">Hướng mũi</div>
                  <div className="font-bold text-graphite">{DIR_LABEL_VI[primaryArrowDir]}</div>
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {/* Thanh điều khiển 64px bên dưới ống ngắm */}
      {!isFullscreen && (
        <div className="optical-card flex h-16 w-full max-w-[1040px] items-center justify-between gap-4 px-4">
          <div className="flex items-center gap-2.5">
            <span
              className={`h-2.5 w-2.5 rounded-full ${
                selectedDevice?.is_online ? "bg-success" : "border border-graphite-3 bg-transparent"
              }`}
            />
            <select
              aria-label="Chọn camera ESP32-CAM"
              value={activeDeviceId}
              onChange={(e) => onSelectCamera(e.target.value)}
              className="optical-input font-mono-num py-1.5 text-[13px]"
            >
              {devices.map((d) => (
                <option key={d.device_id} value={d.device_id}>
                  {d.device_id} — {d.name} ({d.is_online ? "ONLINE" : "OFFLINE"})
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center rounded-pill border border-paper-400 bg-paper-200 p-1">
            {(
              [
                { mode: "IDLE", label: "IDLE" },
                { mode: "LIVE_PREVIEW", label: "LIVE PREVIEW" },
                { mode: "ATTENDANCE", label: "ATTENDANCE" },
              ] as Array<{ mode: DeviceMode; label: string }>
            ).map((item) => {
              const active = currentMode === item.mode;
              return (
                <button
                  key={item.mode}
                  type="button"
                  disabled={sendingCmd}
                  onClick={() => sendMode(item.mode)}
                  className={`rounded-pill px-3.5 py-1.5 font-mono-num text-[11px] font-semibold transition-all duration-std ease-std ${
                    active
                      ? item.mode === "ATTENDANCE"
                        ? "bg-accent text-paper-50 shadow-elev-1"
                        : item.mode === "LIVE_PREVIEW"
                          ? "bg-info text-paper-50 shadow-elev-1"
                          : "bg-graphite text-paper-50 shadow-elev-1"
                      : "text-graphite-2 hover:text-graphite"
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </div>

          <div className="relative flex items-center gap-2">
            <div className="relative">
              <button
                type="button"
                onClick={() => setFlashPopoverOpen((o) => !o)}
                title={`Đèn Flash LED (${flashSlider}/255)`}
                className={`flex h-10 items-center gap-1.5 rounded-pill border px-3 transition-colors ${
                  flashSlider > 0
                    ? "border-accent bg-accent-soft text-accent"
                    : "border-paper-400 bg-paper-50 text-graphite hover:border-paper-500"
                }`}
              >
                <Flashlight className="h-4 w-4" />
                <span className="font-mono-num text-[12px] font-semibold">{flashSlider}</span>
              </button>

              {flashPopoverOpen && (
                <div className="animate-reticle-in absolute bottom-12 right-0 z-30 w-[260px] rounded-md border border-paper-400 bg-paper-50 p-3.5 shadow-elev-2">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="type-caption text-graphite-2">ĐÈN FLASH ESP32</span>
                    <span className="font-mono-num text-[12px] font-bold text-graphite">
                      {flashSlider}/255
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={255}
                    step={1}
                    value={flashSlider}
                    onChange={(e) => setFlashSlider(Number(e.target.value))}
                    onMouseUp={(e) => applyFlash(Number((e.target as HTMLInputElement).value))}
                    onTouchEnd={(e) => applyFlash(Number((e.target as HTMLInputElement).value))}
                    className="optical-slider w-full"
                  />
                  <div className="mt-1 flex justify-between font-mono-num text-[10px] text-graphite-3">
                    {[0, 64, 128, 192, 255].map((v) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => applyFlash(v)}
                        className="hover:text-accent"
                      >
                        {v}
                      </button>
                    ))}
                  </div>
                  <div className="mt-2.5 flex justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => applyFlash(0)}
                      className="btn-secondary flex-1 py-1 text-[11px]"
                    >
                      Tắt (0)
                    </button>
                    <button
                      type="button"
                      onClick={() => applyFlash(flashSlider > 0 ? flashSlider : 64)}
                      className="btn-primary flex-1 py-1 text-[11px]"
                    >
                      Áp dụng
                    </button>
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              disabled={snapshotLoading}
              onClick={handleSnapshot}
              title="Chụp thử chỉnh góc (không lưu DB/S3)"
              className="btn-secondary flex h-10 w-10 items-center justify-center rounded-pill p-0"
            >
              {snapshotLoading ? (
                <ApertureIris size={18} spinning />
              ) : (
                <Camera className="h-4 w-4" />
              )}
            </button>

            <button
              type="button"
              onClick={openGridMode}
              title="Xem lưới nhiều camera cùng lúc"
              className="btn-secondary flex h-10 items-center gap-1.5 rounded-pill px-3 text-[12px] font-semibold"
            >
              <LayoutGrid className="h-4 w-4" />
              <span className="hidden sm:inline">Lưới ({devices.length})</span>
            </button>

            <button
              type="button"
              onClick={toggleFullscreen}
              title="Chế độ Toàn màn hình Kiosk"
              className="btn-secondary flex h-10 w-10 items-center justify-center rounded-pill p-0"
            >
              <Maximize2 className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {/* Modal xem nhanh & tải ảnh Snapshot */}
      {snapshotUrl && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-graphite/45 p-4 backdrop-blur-[2px]"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) {
              if (snapshotUrl.startsWith("blob:")) URL.revokeObjectURL(snapshotUrl);
              setSnapshotUrl(null);
            }
          }}
        >
          <div className="animate-reticle-in w-full max-w-[680px] overflow-hidden rounded-lg bg-paper-50 shadow-elev-3">
            <div className="flex items-center justify-between border-b border-paper-400 px-5 py-3.5">
              <div>
                <p className="type-caption text-graphite-3">ẢNH CHỤP THỬ (RAM ONLY · KHÔNG LƯU DB)</p>
                <h3 className="type-h3 text-graphite">Snapshot — {activeDeviceId}</h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (snapshotUrl.startsWith("blob:")) URL.revokeObjectURL(snapshotUrl);
                  setSnapshotUrl(null);
                }}
                className="rounded-sm p-1.5 text-graphite-2 hover:bg-paper-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="bg-[#0D0C0A] p-3">
              <img
                src={snapshotUrl}
                alt={`Snapshot ${activeDeviceId}`}
                className="mx-auto max-h-[65vh] w-auto rounded-xs"
              />
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-paper-400 px-5 py-3">
              <button
                type="button"
                onClick={() => {
                  if (snapshotUrl.startsWith("blob:")) URL.revokeObjectURL(snapshotUrl);
                  setSnapshotUrl(null);
                }}
                className="btn-secondary px-4 py-2 text-[13px]"
              >
                Đóng
              </button>
              <a
                href={snapshotUrl}
                download={`snapshot_${activeDeviceId}_${Date.now()}.jpg`}
                className="btn-primary px-4 py-2 text-[13px]"
              >
                <Download className="h-4 w-4" />
                Tải ảnh về máy
              </a>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}