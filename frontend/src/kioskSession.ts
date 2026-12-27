import { useCallback, useEffect, useRef, useState } from "react";
import { api, DeviceMode, PreviewSubMode } from "./api";
import { useToast } from "./optical";

export type ModeUpdate = (id: string, mode: DeviceMode) => void;

// One owner per mounted Kiosk, shared across single/grid WebSocket handoffs.
export function useKioskSession(visible: string[], onMode: ModeUpdate) {
  const toast = useToast();
  const [id] = useState(() => Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-"));
  const owned = useRef(new Map<string, symbol>());
  const [stopping, setStopping] = useState<string[]>([]);
  const finish = useCallback((code: string) => {
    setStopping(old => old.filter(x => x !== code));
  }, []);

  const stop = useCallback(async (code: string, release: boolean) => {
    const ticket = owned.current.get(code);
    if (release && !ticket) return;
    owned.current.delete(code);
    onMode(code, "IDLE");
    setStopping(old => [...old, code]);
    try {
      const reply = await api.sendDeviceCommand(code, {
        action: "SET_MODE", mode: "IDLE", kiosk_session: id, release,
      });
      if (owned.current.has(code)) return;
      if (reply.released === false) {
        const dev = (await api.listDevices()).find(d => d.device_id === code);
        if (dev && !owned.current.has(code)) onMode(code, dev.mode);
      } else if (reply.confirmed === false) {
        toast.push("warn", code + " chưa xác nhận dừng", "Kiểm tra kết nối rồi chọn Tạm dừng lần nữa.");
      }
    } catch {
      if (!owned.current.has(code)) {
        if (ticket) owned.current.set(code, ticket);
        toast.push("error", "Không gửi được lệnh dừng " + code, "Kiểm tra camera và thử lại.");
        const devices = await api.listDevices().catch(() => []);
        const dev = devices.find(d => d.device_id === code);
        if (dev && owned.current.get(code) === ticket) onMode(code, dev.mode);
      }
    } finally { finish(code); }
  }, [id, onMode, toast, finish]);

  const setMode = useCallback(async (code: string, mode: DeviceMode, submode?: PreviewSubMode) => {
    if (mode === "IDLE") return stop(code, false);
    const ticket = Symbol();
    const prev = owned.current.get(code);
    owned.current.set(code, ticket);
    try {
      await api.sendDeviceCommand(code, {
        action: "SET_MODE", mode, preview_submode: submode, kiosk_session: id,
      });
      if (owned.current.get(code) === ticket) onMode(code, mode);
      else if (!owned.current.has(code)) {
        // A tab could be hidden while the original POST was still in flight.
        await api.sendDeviceCommand(code, { action: "SET_MODE", mode: "IDLE", kiosk_session: id, release: true });
      }
    } catch (err) {
      if (owned.current.get(code) === ticket) {
        if (prev) owned.current.set(code, prev);
        else owned.current.delete(code);
      }
      throw err;
    }
  }, [id, onMode, stop]);

  const keys = JSON.stringify(visible);
  useEffect(() => {
    const keep = new Set<string>(JSON.parse(keys));
    for (const code of owned.current.keys()) if (!keep.has(code)) void stop(code, true);
  }, [keys, stop]);
  useEffect(() => {
    const leave = () => {
      for (const code of owned.current.keys()) void stop(code, true);
    };
    const hide = () => { if (document.hidden) leave(); };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", leave);
    window.addEventListener("kiosk:leave", leave);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("kiosk:leave", leave);
      leave();
    };
  }, [stop]);
  return {id, setMode, stopping};
}
