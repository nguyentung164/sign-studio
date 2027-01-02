import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api } from "./api";
import type { DeviceScan } from "../types";
import { autoSelectDevice, deviceReducer, type DeviceEvent } from "./deviceEvents";

/**
 * Devices appear as soon as the Apple service reports them. Selections survive a short disconnect,
 * for example while the user changes the cable. When only one paired device is connected, it is
 * selected automatically so the user can install in one click.
 */
export function useDevices(poll: boolean) {
  const [state, dispatch] = useReducer(deviceReducer, { devices: [], pending: [], service: null });
  const [scanning, setScanning] = useState(false);
  const [selected, setSelectedRaw] = useState<string[]>([]);
  const running = useRef<Promise<DeviceScan | null> | null>(null);
  const dropped = useRef(new Set<string>());
  const userCleared = useRef(false);
  const current = useRef(selected);
  current.current = selected;
  const { devices } = state;

  const setSelected = useCallback((update: string[] | ((previous: string[]) => string[])) => {
    setSelectedRaw((previous) => {
      const next = typeof update === "function" ? update(previous) : update;
      userCleared.current = next.length === 0 && previous.length > 0;
      return next;
    });
  }, []);

  useEffect(() => {
    const unlisten = listen<DeviceEvent>("signstudio:device", ({ payload }) => dispatch(payload));
    return () => void unlisten.then((stop) => stop());
  }, []);

  const refresh = useCallback(() => {
    running.current ??= (async () => {
      setScanning(true);
      try {
        const scan = await api.scanInstallDevices();
        dispatch({ kind: "scan", scan });
        return scan;
      } catch { return null; }
      finally { running.current = null; setScanning(false); }
    })();
    return running.current;
  }, []);

  useEffect(() => {
    if (devices.length === 0) {
      userCleared.current = false;
    }
    const present = new Set(devices.map((d) => d.udid));
    const lost = current.current.filter((id) => !present.has(id));
    const back = [...dropped.current].filter((id) => present.has(id));
    lost.forEach((id) => dropped.current.add(id));
    back.forEach((id) => dropped.current.delete(id));
    const reconciled = lost.length || back.length
      ? [...new Set([...current.current.filter((id) => present.has(id)), ...back])]
      : current.current;
    const auto = autoSelectDevice(devices, reconciled, userCleared.current);
    if (auto) {
      setSelectedRaw(auto);
    } else if (lost.length || back.length) {
      setSelectedRaw(reconciled);
    }
  }, [devices]);

  useEffect(() => {
    if (!poll) return;
    const interval = window.setInterval(() => void refresh(), 7000);
    return () => window.clearInterval(interval);
  }, [poll, refresh]);

  return { ...state, scanning, refresh, selected, setSelected };
}
