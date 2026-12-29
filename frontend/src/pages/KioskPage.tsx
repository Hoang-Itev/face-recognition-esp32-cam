import { useKioskSession, ModeUpdate } from "../kioskSession";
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
  ApertureIris, AuthImage,
  NeedleGauge,
  OpticalEmptyState,
  ProtractorArc,
  ReticleOverlay,
  SpectrometerBar,
  opticalSound,
  useToast,
} from "../optical";
import type { PageSharedProps } from "../App";
import { drawMirrorFrame, mirrorInstruction, reflectCamera, reverseCamera } from "../cameraMirror";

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
  ranking?: {employee_id: string; name: string; score: number}[];
  match_threshold?: number;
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
  log_id?: string;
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
    if (out === "WAITING" || out === "UNLINKED" || out.includes("UNKNOWN") || !b.employee_name) {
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

  // The canvas already reflects the arrow together with the nose.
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

const MODE_LABEL: Record<DeviceMode, string> = {
  IDLE: "Tạm dừng", LIVE_PREVIEW: "Xem thử", ATTENDANCE: "Chấm công", ENROLL: "Đăng ký",
};

function resultText(ov: KioskOverlay, b: KioskBoxEx, reflect: boolean) {
  if (ov.mode === "LIVE_PREVIEW") {
    if (ov.preview_submode === "SPOOF_TEST") {
      const kind = normalizeSpoofLabel(b.spoof_label);
      return kind === "REAL" ? "Người thật" : kind === "SPOOF" ? "Giả mạo" : "Chưa xác định";
    }
    return b.employee_name || "Chưa nhận ra khuôn mặt";
  }
  if(b.attendance_status==="WAITING")return "Kiểm tra Telegram";
  if(b.attendance_status==="UNLINKED")return "Chưa xác minh được";
  if (b.outcome === "ACTIVE_LIVENESS_FAILED") return "Hết thời gian. Thử lại sau 3 giây";
  if (b.outcome === "UNKNOWN_FACE") return "Chưa nhận ra. Vui lòng thử lại";
  return b.message || (reflect ? mirrorInstruction(b.instruction || "") : b.instruction) || b.employee_name || "";
}

// Keep labels on the image coordinates in both layouts, including letterboxed video.
function drawLabels(ctx: CanvasRenderingContext2D, ov: KioskOverlay, w: number, h: number, reflect: boolean) {
  ctx.resetTransform(); // Keep text readable and align each label with its reflected face.
  const used: number[][] = [];
  ctx.font = '700 16px "Plus Jakarta Sans", sans-serif';
  for (const box of ov.boxes) {
    const b = asBoxEx(box);
    const prefix = (ov.mode === "LIVE_PREVIEW" || ["WAITING","UNLINKED"].includes(b.attendance_status ?? "")) && b.track_id != null ? faceTag(b.track_id) + " · " : "";
    const text = prefix + resultText(ov, b, reflect);
    if (!text) continue;
    const [left, top, right, bottom] = b.bbox;
    const width = Math.min(w - 8, ctx.measureText(text).width + 22);
    const x = Math.max(4, Math.min(w - width - 4, (reflect ? w - (left + right)/2 : (left + right)/2) - width/2));
    const y = [bottom + 5, top - 35, h - 38, h - 72, h - 106, 48].find(y =>
      y >= 4 && y + 30 < h && !used.some(([x0, y0, x1]) => x < x1 && x + width > x0 && Math.abs(y0-y) < 32)
    ) ?? Math.max(4, Math.min(bottom, h - 34));
    used.push([x,y,x+width]);
    ctx.fillStyle = "rgba(13,12,10,.92)";
    ctx.fillRect(x, y, width, 30);
    ctx.fillStyle = getBoxTheme(b, ov.mode === "LIVE_PREVIEW" ? ov.preview_submode : undefined).box;
    ctx.fillRect(x, y, 4, 30);
    ctx.fillStyle = "white";
    ctx.fillText(text, x + 11, y + 21, width - 18);
  }
}

function useFreshStream(id: string, active: boolean, clear: () => void) {
  const last = useRef(0);
  const [lost, setLost] = useState(false);
  const clearRef = useRef(clear);
  clearRef.current = clear;
  const markFrame = useCallback(() => { last.current = Date.now(); setLost(false); }, []);
  useEffect(() => {
    const since = Date.now();
    last.current = 0;
    setLost(false);
    if (!active) return;
    const timer = window.setInterval(() => {
      if (Date.now() - (last.current || since) > (last.current ? 4000 : 10000)) {
        clearRef.current();
        setLost(true);
      }
    }, 500);
    return () => window.clearInterval(timer);
  }, [id, active]);
  return {lost, markFrame};
}

function faceTag(id?: number) {
  return "#" + String(id ?? 1).padStart(2, "0");
}

function ScanNotice({id, tag, onFinish}: {id:string; tag:string; onFinish:()=>void}) {
  const [text,setText]=useState("Điểm gần nhau. Xác nhận trên Telegram.");
  const [accepted,setAccepted]=useState(false);
  const finish=useRef(onFinish);
  finish.current=onFinish;
  useEffect(()=>{
    let done=false;
    let timer:number;
    const poll=async()=>{
      let stop=false;
      try {
        const row=await api.verification(id);
        if(done) return;
        const expired=row.status==="EXPIRED" || (row.status==="WAITING" && row.seconds<=0);
        stop=expired || row.is_valid || !["WAITING","CONFIRMED"].includes(row.status)
             || row.spoof_status==="SPOOF_DETECTED" || (row.status==="CONFIRMED" && row.spoof_status==="NEED_REVIEW");
        setAccepted(row.is_valid);
        setText(row.is_valid?"Đã ghi nhận chấm công":expired?"Hết hạn xác nhận. Vui lòng chấm lại."
          :row.status==="DISPUTED"?"Đã báo nhầm. Chưa tính công."
          :row.spoof_status==="SPOOF_DETECTED"?"Giả mạo"
          :row.status==="CONFIRMED"?(row.spoof_status==="NEED_REVIEW"?"Chờ quản trị viên duyệt":"Đã xác nhận. Đang hậu kiểm…")
          :"Hai kết quả gần nhau. Xác nhận trên Telegram trong "+row.seconds+" giây.");
      }catch{if(!done)setText("Không đọc được kết quả. Kiểm tra Telegram.");}
      if(!done)timer=window.setTimeout(stop?()=>finish.current():poll,stop?6000:2000);
    };
    void poll();
    return ()=>{done=true;window.clearTimeout(timer)};
  },[id]);
  return <p role="status" className={"rounded-md px-3 py-2 text-sm font-semibold "+(accepted?"bg-success-soft text-success":"bg-amber-100 text-amber-950")}>
    {tag} · {text}</p>;
}

// Preserve feedback while people step away from the camera to check their phones.
function VerificationNotices({overlay}:{overlay:KioskOverlay|null|undefined}) {
  const [pending,setPending]=useState<{id:string;tag:string}[]>([]);
  const seen=useRef(new Set<string>());
  useEffect(()=>{
    for(const box of overlay?.boxes || []){
      const b=asBoxEx(box);
      const id=b.log_id;
      if(b.attendance_status!=="WAITING" || !id || seen.current.has(id)) continue;
      if(seen.current.size>150)seen.current.clear();
      seen.current.add(id);
      setPending(old=>[...old.slice(-2),{id,tag:faceTag(b.track_id)}]);
    }
  },[overlay]);
  return <div className="space-y-1">{pending.map(p=><ScanNotice key={p.id} {...p}
    onFinish={()=>setPending(old=>old.filter(row=>row.id!==p.id))}/>)}
    {overlay?.boxes.map(asBoxEx).filter(b=>b.attendance_status==="UNLINKED").map(b=>
      <p role="status" key={b.track_id} className="rounded-md bg-amber-100 p-2 text-sm text-amber-950">
        {faceTag(b.track_id)} · Điểm gần nhau. Chưa thể xác nhận qua Telegram. Vui lòng thử lại hoặc liên hệ quản trị viên.
      </p>)}</div>;
}

function KioskPanel({device, mode, overlay, reflect, onReverse, employees, selected, select}: {
  device: PageSharedProps["devices"][number];
  employees: PageSharedProps["employees"];
  mode: DeviceMode;
  overlay: KioskOverlay | null;
  reflect: boolean;
  onReverse: () => void;
  selected: number | null;
  select: (id: number) => void;
}) {
  const avatars = useMemo(() => new Map(employees.map(e => [e.id, e.avatar_url])), [employees]);
  const boxes = (overlay?.boxes || []).map(asBoxEx).sort((a,b) => (a.track_id ?? 0) - (b.track_id ?? 0));
  const active = boxes.find(b => b.track_id === selected) ?? boxes[0];
  const spoof = overlay?.preview_submode === "SPOOF_TEST";
  const preview = mode === "LIVE_PREVIEW";
  const yaw = active?.yaw, pitch = active?.pitch;
  const threshold = active?.match_threshold;
  return (
    <aside className="optical-card kiosk-panel min-w-0 text-graphite" aria-label="Thông tin camera">
      <header className="flex items-center justify-between gap-2 border-b border-paper-400/60 px-4 py-3">
        <span className="type-caption">{preview ? "Góc khuôn mặt" : "Thiết bị"}</span>
        <span className="font-mono-num text-xs">{preview && active ? faceTag(active.track_id) : device.device_id}</span>
      </header>
      {preview ? <>
        <div className="flex justify-evenly py-2">
          <ProtractorArc angle={(yaw ?? 0) * (reflect ? -1 : 1)} available={yaw != null} label="Yaw · Trái / phải" size={108} />
          <ProtractorArc angle={pitch ?? 0} available={pitch != null} label="Pitch · Lên / xuống" size={108} />
        </div>
        <div className="flex flex-wrap justify-between gap-1 border-y border-paper-400/60 bg-paper-200 px-3 py-2 text-[11px] font-semibold">
          <span>{spoof ? "Kiểm tra người thật" : "Top 3 · Cosine"}</span>
          {!spoof && threshold != null && <span>Ngưỡng {threshold.toFixed(3)}</span>}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
          {!active && <p className="p-3 text-center text-sm text-graphite-2">{!overlay || overlay.preparing ? "Đang nhận hình ảnh…" :
            overlay.face_count ? "Tiến gần camera hơn" : "Đưa khuôn mặt vào khung hình"}</p>}
          {boxes.map(b => {
            const score = getSpoofScore(b);
            return <button type="button" key={b.track_id} aria-pressed={b === active}
              onClick={() => select(b.track_id ?? 1)}
              className={`mb-1 block w-full rounded-sm border px-2 py-1.5 text-left text-xs last:mb-0 ${b === active ? "border-accent bg-accent-soft" : "border-paper-400 hover:bg-paper-200"}`}>
              <span className="flex items-center gap-2 font-semibold">
                <span className="font-mono-num text-accent">{faceTag(b.track_id)}</span>
                <span className="truncate">{spoof ? resultText(overlay!, b, reflect) : b.employee_name || "Chưa nhận diện"}</span>
                {spoof && score != null && <span className="ml-auto font-mono-num">{score.toFixed(3)}</span>}
              </span>
              {!spoof && !b.ranking?.length && <span className="mt-1 block text-graphite-2">Chưa có mẫu để so khớp</span>}
              {!spoof && b.ranking?.map((item, index) => {
                const photo = avatars.get(item.employee_id);
                return <span key={item.employee_id} className="mt-1 flex items-center gap-1.5">
                  <span className="w-3 text-graphite-3">{index+1}</span>
                  {photo && <AuthImage src={photo} alt="" fallbackText={item.name} className="h-4 w-4 rounded-full object-cover" />}
                  <span className="min-w-0 flex-1 truncate" title={item.name}>{item.name}</span>
                  <span className="h-1 w-10 overflow-hidden rounded-full bg-paper-400/60">
                    <span className={`block h-full ${index === 0 && b.employee_name ? "bg-success" : "bg-graphite-3"}`}
                      style={{width: Math.max(0,Math.min(100,item.score*100))+"%"}} />
                  </span>
                  <span className="w-11 text-right font-mono-num">{item.score.toFixed(3)}</span>
                </span>;
              })}
            </button>;
          })}
        </div>
      </> : <div className="flex-1 overflow-y-auto px-4 py-5 text-sm">
        {mode==="ATTENDANCE" && <VerificationNotices key={device.device_id} overlay={overlay}/>}
        <p className="text-lg font-semibold">{device.name}</p>
        <p className="text-graphite-2">{device.location}</p>
        <dl className="mt-5 space-y-3">
          {[["Trạng thái", device.is_online ? MODE_LABEL[mode] : "Ngoại tuyến"],
            ["Wi-Fi", device.wifi_rssi != null ? device.wifi_rssi+" dBm" : "—"],
            ["Bộ nhớ trống", device.free_heap_kb != null ? device.free_heap_kb+" KB" : "—"]].map(([key,val]) =>
              <div key={key} className="flex justify-between gap-2"><dt className="text-graphite-2">{key}</dt><dd>{val}</dd></div>)}
        </dl>
        <p className="mt-6 text-xs leading-relaxed text-graphite-2">
          {mode === "IDLE" ? "Xem thử để căn chỉnh và kiểm tra nhận diện. Chỉ chế độ Chấm công mới ghi nhận lượt vào, ra." :
            "Rời Kiosk sẽ dừng camera do bạn mở trong phiên này."}
        </p>
      </div>}
      <footer className="flex items-center justify-between gap-2 border-t border-paper-400/60 px-3 py-2 text-xs">
        <span>{reflect ? "Gương" : "Gương · Đã đảo nguồn"}</span>
        <button type="button" className="font-semibold underline underline-offset-2" onClick={onReverse}
          title="Nếu giơ tay phải mà ảnh ở bên trái, bấm để đổi chiều riêng camera này trên trình duyệt này">Đảo trái / phải</button>
      </footer>
    </aside>
  );
}

/** Ô camera độc lập dùng trong chế độ xem lưới nhiều camera cùng lúc */
function KioskGridTile({
  device,
  onExpand,
  session,
}: {
  device: PageSharedProps["devices"][number];
  onExpand: () => void;
  session: ReturnType<typeof useKioskSession>;
}) {
  const toast = useToast();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const frameSizeRef = useRef({ w: 640, h: 480 });
  const poseSmoothRef = useRef(new Map<string, PoseSmoothState>());
  const [rawOverlay, setOverlay] = useState<KioskOverlay | null>(null);
  const overlay = rawOverlay?.mode === device.mode && device.is_online ? rawOverlay : null;
  useEffect(() => { if (device.mode === "IDLE" || !device.is_online) setOverlay(null); }, [device.mode, device.is_online]);
  const reflect = reflectCamera(device.device_id);
  const stopping = session.stopping.includes(device.device_id);
  const [wsStatus, setWsStatus] = useState<"connecting" | "open" | "closed">("closed");
  const [sending, setSending] = useState(false);
  const {lost, markFrame} = useFreshStream(device.device_id, device.mode !== "IDLE" || !!overlay, () => setOverlay(null));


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
    drawMirrorFrame(ctx, bitmap, w, h, reflect);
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
      const theme = getBoxTheme(b, ov.mode === "LIVE_PREVIEW" ? ov.preview_submode : undefined);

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

    }
    drawLabels(ctx, ov, w, h, reflect);
  }, [reflect]);

  useEffect(() => {
    let disposed = false;
    let retryTimer = 0;
    let ws: WebSocket | null = null;
    poseSmoothRef.current.clear();
    setOverlay(null);

    const connect = () => {
      if (disposed) return;
      setWsStatus("connecting");
      ws = new WebSocket(buildWsUrl(`/ws/kiosk/${encodeURIComponent(device.device_id)}?kiosk_session=${session.id}`));
      ws.binaryType = "arraybuffer";
      ws.onopen = () => setWsStatus("open");
      let decoded = 0, incoming = 0;
      ws.onmessage = async (ev) => {
        const ticket = ++incoming;
        if (!(ev.data instanceof ArrayBuffer)) return;
        const parsed = parseKioskBinaryPacket(ev.data);
        if (!parsed) return;

        try {
          const bmp = await createImageBitmap(parsed.jpegBlob);
          if (!disposed && ws?.readyState === WebSocket.OPEN && ticket > decoded && !document.hidden) { decoded = ticket; markFrame(); setOverlay(parsed.overlay); drawFrame(bmp, parsed.overlay); }
          else bmp.close();
        } catch {
          // bỏ qua frame lỗi
        }
      };
      ws.onclose = () => {
        if (disposed) return;
        setOverlay(null);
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
      setOverlay(null);
      await session.setMode(device.device_id, mode);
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
              { mode: "IDLE", label: "Tạm dừng" },
              { mode: "LIVE_PREVIEW", label: "Xem thử" },
              { mode: "ATTENDANCE", label: "Chấm công" },
            ] as Array<{ mode: DeviceMode; label: string }>
          ).map((item) => (
            <button
              key={item.mode}
              type="button"
              disabled={sending || stopping || !device.is_online}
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

      {currentMode==="ATTENDANCE" && <VerificationNotices overlay={overlay}/>}
      <div className="relative aspect-[4/3] w-full overflow-hidden bg-[#141311]">
        <canvas ref={canvasRef} width={640} height={480} className="h-full w-full object-contain" />

        {(!isStreaming || !overlay) && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#141311] p-4 text-center">
            <ApertureIris size={30} spinning={isStreaming && wsStatus === "open"} className="text-paper-300" />
            <p className="mt-2 font-mono-num text-[11px] font-semibold text-paper-100">
              {!device.is_online ? "Camera ngoại tuyến" : stopping ? "Đang dừng…" : currentMode === "IDLE" ? "Đã tạm dừng"
                : lost ? "Mất hình ảnh. Chọn lại chế độ để thử lại." : "Đang kết nối camera…"}
            </p>
          </div>
        )}

        {overlay && currentMode === "LIVE_PREVIEW" && (
          <p className="absolute top-1 left-2 rounded bg-black/75 px-2 text-xs text-white">Xem thử · Không ghi công</p>
        )}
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
  setDockSuppressed, employees, onMode,
}: PageSharedProps & {onMode: ModeUpdate}) {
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
  const session = useKioskSession(viewMode === "single" ? [activeDeviceId] : gridDeviceIds, onMode);
  const stopping = session.stopping.includes(activeDeviceId);
  const [rawOverlay, setOverlay] = useState<KioskOverlay | null>(null);
  const overlay = rawOverlay?.mode === selectedDevice?.mode && selectedDevice?.is_online ? rawOverlay : null;
  const [panel, setPanel] = useState<KioskOverlay | null>(null);
  const [selectedTrack, selectTrack] = useState<number | null>(null);
  const [, setDirectionVersion] = useState(0);
  const reflect = reflectCamera(activeDeviceId);
  const direction = useRef(reflect);
  direction.current = reflect;
  useEffect(() => {selectTrack(null); setPanel(null);}, [activeDeviceId, viewMode]);
  useEffect(() => {
    if (selectedDevice?.mode === "IDLE") {
      setOverlay(null); setPanel(null); hasFrameRef.current = false;
    }
  }, [selectedDevice?.mode]);
  const [submode, setSubmode] = useState<PreviewSubMode>("RECOG_TEST");
  const [wsStatus, setWsStatus] = useState<"connecting" | "open" | "closed">("closed");
  const [rttWebMs, setRttWebMs] = useState<number | null>(null);
  const [renderMs, setRenderMs] = useState<number | null>(null);
  const [primaryArrowDir, setPrimaryArrowDir] = useState<ArrowDir>("STRAIGHT");
  const [flashSlider, setFlashSlider] = useState<number>(0);
  const [flashPopoverOpen, setFlashPopoverOpen] = useState(false);
  const [sendingCmd, setSendingCmd] = useState(false);
  const [diagnostics, setDiagnostics] = useState(false);
  const {lost, markFrame} = useFreshStream(activeDeviceId, viewMode === "single" &&
    (selectedDevice?.mode !== "IDLE" || !!overlay), () => {
    setOverlay(null);
    hasFrameRef.current = false;
  });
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

    const reflect = direction.current;
    drawMirrorFrame(ctx, bitmap, w, h, reflect);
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
      const theme = getBoxTheme(b, ov.mode === "LIVE_PREVIEW" ? ov.preview_submode : undefined);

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

    }
    drawLabels(ctx, ov, w, h, reflect);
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
      const ws = new WebSocket(buildWsUrl(`/ws/kiosk/${encodeURIComponent(activeDeviceId)}?kiosk_session=${session.id}`));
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

      let decoded = 0, incoming = 0, lastPanel = -Infinity;
      ws.onmessage = async (ev) => {
        const ticket = ++incoming;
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

          if (parsed.overlay.mode === "LIVE_PREVIEW" && parsed.overlay.preview_submode) {
            setSubmode(parsed.overlay.preview_submode);
          }
          try {
            const bmp = await createImageBitmap(parsed.jpegBlob);
            if (!disposed && !document.hidden && ws.readyState === WebSocket.OPEN && ticket > decoded) {
              decoded = ticket;
              if (performance.now() - lastPanel >= 250 || !parsed.overlay.boxes.length) {
                setPanel(parsed.overlay);
                lastPanel = parsed.overlay.boxes.length ? performance.now() : -Infinity;
              }
              markFrame();
              setOverlay(parsed.overlay);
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
        hasFrameRef.current = false;
        setOverlay(null);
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
      poseSmoothRef.current.clear();
      hasFrameRef.current = false;
      setOverlay(null);
      setPanel(null);
      selectTrack(null);
      await session.setMode(activeDeviceId, mode, mode === "LIVE_PREVIEW" ? submode : undefined);
    } catch (err) {
      toast.push("error", "Đổi chế độ thất bại", err instanceof ApiError ? err.message : undefined);
    } finally {
      setSendingCmd(false);
    }
  };

  const changeSubmode = async (next: PreviewSubMode) => {
    if (!activeDeviceId || sendingCmd || currentMode !== "LIVE_PREVIEW") return;
    setSendingCmd(true);
    try {
      setSubmode(next);
      setPanel(null);
      setOverlay(null);
      poseSmoothRef.current.clear();
      await session.setMode(activeDeviceId, "LIVE_PREVIEW", next);
    } catch (err) {
      toast.push("error", err instanceof ApiError ? err.message : "Không chuyển được chế độ");
    } finally {
      setSendingCmd(false);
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
      const onlineIds = [activeDeviceId, ...devices.filter(d => d.is_online && d.device_id !== activeDeviceId).map(d => d.device_id)];
      setGridDeviceIds(
        onlineIds.length > 0 ? onlineIds.slice(0, 4) : devices.slice(0, 4).map((d) => d.device_id)
      );
    }
    if (gridDeviceIds.length && !gridDeviceIds.includes(activeDeviceId)) setGridDeviceIds([activeDeviceId, ...gridDeviceIds]);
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
            onClick={() => {
              if (!gridDeviceIds.includes(activeDeviceId) && listToShow[0]) onSelectCamera(listToShow[0].device_id);
              setViewMode("single");
            }}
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
              session={session}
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
          : "flex flex-col items-center space-y-2.5"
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
              disabled={sendingCmd || stopping || !selectedDevice?.is_online}
              onClick={() => sendMode(m)}
              className={`rounded-pill px-2.5 py-1 text-[11px] font-semibold ${
                currentMode === m ? "bg-accent text-paper-50" : "text-paper-300 hover:bg-paper-50/10"
              }`}
            >
              {MODE_LABEL[m]}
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

      <div className={isFullscreen ? "contents" : "kiosk-stage"}>
      <div
        className={`relative overflow-hidden rounded-md bg-[#0D0C0A] p-2 shadow-elev-2 ${
          isFullscreen
            ? "aspect-[4/3] h-[min(94vh,72vw)]"
            : "kiosk-video min-w-0"
        }`}
      >
        <div className="relative h-full w-full overflow-hidden rounded-[2px] bg-[#141311]">
          <canvas
            ref={canvasRef}
            width={640}
            height={480}
            aria-label={`Luồng video trực tiếp từ camera ${activeDeviceId}`}
            onClick={event => {
              if (currentMode !== "LIVE_PREVIEW" || !overlay) return;
              const canvas = event.currentTarget, rect = canvas.getBoundingClientRect();
              const scale = Math.min(rect.width/canvas.width, rect.height/canvas.height);
              const x = canvas.width/2 + (reflect ? -1 : 1)*(event.clientX-rect.left-rect.width/2)/scale;
              const y = canvas.height/2 + (event.clientY-rect.top-rect.height/2)/scale;
              const hit = overlay.boxes.find(({bbox:[l,t,r,b]}) => x >= l && x <= r && y >= t && y <= b);
              if (hit?.track_id) selectTrack(hit.track_id);
            }}
            className="h-full w-full object-contain"
          />

          {/* Màn chờ khi IDLE hoặc chưa có frame */}
          {(!isStreaming || !overlay) && (
            <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#141311] text-center">
              <ApertureIris size={42} spinning={isStreaming && wsStatus === "open"} className="text-paper-300" />
              <p className="mt-3 font-mono-num text-[13px] font-semibold tracking-wider text-paper-50">
                {!selectedDevice?.is_online ? "Camera ngoại tuyến" : stopping ? "Đang dừng…" : currentMode === "IDLE" ? "Camera đang tạm dừng"
                  : lost ? "Chưa nhận được hình ảnh" : "Đang kết nối camera…"}
              </p>
              <p className="mt-1 max-w-sm text-sm text-paper-400">
                {!selectedDevice?.is_online ? "Kiểm tra nguồn và Wi-Fi của camera."
                  : currentMode === "IDLE" ? "Chọn Xem thử để căn chỉnh hoặc Chấm công để ghi nhận."
                  : lost ? "Kiểm tra kết nối camera và thử lại." : "Đang chờ hình ảnh đầu tiên."}
              </p>
              {lost && isStreaming && currentMode !== "ENROLL" && selectedDevice?.is_online &&
                <button type="button" className="btn-primary mt-3" disabled={sendingCmd}
                  onClick={() => sendMode(currentMode)}>Thử lại</button>}

            </div>
          )}

          {shutterFlash && <div className="pointer-events-none absolute inset-0 bg-white animate-shutter" />}

          <ReticleOverlay arm={24} showCrosshair />

          {/* Công tắc Sub-mode (LIVE_PREVIEW) */}
          {currentMode === "LIVE_PREVIEW" && (
            <div className="absolute left-1/2 top-3 z-20 flex -translate-x-1/2 whitespace-nowrap items-center rounded-pill border border-paper-400/80 bg-paper-50/95 p-0.5 shadow-elev-2 backdrop-blur-md">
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
                Nhận diện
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
                Chống giả
              </button>
            </div>
          )}

          {overlay && !overlay.boxes.length && !overlay.preparing && currentMode === "ATTENDANCE" && (
            <p className="absolute bottom-5 inset-x-6 rounded-md bg-black/75 p-2 text-center text-white">
              {overlay.face_count ? "Vui lòng tiến lại gần camera" : "Đứng trước camera và nhìn thẳng"}
            </p>
          )}
          {currentMode === "LIVE_PREVIEW" && (
            <p className="absolute bottom-1 left-1 rounded bg-black/75 px-2 py-1 text-xs text-white">Xem thử · Không ghi chấm công</p>
          )}
        </div>
      </div>

        {!isFullscreen && selectedDevice && <KioskPanel
          device={selectedDevice} employees={employees} mode={currentMode}
          overlay={overlay && panel?.preview_submode === overlay.preview_submode &&
            panel?.boxes.map(b => b.track_id).join() === overlay.boxes.map(b => b.track_id).join() ? panel : overlay}
          selected={selectedTrack} select={selectTrack} reflect={reflect}
          onReverse={() => {reverseCamera(activeDeviceId); setDirectionVersion(v => v + 1);}}
        />}
      </div>
      {!isFullscreen && (
        <div className="flex min-h-5 flex-wrap items-center justify-between gap-2 w-full max-w-[1040px] text-xs">
          <span>{MODE_LABEL[currentMode]} · {timecode}</span>
          {diagnostics && <span className="font-mono-num">
            {faceCount} mặt · {overlay?.fps?.toFixed(1) ?? "—"} FPS · Xử lý {overlay?.latency_ms?.toFixed(0) ?? "—"} ms
            {primaryBox?.match_score != null && ` · Tương đồng ${primaryBox.match_score.toFixed(3)}`}
            {primarySpoofScore != null && currentMode === "LIVE_PREVIEW" && ` · Điểm người thật ${primarySpoofScore.toFixed(3)}`}
          </span>}
          <button type="button" onClick={() => setDiagnostics(v => !v)} className="underline">
            {diagnostics ? "Ẩn thông số" : "Xem thông số"}
          </button>
        </div>
      )}

      {/* Thanh điều khiển 64px bên dưới ống ngắm */}
      {!isFullscreen && (
        <div className="optical-card flex flex-wrap min-h-16 w-full max-w-[1040px] items-center justify-between gap-2 px-4 py-2">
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
              className="optical-input max-w-[min(58vw,270px)] font-mono-num py-1.5 text-[13px]"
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
                { mode: "IDLE", label: "Tạm dừng" },
                { mode: "LIVE_PREVIEW", label: "Xem thử" },
                { mode: "ATTENDANCE", label: "Chấm công" },
              ] as Array<{ mode: DeviceMode; label: string }>
            ).map((item) => {
              const active = currentMode === item.mode;
              return (
                <button
                  key={item.mode}
                  type="button"
                  disabled={sendingCmd || stopping || !selectedDevice?.is_online}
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
                style={reflect && snapshotUrl.startsWith("blob:") ? { transform: "scaleX(-1)" } : undefined}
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