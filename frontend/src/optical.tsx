import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Info,
  Search,
  X,
} from "lucide-react";
import {
  Device,
  Employee,
  TabKey,
  formatRelativeVi,
  formatVnDateTime,
  resolveAuthImageUrl,
} from "./api";

// ---------------------------------------------------------------------------
// 1. Web Audio Synthesizer (âm thanh cơ học phòng lab quang học, 0 file mp3)
// ---------------------------------------------------------------------------
const SOUND_PREF_KEY = "optical_studio_sound_enabled";

export function isSoundEnabled(): boolean {
  const v = localStorage.getItem(SOUND_PREF_KEY);
  return v === null ? true : v === "true";
}

export function setSoundEnabled(enabled: boolean): void {
  localStorage.setItem(SOUND_PREF_KEY, String(enabled));
}

class OpticalSoundEngine {
  private ctx: AudioContext | null = null;

  private getCtx(): AudioContext | null {
    if (!isSoundEnabled()) return null;
    if (typeof window === "undefined") return null;
    if (!this.ctx) {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) return null;
      this.ctx = new AC();
    }
    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => { });
    }
    return this.ctx;
  }

  private beep(freq: number, duration: number, type: OscillatorType = "sine", gainVal = 0.08, delay = 0) {
    const ctx = this.getCtx();
    if (!ctx) return;
    const now = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(gainVal, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  /** Tiếng màn trập máy ảnh cơ */
  shutter(): void {
    this.beep(1400, 0.035, "triangle", 0.09, 0);
    this.beep(520, 0.045, "sine", 0.07, 0.035);
  }

  /** Ding nhẹ khi thu thập thành công 1 mẫu / hoàn tất enroll */
  ding(): void {
    this.beep(880, 0.14, "sine", 0.07, 0);
    this.beep(1320, 0.2, "sine", 0.06, 0.08);
  }

  /** Tick nhẹ cho vi phạm mới */
  tick(): void {
    this.beep(740, 0.06, "triangle", 0.06, 0);
  }

  /** Two-tone cảnh báo Spoof / Offline */
  spoofAlert(): void {
    this.beep(660, 0.12, "sawtooth", 0.06, 0);
    this.beep(440, 0.18, "sawtooth", 0.06, 0.13);
  }
}

export const opticalSound = new OpticalSoundEngine();

// ---------------------------------------------------------------------------
// 2. 10 Khí cụ Quang học (Optical Bench Instruments)
// ---------------------------------------------------------------------------

/** 1. Aperture Iris 8 lá (tĩnh cho brand mark, xoay 1s linear cho AI loading) */
export function ApertureIris({
  size = 24,
  spinning = false,
  className = "",
}: {
  size?: number;
  spinning?: boolean;
  className?: string;
}) {
  const blades = Array.from({ length: 8 }, (_, i) => i * 45);
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      className={`${spinning ? "animate-aperture" : ""} ${className}`}
      aria-hidden="true"
    >
      <circle cx="16" cy="16" r="14" stroke="currentColor" strokeWidth="1.25" strokeOpacity="0.85" />
      <g stroke="currentColor" strokeWidth="1.15" strokeLinecap="round">
        {blades.map((deg) => (
          <line
            key={deg}
            x1="16"
            y1="5.2"
            x2="23.2"
            y2="13.8"
            transform={`rotate(${deg} 16 16)`}
            strokeOpacity="0.72"
          />
        ))}
      </g>
      <circle cx="16" cy="16" r="3.4" fill="#D94E28" />
    </svg>
  );
}

/** 2. Reticle 4 góc L 24px 1px vermilion 40% + center crosshair 2px */
export function ReticleOverlay({
  arm = 24,
  showCrosshair = true,
  className = "",
}: {
  arm?: number;
  showCrosshair?: boolean;
  className?: string;
}) {
  const p = 14;
  return (
    <svg
      className={`pointer-events-none absolute inset-0 h-full w-full ${className}`}
      viewBox="0 0 640 480"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <g stroke="#D94E28" strokeOpacity="0.45" strokeWidth="1.25" fill="none">
        {/* Top-left */}
        <path d={`M ${p} ${p + arm} V ${p} H ${p + arm}`} />
        {/* Top-right */}
        <path d={`M ${640 - p - arm} ${p} H ${640 - p} V ${p + arm}`} />
        {/* Bottom-left */}
        <path d={`M ${p} ${480 - p - arm} V ${480 - p} H ${p + arm}`} />
        {/* Bottom-right */}
        <path d={`M ${640 - p - arm} ${480 - p} H ${640 - p} V ${480 - p - arm}`} />
      </g>
      {showCrosshair && (
        <g stroke="#D94E28" strokeOpacity="0.52" strokeWidth="1.2">
          <line x1="312" y1="240" x2="318" y2="240" />
          <line x1="322" y1="240" x2="328" y2="240" />
          <line x1="320" y1="232" x2="320" y2="238" />
          <line x1="320" y1="242" x2="320" y2="248" />
        </g>
      )}
    </svg>
  );
}

