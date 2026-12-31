import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";

const AUTO_UPDATE_KEY = "signstudio.autoUpdate";
const SKIPPED_VERSION_KEY = "signstudio.skippedUpdateVersion";
const FIRST_CHECK_DELAY_MS = 8_000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

export const RELEASES_URL = "https://github.com/nguyentung164/sign-studio/releases";

export type UpdatePhase =
  | "idle"
  | "checking"
  | "upToDate"
  | "available"
  | "downloading"
  | "verifying"
  | "ready"
  | "installing";

interface DownloadProgress {
  received: number;
  total: number | null;
}

interface UpdateInfo {
  version: string;
  currentVersion: string;
  notes?: string;
  publishedAt?: string;
}

export function useAppUpdater(
  os: string | undefined,
  appOperation: RefObject<"batch" | "update" | null>,
) {
  const [currentVersion, setCurrentVersion] = useState<string | null>(null);
  const [autoUpdate, setAutoUpdateState] = useState(
    () => localStorage.getItem(AUTO_UPDATE_KEY) !== "false",
  );
  const autoUpdateRef = useRef(autoUpdate);
  const [phase, setPhase] = useState<UpdatePhase>("idle");
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastChecked, setLastChecked] = useState<Date | null>(null);
  const [installed, setInstalled] = useState(false);

  const active = useRef<{ resource: Update; downloaded: boolean; installed: boolean } | null>(null);
  const busy = useRef(false);

  useEffect(() => {
    getVersion().then(setCurrentVersion).catch(() => {});
  }, []);

  const download = useCallback(async (update: NonNullable<typeof active.current>) => {
    let received = 0;
    let total: number | null = null;
    setError(null);
    setPhase("downloading");
    setProgress({ received, total });
    try {
      await update.resource.download((event) => {
        if (event.event === "Started") total = event.data.contentLength || null;
        if (event.event === "Progress") received += event.data.chunkLength;
        if (event.event === "Finished") setPhase("verifying");
        setProgress({ received, total });
      }, { timeout: 5 * 60 * 1000 });
      update.downloaded = true;
      setPhase("ready");
    } catch (e) {
      setError(String(e));
      setPhase("available");
    }
  }, []);

  const runCheck = useCallback(async (manual: boolean): Promise<boolean> => {
    if (!os) return false;
    const previous = active.current;
    if (busy.current || appOperation.current === "update" || previous?.downloaded || (manual && previous)) {
      return previous !== null;
    }

    busy.current = true;
    if (manual) setError(null);
    setPhase("checking");
    try {
      const resource = await check({ timeout: 30_000 });
      setLastChecked(new Date());
      if (previous) await previous.resource.close().catch(() => {});
      active.current = null;
      setUpdateInfo(null);
      setProgress(null);
      setError(null);
      if (!resource) {
        setPhase(manual ? "upToDate" : "idle");
        return false;
      }

      if (localStorage.getItem(SKIPPED_VERSION_KEY) === resource.version) {
        if (!manual) {
          await resource.close().catch(() => {});
          setPhase("idle");
          return false;
        }
        localStorage.removeItem(SKIPPED_VERSION_KEY);
      }

      const update = { resource, downloaded: false, installed: false };
      active.current = update;
      setCurrentVersion(resource.currentVersion);
      setUpdateInfo({
        version: resource.version,
        currentVersion: resource.currentVersion,
        notes: resource.body,
        publishedAt: resource.date,
      });
      setPhase("available");
      if (!manual && autoUpdateRef.current) await download(update);
      return true;
    } catch (e) {
      if (manual) setError(String(e));
      setPhase(previous ? "available" : "idle");
      return false;
    } finally {
      busy.current = false;
    }
  }, [appOperation, download, os]);

  useEffect(() => {
    if (!autoUpdate || !os) return;
    const first = setTimeout(() => void runCheck(false), FIRST_CHECK_DELAY_MS);
    const interval = setInterval(() => void runCheck(false), CHECK_INTERVAL_MS);
    return () => {
      clearTimeout(first);
      clearInterval(interval);
    };
  }, [autoUpdate, os, runCheck]);

  const setAutoUpdate = (enabled: boolean) => {
    localStorage.setItem(AUTO_UPDATE_KEY, String(enabled));
    autoUpdateRef.current = enabled;
    setAutoUpdateState(enabled);
  };

  const downloadNow = async () => {
    const update = active.current;
    if (!update || update.downloaded || busy.current) return;
    busy.current = true;
    try {
      await download(update);
    } finally {
      busy.current = false;
    }
  };

  const skipVersion = () => {
    const update = active.current;
    if (!update || update.installed || busy.current || appOperation.current === "update") return;
    localStorage.setItem(SKIPPED_VERSION_KEY, update.resource.version);
    active.current = null;
    setUpdateInfo(null);
    setProgress(null);
    setError(null);
    setPhase("idle");
    void update.resource.close().catch(() => {});
  };

  const restartToUpdate = async () => {
    const update = active.current;
    if (!update?.downloaded || busy.current || appOperation.current) return;
    appOperation.current = "update";
    setError(null);
    setPhase("installing");
    try {
      if (!update.installed) {
        if (os === "windows") {
          // Tauri hands off to the installer, which closes and restarts the app.
          await update.resource.install({ restartAfterInstall: true });
          return;
        }
        await update.resource.install();
        update.installed = true;
        setInstalled(true);
        await update.resource.close().catch(() => {});
      }
      await relaunch();
    } catch (e) {
      appOperation.current = null;
      setError(String(e));
      setPhase("ready");
    }
  };

  return {
    currentVersion,
    autoUpdate,
    phase,
    update: updateInfo,
    progress,
    error,
    lastChecked,
    installed,
    setAutoUpdate,
    checkNow: () => runCheck(true),
    downloadNow,
    skipVersion,
    restartToUpdate,
  };
}

export type AppUpdaterState = ReturnType<typeof useAppUpdater>;
