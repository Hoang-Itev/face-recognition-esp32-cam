import { useEffect, useRef, useState } from "react";
import { api, wsUrl } from "../api";

export default function KioskPage() {
  const [devices, setDevices] = useState<any[]>([]);
  const [deviceId, setDeviceId] = useState<string>("");
  const [mode, setMode] = useState<string>("IDLE");
  const [submode, setSubmode] = useState<"RECOG_TEST" | "SPOOF_TEST">("RECOG_TEST");
  const [flash, setFlash] = useState(0);
  const [fps, setFps] = useState(0);
  const [latency, setLatency] = useState(0);
  const [boxes, setBoxes] = useState<any[]>([]);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    api.listDevices().then((d) => {
      setDevices(d || []);
      if (d?.length) setDeviceId(d[0].device_id);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!deviceId) return;
    const ws = new WebSocket(wsUrl(`/ws/kiosk/${deviceId}`));
    ws.binaryType = "arraybuffer";
    let raf = 0;
    const draw = (jpeg: Uint8Array, overlay: any) => {
      const canvas = canvasRef.current; if (!canvas) return;
      const ctx = canvas.getContext("2d")!;
      const blob = new Blob([jpeg], { type: "image/jpeg" });
      const img = new Image();
      img.onload = () => {
        canvas.width = img.width; canvas.height = img.height;
        ctx.drawImage(img, 0, 0);
        (overlay?.boxes || []).forEach((b: any) => {
          ctx.strokeStyle = "#FF2D95"; ctx.lineWidth = 2;
          ctx.strokeRect(b.bbox[0], b.bbox[1], b.bbox[2] - b.bbox[0], b.bbox[3] - b.bbox[1]);
          if (b.employee_name) {
            ctx.fillStyle = "rgba(0,0,0,.6)";
            ctx.fillRect(b.bbox[0], b.bbox[1] - 22, 160, 20);
            ctx.fillStyle = "#fff"; ctx.font = "12px monospace";
            ctx.fillText(b.employee_name, b.bbox[0] + 4, b.bbox[1] - 6);
          }
        });
        setBoxes(overlay?.boxes || []);
        setFps(overlay?.fps || 0);
        setLatency(overlay?.latency_ms || 0);
      };
      img.src = URL.createObjectURL(blob);
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data === "string") return;
      const buf = new Uint8Array(ev.data);
      const jsonLen = new DataView(buf.buffer).getUint32(0, true);
      const json = new TextDecoder().decode(buf.slice(4, 4 + jsonLen));
      const jpeg = buf.slice(4 + jsonLen);
      try { draw(jpeg, JSON.parse(json)); } catch {}
    };
    const ping = setInterval(() => {
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: "ping", client_ts: Date.now() }));
    }, 2000);
    return () => { clearInterval(ping); cancelAnimationFrame(raf); ws.close(); };
  }, [deviceId]);

  const setModeCmd = async (m: string) => {
    if (!deviceId) return;
    await api.deviceCommand(deviceId, "SET_MODE", { mode: m });
    setMode(m);
  };
  const setFlashCmd = async (v: number) => {
    setFlash(v);
    if (deviceId) await api.deviceCommand(deviceId, "SET_FLASH", { flash_level: v });
  };

  return (
    <div className="tilt relative p-5 rounded-2xl bg-gradient-to-br from-smoke-750 to-smoke-800 border border-smoke-700" data-tilt="4">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-sm font-semibold">KIOSK / LIVE VIEW</h2>
        <div className="flex items-center gap-2">
          <select value={deviceId} onChange={(e) => setDeviceId(e.target.value)}
            className="bg-smoke-800 border border-smoke-700 rounded-lg px-3 py-1.5 text-xs">
            {devices.map((d) => <option key={d.id} value={d.device_id}>{d.name}</option>)}
          </select>
        </div>
      </div>

      <div className="grid grid-cols-[1fr_280px] gap-4">
        <div className="canvas-box aspect-video bg-black">
          <canvas ref={canvasRef} className="w-full h-full object-contain" />
        </div>

        <div className="flex flex-col gap-3">
          <div>
            <div className="text-[10px] tracking-[.18em] text-ash-500 font-bold mb-2">MODE</div>
            <div className="flex flex-wrap gap-1.5">
              {["IDLE", "LIVE_PREVIEW", "ATTENDANCE"].map((m) => (
                <button key={m} onClick={() => setModeCmd(m)}
                  className={`px-3 py-1.5 rounded-lg text-[11px] font-semibold transition ${
                    mode === m ? "bg-gradient-to-br from-neon-pink to-neon-orange text-white" : "bg-smoke-700 text-ash-400 hover:text-white"
                  }`}>{m}</button>
              ))}
            </div>
          </div>

          {mode === "LIVE_PREVIEW" && (
            <div>
              <div className="text-[10px] tracking-[.18em] text-ash-500 font-bold mb-2">SUB-MODE</div>
              <div className="flex gap-1.5">
                {(["RECOG_TEST", "SPOOF_TEST"] as const).map((s) => (
                  <button key={s} onClick={() => setSubmode(s)}
                    className={`flex-1 px-3 py-1.5 rounded-lg text-[11px] font-semibold transition ${
                      submode === s ? "bg-neon-cyan/20 border border-neon-cyan text-neon-cyan" : "bg-smoke-700 text-ash-400"
                    }`}>{s === "RECOG_TEST" ? "Test Nhận diện" : "Test Anti-Spoof"}</button>
                ))}
              </div>
            </div>
          )}

          <div>
            <div className="text-[10px] tracking-[.18em] text-ash-500 font-bold mb-2">FLASH · {flash}</div>
            <input type="range" min={0} max={255} value={flash}
              onChange={(e) => setFlashCmd(+e.target.value)}
              className="w-full accent-neon-pink" />
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div className="bg-white/[.03] border border-smoke-700 rounded-lg p-2.5">
              <div className="text-[8px] tracking-[.18em] text-ash-500 font-bold">FPS</div>
              <div className="text-lg font-bold font-mono text-neon-green">{fps}</div>
            </div>
            <div className="bg-white/[.03] border border-smoke-700 rounded-lg p-2.5">
              <div className="text-[8px] tracking-[.18em] text-ash-500 font-bold">LATENCY</div>
              <div className="text-lg font-bold font-mono text-neon-cyan">{latency}ms</div>
            </div>
          </div>

          <button onClick={() => api.deviceCommand(deviceId, "SNAPSHOT")}
            className="w-full px-3 py-2 rounded-lg bg-smoke-700 hover:bg-neon-pink/20 hover:text-neon-pink text-xs font-semibold transition">
            SNAPSHOT
          </button>
        </div>
      </div>
    </div>
  );
}