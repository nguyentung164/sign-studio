import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  CheckCircle2,
  Cloud,
  Download,
  Loader2,
  Play,
  RefreshCw,
  Settings,
  ShieldCheck,
  Sparkles,
  Terminal,
} from "lucide-react";
import { AppleAccountDialog } from "./components/AppleAccountDialog";
import { AppleIdPrompt } from "./components/AppleIdPrompt";
import { AppUpdateDialog } from "./components/AppUpdateDialog";
import { ConfirmationProvider, useConfirmation, useConfirmationChoice } from "./components/ConfirmationDialog";
import { DeviceDockPicker } from "./components/DeviceDockPicker";
import { LogDrawer } from "./components/LogDrawer";
import { WindowControls } from "./components/WindowControls";
import appLogo from "./assets/logo.png";
import { api } from "./lib/api";
import { installBatch } from "./lib/installBatch";
import {
  applyDeviceSelectionToQueue,
  attachQueueVariant,
  findQueueItemByPath,
  getDeviceAppStatus,
  getEnabledQueueItems,
  isStatusNeedingInstall,
  loadDeviceDisabledBundles,
  normalizeIpaPath,
  removeQueueVariant,
  saveDeviceSelection,
  setAllQueueItemsEnabled,
  switchQueueVariant,
  toggleQueueItemEnabled,
} from "./lib/ipaQueue";
import { useDevices } from "./lib/devices";
import { explainError } from "./lib/explainError";
import { useSplash } from "./lib/splash";
import { accountKey, alternateId, combineResults, deviceIssues, notificationOptions, usesTeamId } from "./lib/installPlan";
import { listHistory, renewalEvent, restoreInstall, useRenewals } from "./lib/renewals";
import { rememberIpa, toBaseIpa } from "./lib/baseIpas";
import { I18nProvider, useI18n } from "./lib/i18n";
import { useAppUpdater } from "./lib/updater";
import { DevicesPage } from "./pages/DevicesPage";
import { GithubBuilderPage } from "./pages/GithubBuilderPage";
import { SettingsPage } from "./pages/SettingsPage";
import { SignerPage } from "./pages/SignerPage";
import {
  isPersonalTeam,
  profileRenewalDue,
  createDefaultSigningOptions,
  type AppDatabase,
  type BatchJobResult,
  type PreflightIssue,
  type DeviceInfo,
  type DeviceProgress,
  type DeviceProgressEvent,
  type InstallGuidance,
  type InstalledAppInfo,
  type IpaInfo,
  type IpaImportReport,
  type JobProgressEvent,
  type LogEvent,
  type PlatformInfo,
  type QueueItem,
  type SigningOptions,
  type VaultCertificate,
} from "./types";

const keepNotificationsKey = "signstudio.keepNotifications";

type NavTab = "signer" | "devices" | "github" | "settings";

