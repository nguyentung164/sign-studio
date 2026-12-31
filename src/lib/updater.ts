import { useCallback, useEffect, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";

const AUTO_UPDATE_KEY = "signstudio.autoUpdate";
const FIRST_CHECK_DELAY_MS = 8_000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

export type UpdatePhase =
  | "idle"
  | "checking"
  | "upToDate"
  | "downloading"
  | "ready"
  | "installing"
  | "error";

export interface AppUpdaterState {
  currentVersion: string | null;
  autoUpdate: boolean;
  phase: UpdatePhase;
  newVersion: string | null;
  notes: string | null;
  progress: number | null;
  error: string | null;
  lastChecked: Date | null;
  setAutoUpdate: (enabled: boolean) => void;
  checkNow: () => Promise<void>;
  restartToUpdate: () => Promise<void>;
}

/**
 * Silent in-app updater.
 * - Checks GitHub Releases (latest.json) shortly after launch and every 6 hours.
 * - Downloads the signed update in the background.
 * - macOS / Linux: installs immediately (replaces the app on disk while it keeps running),
 *   so the next launch is already the new version; "Restart" just applies it now.
 * - Windows: the installer must close the app, so it runs only when the user restarts
 *   (never in the middle of a signing/install job).
 */
export function useAppUpdater(os: string | undefined): AppUpdaterState {
  const [currentVersion, setCurrentVersion] = useState<string | null>(null);
  const [autoUpdate, setAutoUpdateState] = useState<boolean>(
    () => localStorage.getItem(AUTO_UPDATE_KEY) !== "false"
  );
  const [phase, setPhase] = useState<UpdatePhase>("idle");
  const [newVersion, setNewVersion] = useState<string | null>(null);
  const [notes, setNotes] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastChecked, setLastChecked] = useState<Date | null>(null);

  const updateRef = useRef<Update | null>(null);
  const installedRef = useRef(false);
  const busyRef = useRef(false);

  useEffect(() => {
    getVersion().then(setCurrentVersion).catch(() => {});
  }, []);

  const runCheck = useCallback(
    async (manual: boolean) => {
      if (busyRef.current || !os) return;
      // An update is already downloaded and waiting for restart
      if (updateRef.current && (phase === "ready" || phase === "installing")) return;
      busyRef.current = true;
      setError(null);
      if (manual) setPhase("checking");
      try {
        const update = await check({ timeout: 30_000 });
        setLastChecked(new Date());
        if (!update) {
          setPhase(manual ? "upToDate" : "idle");
          return;
        }
        updateRef.current = update;
        setNewVersion(update.version);
        setNotes(update.body ?? null);
        setPhase("downloading");
        setProgress(0);

        let total = 0;
        let received = 0;
        await update.download((event) => {
          if (event.event === "Started") {
            total = event.data.contentLength ?? 0;
          } else if (event.event === "Progress") {
            received += event.data.chunkLength;
            if (total > 0) setProgress(Math.min(100, Math.round((received / total) * 100)));
          } else if (event.event === "Finished") {
            setProgress(100);
          }
        });

        if (os !== "windows") {
          await update.install();
          installedRef.current = true;
        }
        setPhase("ready");
      } catch (e: unknown) {
        setLastChecked(new Date());
        // Background checks stay silent (offline, rate limit...); only surface manual errors
        if (manual) {
          setError(String(e));
          setPhase("error");
        } else {
          setPhase("idle");
        }
      } finally {
        busyRef.current = false;
      }
    },
    [os, phase]
  );

  const runCheckRef = useRef(runCheck);
  runCheckRef.current = runCheck;

  useEffect(() => {
    if (!autoUpdate || !os) return;
    const first = setTimeout(() => runCheckRef.current(false), FIRST_CHECK_DELAY_MS);
    const interval = setInterval(() => runCheckRef.current(false), CHECK_INTERVAL_MS);
    return () => {
      clearTimeout(first);
      clearInterval(interval);
    };
  }, [autoUpdate, os]);

  const setAutoUpdate = useCallback((enabled: boolean) => {
    localStorage.setItem(AUTO_UPDATE_KEY, String(enabled));
    setAutoUpdateState(enabled);
  }, []);

  const checkNow = useCallback(() => runCheckRef.current(true), []);

  const restartToUpdate = useCallback(async () => {
    const update = updateRef.current;
    if (!update) return;
    setPhase("installing");
    try {
      if (!installedRef.current) {
        // Windows: launches the installer in passive mode and exits the app
        await update.install();
        installedRef.current = true;
      }
      await relaunch();
    } catch (e: unknown) {
      setError(String(e));
      setPhase("error");
    }
  }, []);

  return {
    currentVersion,
    autoUpdate,
    phase,
    newVersion,
    notes,
    progress,
    error,
    lastChecked,
    setAutoUpdate,
    checkNow,
    restartToUpdate,
  };
}
