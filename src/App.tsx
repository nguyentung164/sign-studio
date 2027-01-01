import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { ask } from "@tauri-apps/plugin-dialog";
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
import { AppUpdateDialog } from "./components/AppUpdateDialog";
import { DeviceDockPicker } from "./components/DeviceDockPicker";
import { LogDrawer } from "./components/LogDrawer";
import { WindowControls } from "./components/WindowControls";
import { api } from "./lib/api";
import { rememberIpa, toBaseIpa } from "./lib/baseIpas";
import { I18nProvider, useI18n } from "./lib/i18n";
import { useAppUpdater } from "./lib/updater";
import { DevicesPage } from "./pages/DevicesPage";
import { GithubBuilderPage } from "./pages/GithubBuilderPage";
import { SettingsPage } from "./pages/SettingsPage";
import { SignerPage } from "./pages/SignerPage";
import {
  canSignAutomatically,
  createDefaultSigningOptions,
  type AppDatabase,
  type BatchJobResult,
  type PreflightIssue,
  type DeviceInfo,
  type DeviceProgress,
  type DeviceProgressEvent,
  type InstallGuidance,
  type JobProgressEvent,
  type LogEvent,
  type PlatformInfo,
  type QueueItem,
  type SigningOptions,
  type VaultCertificate,
} from "./types";

type NavTab = "signer" | "devices" | "github" | "settings";

