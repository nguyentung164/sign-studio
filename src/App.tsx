import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  Download,
  Loader2,
  Play,
  RefreshCw,
  Settings,
  ShieldCheck,
  Sparkles,
  Terminal,
} from "lucide-react";
import { AppUpdateDialog } from "./components/AppUpdateDialog";
import { DeviceDockPicker } from "./components/DeviceDockPicker";
import { LogDrawer } from "./components/LogDrawer";
import { WindowControls } from "./components/WindowControls";
import { api } from "./lib/api";
import { I18nProvider, useI18n } from "./lib/i18n";
import { useAppUpdater } from "./lib/updater";
import { DevicesPage } from "./pages/DevicesPage";
import { GithubBuilderPage } from "./pages/GithubBuilderPage";
import { SettingsPage } from "./pages/SettingsPage";
import { SignerPage } from "./pages/SignerPage";
import { SourcesPage } from "./pages/SourcesPage";
import { VaultPage } from "./pages/VaultPage";
import {
  createDefaultSigningOptions,
  type AppDatabase,
  type DeviceInfo,
  type JobProgressEvent,
  type LogEvent,
  type PlatformInfo,
  type QueueItem,
  type SigningOptions,
  type VaultCertificate,
} from "./types";

type NavTab = "signer" | "github" | "vault" | "devices" | "sources" | "settings";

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
  });
  const [keychainCerts, setKeychainCerts] = useState<VaultCertificate[]>([]);
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [selectedDeviceUdids, setSelectedDeviceUdids] = useState<string[]>([]);

  const [queue, setQueue] = useState<QueueItem[]>([]);
  const queueRef = useRef<QueueItem[]>(queue);
  queueRef.current = queue;
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [isRunning, setIsRunning] = useState(false);

  const [logs, setLogs] = useState<LogEvent[]>([]);
  const [logDrawerOpen, setLogDrawerOpen] = useState(false);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [toast, setToast] = useState<{ msg: string; type: "success" | "error" } | null>(null);

  const appOperation = useRef<"batch" | "update" | null>(null);
  const updater = useAppUpdater(platformInfo?.os, appOperation);
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false);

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
    try {
      const list = await api.listDevices();
      setDevices(list);
      // Keep only still-connected selected devices; never auto-select a device without user choice
      setSelectedDeviceUdids((prev) => prev.filter((u) => list.some((d) => d.udid === u)));
    } catch {
      setDevices([]);
      setSelectedDeviceUdids([]);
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
    return () => {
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

  const isValidBundleId = (bid: string) =>
    /^[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*(?:\.[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*)+$/.test(bid);

  const handleRunBatch = async () => {
    if (queue.length === 0 || appOperation.current) return;

    // Preflight validation across every queued IPA before starting heavy signing work
    for (const item of queue) {
      const mode = item.options.signingMode;
      const needsCert = mode === "certificate_sign" || mode === "export_ipa";
      if (needsCert) {
        if (!item.options.certId && !item.options.keychainIdentity) {
          setSelectedJobId(item.jobId);
          notify(
            lang === "vi"
              ? `Vui lòng chọn Chứng chỉ ký cho ${item.ipa.displayName}`
              : `Please select a Signing Certificate for ${item.ipa.displayName}`,
            "error"
          );
          return;
        }
        if (!item.options.profileId) {
          setSelectedJobId(item.jobId);
          notify(
            lang === "vi"
              ? `Vui lòng chọn Hồ sơ cấp phép (.mobileprovision) cho ${item.ipa.displayName}`
              : `Please select a Provisioning Profile for ${item.ipa.displayName}`,
            "error"
          );
          return;
        }
      }
      if (item.options.bundleIdMode === "custom") {
        const bid = (item.options.customBundleId ?? "").trim();
        if (!bid || !isValidBundleId(bid)) {
          setSelectedJobId(item.jobId);
          notify(
            lang === "vi"
              ? `Bundle ID tùy chỉnh không hợp lệ cho ${item.ipa.displayName} (vd: com.example.app)`
              : `Invalid Custom Bundle ID for ${item.ipa.displayName} (e.g. com.example.app)`,
            "error"
          );
          return;
        }
      }
    }

    appOperation.current = "batch";
    setIsRunning(true);
    setLogDrawerOpen(true);

    const requests = queue.map((item) => ({
      jobId: item.jobId,
      ipaPath: item.ipa.path,
      options: item.options,
      deviceUdids: selectedDeviceUdids,
    }));

    try {
      const outputs = await api.runBatchJobs(requests);
      const okCount = outputs.length;
      const failCount = requests.length - okCount;
      if (failCount === 0) {
        notify(
          lang === "vi"
            ? `Hoàn tất thành công ${okCount}/${requests.length} IPA!`
            : `Completed ${okCount}/${requests.length} IPA(s) successfully!`,
          "success"
        );
      } else if (okCount > 0) {
        notify(
          lang === "vi"
            ? `Hoàn tất ${okCount}/${requests.length} IPA · ${failCount} lỗi (xem Log)`
            : `Completed ${okCount}/${requests.length} IPA(s) · ${failCount} failed (check Logs)`,
          "error"
        );
      } else {
        notify(
          lang === "vi"
            ? `Thất bại ${failCount}/${requests.length} IPA — mở Log để xem lỗi chi tiết`
            : `Failed ${failCount}/${requests.length} IPA(s) — check Logs for details`,
          "error"
        );
      }
    } catch (e: unknown) {
      notify(String(e), "error");
    } finally {
      appOperation.current = null;
      setIsRunning(false);
      await refreshVault();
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
  const selectedItem = queue.find((q) => q.jobId === selectedJobId) ?? queue[0] ?? null;
  const activeProfile =
    db.profiles.find((p) => p.id === selectedItem?.options.profileId) ?? db.profiles[0] ?? null;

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
    { id: "github", label: t("nav_github") },
    {
      id: "vault",
      label: t("nav_vault"),
      badge: db.profiles.length + allCertificates.length || undefined,
    },
    {
      id: "devices",
      label: t("nav_devices"),
      badge: devices.length || undefined,
      accentBadge: devices.length > 0,
    },
    { id: "sources", label: t("nav_sources") },
  ];

  return (
    <div className="h-screen w-screen flex flex-col bg-[#0b0d12] text-[#f4f6fb] overflow-hidden select-none">
      <div data-tauri-drag-region={isDesktop || undefined} className="flex shrink-0 items-center gap-2 px-3.5 py-2">
        <div data-tauri-drag-region={isDesktop || undefined} aria-hidden="true"
          className={`window-drag-space flex-1 self-stretch ${hasMacWindowButtons ? "min-w-20" : "min-w-4"}`} />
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
            onSavePreset={handleSavePreset}
          />
        )}

        {activeTab === "github" && (
          <GithubBuilderPage
            githubToken={db.githubToken}
            onAddBuiltIpaToQueue={async (p) => {
              await handleAddIpas([p]);
              setActiveTab("signer");
            }}
            onNotify={notify}
          />
        )}

        {activeTab === "vault" && (
          <VaultPage
            certificates={allCertificates}
            profiles={db.profiles}
            ascConfig={db.ascConfig}
            connectedDevices={devices}
            onRefreshVault={refreshVault}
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

        {activeTab === "sources" && (
          <SourcesPage
            sources={db.altstoreSources}
            onRefreshVault={refreshVault}
            onAddDownloadedIpaToQueue={async (p) => {
              await handleAddIpas([p]);
              setActiveTab("signer");
            }}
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

        {/* Toast Notification (Borderless) */}
        {toast && (
          <div
            className={`fixed top-14 right-5 z-50 px-4 py-2.5 rounded-xl text-xs font-semibold shadow-2xl backdrop-blur-md transition-all ${
              toast.type === "error"
                ? "bg-rose-950/95 text-rose-200"
                : "bg-emerald-950/95 text-emerald-200"
            }`}
          >
            {toast.msg}
          </div>
        )}
      </main>

      {/* ==================== UNIFIED FLOATING BOTTOM ACTION DOCK ==================== */}
      <footer className="mx-3.5 mb-3 px-3.5 py-2.5 rounded-[18px] bg-[#181c27] shadow-xl shadow-black/35 flex items-center justify-between gap-3 shrink-0">
        {/* Adaptive Multi-Device Selector (1–3 inline chips; 4–10+ clean slide-up popover) */}
        <DeviceDockPicker
          devices={devices}
          selectedUdids={selectedDeviceUdids}
          activeProfile={activeProfile}
          disabled={isRunning}
          onToggleDevice={handleToggleDevice}
          onSelectAll={(udids) => !isRunning && setSelectedDeviceUdids(udids)}
          onClearAll={() => !isRunning && setSelectedDeviceUdids([])}
          onRefresh={refreshDevices}
        />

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

          <button
            disabled={!canRun}
            onClick={handleRunBatch}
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
          </button>
        </div>
      </footer>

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