/** 3. Protractor Arc 180°, tick mỗi 5°, kim vermilion, số góc ở giữa */
export function ProtractorArc({
  angle,
  label = "YAW",
  available = true,
  maxRange = 45,
  deadzone = 8,
  size = 112,
}: {
  angle: number;
  label?: string;
  maxRange?: number;
  available?: boolean;
  deadzone?: number;
  size?: number;
}) {
  const clamped = Math.max(-maxRange, Math.min(maxRange, angle));
  // Map [-maxRange, +maxRange] -> [-90°, +90°] trên cung 180° (tâm trên)
  const needleDeg = (clamped / maxRange) * 90;
  const ticks = Array.from({ length: 37 }, (_, i) => -90 + i * 5);
  const dzRad = (deadzone / maxRange) * (Math.PI / 2);
  const cx = 60;
  const cy = 54;
  const r = 44;
  const x1 = cx - r * Math.sin(dzRad);
  const y1 = cy - r * Math.cos(dzRad);
  const x2 = cx + r * Math.sin(dzRad);
  const y2 = cy - r * Math.cos(dzRad);

  return (
    <div className="inline-flex flex-col items-center">
      <svg width={size} height={Math.round(size * 0.6)} viewBox="0 0 120 72" aria-label={available ? `${label} ${angle.toFixed(1)} độ` : label}>
        {/* Cung nền 180° */}
        <path
          d={`M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}`}
          fill="none"
          stroke="#DFD9CE"
          strokeWidth="2"
        />
        {/* Vùng deadzone chính diện */}
        <path
          d={`M ${x1} ${y1} A ${r} ${r} 0 0 1 ${x2} ${y2}`}
          fill="none"
          stroke="#16794C"
          strokeOpacity="0.45"
          strokeWidth="5"
        />
        {/* Ticks mỗi 5° */}
        {ticks.map((deg) => {
          const major = deg % 15 === 0;
          const rad = (deg * Math.PI) / 180;
          const rIn = major ? r - 7 : r - 3.5;
          return (
            <line
              key={deg}
              x1={cx + rIn * Math.sin(rad)}
              y1={cy - rIn * Math.cos(rad)}
              x2={cx + r * Math.sin(rad)}
              y2={cy - r * Math.cos(rad)}
              stroke={major ? "#6B665C" : "#C9C1B2"}
              strokeWidth={major ? "1.1" : "0.75"}
            />
          );
        })}
        {/* Kim vermilion */}
        <g
          style={{
            transformOrigin: `${cx}px ${cy}px`,
            transform: `rotate(${needleDeg}deg)`,
            transition: "transform 160ms cubic-bezier(0.2, 0, 0, 1)",
          }}
        >
          <line x1={cx} y1={cy} x2={cx} y2={cy - r + 5} stroke="#D94E28" strokeWidth="1.8" strokeLinecap="round" />
          <circle cx={cx} cy={cy} r="3" fill="#D94E28" />
        </g>
        <text
          x={cx}
          y={cy + 14}
          textAnchor="middle"
          className="font-mono-num fill-graphite text-[11px] font-semibold"
        >
          {available ? `${angle >= 0 ? "+" : ""}${angle.toFixed(1)}°` : "—"}
        </text>
      </svg>
      <span className="type-caption text-graphite-2 -mt-1">{label}</span>
    </div>
  );
}