function SignStudioApp() {
  const { lang, setLang, t } = useI18n();
  const confirm = useConfirmation();
  const choose = useConfirmationChoice();
  const [activeTab, setActiveTab] = useState<NavTab>("signer");
  const [platformInfo, setPlatformInfo] = useState<PlatformInfo | null>(null);
  const [db, setDb] = useState<AppDatabase>({
    certificates: [],
    profiles: [],
    presets: [],
    ascConfig: null,
    appleId: null,
    autoCleanupAfterInstall: true,
    credentialMigrationPending: false,
  });
  const [keychainCerts, setKeychainCerts] = useState<VaultCertificate[]>([]);
  // macOS also finds Wi-Fi devices through Xcode, which does not announce them.
  const {
    devices, pending: pendingDevices, service: deviceService, scanning: scanningDevices, refresh: refreshDevices,
    selected: selectedDeviceUdids, setSelected: setSelectedDeviceUdids,
  } = useDevices(platformInfo?.os === "macos");

  const [queue, setQueueState] = useState<QueueItem[]>([]);
  const queueRef = useRef<QueueItem[]>([]);
  // Import requests can finish before React renders the previous queue change.
  const setQueue = useCallback((update: (previous: QueueItem[]) => QueueItem[]) => {
    queueRef.current = update(queueRef.current);
    setQueueState(queueRef.current);
  }, []);
  const [pendingIpaPaths, setPendingIpaPaths] = useState<string[]>([]);
  const pendingIpas = useRef(new Map<string, { path: string; requests: number }>());
  const [ipaImportReport, setIpaImportReport] = useState<IpaImportReport | null>(null);
  const ipaImport = useRef(Promise.resolve());
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [installResults, setInstallResults] = useState<Record<string, BatchJobResult>>({});
  const [installProgress, setInstallProgress] = useState<Record<string, Record<string, DeviceProgress>>>({});
  const [deviceAppsByUdid, setDeviceAppsByUdid] = useState<Record<string, InstalledAppInfo[]>>({});
  const [inventoryEpoch, setInventoryEpoch] = useState(0);
  const [guidance, setGuidance] = useState<InstallGuidance | null>(null);
  const singleDeviceUdid = selectedDeviceUdids.length === 1 ? selectedDeviceUdids[0] : null;
  const singleDeviceRef = useRef<string | null>(singleDeviceUdid);
  singleDeviceRef.current = singleDeviceUdid;
  const [readiness, setReadiness] = useState<{ issues: PreflightIssue[] | null; error: string | null }>({ issues: null, error: null });

  const [logs, setLogs] = useState<LogEvent[]>([]);
  const [logDrawerOpen, setLogDrawerOpen] = useState(false);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [toast, setToast] = useState<{ msg: string; type: "success" | "error" } | null>(null);

  const appOperation = useRef<"batch" | "update" | null>(null);
  const updater = useAppUpdater(platformInfo?.os, appOperation);
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false);
  const [appleDialogOpen, setAppleDialogOpen] = useState(false);
  const [appleSessionExpired, setAppleSessionExpired] = useState(false);
  const appleConnected = !!(db.appleId || db.ascConfig);
  const appleAccount = accountKey(db);
  const cancelBatch = useRef(false);
  const sessionAnswer = useRef<((renewed: boolean) => void) | null>(null);
  const [stopping, setStopping] = useState(false);
  const previousAppleAccount = useRef(appleAccount);

  const checkForUpdate = async () => {
    if (await updater.checkNow()) setUpdateDialogOpen(true);
  };

  const notify = useCallback((message: string, type: "success" | "error" = "success") => {
    const msg = type === "error" ? explainError(message, lang) : message;
    setToast({ msg, type });
    setTimeout(() => {
      setToast((cur) => (cur?.msg === msg ? null : cur));
    }, type === "error" ? 9000 : 4000);
  }, [lang]);

  /** Renewals and installs share one slot, so they never touch the same device or account together. */
  const claimOperation = useCallback(() => {
    if (appOperation.current) return null;
    appOperation.current = "batch";
    cancelBatch.current = false;
    setIsRunning(true);
    return () => {
      appOperation.current = null;
      setIsRunning(false);
      setStopping(false);
    };
  }, []);

  /** Opens the sign-in dialog. Resolves to true when the user signed in again. */
  const reconnectApple = useCallback(() => new Promise<boolean>((resolve) => {
    sessionAnswer.current = resolve;
    setAppleSessionExpired(true);
    setAppleDialogOpen(true);
  }), []);

  const allCertificates = useMemo(
    () => [...db.certificates, ...keychainCerts],
    [db.certificates, keychainCerts]
  );

  const refreshVault = useCallback(async () => {
    const [database, kc, info] = await Promise.all([
      api.getDatabase(),
      api.listKeychainCerts().catch(() => [] as VaultCertificate[]),
      api.getPlatformInfo(),
    ]);
    setDb(database);
    setKeychainCerts(kc);
    setPlatformInfo(info);

    // Reconcile any queued jobs referencing a deleted cert/profile
    const validCertIds = new Set([...database.certificates, ...kc].map((c) => c.id));
    const validProfileIds = new Set(database.profiles.map((p) => p.id));
    setQueue((prev) =>
      prev.map((item) => {
        const certMissing = item.options.certId && !validCertIds.has(item.options.certId);
        const profMissing = item.options.profileId && !validProfileIds.has(item.options.profileId);
        if (!certMissing && !profMissing) return item;
        return {
          ...item,
          options: {
            ...item.options,
            certId: certMissing ? null : item.options.certId,
            profileId: profMissing ? null : item.options.profileId,
          },
        };
      })
    );
    return database;
  }, [setQueue]);

  useRenewals(db, devices, isRunning || updater.phase === "installing", claimOperation, refreshVault, notify);

  const invalidateResult = useCallback(async (id: string) => {
    setInstallResults((prev) => {
      if (!(id in prev)) return prev;
      const { [id]: _removed, ...next } = prev;
      return next;
    });
    setInstallProgress((prev) => {
      if (!(id in prev)) return prev;
      const { [id]: _removed, ...next } = prev;
      return next;
    });
    await api.invalidateRetry(id).catch((error: unknown) => notify(String(error), "error"));
  }, [notify]);

  // Signing files and team-specific Bundle IDs of one account do not work with another.
  useEffect(() => {
    const previous = previousAppleAccount.current;
    previousAppleAccount.current = appleAccount;
    if (previous === appleAccount) return;
    for (const item of queueRef.current) void invalidateResult(item.jobId);
    setQueue((queued) => queued.map((item) => {
      const teamSpecific = usesTeamId(item);
      return { ...item, manualSigning: false, status: "queued", stage: "ready", message: t("ready"), percent: 0, outputIpa: null,
        options: { ...item.options, certId: null, profileId: null, keychainIdentity: null,
        ...(teamSpecific && { bundleIdMode: "preserve_original", customBundleId: null }) } };
    }));
  }, [appleAccount, invalidateResult, setQueue, t]);

  const vaultTask = useRef<ReturnType<typeof refreshVault> | null>(null);
  const openVault = () => (vaultTask.current ??= refreshVault());
  const revealed = useSplash([
    { label: t("splash_vault"), message: t("splash_vault_run"), run: async () => { await openVault(); return { label: t("splash_vault") }; } },
    { label: t("splash_apple"), message: t("splash_apple_run"), run: async () => {
      const database = await openVault();
      const connected = !!(database.appleId || database.ascConfig);
      return { label: t(connected ? "splash_apple_on" : "splash_apple_off"), note: !connected };
    } },
    { label: t("splash_devices"), message: t("splash_devices_run"), run: async () => {
      const scan = await refreshDevices();
      if (!scan?.devices.length) return { label: t(scan?.usbServiceAvailable === false ? "splash_devices_service" : "splash_devices_none"), note: true };
      return { label: scan.devices.length === 1 ? scan.devices[0].name : `${scan.devices.length} ${t("btn_devices_unit")}` };
    } },
  ], t("splash_ready"));

  // Subscribe to realtime Rust events (logs & job progress)
  useEffect(() => {
    const unlistenLog = listen<LogEvent>("signstudio:log", (event) => {
      setLogs((prev) => [...prev.slice(-800), event.payload]);
    });
    const unlistenProg = listen<JobProgressEvent>("signstudio:job-progress", (event) => {
      const p = event.payload;
      setQueue((prev) =>
        prev.map((item) =>
          item.jobId === p.jobId
            ? {
                ...item,
                status: p.status,
                stage: p.stage,
                percent: p.percent,
                message: p.message,
                outputIpa: p.outputIpa ?? item.outputIpa,
              }
            : item
        )
      );
    });
    const unlistenDevice = listen<DeviceProgressEvent>("signstudio:device-progress", ({ payload }) => {
      setInstallProgress((previous) => ({
        ...previous, [payload.jobId]: { ...previous[payload.jobId], [payload.udid]: payload.progress },
      }));
    });
    return () => {
      unlistenDevice.then((unlisten) => unlisten());
      unlistenLog.then((fn) => fn());
      unlistenProg.then((fn) => fn());
    };
  }, [setQueue]);

  const handleAddIpas = useCallback(
    async (paths: string[]) => {
      const publishPending = () => setPendingIpaPaths(Array.from(pendingIpas.current.values(), ({ path }) => path));
      const findByPath = (key: string) => findQueueItemByPath(queueRef.current, key);
      const beginPending = (path: string, key: string) => {
        const entry = pendingIpas.current.get(key);
        if (entry) entry.requests++;
        else pendingIpas.current.set(key, { path, requests: 1 });
      };
      const requests = paths.map((path) => {
        const key = normalizeIpaPath(path);
        const pending = !findByPath(key);
        if (pending) beginPending(path, key);
        return { path, key, pending };
      });
      if (requests.some(({ pending }) => pending)) publishPending();

      const defaultDistCert = appleConnected ? null :
        allCertificates.find((c) => c.certType === "Distribution")?.id ??
        allCertificates[0]?.id ??
        null;
      const defaultPushProfile = appleConnected ? null :
        db.profiles.find((p) => p.apsEnvironment === "production")?.id ??
        db.profiles[0]?.id ??
        null;

      const result: Omit<IpaImportReport, "id"> = { added: 0, duplicates: [], failures: [] };

      const inspect = async ({ path, key, pending }: (typeof requests)[number]) => {
        try {
          const samePath = findByPath(key);
          if (samePath) {
            result.duplicates.push({ jobId: samePath.jobId, kind: "same_path", path });
            return;
          }
          if (!pending) {
            beginPending(path, key);
            pending = true;
            publishPending();
          }
          const ipa = await api.inspectIpa(path);
          if (!ipa.isEncrypted) rememberIpa(toBaseIpa(ipa));
          const queuedDuringInspection = findByPath(key);
          if (queuedDuringInspection) {
            result.duplicates.push({ jobId: queuedDuringInspection.jobId, kind: "same_path", path });
            return;
          }
          const normBundle = ipa.bundleId.toLowerCase();
          const existing = queueRef.current.find((item) => item.ipa.bundleId.toLowerCase() === normBundle);
          if (existing) {
            setQueue((previous) => previous.map((item) =>
              item.jobId !== existing.jobId ? item : attachQueueVariant(item, ipa, t("ready"), false)
            ));
            result.duplicates.push({ jobId: existing.jobId, kind: "same_bundle", ipa });
            return;
          }

          const matchedPreset = db.presets.find((pr) => pr.matchBundleId === ipa.bundleId);
          const rawOptions = matchedPreset
            ? { ...matchedPreset.options }
            : createDefaultSigningOptions(ipa, defaultDistCert, defaultPushProfile);
          // Reconcile stale certId/profileId from saved presets if they were deleted from Vault
          const options: SigningOptions = {
            ...rawOptions,
            keychainIdentity: appleConnected ? null : rawOptions.keychainIdentity,
            certId:
              !appleConnected && rawOptions.certId && allCertificates.some((c) => c.id === rawOptions.certId)
                ? rawOptions.certId
                : defaultDistCert,
            profileId:
              !appleConnected && rawOptions.profileId && db.profiles.some((p) => p.id === rawOptions.profileId)
                ? rawOptions.profileId
                : defaultPushProfile,
          };

          const activeUdid = singleDeviceRef.current;
          const item: QueueItem = {
            jobId: crypto.randomUUID(),
            enabled: !(activeUdid && loadDeviceDisabledBundles(activeUdid).has(ipa.bundleId.toLowerCase())),
            ipa,
            variants: [ipa],
            options,
            status: "queued",
            stage: "ready",
            percent: 0,
            message: t("ready"),
            outputIpa: null,
          };
          // Repeat the last choice, so every mod of this user keeps its notifications.
          if (!matchedPreset && appleConnected && !isPersonalTeam(db.appleId) && localStorage.getItem(keepNotificationsKey) === "true"
            && ipa.plugins.some((plugin) => plugin.isNotification)) {
            item.options = { ...options, ...notificationOptions(item, true) };
          }
          setQueue((previous) => [...previous, item]);
          if (!result.added && !appOperation.current) setSelectedJobId(item.jobId);
          result.added++;
        } catch (e: unknown) {
          result.failures.push({ path, error: String(e) });
        } finally {
          if (pending) {
            const entry = pendingIpas.current.get(key);
            if (entry && --entry.requests === 0) pendingIpas.current.delete(key);
            publishPending();
          }
        }
      };

      // Pickers and drag-and-drop share one reader. Every pending path is already visible.
      const importFiles = ipaImport.current.then(async () => {
        for (const request of requests) await inspect(request);
        if (requests.length) {
          if (result.duplicates.length > 0 || result.failures.length > 0) {
            setIpaImportReport((previous) => ({ id: (previous?.id ?? 0) + 1, ...result }));
            if (!result.added && result.duplicates.length > 0 && !appOperation.current) {
              setSelectedJobId(result.duplicates[0].jobId);
            }
          } else {
            setIpaImportReport(null);
          }
        }
      });
      ipaImport.current = importFiles;
      await importFiles;
    },
    [allCertificates, appleConnected, db.appleId, db.profiles, db.presets, setQueue, t]
  );

  const switchQueuedIpa = (jobId: string, ipa: IpaInfo) => {
    if (appOperation.current) return false;
    const existing = queueRef.current.find((item) => item.jobId === jobId);
    if (!existing) return false;
    const { changed } = switchQueueVariant(existing, ipa, t("ready"));
    if (!changed) {
      setSelectedJobId(jobId);
      return false;
    }
    setQueue((previous) => previous.map((item) =>
      item.jobId !== jobId ? item : switchQueueVariant(item, ipa, t("ready")).item
    ));
    void invalidateResult(jobId);
    setSelectedJobId(jobId);
    return true;
  };

  const removeQueuedVariant = (jobId: string, path: string) => {
    if (appOperation.current) return;
    const existing = queueRef.current.find((item) => item.jobId === jobId);
    if (!existing) return;
    const { removed, switched } = removeQueueVariant(existing, path, t("ready"));
    if (!removed) return;
    setQueue((previous) => previous.map((item) =>
      item.jobId !== jobId ? item : removeQueueVariant(item, path, t("ready")).item
    ));
    if (switched) void invalidateResult(jobId);
  };

  const dismissJobDuplicateNotice = (jobId: string) => {
    setIpaImportReport((previous) => {
      if (!previous) return null;
      const duplicates = previous.duplicates.filter((duplicate) => duplicate.jobId !== jobId);
      if (duplicates.length === 0 && previous.failures.length === 0) return null;
      return { ...previous, duplicates };
    });
  };

  const handleToggleJobEnabled = (jobId: string) => {
    if (isRunning) return;
    setQueue((previous) => {
      const next = toggleQueueItemEnabled(previous, jobId);
      if (singleDeviceRef.current) saveDeviceSelection(singleDeviceRef.current, next);
      return next;
    });
  };

  const handleSetAllJobsEnabled = (enabled: boolean) => {
    if (isRunning) return;
    setQueue((previous) => {
      const next = setAllQueueItemsEnabled(previous, enabled);
      if (singleDeviceRef.current) saveDeviceSelection(singleDeviceRef.current, next);
      return next;
    });
  };

  const teamId = db.appleId?.teamId ?? db.ascConfig?.teamId ?? undefined;
  const activeDeviceApps = singleDeviceUdid ? deviceAppsByUdid[singleDeviceUdid] : undefined;

  const handleSelectNeededJobs = () => {
    if (isRunning || !activeDeviceApps) return;
    setQueue((previous) => {
      const next = previous.map((item) => ({
        ...item,
        enabled: isStatusNeedingInstall(getDeviceAppStatus(item, activeDeviceApps, teamId)),
      }));
      if (singleDeviceRef.current) saveDeviceSelection(singleDeviceRef.current, next);
      return next;
    });
  };

  // Apply remembered per-device IPA selection when switching between devices.
  useEffect(() => {
    if (!singleDeviceUdid) return;
    const disabled = loadDeviceDisabledBundles(singleDeviceUdid);
    setQueue((previous) => applyDeviceSelectionToQueue(previous, disabled));
  }, [singleDeviceUdid, setQueue]);

  // Keep installed apps inventory fresh for the selected paired device so cards show live status.
  const singlePairedDevice = useMemo(
    () => (singleDeviceUdid ? devices.find((d) => d.udid === singleDeviceUdid && d.paired) ?? null : null),
    [devices, singleDeviceUdid]
  );
  useEffect(() => {
    if (!singlePairedDevice) return;
    let active = true;
    const udid = singlePairedDevice.udid;
    void api.listDeviceApps(udid).then(
      (apps) => {
        if (active) setDeviceAppsByUdid((prev) => ({ ...prev, [udid]: apps }));
      },
      () => {},
    );
    return () => { active = false; };
  }, [singlePairedDevice?.udid, inventoryEpoch]);

  // A built IPA takes the place of the same app in the queue and keeps its options and previous variants.
  const handleAddBuiltIpa = async (path: string) => {
    const ipa = await api.inspectIpa(path);
    const existing = queueRef.current.find((item) => item.ipa.bundleId.toLowerCase() === ipa.bundleId.toLowerCase());
    if (existing && !appOperation.current) {
      setQueue((previous) => previous.map((item) =>
        item.jobId !== existing.jobId ? item : { ...attachQueueVariant(item, ipa, t("ready"), true), enabled: true }
      ));
      void invalidateResult(existing.jobId);
      setSelectedJobId(existing.jobId);
    } else {
      await handleAddIpas([path]);
    }
    setActiveTab("signer");
  };

  // Native OS drag-and-drop
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent(async (event) => {
        if (!active) return;
        if (event.payload.type === "over" || event.payload.type === "enter") {
          setIsDraggingOver(true);
        } else if (event.payload.type === "leave") {
          setIsDraggingOver(false);
        } else if (event.payload.type === "drop") {
          setIsDraggingOver(false);
          if (appOperation.current) return;
          const paths = event.payload.paths;
          const ipas = paths.filter((p) => p.toLowerCase().endsWith(".ipa"));
          const profiles = paths.filter((p) => p.toLowerCase().endsWith(".mobileprovision"));
          const tweaks = paths.filter((p) => {
            const l = p.toLowerCase();
            return l.endsWith(".deb") || l.endsWith(".dylib") || l.endsWith(".zip");
          });

          if (ipas.length > 0) {
            setAppleDialogOpen(false);
            setActiveTab("signer");
            await handleAddIpas(ipas);
          }
          if (profiles.length > 0) {
            for (const pf of profiles) {
              try {
                await api.importProfile(pf);
              } catch (e: unknown) {
                notify(String(e), "error");
              }
            }
            await refreshVault();
            notify(
              lang === "vi"
                ? `Đã nhập ${profiles.length} hồ sơ cấp phép`
                : `Imported ${profiles.length} provisioning profile(s)`,
              "success"
            );
          }
          if (tweaks.length > 0 && selectedJobId) {
            void invalidateResult(selectedJobId);
            const newTweaks = tweaks.map((p) => {
              const name = p.split(/[\\/]/).pop() || p;
              const kind = name.split(".").pop()?.toLowerCase() || "dylib";
              return { path: p, name, kind };
            });
            setQueue((prev) =>
              prev.map((item) => {
                if (item.jobId !== selectedJobId) return item;
                const existingTweakPaths = new Set(
                  item.options.tweaks.map((tw) => tw.path.trim().toLowerCase())
                );
                const uniqueTweaks = newTweaks.filter(
                  (tw) => !existingTweakPaths.has(tw.path.trim().toLowerCase())
                );
                return {
                  ...item, status: "queued", message: t("ready"), outputIpa: null, stage: "ready", percent: 0,
                  options: {
                    ...item.options,
                    tweaks: [...item.options.tweaks, ...uniqueTweaks],
                  },
                };
              })
            );
            notify(
              lang === "vi"
                ? `Đã thêm ${newTweaks.length} tweak vào IPA đang chọn`
                : `Added ${newTweaks.length} tweak(s) to selected IPA`,
              "success"
            );
          }
        }
      })
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, [handleAddIpas, invalidateResult, lang, notify, refreshVault, selectedJobId, setQueue, t]);

  const handleRemoveJob = (jobId: string) => {
    if (isRunning) return;
    void invalidateResult(jobId);
    setQueue((prev) => {
      const next = prev.filter((q) => q.jobId !== jobId);
      if (selectedJobId === jobId) {
        setSelectedJobId(next[0]?.jobId ?? null);
      }
      return next;
    });
  };

  const handleClearCompleted = () => {
    if (isRunning) return;
    queue.filter((item) => item.status === "success").forEach((item) => void invalidateResult(item.jobId));
    setQueue((prev) => {
      const next = prev.filter((q) => q.status !== "success");
      if (selectedJobId && !next.some((q) => q.jobId === selectedJobId)) {
        setSelectedJobId(next[0]?.jobId ?? null);
      }
      return next;
    });
  };

  const handleUpdateOptions = (jobId: string, patch: Partial<SigningOptions>) => {
    if (isRunning) return;
    void invalidateResult(jobId);
    const source = patch.certId || patch.profileId || patch.keychainIdentity ? true
      : patch.certId === null && patch.profileId === null ? false : undefined;
    setQueue((prev) =>
      prev.map((item) =>
        item.jobId === jobId
          ? { ...item, manualSigning: source ?? item.manualSigning, options: { ...item.options, ...patch },
            status: "queued", stage: "ready", outputIpa: null, message: t("ready"), percent: 0 }
          : item
      )
    );
  };

  const handleApplyOptionsToAll = (src: SigningOptions) => {
    if (isRunning) return;
    const manualSigning = queue.find((item) => item.options === src)?.manualSigning;
    queue.forEach((item) => void invalidateResult(item.jobId));
    setQueue((prev) =>
      prev.map((item) => ({
        ...item, manualSigning, status: "queued", stage: "ready", outputIpa: null, message: t("ready"), percent: 0,
        options: {
          ...item.options,
          signingMode: src.signingMode,
          certId: appleConnected && !manualSigning ? null : src.certId,
          profileId: appleConnected && !manualSigning ? null : src.profileId,
          bundleIdMode: src.bundleIdMode,
          keepNotifications: src.keepNotifications,
          enableFileSharing: src.enableFileSharing,
          removeSupportedDevices: src.removeSupportedDevices,
          removeWatchApp: src.removeWatchApp,
          fixKeychainGroups: src.fixKeychainGroups,
          ignorePreflightErrors: src.ignorePreflightErrors,
          hookFramework: src.hookFramework,
          uploadChunkMb: src.uploadChunkMb,
          autoReplaceMismatched: src.autoReplaceMismatched,
          outputDir: src.outputDir,
        },
      }))
    );
    notify(
      lang === "vi"
        ? "Đã áp dụng cấu hình ký cho toàn bộ hàng đợi"
        : "Applied signing settings to all queued IPAs",
      "success"
    );
  };

  const handleToggleDevice = (udid: string) => {
    if (isRunning) return;
    setSelectedDeviceUdids((prev) =>
      prev.includes(udid) ? prev.filter((u) => u !== udid) : [...prev, udid]
    );
  };

  const selectedItem = queue.find((q) => q.jobId === selectedJobId) ?? queue[0] ?? null;
  const selectedIpa = selectedItem?.ipa;
  const selectedOptions = selectedItem?.options;
  const selectedDevices = useMemo(
    () => devices.filter((device) => selectedDeviceUdids.includes(device.udid)),
    [devices, selectedDeviceUdids]
  );

  const checkJob = useCallback(async (ipa: QueueItem["ipa"], options: SigningOptions) => {
    const issues = await api.preflightJob(ipa, options, selectedDeviceUdids);
    for (const device of selectedDevices) issues.push(...deviceIssues(ipa, options, device));
    return issues;
  }, [selectedDevices, selectedDeviceUdids]);

  useEffect(() => {
    setGuidance(null);
    if (!selectedIpa || !selectedOptions) return;
    let current = true;
    setReadiness({ issues: null, error: null });
    const timer = window.setTimeout(async () => {
      try {
        const issues = await checkJob(selectedIpa, selectedOptions);
        if (!current) return;
        setReadiness({ issues, error: null });
        // With an Apple ID, installs fetch a fresh profile instead of reusing one that may expire soon.
        const suggestPair = !(db.appleId && selectedDeviceUdids.length > 0)
          && issues.some(({ code }) => code.startsWith("profile_") || code.startsWith("cert_"));
        if (selectedDeviceUdids.length === 0 && !suggestPair) return;
        const suggestions = await api.installGuidance(selectedIpa, selectedOptions, selectedDeviceUdids, suggestPair)
          .catch(() => null);
        if (current) setGuidance(suggestions);
      } catch (error) {
        if (current) setReadiness({ issues: null, error: String(error) });
      }
    }, 140);
    return () => { current = false; window.clearTimeout(timer); };
  }, [selectedIpa, selectedOptions, checkJob, selectedDeviceUdids, db.profiles, db.appleId, allCertificates]);

  const renewalDue = (item: QueueItem) =>
    !!db.appleId && profileRenewalDue(db.profiles.find(({ id }) => id === item.options.profileId), isPersonalTeam(db.appleId));

  const publish = (result: BatchJobResult) => {
    window.dispatchEvent(new Event(renewalEvent));
    const error = result.error ?? result.devices.find((device) => device.error)?.error;
    setInstallResults((previous) => ({ ...previous, [result.jobId]: result }));
    setQueue((prev) => prev.map((item) => item.jobId === result.jobId ? {
      ...item, status: error ? "error" : "success", percent: 100, outputIpa: result.outputIpa,
      message: error || t("install_succeeded"), stage: error ? "error" : "done",
    } : item));
  };

  const handleRunBatch = async (only?: QueueItem, targets = selectedDevices) => {
    if (!only && pendingIpas.current.size) return;
    const jobs = only ? [only] : getEnabledQueueItems(queue);
    const release = jobs.length ? claimOperation() : null;
    if (!release) return;
    try {
      const outcomes = await installBatch({
        api, listHistory, db, jobs, devices: targets, results: installResults, explicit: !!only, t, publish,
        cancelled: () => cancelBatch.current,
        invalidate: invalidateResult,
        explain: (error) => explainError(error, lang),
        confirm: (title, message, label = "install_continue") => confirm({ title, message, tone: "warning", confirmLabel: t(label) }),
        chooseDestination: async (title, installedId, separateId) => {
          const choice = await choose({
            title,
            message: `${t("install_choose_destination")}\n\n${t("install_overwrite")} · ${installedId}\n${t("install_copy")} · ${separateId}`,
            confirmLabel: t("install_overwrite"),
            alternateLabel: t("install_copy"),
          });
          return choice === "confirm" ? "update" : choice === "alternate" ? "separate" : "cancel";
        },
        reconnect: reconnectApple,
        update: (id, patch) => {
          setSelectedJobId(id);
          setQueue((prev) => prev.map((item) => item.jobId === id ? { ...item, ...patch } : item));
        },
      });
      const failed = outcomes.find((r) => r.error || r.devices.some((d) => d.error));
      if (failed) {
        setSelectedJobId(failed.jobId);
        setActiveTab("signer");
        setLogDrawerOpen(false);
      }
      const counts = outcomes.flatMap((r) => r.devices.length
        ? r.devices.filter((d) => targets.some((target) => target.udid === d.udid)).map((d) => !d.error) : [!r.error]);
      notify(cancelBatch.current ? t("install_paused") : !outcomes.length ? t("install_completed_all")
        : `${t("install_batch_completed")} ${counts.filter(Boolean).length}/${counts.length}`, failed ? "error" : "success");
    } catch (error: unknown) {
      notify(String(error), "error");
    } finally {
      setInventoryEpoch((n) => n + 1);
      try { await refreshVault(); } catch (error) { notify(String(error), "error"); }
      release();
    }
  };

  const handleRetryInstallation = async (item: QueueItem, udids: string[], replace: boolean, verifyFirst: boolean) => {
    const release = claimOperation();
    if (!release) return;
    const settled: string[] = [];
    const markSettled = (result: BatchJobResult): BatchJobResult => ({ ...result, devices: result.devices.map((device) =>
      settled.includes(device.udid) ? { ...device, error: null, conflict: false, verifyFirst: false, stoppedAt: null } : device) });
    try {
      const bundle = item.options.signingMode !== "normal_install" && item.options.bundleIdMode === "custom"
        ? item.options.customBundleId : item.ipa.bundleId;
      if (verifyFirst && !replace) {
        // The device may already show that the earlier attempt succeeded.
        for (const udid of udids) {
          if (!await api.syncHistory(udid).catch(() => null)) continue;
          const rows = (await listHistory()).filter((row) => row.udid === udid && row.bundleId === bundle);
          if (rows.length && rows.every((row) => row.status === "installed")) settled.push(udid);
        }
        const previous = installResults[item.jobId];
        if (settled.length && previous) {
          publish(markSettled(previous));
          udids = udids.filter((udid) => !settled.includes(udid));
          if (!udids.length) { notify(t("install_verified")); return; }
        }
      }
      if (replace || verifyFirst) {
        const names = await Promise.all(udids.map(async (id) => {
          const name = devices.find((device) => device.udid === id)?.name ?? "";
          const inventory = await api.listDeviceApps(id).catch(() => null);
          const present = inventory?.find((app) => app.bundleId === bundle);
          const info = present ? `${present.version} (${present.buildNumber || "?"})` : t("install_uncertain");
          return `${name} · …${id.slice(-6)} · ${info}`;
        }));
        if (cancelBatch.current) return;
        const action = t(replace ? "install_replace" : "install_retry");
        const confirmed = await confirm({
          title: action,
          message: `${item.ipa.displayName} · ${bundle}
${names.join("\n")}

${t(replace ? "install_replace_confirm" : "install_verify_confirm")}`,
          confirmLabel: action,
          tone: replace ? "danger" : "warning",
        });
        if (!confirmed) return;
      }
      if (cancelBatch.current) return;
      const result = await api.retryInstallation(item.jobId, udids, replace);
      publish(markSettled(combineResults(result, installResults[item.jobId]?.devices ?? [])));
    } catch (error: unknown) {
      notify(String(error), "error");
    } finally {
      setInventoryEpoch((n) => n + 1);
      release();
    }
  };

  const handleSavePreset = async (
    name: string,
    matchBundleId: string,
    options: SigningOptions
  ) => {
    await api.savePreset({
      id: crypto.randomUUID(),
      name,
      matchBundleId,
      options,
      createdAt: new Date().toISOString(),
    });
    await refreshVault();
    notify(
      lang === "vi"
        ? `Đã lưu preset "${name}" cho ${matchBundleId}`
        : `Saved preset "${name}" for ${matchBundleId}`,
      "success"
    );
  };

  // Active selected profile for UDID warning checks in Dock & Devices table
  // With Apple connected, installs pick or create a profile that includes the device.
  const activeProfile = appleConnected && !selectedItem?.manualSigning ? null : db.profiles.find((p) => p.id === selectedItem?.options.profileId) ?? null;

  const enabledQueue = useMemo(() => getEnabledQueueItems(queue), [queue]);
  const noDeviceNeededAll =
    enabledQueue.length > 0 &&
    enabledQueue.every(
      (q) =>
        q.options.signingMode === "export_ipa" ||
        (q.options.signingMode === "ad_hoc_sign" && selectedDeviceUdids.length === 0)
    );
  const canRun =
    !isRunning && updater.phase !== "installing" && !pendingIpaPaths.length && enabledQueue.length > 0 &&
    (noDeviceNeededAll || selectedDeviceUdids.length > 0);
  const errorLogCount = logs.filter((l) => l.level === "error").length;
  const isDesktop = isTauri();
  const desktopOs = platformInfo?.os ?? (navigator.userAgent.includes("Macintosh")
    ? "macos"
    : navigator.userAgent.includes("Windows") ? "windows" : "linux");
  const hasMacWindowButtons = isDesktop && desktopOs === "macos";

  const navItems: { id: NavTab; label: string; badge?: number; accentBadge?: boolean }[] = [
    { id: "signer", label: t("nav_signer"), badge: queue.length || undefined },
    {
      id: "devices",
      label: t("nav_devices"),
      badge: devices.length || undefined,
      accentBadge: devices.length > 0,
    },
    { id: "github", label: t("nav_github") },
  ];

  const navRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const nav = navRef.current;
    const place = () => {
      const pill = nav?.querySelector<HTMLElement>(".nav-pill");
      const button = nav?.querySelector<HTMLElement>("[aria-current=page]");
      if (!pill) return;
      pill.style.opacity = button ? "1" : "0";
      if (button) { pill.style.width = `${button.offsetWidth}px`; pill.style.transform = `translateX(${button.offsetLeft}px)`; }
    };
    place();
    const observer = new ResizeObserver(place);
    if (nav) observer.observe(nav);
    return () => observer.disconnect();
  }, [activeTab, lang, queue.length, devices.length]);

  const toastView = toast && (
    <div
      key={toast.msg}
      className={`anim-toast fixed top-12 right-4 z-50 max-w-md whitespace-pre-line break-words px-4 py-2.5 rounded-xl text-xs font-semibold shadow-2xl backdrop-blur-md transition-all ${
        toast.type === "error"
          ? "bg-rose-950/95 text-rose-200"
          : "bg-emerald-950/95 text-emerald-200"
      }`}
    >
      {toast.msg}
    </div>
  );

  return (
    <div className={`${revealed ? "app-reveal" : "app-hidden"} h-screen w-screen flex flex-col bg-[#0b0d12] text-[#f4f6fb] overflow-hidden select-none`}>
      {/* Unified Slim 40px Titlebar */}
      <header
        data-tauri-drag-region={isDesktop || undefined}
        className="grid h-10 shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-2 pr-0"
      >
        {/* Left Brand + Drag Gutter */}
        <div
          data-tauri-drag-region={isDesktop || undefined}
          className={`flex h-full min-w-0 items-center gap-2 ${hasMacWindowButtons ? "pl-[74px]" : "pl-3"}`}
        >
          <div className="pointer-events-none flex shrink-0 items-center gap-2 whitespace-nowrap">
            <img
              src={appLogo}
              alt=""
              aria-hidden="true"
              draggable={false}
              className="h-[22px] w-[22px] shrink-0 rounded-[5px] shadow-sm shadow-black/40"
            />
            <span className="text-[13px] font-bold tracking-tight text-white">
              Sign<span className="bg-gradient-to-r from-[#8b77ff] to-[#38bdf8] bg-clip-text text-transparent">Studio</span>
            </span>
          </div>
          <div
            data-tauri-drag-region={isDesktop || undefined}
            aria-hidden="true"
            className="window-drag-space min-w-3 flex-1 self-stretch"
          />
        </div>

        {/* Center Compact Pill Navigation */}
        <nav
          ref={navRef}
          data-tauri-drag-region="false"
          className="relative flex items-center gap-0.5 rounded-lg bg-[#11141c] p-0.5"
        >
          <span aria-hidden className="nav-pill absolute inset-y-0.5 left-0 rounded-md bg-[#202534] shadow-sm" />
          {navItems.map((item) => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                data-tauri-drag-region="false"
                onClick={() => setActiveTab(item.id)}
                aria-current={active ? "page" : undefined}
                className={`relative flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-[11.5px] transition-colors ${
                  active
                    ? "font-semibold text-white"
                    : "font-medium text-slate-400 hover:bg-white/[0.04] hover:text-slate-200"
                }`}
              >
                <span>{item.label}</span>
                {item.badge !== undefined && (
                  <span
                    key={item.badge}
                    className={`anim-pop rounded-full px-1.5 py-0 text-[10px] leading-4 font-semibold tabular-nums ${
                      item.accentBadge
                        ? "bg-emerald-500/15 text-emerald-300"
                        : active
                        ? "bg-indigo-500/28 text-indigo-200"
                        : "bg-white/[0.08] text-slate-400"
                    }`}
                  >
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Right Toolbar + Soft Rounded Pill Window Controls */}
        <div className="flex h-full min-w-0 items-center">
          <div
            data-tauri-drag-region={isDesktop || undefined}
            aria-hidden="true"
            className="window-drag-space min-w-3 flex-1 self-stretch"
          />

          <div className={`flex shrink-0 items-center gap-1 ${isDesktop && !hasMacWindowButtons ? "pr-1" : "pr-3"}`}>
            {updater.update && (
              <button
                type="button"
                data-tauri-drag-region="false"
                onClick={() => setUpdateDialogOpen(true)}
                aria-label={t("update_details")}
                title={t("update_details")}
                className={`flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-[11px] font-semibold tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-indigo-400 ${
                  updater.phase === "ready"
                    ? "bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25"
                    : "bg-indigo-500/15 text-indigo-200 hover:bg-indigo-500/25"
                }`}
              >
                {updater.phase === "downloading" || updater.phase === "verifying" || updater.phase === "installing" ? (
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                ) : updater.phase === "ready" ? (
                  <ShieldCheck className="h-3 w-3" aria-hidden="true" />
                ) : (
                  <RefreshCw className="h-3 w-3" aria-hidden="true" />
                )}
                v{updater.update.version}
              </button>
            )}
            {platformInfo && (
              <button
                type="button"
                data-tauri-drag-region="false"
                aria-haspopup="dialog"
                disabled={isRunning}
                onClick={() => setAppleDialogOpen(true)}
                title={t("asc_title")}
                className={`flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 text-[11px] font-semibold transition-colors disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-indigo-400 ${
                  db.credentialMigrationPending
                    ? "bg-amber-500/15 text-amber-200 hover:bg-amber-500/25"
                    : appleConnected
                    ? "bg-[#11141c] text-slate-300 hover:bg-[#181c27] hover:text-white"
                    : "bg-indigo-500/20 text-indigo-200 hover:bg-indigo-500/30"
                }`}
              >
                {appleConnected && !db.credentialMigrationPending
                  ? <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                  : <Cloud className="h-3.5 w-3.5" aria-hidden="true" />}
                {db.appleId?.email ?? t(db.ascConfig ? "apple_connected" : "apple_connect")}
              </button>
            )}
            <div
              data-tauri-drag-region="false"
              className="inline-flex h-7 items-center rounded-lg bg-[#11141c] p-0.5"
            >
              <button
                type="button"
                data-tauri-drag-region="false"
                onClick={() => setLang("vi")}
                className={`h-6 cursor-pointer rounded-md px-1.5 text-[10.5px] font-bold transition-all ${
                  lang === "vi"
                    ? "bg-indigo-500/28 text-indigo-100"
                    : "text-slate-500 hover:text-slate-300"
                }`}
              >
                VI
              </button>
              <button
                type="button"
                data-tauri-drag-region="false"
                onClick={() => setLang("en")}
                className={`h-6 cursor-pointer rounded-md px-1.5 text-[10.5px] font-bold transition-all ${
                  lang === "en"
                    ? "bg-indigo-500/28 text-indigo-100"
                    : "text-slate-500 hover:text-slate-300"
                }`}
              >
                EN
              </button>
            </div>

            <button
              type="button"
              data-tauri-drag-region="false"
              onClick={() => setActiveTab("settings")}
              title={t("nav_settings")}
              aria-label={t("nav_settings")}
              className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg transition-colors ${
                activeTab === "settings"
                  ? "bg-[#202534] text-white"
                  : "text-slate-400 hover:bg-[#181c27] hover:text-white"
              }`}
            >
              <Settings className="h-3.5 w-3.5" />
            </button>
          </div>
          {isDesktop && !hasMacWindowButtons && (
            <WindowControls roundedFrame={desktopOs === "linux"} onError={(error) => notify(error, "error")} />
          )}
        </div>
      </header>

      {/* ==================== MAIN WORKSPACE ==================== */}
      <main className="flex-1 min-h-0 overflow-hidden relative">
        <div key={activeTab} className="anim-page h-full">
        {activeTab === "signer" && (
          <SignerPage
            queue={queue}
            pendingIpaPaths={pendingIpaPaths}
            importReport={ipaImportReport}
            onDismissImportReport={() => setIpaImportReport(null)}
            onDismissJobDuplicates={dismissJobDuplicateNotice}
            onSwitchVariant={switchQueuedIpa}
            onRemoveVariant={removeQueuedVariant}
            onToggleJobEnabled={handleToggleJobEnabled}
            onSetAllJobsEnabled={handleSetAllJobsEnabled}
            onSelectNeededJobs={handleSelectNeededJobs}
            deviceApps={activeDeviceApps}
            teamId={teamId}
            selectedJobId={selectedJobId}
            onSelectJob={setSelectedJobId}
            onAddIpas={handleAddIpas}
            onRemoveJob={handleRemoveJob}
            onClearCompleted={handleClearCompleted}
            onUpdateOptions={handleUpdateOptions}
            onApplyOptionsToAll={handleApplyOptionsToAll}
            certificates={allCertificates}
            profiles={db.profiles}
            presets={db.presets}
            cachedFrameworks={platformInfo?.cachedFrameworks ?? []}
            isRunning={isRunning}
            onRefreshFrameworks={refreshVault}
            onNotify={notify}
            readiness={{
              ...readiness, guidance, devices, pendingDevices, selectedDevices, os: desktopOs, hasAppleConfig: appleConnected,
              signingIdentity: selectedItem?.manualSigning || !appleConnected
                ? [t("guide_use_existing"), activeProfile?.teamId].filter(Boolean).join(" · ")
                : db.appleId ? "Apple ID · " + db.appleId.teamId : ".p8 · " + (db.ascConfig?.teamId || db.ascConfig?.keyId || ""),
              freeTeam: !selectedItem?.manualSigning && isPersonalTeam(db.appleId),
              onKeepNotifications: (enabled) => {
                if (!selectedItem) return;
                localStorage.setItem(keepNotificationsKey, String(enabled));
                handleUpdateOptions(selectedItem.jobId, notificationOptions(selectedItem, enabled));
              },
              signsWithAppleId: !!db.appleId && !selectedItem?.manualSigning, renewalDue: !!selectedItem && renewalDue(selectedItem), onConnectApple: () => setAppleDialogOpen(true),
              scanning: scanningDevices, deviceService,
              result: selectedItem ? installResults[selectedItem.jobId] : undefined,
              progress: selectedItem ? installProgress[selectedItem.jobId] : undefined,
              busy: isRunning || updater.phase === "installing",
              canRun: !!selectedItem && !isRunning && updater.phase !== "installing" && !appOperation.current,
              onToggleDevice: handleToggleDevice,
              onScan: async () => {
                const scan = await refreshDevices();
                setInventoryEpoch((n) => n + 1);
                return scan;
              },
              onRefreshVault: refreshVault,
              onPatchOptions: (patch) => { if (selectedItem) handleUpdateOptions(selectedItem.jobId, patch); },
              onRun: () => handleRunBatch(selectedItem ?? undefined),
              onPrepareCopy: async (udid) => {
                if (!selectedItem || appOperation.current) return;
                try {
                  const used = new Set((await api.listDeviceApps(udid)).map((app) => app.bundleId.toLowerCase()));
                  const copy = alternateId(selectedItem.ipa.bundleId, db.appleId?.teamId, used);
                  if (!copy || appOperation.current) return;
                  const { id } = copy;
                  const device = devices.find((entry) => entry.udid === udid);
                  if (!device) { notify(t("guide_connect_usb"), "error"); return; }
                  const name = selectedItem.options.customDisplayName || `${selectedItem.ipa.displayName} ${copy.number}`;
                  if (!await confirm({ title: device.name, message: `${t("install_clone_confirm")}\n\n${name}\n${id}`,
                    confirmLabel: t("install_continue") })) return;
                  if (appOperation.current) return;
                  setSelectedDeviceUdids([udid]);
                  const options: SigningOptions = { ...selectedItem.options, signingMode: "certificate_sign",
                    bundleIdMode: "custom", customBundleId: id, customDisplayName: name, keepNotifications: false,
                    certId: null, profileId: null, keychainIdentity: null };
                  handleUpdateOptions(selectedItem.jobId, options);
                  if (appleConnected) await handleRunBatch({ ...selectedItem, manualSigning: false, options }, [device]);
                } catch (error) { notify(String(error), "error"); }
              },
              onRetry: (udids, replace, verifyFirst) => selectedItem
                ? handleRetryInstallation(selectedItem, udids, replace, verifyFirst) : Promise.resolve(),
              onError: (message) => notify(message, "error"),
            }}
            onSavePreset={handleSavePreset}
          />
        )}

        {activeTab === "github" && (
          <GithubBuilderPage
            queueIpas={queue.map((item) => item.ipa)}
            buildsDir={platformInfo?.buildsDir ?? ""}
            onAddBuiltIpaToQueue={handleAddBuiltIpa}
            onNotify={notify}
          />
        )}

        {activeTab === "devices" && (
          <DevicesPage
            devices={devices}
            pendingDevices={pendingDevices}
            activeProfile={activeProfile}
            selectedDeviceUdids={selectedDeviceUdids}
            onToggleDevice={handleToggleDevice}
            onRefreshDevices={refreshDevices}
            appleId={db.appleId}
            claim={claimOperation}
            reconnect={reconnectApple}
            busy={isRunning}
            onRestore={async (id) => {
              if (appOperation.current) throw new Error(t("install_paused"));
              const job = await restoreInstall(id);
              const ipa = await api.inspectIpa(job.ipaPath);
              if (appOperation.current) throw new Error(t("install_paused"));
              const duplicate = queueRef.current.find(item => item.ipa.bundleId === ipa.bundleId);
              if (duplicate) {
                setSelectedJobId(duplicate.jobId);
                setActiveTab("signer");
                throw new Error(t("install_duplicate_id"));
              }
              const source = (await listHistory()).find(row => row.id === id)?.source;
              const item: QueueItem = { jobId: job.jobId, ipa, options: job.options,
                manualSigning: !["Apple ID", "apple_api"].includes(source ?? ""), status: "queued", stage: "ready",
                percent: 0, message: t("ready"), outputIpa: null };
              setQueue(previous => [...previous, item]);
              setSelectedDeviceUdids(job.deviceUdids.filter(udid => devices.some(d => d.udid === udid)));
              setSelectedJobId(item.jobId);
              setActiveTab("signer");
            }}
            onNotify={notify}
          />
        )}

        {activeTab === "settings" && (
          <SettingsPage
            presets={db.presets}
            autoCleanupAfterInstall={db.autoCleanupAfterInstall}
            platformInfo={platformInfo}
            updater={updater}
            onCheckForUpdate={checkForUpdate}
            onOpenUpdateDetails={() => setUpdateDialogOpen(true)}
            onRefreshAll={refreshVault}
            onNotify={notify}
          />
        )}

        </div>

        {/* Drag-and-drop overlay */}
        {isDraggingOver && (
          <div className="anim-pop absolute inset-3 z-40 rounded-2xl border-2 border-dashed border-indigo-400/60 bg-indigo-950/85 backdrop-blur-md flex flex-col items-center justify-center pointer-events-none shadow-2xl shadow-indigo-500/20">
            <div className="drop-float mb-3 grid size-14 place-items-center rounded-2xl bg-indigo-500/25 ring-1 ring-indigo-300/35 shadow-lg shadow-indigo-500/25">
              <Sparkles className="w-7 h-7 text-indigo-200" />
            </div>
            <p className="text-sm font-bold text-white">{t("drop_anywhere_title")}</p>
            <p className="text-xs text-indigo-200/90 mt-1">{t("drop_anywhere_desc")}</p>
          </div>
        )}

        {!appleDialogOpen && toastView}
      </main>

      {/* ==================== UNIFIED FLOATING BOTTOM ACTION DOCK ==================== */}
      <footer className="mx-3.5 mb-3 px-3.5 py-2.5 rounded-[18px] bg-[#181c27] shadow-xl shadow-black/35 flex items-center justify-between gap-3 shrink-0">
        {/* Adaptive Multi-Device Selector (1–3 inline chips; 4–10+ clean slide-up popover) */}
        {activeTab !== "signer" ? <DeviceDockPicker
          devices={devices}
          pending={pendingDevices}
          selectedUdids={selectedDeviceUdids}
          activeProfile={activeProfile}
          disabled={isRunning}
          onToggleDevice={handleToggleDevice}
          onSelectAll={(udids) => !isRunning && setSelectedDeviceUdids(udids)}
          onClearAll={() => !isRunning && setSelectedDeviceUdids([])}
          onRefresh={refreshDevices}
        /> : <span />}

        {/* Right Side: Unified Log Button + Primary Batch CTA */}
        <div className="flex items-center gap-2 shrink-0">
          <button
            onClick={() => setLogDrawerOpen((o) => !o)}
            className={`px-3 py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer ${
              logDrawerOpen
                ? "bg-indigo-500/22 text-indigo-200"
                : "bg-[#202534] hover:bg-[#272d40] text-slate-300"
            }`}
          >
            <Terminal className="w-3.5 h-3.5 text-indigo-400" />
            <span>{t("logs_btn")}</span>
            <span className="px-1.5 py-0 rounded-full bg-white/[0.08] text-[10px] font-mono">
              {logs.length}
            </span>
            {errorLogCount > 0 && (
              <span className="px-1.5 py-0 rounded-full bg-rose-500/25 text-rose-300 text-[10px] font-bold">
                {errorLogCount}
              </span>
            )}
          </button>

          {isRunning && <button type="button" disabled={stopping}
            className="rounded-lg bg-[#282e40] px-3 py-2 text-xs text-slate-200 disabled:opacity-50"
            onClick={() => { cancelBatch.current = true; setStopping(true); }}>{t("install_stop")}</button>}

          {(activeTab !== "signer" || queue.length > 1) && <button
            disabled={!canRun}
            onClick={() => void handleRunBatch()}
            className={`px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-2 transition-all ${
              canRun
                ? "cta-sheen bg-gradient-to-r from-[#7c6cff] via-[#5b7cfa] to-[#38bdf8] hover:brightness-110 text-white shadow-lg shadow-indigo-500/30 cursor-pointer"
                : "bg-[#202534] text-slate-500 cursor-not-allowed"
            }`}
          >
            {isRunning ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                {t("processing_batch")}
              </>
            ) : enabledQueue.length === 0 ? (
              <>
                <Play className="w-3.5 h-3.5" />
                {t("guide_select_ipa_to_run")}
              </>
            ) : activeTab === "signer" ? (
              <>
                <Play className="w-3.5 h-3.5" />{" "}
                {enabledQueue.length < queue.length
                  ? `${t("guide_run_selected")} · ${enabledQueue.length}/${queue.length} IPA`
                  : `${t("guide_run_queue")} · ${queue.length} IPA`}
              </>
            ) : noDeviceNeededAll ? (
              <>
                <Download className="w-3.5 h-3.5" />
                {t("btn_sign_export")} {enabledQueue.length} IPA
              </>
            ) : (
              <>
                <Play className="w-3.5 h-3.5 fill-current" />
                {t("btn_sign_install")} {enabledQueue.length} IPA → {selectedDeviceUdids.length}{" "}
                {t("btn_devices_unit")}
              </>
            )}
          </button>}
        </div>
      </footer>

      {appleDialogOpen && (
        <AppleAccountDialog
          certificates={allCertificates}
          profiles={db.profiles}
          ascConfig={db.ascConfig}
          appleId={db.appleId}
          sessionExpired={appleSessionExpired}
          onSessionRenewed={() => {
            setAppleSessionExpired(false);
            if (sessionAnswer.current) {
              setAppleDialogOpen(false);
              sessionAnswer.current(true);
              sessionAnswer.current = null;
            }
          }}
          credentialMigrationPending={db.credentialMigrationPending}
          connectedDevices={devices}
          onRefreshVault={refreshVault}
          onNotify={notify}
          onClose={() => {
            sessionAnswer.current?.(false);
            sessionAnswer.current = null;
            setAppleDialogOpen(false);
          }}
        >
          {toastView}
        </AppleAccountDialog>
      )}

      <AppleIdPrompt />

      {updateDialogOpen && updater.update && (
        <AppUpdateDialog
          updater={updater}
          isRunning={isRunning}
          queuedCount={queue.length}
          onClose={() => setUpdateDialogOpen(false)}
        />
      )}

      {/* ==================== SINGLE UNIFIED SLIDE-UP LOG SHEET ==================== */}
      <LogDrawer
        logs={logs}
        open={logDrawerOpen}
        onClose={() => setLogDrawerOpen(false)}
        onClear={() => setLogs([])}
      />
    </div>
  );
}

export default function App() {
  return (
    <I18nProvider>
      <ConfirmationProvider>
        <SignStudioApp />
      </ConfirmationProvider>
    </I18nProvider>
  );
}