function requiresNewerIos(minimum: string, installed: string): boolean {
  const version = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/;
  const target = version.exec(minimum.trim());
  const current = version.exec(installed.trim());
  if (!target || !current) return false;
  for (const index of [1, 2, 3]) {
    const difference = Number(target[index] ?? 0) - Number(current[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return false;
}

function SignStudioApp() {
  const { lang, setLang, t } = useI18n();
  const [activeTab, setActiveTab] = useState<NavTab>("signer");
  const [platformInfo, setPlatformInfo] = useState<PlatformInfo | null>(null);
  const [db, setDb] = useState<AppDatabase>({
    certificates: [],
    profiles: [],
    presets: [],
    ascConfig: null,
    altstoreSources: [],
    githubToken: null,
    autoCleanupAfterInstall: true,
    credentialMigrationPending: false,
  });
  const [keychainCerts, setKeychainCerts] = useState<VaultCertificate[]>([]);
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [scanningDevices, setScanningDevices] = useState(false);
  const [deviceService, setDeviceService] = useState<boolean | null>(null);
  const scanInProgress = useRef(false);
  const [selectedDeviceUdids, setSelectedDeviceUdids] = useState<string[]>([]);

  const [queue, setQueue] = useState<QueueItem[]>([]);
  const queueRef = useRef<QueueItem[]>(queue);
  queueRef.current = queue;
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [installResults, setInstallResults] = useState<Record<string, BatchJobResult>>({});
  const [installProgress, setInstallProgress] = useState<Record<string, Record<string, DeviceProgress>>>({});
  const [guidance, setGuidance] = useState<InstallGuidance | null>(null);
  const [readiness, setReadiness] = useState<{ issues: PreflightIssue[] | null; error: string | null }>({ issues: null, error: null });

  const [logs, setLogs] = useState<LogEvent[]>([]);
  const [logDrawerOpen, setLogDrawerOpen] = useState(false);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [toast, setToast] = useState<{ msg: string; type: "success" | "error" } | null>(null);

  const appOperation = useRef<"batch" | "update" | null>(null);
  const updater = useAppUpdater(platformInfo?.os, appOperation);
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false);
  const [appleDialogOpen, setAppleDialogOpen] = useState(false);

  const checkForUpdate = async () => {
    if (await updater.checkNow()) setUpdateDialogOpen(true);
  };

  const notify = useCallback((msg: string, type: "success" | "error" = "success") => {
    setToast({ msg, type });
    setTimeout(() => {
      setToast((cur) => (cur?.msg === msg ? null : cur));
    }, 4000);
  }, []);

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
    const fallbackCert =
      [...database.certificates, ...kc].find((c) => c.certType === "Distribution")?.id ??
      [...database.certificates, ...kc][0]?.id ??
      null;
    const fallbackProfile =
      database.profiles.find((p) => p.apsEnvironment === "production")?.id ??
      database.profiles[0]?.id ??
      null;

    setQueue((prev) =>
      prev.map((item) => {
        const certMissing = item.options.certId && !validCertIds.has(item.options.certId);
        const profMissing = item.options.profileId && !validProfileIds.has(item.options.profileId);
        if (!certMissing && !profMissing) return item;
        return {
          ...item,
          options: {
            ...item.options,
            certId: certMissing ? fallbackCert : item.options.certId,
            profileId: profMissing ? fallbackProfile : item.options.profileId,
          },
        };
      })
    );
  }, []);

  const refreshDevices = useCallback(async () => {
    if (scanInProgress.current) return;
    scanInProgress.current = true;
    setScanningDevices(true);
    try {
      const scan = await api.scanInstallDevices();
      setDevices(scan.devices);
      setDeviceService(scan.usbServiceAvailable);
      // Retain explicit selections that are still connected.
      setSelectedDeviceUdids((previous) => previous.filter((id) => scan.devices.some((device) => device.udid === id)));
    } catch {
      setDeviceService(null);
    } finally {
      scanInProgress.current = false;
      setScanningDevices(false);
    }
  }, []);

  useEffect(() => {
    refreshVault();
    refreshDevices();
  }, [refreshVault, refreshDevices]);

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
  }, []);

  const handleAddIpas = useCallback(
    async (paths: string[]) => {
      const defaultDistCert =
        allCertificates.find((c) => c.certType === "Distribution")?.id ??
        allCertificates[0]?.id ??
        null;
      const defaultPushProfile =
        db.profiles.find((p) => p.apsEnvironment === "production")?.id ??
        db.profiles[0]?.id ??
        null;

      const normalizePath = (p: string) => p.trim().toLowerCase();
      const existingPaths = new Set(queueRef.current.map((q) => normalizePath(q.ipa.path)));
      const existingBundleIds = new Set(
        queueRef.current.map((q) => q.ipa.bundleId.toLowerCase())
      );

      const added: QueueItem[] = [];
      const duplicateNames: string[] = [];
      let matchedExistingJobId: string | null = null;

      for (const path of paths) {
        const normPath = normalizePath(path);
        const existingByPath = queueRef.current.find(
          (q) => normalizePath(q.ipa.path) === normPath
        );
        if (existingPaths.has(normPath)) {
          duplicateNames.push(
            existingByPath?.ipa.displayName || path.split(/[\\/]/).pop() || path
          );
          if (existingByPath && !matchedExistingJobId) {
            matchedExistingJobId = existingByPath.jobId;
          }
          continue;
        }

        try {
          const ipa = await api.inspectIpa(path);
          if (!ipa.isEncrypted) rememberIpa(toBaseIpa(ipa));
          const normBundle = ipa.bundleId.toLowerCase();
          if (existingBundleIds.has(normBundle)) {
            const existingByBundle = queueRef.current.find(
              (q) => q.ipa.bundleId.toLowerCase() === normBundle
            );
            duplicateNames.push(ipa.displayName || ipa.bundleId);
            if (existingByBundle && !matchedExistingJobId) {
              matchedExistingJobId = existingByBundle.jobId;
            }
            continue;
          }

          existingPaths.add(normPath);
          existingBundleIds.add(normBundle);

          const matchedPreset = db.presets.find((pr) => pr.matchBundleId === ipa.bundleId);
          const rawOptions = matchedPreset
            ? { ...matchedPreset.options }
            : createDefaultSigningOptions(ipa, defaultDistCert, defaultPushProfile);
          // Reconcile stale certId/profileId from saved presets if they were deleted from Vault
          const options: SigningOptions = {
            ...rawOptions,
            certId:
              rawOptions.certId && allCertificates.some((c) => c.id === rawOptions.certId)
                ? rawOptions.certId
                : defaultDistCert,
            profileId:
              rawOptions.profileId && db.profiles.some((p) => p.id === rawOptions.profileId)
                ? rawOptions.profileId
                : defaultPushProfile,
          };

          added.push({
            jobId: crypto.randomUUID(),
            ipa,
            options,
            status: "queued",
            stage: "ready",
            percent: 0,
            message: t("ready"),
            outputIpa: null,
          });
        } catch (e: unknown) {
          notify(`IPA error: ${String(e)}`, "error");
        }
      }

      if (added.length > 0) {
        setQueue((prev) => {
          const prevPaths = new Set(prev.map((q) => normalizePath(q.ipa.path)));
          const prevBundles = new Set(prev.map((q) => q.ipa.bundleId.toLowerCase()));
          const uniqueAdded = added.filter(
            (a) =>
              !prevPaths.has(normalizePath(a.ipa.path)) &&
              !prevBundles.has(a.ipa.bundleId.toLowerCase())
          );
          return [...prev, ...uniqueAdded];
        });
        setSelectedJobId(added[0].jobId);

        if (duplicateNames.length > 0) {
          notify(
            lang === "vi"
              ? `Đã thêm ${added.length} IPA · Bỏ qua ${duplicateNames.length} IPA bị trùng (${duplicateNames.join(", ")})`
              : `Added ${added.length} IPA(s) · Skipped ${duplicateNames.length} duplicate (${duplicateNames.join(", ")})`,
            "success"
          );
        } else {
          notify(
            lang === "vi"
              ? `Đã thêm ${added.length} tệp IPA vào hàng đợi`
              : `Added ${added.length} IPA${added.length > 1 ? "s" : ""} to batch queue`,
            "success"
          );
        }
      } else if (duplicateNames.length > 0) {
        if (matchedExistingJobId) {
          setSelectedJobId(matchedExistingJobId);
        }
        notify(
          lang === "vi"
            ? `IPA đã có trong hàng đợi: ${duplicateNames.join(", ")}`
            : `IPA already in queue: ${duplicateNames.join(", ")}`,
          "error"
        );
      }
    },
    [allCertificates, db.profiles, db.presets, lang, notify, t]
  );

  // A built IPA takes the place of the same app in the queue and keeps its options.
  const handleAddBuiltIpa = async (path: string) => {
    const ipa = await api.inspectIpa(path);
    const existing = queueRef.current.find((item) => item.ipa.bundleId.toLowerCase() === ipa.bundleId.toLowerCase());
    if (existing && !appOperation.current) {
      setQueue((previous) => previous.map((item) => item.jobId !== existing.jobId ? item : {
        ...item, ipa, status: "queued", stage: "ready", percent: 0, message: t("ready"), outputIpa: null,
      }));
      setInstallResults((previous) => Object.fromEntries(Object.entries(previous).filter(([id]) => id !== existing.jobId)));
      setSelectedJobId(existing.jobId);
    } else {
      await handleAddIpas([path]);
    }
    setActiveTab("signer");
  };

  // Native OS drag-and-drop
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent(async (event) => {
        if (event.payload.type === "over" || event.payload.type === "enter") {
          setIsDraggingOver(true);
        } else if (event.payload.type === "leave") {
          setIsDraggingOver(false);
        } else if (event.payload.type === "drop") {
          setIsDraggingOver(false);
          const paths = event.payload.paths;
          const ipas = paths.filter((p) => p.toLowerCase().endsWith(".ipa"));
          const profiles = paths.filter((p) => p.toLowerCase().endsWith(".mobileprovision"));
          const tweaks = paths.filter((p) => {
            const l = p.toLowerCase();
            return l.endsWith(".deb") || l.endsWith(".dylib") || l.endsWith(".zip");
          });

          if (ipas.length > 0) {
            setAppleDialogOpen(false);
            await handleAddIpas(ipas);
            setActiveTab("signer");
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
                  ...item,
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
        unlisten = fn;
      })
      .catch(() => {});
    return () => {
      if (unlisten) unlisten();
    };
  }, [handleAddIpas, lang, notify, refreshVault, selectedJobId]);

  const handleRemoveJob = (jobId: string) => {
    if (isRunning) return;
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
    setQueue((prev) =>
      prev.map((item) =>
        item.jobId === jobId
          ? { ...item, options: { ...item.options, ...patch }, status: "queued", percent: 0 }
          : item
      )
    );
  };

  const handleApplyOptionsToAll = (src: SigningOptions) => {
    if (isRunning) return;
    setQueue((prev) =>
      prev.map((item) => ({
        ...item,
        options: {
          ...item.options,
          signingMode: src.signingMode,
          certId: src.certId,
          profileId: src.profileId,
          bundleIdMode: src.bundleIdMode,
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

  const shouldRescan = activeTab === "signer" && !!selectedIpa && !isRunning
    && (devices.length === 0 || devices.some((device) => !device.paired));
  useEffect(() => {
    if (!shouldRescan) return;
    const interval = window.setInterval(() => { void refreshDevices(); }, 7000);
    return () => window.clearInterval(interval);
  }, [shouldRescan, refreshDevices]);

  const checkJob = useCallback(async (ipa: QueueItem["ipa"], options: SigningOptions) => {
    const issues = await api.preflightJob(ipa, options, selectedDeviceUdids);
    if (options.signingMode !== "export_ipa") {
      for (const device of selectedDevices.filter((device) => !device.paired)) {
        issues.push({ code: "target_unpaired", detail: device.udid });
      }
      const minimum = options.signingMode === "normal_install" ? ipa.minIosVersion : options.customMinIos || ipa.minIosVersion;
      for (const device of selectedDevices.filter((entry) => requiresNewerIos(minimum, entry.iosVersion))) {
        issues.push({ code: "target_os", detail: `${device.name} · iOS ${device.iosVersion} → ${minimum}+` });
      }
    }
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
        const suggestPair = issues.some(({ code }) => code.startsWith("profile_") || code.startsWith("cert_"));
        if (selectedDeviceUdids.length === 0 && !suggestPair) return;
        const suggestions = await api.installGuidance(selectedIpa, selectedOptions, selectedDeviceUdids, suggestPair)
          .catch(() => null);
        if (current) setGuidance(suggestions);
      } catch (error) {
        if (current) setReadiness({ issues: null, error: String(error) });
      }
    }, 140);
    return () => { current = false; window.clearTimeout(timer); };
  }, [selectedIpa, selectedOptions, checkJob, selectedDeviceUdids, db.profiles, allCertificates]);

  // Finds or creates the certificate and profile for one IPA, then returns the item ready to sign.
  const prepareSigning = async (item: QueueItem): Promise<QueueItem> => {
    const { ipa, options, jobId } = item;
    const update = (patch: Partial<QueueItem>) =>
      setQueue((previous) => previous.map((queued) => queued.jobId === jobId ? { ...queued, ...patch } : queued));
    update({ status: "running", stage: "apple", percent: 5, message: t("guide_apple") });
    try {
      const { signingPair } = await api.installGuidance(ipa, options, selectedDeviceUdids, true);
      const patch: Partial<SigningOptions> = { keychainIdentity: null };
      if (signingPair) {
        patch.certId = signingPair.certId;
        patch.profileId = signingPair.profileId;
      } else {
        const custom = options.bundleIdMode === "custom";
        const bundleId = custom ? options.customBundleId?.trim() ?? "" : ipa.bundleId;
        const { certificate, profile } = await api.ascPrepareSigning({
          appName: options.customDisplayName || ipa.displayName,
          bundleId,
          deviceUdids: selectedDeviceUdids,
          preferredCertId: options.certId,
          allowBundleChange: !custom,
          richNotifications: ipa.plugins.some((plugin) => plugin.isNotification),
        });
        patch.certId = certificate.id;
        patch.profileId = profile.id;
        if (profile.bundleIdPattern !== bundleId) {
          patch.bundleIdMode = "custom";
          patch.customBundleId = profile.bundleIdPattern;
        }
        await refreshVault();
      }
      const ready: QueueItem = { ...item, status: "queued", stage: "ready", percent: 0, message: t("ready"), options: { ...options, ...patch } };
      update(ready);
      return ready;
    } catch (error) {
      update({ status: "error", stage: "apple", message: String(error) });
      setInstallResults((previous) => ({
        ...previous,
        [jobId]: { jobId, outputIpa: null, error: String(error), devices: [], canRetry: false, retryUntil: null },
      }));
      throw error;
    }
  };

  const handleRunBatch = async (only?: QueueItem) => {
    const jobs = only ? [only] : [...queue];
    if (jobs.length === 0 || appOperation.current) return;
    appOperation.current = "batch";
    setIsRunning(true);
    try {
      setInstallResults((previous) => Object.fromEntries(Object.entries(previous).filter(([id]) => !jobs.some((job) => job.jobId === id))));
      for (const [index, queued] of jobs.entries()) {
        let item = queued;
        let issues = await checkJob(item.ipa, item.options);
        if (canSignAutomatically(item.options.signingMode, issues, !!db.ascConfig, selectedDeviceUdids.length)) {
          setSelectedJobId(item.jobId);
          item = await prepareSigning(item);
          jobs[index] = item;
          issues = await checkJob(item.ipa, item.options);
        }
        if (issues.length > 0) {
          setSelectedJobId(item.jobId);
          setActiveTab("signer");
          setReadiness({ issues, error: null });
          notify(`${item.ipa.displayName} · ${t(`check_${issues[0].code}`)}`, "error");
          return;
        }
      }
      setInstallProgress((previous) => Object.fromEntries(Object.entries(previous).filter(([id]) => !jobs.some((job) => job.jobId === id))));
      const requests = jobs.map((item) => ({
        jobId: item.jobId,
        ipaPath: item.ipa.path,
        options: item.options,
        deviceUdids: selectedDeviceUdids,
      }));
      const results = await api.runBatchJobs(requests);
      setInstallResults((previous) => ({ ...previous, ...Object.fromEntries(results.map((result) => [result.jobId, result])) }));
      const failed = results.filter((result) => result.error || result.devices.some((device) => device.error));
      if (failed[0]) {
        setSelectedJobId(failed[0].jobId);
        setActiveTab("signer");
        setLogDrawerOpen(false);
      }
      notify(`${t("install_batch_completed")} ${results.length - failed.length}/${results.length} IPA`,
        failed.length > 0 ? "error" : "success");
      await refreshVault();
    } catch (error: unknown) {
      notify(String(error), "error");
    } finally {
      appOperation.current = null;
      setIsRunning(false);
    }
  };

  const handleRetryInstallation = async (item: QueueItem, udids: string[], replace: boolean, verifyFirst: boolean) => {
    if (appOperation.current) return;
    appOperation.current = "batch";
    setIsRunning(true);
    try {
      if (replace || verifyFirst) {
        const names = udids.map((id) => devices.find((device) => device.udid === id)?.name ?? id);
        const confirmed = await ask(
          `${item.ipa.displayName} · ${names.join(", ")}

${t(replace ? "install_replace_confirm" : "install_verify_confirm")}`,
          { title: t(replace ? "install_replace" : "install_retry"), kind: "warning",
            okLabel: t(replace ? "install_replace" : "install_retry"), cancelLabel: t("cancel") },
        );
        if (!confirmed) return;
      }
      const result = await api.retryInstallation(item.jobId, udids, replace);
      setInstallResults((previous) => ({ ...previous, [item.jobId]: result }));
    } catch (error: unknown) {
      notify(String(error), "error");
    } finally {
      appOperation.current = null;
      setIsRunning(false);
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
  const activeProfile = db.ascConfig ? null : db.profiles.find((p) => p.id === selectedItem?.options.profileId) ?? null;

  const noDeviceNeededAll =
    queue.length > 0 &&
    queue.every(
      (q) =>
        q.options.signingMode === "export_ipa" ||
        (q.options.signingMode === "ad_hoc_sign" && selectedDeviceUdids.length === 0)
    );
  const canRun =
    !isRunning && updater.phase !== "installing" && queue.length > 0 &&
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

  const toastView = toast && (
    <div
      className={`fixed top-14 right-5 z-50 px-4 py-2.5 rounded-xl text-xs font-semibold shadow-2xl backdrop-blur-md transition-all ${
        toast.type === "error"
          ? "bg-rose-950/95 text-rose-200"
          : "bg-emerald-950/95 text-emerald-200"
      }`}
    >
      {toast.msg}
    </div>
  );

  return (
    <div className="h-screen w-screen flex flex-col bg-[#0b0d12] text-[#f4f6fb] overflow-hidden select-none">
      <div data-tauri-drag-region={isDesktop || undefined} className="grid shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-2 px-3.5 py-2">
        <div data-tauri-drag-region={isDesktop || undefined} aria-hidden="true"
          className={`window-drag-space self-stretch ${hasMacWindowButtons ? "min-w-20" : "min-w-4"}`} />
        {/* Center Pill Navigation */}
        <nav className="flex items-center gap-0.5 p-1 rounded-xl bg-[#11141c]">
          {navItems.map((item) => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => setActiveTab(item.id)}
                className={`px-3 py-1.5 rounded-lg text-xs flex items-center gap-1.5 transition-all cursor-pointer ${
                  active
                    ? "bg-[#202534] text-white font-semibold shadow-sm"
                    : "text-slate-400 hover:text-slate-200 hover:bg-white/[0.04] font-medium"
                }`}
              >
                <span>{item.label}</span>
                {item.badge !== undefined && (
                  <span
                    className={`px-1.5 py-0 rounded-full text-[10px] font-semibold ${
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

        <div className="flex items-center gap-2 self-stretch">
        <div data-tauri-drag-region={isDesktop || undefined} aria-hidden="true" className="window-drag-space min-w-4 flex-1 self-stretch" />

        {/* Update, language and settings */}
        <div className="flex items-center gap-2 shrink-0">
          {updater.update && (
            <button
              type="button"
              onClick={() => setUpdateDialogOpen(true)}
              aria-label={t("update_details")}
              title={t("update_details")}
              className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-semibold tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-indigo-400 ${updater.phase === "ready"
                ? "bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25"
                : "bg-indigo-500/15 text-indigo-200 hover:bg-indigo-500/25"}`}
            >
              {updater.phase === "downloading" || updater.phase === "verifying" || updater.phase === "installing" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : updater.phase === "ready" ? (
                <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              v{updater.update.version}
            </button>
          )}
          {platformInfo && (
            <button
              type="button"
              aria-haspopup="dialog"
              onClick={() => setAppleDialogOpen(true)}
              title={t("asc_title")}
              className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-semibold transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-indigo-400 ${
                db.credentialMigrationPending
                  ? "bg-amber-500/15 text-amber-200 hover:bg-amber-500/25"
                  : db.ascConfig
                  ? "bg-[#11141c] text-slate-300 hover:bg-[#181c27] hover:text-white"
                  : "bg-indigo-500/20 text-indigo-200 hover:bg-indigo-500/30"
              }`}
            >
              {db.ascConfig && !db.credentialMigrationPending
                ? <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                : <Cloud className="h-3.5 w-3.5" aria-hidden="true" />}
              {t(db.ascConfig ? "apple_connected" : "apple_connect")}
            </button>
          )}
          <div className="inline-flex items-center p-0.5 rounded-lg bg-[#11141c]">
            <button
              onClick={() => setLang("vi")}
              className={`px-2 py-1 rounded-md text-[10.5px] font-bold transition-all cursor-pointer ${
                lang === "vi"
                  ? "bg-indigo-500/28 text-indigo-100"
                  : "text-slate-500 hover:text-slate-300"
              }`}
            >
              VI
            </button>
            <button
              onClick={() => setLang("en")}
              className={`px-2 py-1 rounded-md text-[10.5px] font-bold transition-all cursor-pointer ${
                lang === "en"
                  ? "bg-indigo-500/28 text-indigo-100"
                  : "text-slate-500 hover:text-slate-300"
              }`}
            >
              EN
            </button>
          </div>

          <button
            onClick={() => setActiveTab("settings")}
            title={t("nav_settings")}
            className={`w-8 h-8 rounded-lg flex items-center justify-center transition-colors cursor-pointer ${
              activeTab === "settings"
                ? "bg-[#202534] text-white"
                : "bg-[#11141c] text-slate-400 hover:text-white hover:bg-[#181c27]"
            }`}
          >
            <Settings className="w-4 h-4" />
          </button>
        </div>
        {isDesktop && !hasMacWindowButtons && (
          <WindowControls windowsStyle={desktopOs === "windows"} roundedFrame={desktopOs === "linux"} onError={(error) => notify(error, "error")} />
        )}
        </div>
      </div>

      {/* ==================== MAIN WORKSPACE ==================== */}
      <main className="flex-1 min-h-0 overflow-hidden relative">
        {activeTab === "signer" && (
          <SignerPage
            queue={queue}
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
              ...readiness, guidance, devices, selectedDevices, os: desktopOs, hasAppleConfig: !!db.ascConfig,
              scanning: scanningDevices, deviceService,
              result: selectedItem ? installResults[selectedItem.jobId] : undefined,
              progress: selectedItem ? installProgress[selectedItem.jobId] : undefined,
              busy: isRunning || updater.phase === "installing",
              canRun: !!selectedItem && !isRunning && updater.phase !== "installing" && !appOperation.current,
              onToggleDevice: handleToggleDevice, onScan: refreshDevices, onRefreshVault: refreshVault,
              onPatchOptions: (patch) => { if (selectedItem) handleUpdateOptions(selectedItem.jobId, patch); },
              onRun: () => handleRunBatch(selectedItem ?? undefined),
              onRetry: (udids, replace, verifyFirst) => selectedItem
                ? handleRetryInstallation(selectedItem, udids, replace, verifyFirst) : Promise.resolve(),
              onError: (message) => notify(message, "error"),
            }}
            onSavePreset={handleSavePreset}
          />
        )}

        {activeTab === "github" && (
          <GithubBuilderPage
            githubToken={db.githubToken}
            queueIpas={queue.map((item) => item.ipa)}
            buildsDir={platformInfo?.buildsDir ?? ""}
            onAddBuiltIpaToQueue={handleAddBuiltIpa}
            onNotify={notify}
          />
        )}

        {activeTab === "devices" && (
          <DevicesPage
            devices={devices}
            activeProfile={activeProfile}
            selectedDeviceUdids={selectedDeviceUdids}
            onToggleDevice={handleToggleDevice}
            onRefreshDevices={refreshDevices}
            onNotify={notify}
          />
        )}

        {activeTab === "settings" && (
          <SettingsPage
            presets={db.presets}
            githubToken={db.githubToken}
            autoCleanupAfterInstall={db.autoCleanupAfterInstall}
            platformInfo={platformInfo}
            updater={updater}
            onCheckForUpdate={checkForUpdate}
            onOpenUpdateDetails={() => setUpdateDialogOpen(true)}
            onRefreshAll={refreshVault}
            onNotify={notify}
          />
        )}

        {/* Drag-and-drop overlay */}
        {isDraggingOver && (
          <div className="absolute inset-3 z-40 rounded-2xl bg-indigo-950/85 backdrop-blur-md flex flex-col items-center justify-center pointer-events-none shadow-2xl">
            <Sparkles className="w-10 h-10 text-indigo-300 mb-2" />
            <p className="text-sm font-bold text-white">{t("drop_anywhere_title")}</p>
            <p className="text-xs text-indigo-200 mt-1">{t("drop_anywhere_desc")}</p>
          </div>
        )}

        {!appleDialogOpen && toastView}
      </main>

      {/* ==================== UNIFIED FLOATING BOTTOM ACTION DOCK ==================== */}
      <footer className="mx-3.5 mb-3 px-3.5 py-2.5 rounded-[18px] bg-[#181c27] shadow-xl shadow-black/35 flex items-center justify-between gap-3 shrink-0">
        {/* Adaptive Multi-Device Selector (1–3 inline chips; 4–10+ clean slide-up popover) */}
        {activeTab !== "signer" ? <DeviceDockPicker
          devices={devices}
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

          {(activeTab !== "signer" || queue.length > 1) && <button
            disabled={!canRun}
            onClick={() => void handleRunBatch()}
            className={`px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-2 transition-all ${
              canRun
                ? "bg-gradient-to-r from-[#7c6cff] via-[#5b7cfa] to-[#38bdf8] hover:brightness-110 text-white shadow-lg shadow-indigo-500/30 cursor-pointer"
                : "bg-[#202534] text-slate-500 cursor-not-allowed"
            }`}
          >
            {isRunning ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                {t("processing_batch")}
              </>
            ) : activeTab === "signer" ? (
              <><Play className="w-3.5 h-3.5" /> {t("guide_run_queue")} · {queue.length} IPA</>
            ) : noDeviceNeededAll ? (
              <>
                <Download className="w-3.5 h-3.5" />
                {t("btn_sign_export")} {queue.length} IPA
              </>
            ) : (
              <>
                <Play className="w-3.5 h-3.5 fill-current" />
                {t("btn_sign_install")} {queue.length} IPA → {selectedDeviceUdids.length}{" "}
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
          credentialMigrationPending={db.credentialMigrationPending}
          connectedDevices={devices}
          onRefreshVault={refreshVault}
          onNotify={notify}
          onClose={() => setAppleDialogOpen(false)}
        >
          {toastView}
        </AppleAccountDialog>
      )}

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
      <SignStudioApp />
    </I18nProvider>
  );
}