/** 4. Needle Gauge 90° cho điểm Cosine (có vạch đỏ threshold 0.55) */
export function NeedleGauge({
  value,
  threshold = 0.55,
  size = 84,
  label = "COSINE",
}: {
  value: number | null | undefined;
  threshold?: number;
  size?: number;
  label?: string;
}) {
  const v = value == null ? 0 : Math.max(0, Math.min(1, value));
  // Cung 90° từ -45° tới +45°
  const angle = -45 + v * 90;
  const thAngle = -45 + Math.max(0, Math.min(1, threshold)) * 90;
  const cx = 50;
  const cy = 54;
  const r = 38;
  const polar = (deg: number, radius: number) => {
    const rad = (deg * Math.PI) / 180;
    return { x: cx + radius * Math.sin(rad), y: cy - radius * Math.cos(rad) };
  };
  const start = polar(-45, r);
  const end = polar(45, r);
  const th1 = polar(thAngle, r - 6);
  const th2 = polar(thAngle, r + 4);
  const pass = value != null && value >= threshold;

  return (
    <div className="inline-flex flex-col items-center">
      <svg width={size} height={Math.round(size * 0.78)} viewBox="0 0 100 76" aria-label={`Cosine ${value ?? "N/A"}`}>
        <path
          d={`M ${start.x} ${start.y} A ${r} ${r} 0 0 1 ${end.x} ${end.y}`}
          fill="none"
          stroke="#DFD9CE"
          strokeWidth="4"
          strokeLinecap="round"
        />
        {/* Vạch đỏ threshold */}
        <line x1={th1.x} y1={th1.y} x2={th2.x} y2={th2.y} stroke="#C2272D" strokeWidth="1.8" />
        {/* Ticks 0, 0.25, 0.5, 0.75, 1 */}
        {[0, 0.25, 0.5, 0.75, 1].map((t) => {
          const p1 = polar(-45 + t * 90, r - 3.5);
          const p2 = polar(-45 + t * 90, r + 1);
          return <line key={t} x1={p1.x} y1={p1.y} x2={p2.x} y2={p2.y} stroke="#9A9488" strokeWidth="1" />;
        })}
        {/* Kim */}
        {value != null && (
          <g
            style={{
              transformOrigin: `${cx}px ${cy}px`,
              transform: `rotate(${angle}deg)`,
              transition: "transform 280ms cubic-bezier(0.2, 0, 0, 1)",
            }}
          >
            <line
              x1={cx}
              y1={cy}
              x2={cx}
              y2={cy - r + 4}
              stroke={pass ? "#16794C" : "#D94E28"}
              strokeWidth="2"
              strokeLinecap="round"
            />
            <circle cx={cx} cy={cy} r="3.2" fill="#1A1916" />
          </g>
        )}
        <text
          x={cx}
          y={71}
          textAnchor="middle"
          className="font-mono-num fill-graphite text-[13px] font-bold"
        >
          {value != null ? value.toFixed(3) : "—"}
        </text>
      </svg>
      {label && <span className="type-caption text-graphite-3 -mt-0.5">{label}</span>}
    </div>
  );
}

/** 5. Spectrometer Bar 200px cho real_score (MiniFASNetV2) */
export function SpectrometerBar({
  score,
  fakeThreshold = 0.45,
  realThreshold = 0.75,
  width = 220,
}: {
  score: number | null | undefined;
  fakeThreshold?: number;
  realThreshold?: number;
  width?: number;
}) {
  const s = score == null ? null : Math.max(0, Math.min(1, score));
  const fPct = Math.max(0, Math.min(100, fakeThreshold * 100));
  const rPct = Math.max(fPct, Math.min(100, realThreshold * 100));
  const statusColor =
    s == null
      ? "text-graphite-3"
      : s >= realThreshold
        ? "text-success"
        : s >= fakeThreshold
          ? "text-warn"
          : "text-danger";

  return (
    <div style={{ width }} className="select-none">
      <div className="mb-1 flex items-baseline justify-between">
        <span className="type-caption text-graphite-2">REAL SCORE</span>
        <span className={`font-mono-num text-[13px] font-semibold ${statusColor}`}>
          {s != null ? s.toFixed(3) : "—"}
        </span>
      </div>
      <div className="relative h-5 w-full overflow-visible rounded-xs border border-paper-400 bg-paper-50">
        {/* Vùng Spoof (< fake) */}
        <div
          className="absolute inset-y-0 left-0 bg-danger/15"
          style={{ width: `${fPct}%` }}
        />
        {/* Vùng Need Review ([fake, real)) */}
        <div
          className="absolute inset-y-0 bg-warn/15"
          style={{ left: `${fPct}%`, width: `${rPct - fPct}%` }}
        />
        {/* Vùng Real (>= real) */}
        <div
          className="absolute inset-y-0 right-0 bg-success/12"
          style={{ left: `${rPct}%` }}
        />
        {/* Tick mỗi 0.1 */}
        {Array.from({ length: 9 }, (_, i) => (i + 1) * 10).map((pct) => (
          <div
            key={pct}
            className="absolute bottom-0 w-px bg-graphite/15"
            style={{ left: `${pct}%`, height: pct % 50 === 0 ? "10px" : "6px" }}
          />
        ))}
        {/* Vạch ngưỡng fake & real */}
        <div
          className="absolute inset-y-0 w-[1.5px] bg-danger/70"
          style={{ left: `${fPct}%` }}
        />
        <div
          className="absolute inset-y-0 w-[1.5px] bg-success/80"
          style={{ left: `${rPct}%` }}
        />
        {/* Marker giá trị hiện tại */}
        {s != null && (
          <div
            className="absolute -top-1 bottom-0 flex -translate-x-1/2 flex-col items-center transition-all duration-std ease-std"
            style={{ left: `${s * 100}%` }}
          >
            <div className="h-0 w-0 border-x-[4px] border-t-[5px] border-x-transparent border-t-graphite" />
            <div className="h-full w-[2px] bg-graphite" />
          </div>
        )}
      </div>
      <div className="mt-1 flex justify-between font-mono-num text-[10px] text-graphite-3">
        <span>0.00</span>
        <span className="text-danger">{fakeThreshold.toFixed(2)}</span>
        <span className="text-success">{realThreshold.toFixed(2)}</span>
        <span>1.00</span>
      </div>
    </div>
  );
}

