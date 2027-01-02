import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef } from "react";
import type { AppDatabase, BatchJobRequest, DeviceInfo } from "../types";
import { api } from "./api";
import { explainError } from "./explainError";
import { useI18n } from "./i18n";

export interface InstallRecord {
  id: string;
  udid: string;
  name: string;
  sourceBundleId: string;
  bundleId: string;
  version: string;
  buildNumber: string;
  teamId: string;
  source: string;
  status: "installed" | "pending" | "uncertain" | "failed";
  expiresAt: string | null;
  updatedAt: string;
  automatic: boolean;
  renewable: boolean;
  job?: BatchJobRequest;
}

/** Takes the single slot for work on devices. Returns null while something else is running. */
export type ClaimOperation = () => (() => void) | null;

const RENEW_BEFORE = 48 * 3_600_000;
export const expiresSoon = (row: InstallRecord, now = Date.now()) =>
  row.status === "installed" && !!row.expiresAt && Date.parse(row.expiresAt) - now <= RENEW_BEFORE;

export const restoreInstall = (id: string) => invoke<BatchJobRequest>("restore_install", { id });
export const listHistory = () => invoke<InstallRecord[]>("list_history");
export const changeRenewal = (id: string, enabled: boolean) => invoke<void>("set_renewal", { id, enabled });
export const forgetInstall = (id: string) => invoke<void>("forget_install", { id });
export const renewalEvent = "signstudio:history-change";
const retryAfter = new Map<string, number>();
const reminded = new Set<string>();
let running = false;

export async function renew(id: string, automatic = false) {
  try {
    await invoke<void>("renew_install", { id, automatic });
  } finally {
    retryAfter.set(id, Date.now() + 60 * 60_000);
    window.dispatchEvent(new Event(renewalEvent));
  }
}

// Runs only while SignStudio is open. Rust checks device, team, build and every input again.
export function useRenewals(db: AppDatabase, devices: DeviceInfo[], busy: boolean, claim: ClaimOperation,
  refresh: () => Promise<unknown>, notify: (message: string, type?: "success" | "error") => void) {
  const { lang } = useI18n();
  const current = useRef({ db, busy, lang });
  current.current = { db, busy, lang };
  const connected = devices.filter(d => d.paired).map(d => d.udid).sort().join(",");
  useEffect(() => {
    if (!db.appleId || busy) return;
    let disposed = false;
    const check = async () => {
      if (running || disposed || current.current.busy) return;
      running = true;
      try {
        const rows = await listHistory();
        const expiring = rows.filter(row => expiresSoon(row));
        if (!expiring.length || disposed) return;
        const vi = current.current.lang === "vi";
        const available = await api.listDevices();
        // There is one notification at a time, so report everything together.
        const problems: string[] = [];
        const renewed: string[] = [];
        const waiting = expiring.filter(row => !reminded.has(row.id)
          && !(row.automatic && available.some(d => d.paired && d.udid === row.udid)));
        if (waiting.length) {
          waiting.forEach(row => reminded.add(row.id));
          const names = [...new Set(waiting.map(row => row.name))].join(", ");
          problems.push(vi ? `Sắp hết hạn: ${names}. Cắm máy rồi mở tab Thiết bị để gia hạn.`
            : `Expiring soon: ${names}. Connect the device and open Devices to renew.`);
        }
        const due = expiring.filter(row => row.automatic && row.teamId === current.current.db.appleId?.teamId &&
          (retryAfter.get(row.id) ?? 0) <= Date.now() && available.some(d => d.paired && d.udid === row.udid));
        for (const row of due) {
          if (disposed || current.current.busy) break;
          const release = claim();
          if (!release) break;
          try {
            await renew(row.id, true);
            await refresh();
            renewed.push(row.name);
          } catch (error) {
            problems.push(row.name + (vi ? " · Chờ gia hạn · " : " · Renewal paused · ") + explainError(error, current.current.lang));
          } finally { release(); }
        }
        if (renewed.length) problems.unshift((vi ? "Đã gia hạn " : "Renewed ") + renewed.join(", "));
        if (problems.length) notify(problems.join("\n"), problems.length > (renewed.length ? 1 : 0) ? "error" : "success");
      } catch (error) { notify(String(error), "error"); }
      finally { running = false; }
    };
    const timer = window.setTimeout(check, 4000);
    const interval = window.setInterval(check, 15 * 60_000);
    return () => { disposed = true; window.clearTimeout(timer); window.clearInterval(interval); };
  }, [connected, db.appleId?.teamId, db.appleId?.email, busy, claim, refresh, notify]);
}