/** 6. Chronometer Ring 96px đếm ngược 90s (tick mỗi 5s, <20s đổi Accent pulse) */
export function ChronometerRing({
  remainingSec,
  totalSec = 90,
  size = 96,
}: {
  remainingSec: number;
  totalSec?: number;
  size?: number;
}) {
  const sec = Math.max(0, Math.ceil(remainingSec));
  const ratio = Math.max(0, Math.min(1, remainingSec / totalSec));
  const r = 38;
  const circ = 2 * Math.PI * r;
  const dashOffset = circ * (1 - ratio);
  const urgent = sec <= 20;
  const ticks = Array.from({ length: 18 }, (_, i) => i * 20); // 90s / 5s = 18 ticks

  return (
    <div className={`relative inline-flex items-center justify-center ${urgent ? "animate-pulse" : ""}`}>
      <svg width={size} height={size} viewBox="0 0 96 96" aria-label={`Còn ${sec} giây`}>
        <circle cx="48" cy="48" r={r} fill="none" stroke="#EDE8DD" strokeWidth="4" />
        {/* Ticks mỗi 5s */}
        {ticks.map((deg) => (
          <line
            key={deg}
            x1="48"
            y1="5"
            x2="48"
            y2={deg % 60 === 0 ? "11" : "8.5"}
            stroke={deg % 60 === 0 ? "#6B665C" : "#C9C1B2"}
            strokeWidth={deg % 60 === 0 ? "1.3" : "0.9"}
            transform={`rotate(${deg} 48 48)`}
          />
        ))}
        {/* Vòng đếm ngược theo chiều kim đồng hồ */}
        <circle
          cx="48"
          cy="48"
          r={r}
          fill="none"
          stroke={urgent ? "#D94E28" : "#1A1916"}
          strokeWidth="4"
          strokeLinecap="round"
          strokeDasharray={circ}
          strokeDashoffset={dashOffset}
          transform="rotate(-90 48 48)"
          style={{ transition: "stroke-dashoffset 250ms linear, stroke 200ms ease" }}
        />
      </svg>
      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
        <span className={`font-mono-num text-[22px] font-bold leading-none ${urgent ? "text-accent" : "text-graphite"}`}>
          {sec}s
        </span>
        <span className="type-caption mt-0.5 text-[9px] text-graphite-3">TTL</span>
      </div>
    </div>
  );
}

/** 7. Measurement Ticks bên trái số KPI */
export function MeasurementTicks({ count = 11 }: { count?: number }) {
  return (
    <div className="mr-2.5 flex flex-col justify-between py-1" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <span
          key={i}
          className={`block h-px ${i % 5 === 0 ? "w-2.5 bg-graphite-2" : "w-1 bg-paper-500"}`}
        />
      ))}
    </div>
  );
}

/** 8. Optical Empty State với minh họa line-art 120x120 */
export function OpticalEmptyState({
  variant = "viewfinder",
  title,
  description,
  actionLabel,
  onAction,
}: {
  variant?: "viewfinder" | "aperture" | "prism";
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-12 text-center animate-reticle-in">
      <svg width="112" height="112" viewBox="0 0 120 120" fill="none" className="mb-4 text-graphite-3">
        {variant === "viewfinder" && (
          <>
            <path d="M20 40V20H40M80 20H100V40M100 80V100H80M40 100H20V80" stroke="currentColor" strokeWidth="1.5" />
            <circle cx="60" cy="60" r="22" stroke="currentColor" strokeWidth="1.2" strokeDasharray="3 3" />
            <line x1="60" y1="30" x2="60" y2="42" stroke="#D94E28" strokeWidth="1.5" />
            <line x1="60" y1="78" x2="60" y2="90" stroke="#D94E28" strokeWidth="1.5" />
            <line x1="30" y1="60" x2="42" y2="60" stroke="#D94E28" strokeWidth="1.5" />
            <line x1="78" y1="60" x2="90" y2="60" stroke="#D94E28" strokeWidth="1.5" />
          </>
        )}
        {variant === "aperture" && (
          <>
            <circle cx="60" cy="60" r="38" stroke="currentColor" strokeWidth="1.5" />
            <circle cx="60" cy="60" r="14" stroke="#16794C" strokeWidth="1.5" />
            <path d="M54 60L58.5 64.5L67 55.5" stroke="#16794C" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            {[0, 60, 120, 180, 240, 300].map((d) => (
              <line
                key={d}
                x1="60"
                y1="22"
                x2="76"
                y2="50"
                stroke="currentColor"
                strokeWidth="1.1"
                strokeOpacity="0.6"
                transform={`rotate(${d} 60 60)`}
              />
            ))}
          </>
        )}
        {variant === "prism" && (
          <>
            <polygon points="60,22 96,88 24,88" stroke="currentColor" strokeWidth="1.5" />
            <line x1="12" y1="64" x2="44" y2="54" stroke="#D94E28" strokeWidth="1.6" />
            <line x1="74" y1="54" x2="108" y2="46" stroke="#1D5B79" strokeWidth="1.3" />
            <line x1="76" y1="60" x2="108" y2="60" stroke="#B86B00" strokeWidth="1.3" />
            <line x1="78" y1="66" x2="108" y2="74" stroke="#16794C" strokeWidth="1.3" />
          </>
        )}
      </svg>
      <h3 className="text-[18px] font-semibold text-graphite">{title}</h3>
      <p className="mt-1 max-w-md text-[14px] text-graphite-2">{description}</p>
      {actionLabel && onAction && (
        <button type="button" onClick={onAction} className="btn-primary mt-4 px-4 py-2 text-[13px]">
          {actionLabel}
        </button>
      )}
    </div>
  );
}

/** 9. AuthImage — tự fetch ảnh /api/v1/media/... kèm JWT thành Blob URL, fallback chữ cái */
export function AuthImage({
  src,
  alt,
  fallbackText,
  className = "",
}: {
  src?: string | null;
  alt: string;
  fallbackText?: string;
  className?: string;
}) {
  const [resolved, setResolved] = useState<string>("");
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    setFailed(false);
    if (!src) {
      setResolved("");
      return;
    }
    resolveAuthImageUrl(src)
      .then((u) => {
        if (active) setResolved(u);
      })
      .catch(() => {
        if (active) {
          setResolved("");
          setFailed(true);
        }
      });
    return () => {
      active = false;
    };
  }, [src]);

  if (!src || failed || !resolved) {
    const initials = (fallbackText || alt || "?")
      .trim()
      .split(/\s+/)
      .slice(-2)
      .map((s) => s[0]?.toUpperCase() || "")
      .join("");
    return (
      <div
        className={`flex items-center justify-center bg-paper-300 font-mono-num text-[11px] font-semibold text-graphite-2 select-none ${className}`}
        aria-label={alt}
      >
        {initials || "—"}
      </div>
    );
  }

  return (
    <img
      src={resolved}
      alt={alt}
      loading="lazy"
      decoding="async"
      onError={() => {
        if (src.startsWith("https://") && resolved.startsWith("https://") && resolved !== src) setResolved(src);
        else setFailed(true);
      }}
      className={`object-cover ${className}`}
    />
  );
}

/** 10. RelativeTime với tooltip thời gian tuyệt đối (+07) */
export function RelativeTime({ iso, className = "" }: { iso?: string | null; className?: string }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setTick((t) => t + 1), 30000);
    return () => window.clearInterval(id);
  }, []);
  return (
    <span title={iso ? `${formatVnDateTime(iso)} (+07)` : "Chưa có dữ liệu"} className={className}>
      {formatRelativeVi(iso)}
    </span>
  );
}

/** Count-up 400ms cho số KPI */
export function CountUpNumber({ value, className = "" }: { value: number; className?: string }) {
  const [display, setDisplay] = useState(value);
  const prevRef = useRef(value);

  useEffect(() => {
    const from = prevRef.current;
    const to = value;
    if (from === to) return;
    const start = performance.now();
    const dur = 400;
    let raf = 0;
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / dur);
      const eased = 1 - Math.pow(1 - t, 3);
      setDisplay(Math.round(from + (to - from) * eased));
      if (t < 1) {
        raf = requestAnimationFrame(step);
      } else {
        prevRef.current = to;
      }
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value]);

  return <span className={`font-mono-num ${className}`}>{display}</span>;
}

/** Copy-to-clipboard button cho device_token_plain */
export function CopyButton({ value, label = "Sao chép" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback
    }
  };
  return (
    <button type="button" onClick={handleCopy} className="btn-secondary px-2.5 py-1.5 text-[12px]">
      {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
      <span>{copied ? "Đã sao chép" : label}</span>
    </button>
  );
}

/** Skeleton Loader (Paper-300 shimmer 1.2s) */
export function SkeletonBlock({ className = "h-4 w-full" }: { className?: string }) {
  return <div className={`optical-skeleton ${className}`} aria-hidden="true" />;
}

/** Chip trạng thái chuẩn hóa ngữ nghĩa (tách riêng NEED_REVIEW outline, MANUAL violet, OFFLINE muted) */
export function StatusChip({
  kind,
  label,
}: {
  kind: "success" | "warn" | "warn-outline" | "danger" | "info" | "manual" | "muted" | "accent";
  label: string;
}) {
  const cls: Record<typeof kind, string> = {
    success: "bg-success-soft text-success border border-transparent",
    warn: "bg-warn-soft text-warn border border-transparent",
    "warn-outline": "bg-paper-50 text-warn border border-warn/60",
    danger: "bg-danger-soft text-danger border border-transparent",
    info: "bg-info-soft text-info border border-transparent",
    manual: "bg-manual-soft text-manual border border-transparent",
    muted: "bg-paper-300 text-graphite-2 border border-paper-400",
    accent: "bg-accent-soft text-accent border border-transparent",
  };
  return (
    <span className={`inline-flex items-center rounded-xs px-2 py-0.5 text-[11px] font-semibold tracking-wide ${cls[kind]}`}>
      {label}
    </span>
  );
}

// ---------------------------------------------------------------------------
// 3. Toast System (stack top-right, max 3, auto-dismiss 5s / error 30s)
// ---------------------------------------------------------------------------
type ToastKind = "success" | "error" | "warn" | "info";
interface ToastItem {
  id: number;
  kind: ToastKind;
  title: string;
  description?: string;
}

interface ToastContextValue {
  push: (kind: ToastKind, title: string, description?: string) => void;
}

const ToastContext = createContext<ToastContextValue>({ push: () => { } });

export function useToast() {
  return useContext(ToastContext);
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const nextId = useRef(1);

  const dismiss = useCallback((id: number) => {
    setItems((prev) => prev.filter((x) => x.id !== id));
  }, []);

  const push = useCallback(
    (kind: ToastKind, title: string, description?: string) => {
      const id = nextId.current++;
      setItems((prev) => [...prev.slice(-2), { id, kind, title, description }]);
      const ttl = kind === "error" ? 30000 : 5000;
      window.setTimeout(() => dismiss(id), ttl);
    },
    [dismiss]
  );

  const borderCls: Record<ToastKind, string> = {
    success: "border-l-success",
    error: "border-l-danger",
    warn: "border-l-warn",
    info: "border-l-info",
  };

  const iconEl: Record<ToastKind, React.ReactNode> = {
    success: <CheckCircle2 className="h-4 w-4 text-success shrink-0" />,
    error: <AlertCircle className="h-4 w-4 text-danger shrink-0" />,
    warn: <AlertTriangle className="h-4 w-4 text-warn shrink-0" />,
    info: <Info className="h-4 w-4 text-info shrink-0" />,
  };

  const toastValue = useMemo(() => ({ push }), [push]);

  return (
    <ToastContext.Provider value={toastValue}>
      {children}
      <div
        className="pointer-events-none fixed right-4 top-14 z-50 flex w-[360px] flex-col gap-2"
        role="region"
        aria-label="Thông báo"
      >
        {items.map((t) => (
          <div
            key={t.id}
            className={`pointer-events-auto animate-toast-in flex items-start gap-2.5 rounded-md border border-paper-400 border-l-[3px] bg-paper-50 p-3 shadow-elev-2 ${borderCls[t.kind]}`}
          >
            <div className="mt-0.5">{iconEl[t.kind]}</div>
            <div className="min-w-0 flex-1">
              <p className="text-[13px] font-semibold text-graphite">{t.title}</p>
              {t.description && <p className="mt-0.5 text-[12px] text-graphite-2">{t.description}</p>}
            </div>
            <button
              type="button"
              onClick={() => dismiss(t.id)}
              className="rounded-sm p-1 text-graphite-3 hover:bg-paper-200 hover:text-graphite"
              aria-label="Đóng thông báo"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// 4. Confirmation Dialog (modal 420px, ESC đóng, danger/primary variant)
// ---------------------------------------------------------------------------
interface ConfirmOptions {
  title: string;
  body: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
}

interface ConfirmContextValue {
  confirm: (opts: ConfirmOptions) => Promise<boolean>;
}

const ConfirmContext = createContext<ConfirmContextValue>({
  confirm: async () => false,
});

export function useConfirm() {
  return useContext(ConfirmContext);
}

export function ConfirmProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<(ConfirmOptions & { resolve: (v: boolean) => void }) | null>(null);

  const confirm = useCallback((opts: ConfirmOptions) => {
    return new Promise<boolean>((resolve) => {
      setState({ ...opts, resolve });
    });
  }, []);

  const close = useCallback(
    (result: boolean) => {
      if (!state) return;
      state.resolve(result);
      setState(null);
    },
    [state]
  );

  useEffect(() => {
    if (!state) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [state, close]);

  const confirmValue = useMemo(() => ({ confirm }), [confirm]);
return (
  <ConfirmContext.Provider value={confirmValue}>
      {children}
      {state && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-graphite/35 p-4 backdrop-blur-[2px]"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) close(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            className="animate-reticle-in w-full max-w-[420px] rounded-lg bg-paper-50 p-5 shadow-elev-3"
          >
            <h3 className="type-h2 text-graphite">{state.title}</h3>
            <p className="mt-2 text-[14px] leading-relaxed text-graphite-2">{state.body}</p>
            <div className="mt-5 flex justify-end gap-2">
              <button type="button" onClick={() => close(false)} className="btn-secondary px-4 py-2 text-[13px]">
                {state.cancelLabel || "Hủy"}
              </button>
              <button
                type="button"
                onClick={() => close(true)}
                className={`inline-flex items-center justify-center rounded-sm px-4 py-2 text-[13px] font-semibold text-paper-50 transition-colors ${state.destructive
                    ? "bg-danger hover:bg-danger/90"
                    : "bg-accent hover:bg-accent-hi"
                  }`}
              >
                {state.confirmLabel || "Xác nhận"}
              </button>
            </div>
          </div>
        </div>
      )}
    </ConfirmContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// 5. Cmd+K Command Palette (nhảy tab, tìm nhân viên, tìm camera)
// ---------------------------------------------------------------------------
interface PaletteAction {
  id: string;
  group: string;
  title: string;
  subtitle?: string;
  onSelect: () => void;
}

export function CommandPalette({
  open,
  onClose,
  onNavigate,
  onSelectCamera,
  devices,
  employees,
}: {
  open: boolean;
  onClose: () => void;
  onNavigate: (tab: TabKey) => void;
  onSelectCamera: (deviceId: string) => void;
  devices: Device[];
  employees: Employee[];
}) {
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIdx(0);
      window.setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  const actions = useMemo<PaletteAction[]>(() => {
    const tabs: Array<{ key: TabKey; label: string; sub: string }> = [
      { key: "dashboard", label: "Tổng quan (Dashboard)", sub: "KPI, chấm công realtime & biểu đồ 7 ngày" },
      { key: "kiosk", label: "Kiosk / Trực tiếp (Live View)", sub: "Ống ngắm camera, Flash, Snapshot & Fullscreen" },
      { key: "violations", label: "Vi phạm & Cần duyệt", sub: "Đối chiếu ảnh & ma trận duyệt 6 loại" },
      { key: "attendance", label: "Lịch sử & Bảng công", sub: "Nhật ký, bảng công động, vắng mặt & xuất CSV" },
      { key: "employees", label: "Nhân viên & Đăng ký mặt", sub: "CRUD nhân sự, La Bàn 7 góc & Upload ảnh" },
      { key: "shifts", label: "Quản lý Ca làm việc", sub: "Cấu hình ca trong ngày & thước giờ" },
      { key: "devices", label: "Thiết bị ESP32-CAM", sub: "Token, telemetry RSSI/RAM/FPS & lịch sử rớt mạng" },
      { key: "settings", label: "Cài đặt hệ thống", sub: "15 tham số AI, cảnh báo Telegram & báo cáo Email" },
    ];

    const list: PaletteAction[] = [
      ...tabs.map((t) => ({
        id: `tab:${t.key}`,
        group: "Điều hướng nhanh",
        title: t.label,
        subtitle: t.sub,
        onSelect: () => {
          onNavigate(t.key);
          onClose();
        },
      })),
      ...devices.map((d) => ({
        id: `dev:${d.device_id}`,
        group: "Camera ESP32-CAM",
        title: `${d.device_id} — ${d.name}`,
        subtitle: `${d.is_online ? "ONLINE" : "OFFLINE"} · Mode ${d.mode}`,
        onSelect: () => {
          onSelectCamera(d.device_id);
          onNavigate("kiosk");
          onClose();
        },
      })),
      ...employees.slice(0, 40).map((e) => ({
        id: `emp:${e.id}`,
        group: "Nhân viên",
        title: `${e.employee_code} — ${e.full_name}`,
        subtitle: `${e.department || "Chưa phân phòng"} · ${e.is_enrolled ? `${e.enrolled_count} ảnh` : "Chưa đăng ký mặt"}`,
        onSelect: () => {
          onNavigate("employees");
          onClose();
        },
      })),
    ];

    const q = query.trim().toLowerCase();
    if (!q) return list.slice(0, 14);
    return list
      .filter((a) => `${a.title} ${a.subtitle || ""} ${a.group}`.toLowerCase().includes(q))
      .slice(0, 14);
  }, [query, devices, employees, onNavigate, onSelectCamera, onClose]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIdx((i) => Math.min(actions.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIdx((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter" && actions[activeIdx]) {
      e.preventDefault();
      actions[activeIdx].onSelect();
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-graphite/35 pt-[12vh] backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Tìm kiếm nhanh"
        className="animate-reticle-in w-full max-w-[600px] overflow-hidden rounded-lg bg-paper-50 shadow-elev-3"
        onKeyDown={handleKeyDown}
      >
        <div className="flex items-center gap-2.5 border-b border-paper-400 px-4 py-3">
          <Search className="h-4 w-4 text-graphite-3" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Nhảy tới tab, tìm nhân viên hoặc mở camera ESP32..."
            className="w-full bg-transparent text-[14px] text-graphite placeholder:text-graphite-3 focus:outline-none"
          />
          <kbd className="rounded-xs border border-paper-400 bg-paper-200 px-1.5 py-0.5 font-mono-num text-[10px] text-graphite-2">
            ESC
          </kbd>
        </div>
        <div className="max-h-[380px] overflow-y-auto py-2">
          {actions.length === 0 ? (
            <p className="px-4 py-8 text-center text-[13px] text-graphite-3">
              Không tìm thấy mục phù hợp với “{query}”
            </p>
          ) : (
            actions.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                onClick={item.onSelect}
                onMouseEnter={() => setActiveIdx(idx)}
                className={`flex w-full items-center justify-between px-4 py-2.5 text-left transition-colors ${idx === activeIdx ? "bg-paper-100 border-l-[3px] border-l-accent pl-[13px]" : ""
                  }`}
              >
                <div className="min-w-0">
                  <p className="truncate text-[13px] font-medium text-graphite">{item.title}</p>
                  {item.subtitle && <p className="truncate text-[12px] text-graphite-2">{item.subtitle}</p>}
                </div>
                <span className="ml-3 shrink-0 rounded-xs bg-paper-200 px-1.5 py-0.5 text-[10px] font-medium text-graphite-2">
                  {item.group}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}