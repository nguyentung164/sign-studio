import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Bookmark,
  CheckCheck,
  ChevronDown,
  Cpu,
  Download,
  FilePlus2,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  Loader2,
  Package,
  Plus,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  TonalCheckbox,
  TonalSelect,
  TonalSlider,
  TonalSwitch,
} from "../components/FormControls";
import { IpaImportFeedback } from "../components/IpaImportFeedback";
import { SigningReadiness, type SigningReadinessProps } from "../components/SigningReadiness";
import { api, formatBytes, ipaFileName, pickFiles } from "../lib/api";
import { explainError } from "../lib/explainError";
import { usesTeamId } from "../lib/installPlan";
import {
  extractEmbeddedTweaks,
  getDeviceAppStatus,
  getEnabledQueueItems,
  getQueueVariants,
  hasNotificationExtension,
  isQueueItemEnabled,
  isStatusNeedingInstall,
  normalizeIpaPath,
} from "../lib/ipaQueue";
import { useI18n } from "../lib/i18n";
import { loadsInExtensions } from "../types";
import type {
  AppPreset,
  BundleIdMode,
  HookFramework,
  InstalledAppInfo,
  IpaImportReport,
  IpaInfo,
  QueueItem,
  SigningMode,
  SigningOptions,
  VaultCertificate,
  VaultProfile,
} from "../types";

interface SignerPageProps {
  queue: QueueItem[];
  pendingIpaPaths: string[];
  importReport: IpaImportReport | null;
  onDismissImportReport: () => void;
  onDismissJobDuplicates: (jobId: string) => void;
  onSwitchVariant: (jobId: string, ipa: IpaInfo) => boolean;
  onRemoveVariant: (jobId: string, path: string) => void;
  onToggleJobEnabled: (jobId: string) => void;
  onSetAllJobsEnabled: (enabled: boolean) => void;
  onSelectNeededJobs: () => void;
  deviceApps: InstalledAppInfo[] | undefined;
  teamId: string | undefined;
  selectedJobId: string | null;
  onSelectJob: (id: string) => void;
  onAddIpas: (paths: string[]) => Promise<void>;
  onRemoveJob: (id: string) => void;
  onClearCompleted: () => void;
  onUpdateOptions: (jobId: string, patch: Partial<SigningOptions>) => void;
  onApplyOptionsToAll: (options: SigningOptions) => void;
  certificates: VaultCertificate[];
  profiles: VaultProfile[];
  presets: AppPreset[];
  cachedFrameworks: string[];
  isRunning: boolean;
  readiness: SigningReadinessProps;
  onRefreshFrameworks: () => Promise<unknown>;
  onNotify: (msg: string, type?: "success" | "error") => void;
  onSavePreset: (name: string, matchBundleId: string, options: SigningOptions) => Promise<void>;
}

const rowLabel = "text-[11px] font-medium text-slate-400";
const compactField = "w-full px-2.5 py-1.5 rounded-lg bg-[#202534] text-xs text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/45";
const segment = (active: boolean) =>
  `py-1 px-2 rounded-md text-xs transition-colors cursor-pointer truncate ${
    active ? "bg-indigo-500/28 text-white font-semibold" : "text-slate-400 hover:text-slate-200 font-medium"
  }`;

export const SignerPage: React.FC<SignerPageProps> = ({
  queue,
  pendingIpaPaths,
  importReport,
  onDismissImportReport,
  onDismissJobDuplicates,
  onSwitchVariant,
  onRemoveVariant,
  onToggleJobEnabled,
  onSetAllJobsEnabled,
  onSelectNeededJobs,
  deviceApps,
  teamId,
  selectedJobId,
  onSelectJob,
  onAddIpas,
  onRemoveJob,
  onClearCompleted,
  onUpdateOptions,
  onApplyOptionsToAll,
  certificates,
  profiles,
  presets,
  cachedFrameworks,
  isRunning,
  readiness,
  onRefreshFrameworks,
  onNotify,
  onSavePreset,
}) => {
  const { lang, t } = useI18n();
  const [advanced, setAdvanced] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<"signing" | "tweaks" | "patcher">("signing");
  const [presetNameInput, setPresetNameInput] = useState("");
  const [showPresetModal, setShowPresetModal] = useState(false);
  const [installingFramework, setInstallingFramework] = useState(false);
  const [expandedVariantJobs, setExpandedVariantJobs] = useState<Record<string, boolean>>({});

  const handleInstallFramework = async () => {
    setInstallingFramework(true);
    try {
      const [path] = await pickFiles({
        title: t("hook_install_zip"),
        filters: [{ name: "ZIP", extensions: ["zip"] }],
      });
      if (!path) return;
      const name = await api.importHookFramework(path);
      await onRefreshFrameworks();
      onNotify(`${t("hook_installed")} ${name}`, "success");
    } catch (e: unknown) {
      onNotify(String(e), "error");
    } finally {
      setInstallingFramework(false);
    }
  };

  const selectedItem = useMemo(
    () => queue.find((q) => q.jobId === selectedJobId) ?? queue[0] ?? null,
    [queue, selectedJobId]
  );

  const selectedProfile = useMemo(
    () => profiles.find((p) => p.id === selectedItem?.options.profileId) ?? null,
    [profiles, selectedItem]
  );

  const selectedCert = useMemo(
    () => certificates.find((c) => c.id === selectedItem?.options.certId) ?? null,
    [certificates, selectedItem]
  );

  const hasCompletedJobs = useMemo(
    () => queue.some((q) => q.status === "success"),
    [queue]
  );

  const tweaks = selectedItem?.options.tweaks;
  const [runtimeNeeded, setRuntimeNeeded] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  useEffect(() => {
    setRuntimeNeeded(false);
    setRuntimeError(null);
    if (!advanced || inspectorTab !== "tweaks" || !tweaks?.length) return;
    let current = true;
    void api.inspectTweakRuntime(tweaks).then(
      (needed) => { if (current) setRuntimeNeeded(needed); },
      (error: unknown) => { if (current) setRuntimeError(String(error)); },
    );
    return () => { current = false; };
  }, [tweaks, inspectorTab, advanced]);

  const enabledQueue = useMemo(() => getEnabledQueueItems(queue), [queue]);
  const allEnabled = queue.length > 0 && enabledQueue.length === queue.length;
  const someEnabled = enabledQueue.length > 0 && !allEnabled;

  const statusByJob = useMemo(() => {
    const map = new Map<string, ReturnType<typeof getDeviceAppStatus>>();
    if (!deviceApps) return map;
    for (const item of queue) {
      map.set(item.jobId, getDeviceAppStatus(item, deviceApps, teamId));
    }
    return map;
  }, [queue, deviceApps, teamId]);

  const showSelectNeeded = useMemo(() => {
    if (queue.length < 2 || !deviceApps) return false;
    let hasSame = false;
    let hasNeeded = false;
    for (const item of queue) {
      const st = statusByJob.get(item.jobId);
      if (st?.kind === "same_version") hasSame = true;
      else if (isStatusNeedingInstall(st)) hasNeeded = true;
    }
    return hasSame && hasNeeded;
  }, [queue, deviceApps, statusByJob]);

  const matchedPresetCount = useMemo(
    () => enabledQueue.filter((q) => presets.some((p) => p.matchBundleId === q.ipa.bundleId)).length,
    [enabledQueue, presets]
  );

  const totalQueueSize = useMemo(
    () => enabledQueue.reduce((sum, item) => sum + item.ipa.fileSize, 0),
    [enabledQueue]
  );

  const focusQueueItem = (jobId: string) => {
    onSelectJob(jobId);
    setExpandedVariantJobs((prev) => ({ ...prev, [jobId]: true }));
    requestAnimationFrame(() => {
      const card = document.getElementById(`queue-ipa-${jobId}`);
      card?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      card?.focus({ preventScroll: true });
    });
  };

  useEffect(() => {
    if (!importReport?.duplicates.length) return;
    const affectedIds = [...new Set(importReport.duplicates.map((duplicate) => duplicate.jobId))];
    setExpandedVariantJobs((prev) => {
      const next = { ...prev };
      for (const id of affectedIds) next[id] = true;
      return next;
    });
    if (importReport.added === 0 && affectedIds[0]) {
      const targetId = affectedIds[0];
      requestAnimationFrame(() => {
        const card = document.getElementById(`queue-ipa-${targetId}`);
        card?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      });
    }
  }, [importReport?.id]);

  const samePathDuplicatesByJob = useMemo(() => {
    const map = new Map<string, string[]>();
    if (!importReport) return map;
    for (const duplicate of importReport.duplicates) {
      if (duplicate.kind !== "same_path") continue;
      const list = map.get(duplicate.jobId) ?? [];
      if (!list.some((p) => normalizeIpaPath(p) === normalizeIpaPath(duplicate.path))) {
        list.push(duplicate.path);
      }
      map.set(duplicate.jobId, list);
    }
    return map;
  }, [importReport]);

  const handleBrowseIpas = async () => {
    if (isRunning) return;
    try {
      const paths = await pickFiles({
        title: t("select_ipa_files"),
        multiple: true,
        filters: [{ name: "iOS App Archive", extensions: ["ipa"] }],
      });
      if (paths.length > 0) await onAddIpas(paths);
    } catch (error: unknown) {
      onNotify(String(error), "error");
    }
  };

  const handleAddTweaks = async () => {
    if (!selectedItem) return;
    const paths = await pickFiles({
      title: t("tweaks_title"),
      multiple: true,
      filters: [{ name: "iOS Tweaks", extensions: ["deb", "dylib", "zip"] }],
    });
    if (paths.length === 0) return;
    const existing = selectedItem.options.tweaks;
    const existingPaths = new Set(existing.map((tw) => tw.path.trim().toLowerCase()));
    const added = paths
      .filter((p) => !existingPaths.has(p.trim().toLowerCase()))
      .map((p) => {
        const name = p.split(/[\\/]/).pop() || p;
        const ext = name.split(".").pop()?.toLowerCase() || "dylib";
        return { path: p, name, kind: ext };
      });
    if (added.length === 0) return;
    onUpdateOptions(selectedItem.jobId, { tweaks: [...existing, ...added] });
  };

  const handlePickCustomIcon = async () => {
    if (!selectedItem) return;
    const paths = await pickFiles({
      title: t("change_icon"),
      filters: [{ name: "Image", extensions: ["png", "jpg", "jpeg", "webp"] }],
    });
    if (paths[0]) {
      onUpdateOptions(selectedItem.jobId, { customIconPath: paths[0] });
    }
  };

  const handlePickOutputDir = async () => {
    if (!selectedItem) return;
    const dirs = await pickFiles({
      title: t("output_folder"),
      directory: true,
    });
    if (dirs[0]) {
      onUpdateOptions(selectedItem.jobId, { outputDir: dirs[0] });
    }
  };

  const togglePlugin = (pluginName: string) => {
    if (!selectedItem) return;
    const cur = selectedItem.options.keepPlugins;
    const next = cur.includes(pluginName)
      ? cur.filter((p) => p !== pluginName)
      : [...cur, pluginName];
    onUpdateOptions(selectedItem.jobId, { keepPlugins: next, keepAllPlugins: false });
  };

  const handlePresetApply = (presetId: string) => {
    if (!selectedItem) return;
    const preset = presets.find((p) => p.id === presetId);
    if (!preset) return;
    onUpdateOptions(selectedItem.jobId, { ...preset.options });
  };

  const handleConfirmSavePreset = async () => {
    if (!selectedItem || !presetNameInput.trim()) return;
    await onSavePreset(presetNameInput.trim(), selectedItem.ipa.bundleId, selectedItem.options);
    setPresetNameInput("");
    setShowPresetModal(false);
  };

  const signingModes: { id: SigningMode; label: string; desc: string }[] = [
    { id: "certificate_sign", label: t("mode_cert"), desc: t("mode_cert_desc") },
    { id: "export_ipa", label: t("mode_export"), desc: t("mode_export_desc") },
    { id: "normal_install", label: t("mode_normal"), desc: t("mode_normal_desc") },
    { id: "ad_hoc_sign", label: t("mode_adhoc"), desc: t("mode_adhoc_desc") },
  ];

  const hookFrameworks: { id: HookFramework; label: string; hint: string }[] = [
    { id: "auto", label: t("hook_auto"), hint: t("hook_auto_hint") },
    { id: "elle_kit", label: t("hook_ellekit"), hint: t("hook_ellekit_hint") },
    { id: "cydia_substrate", label: t("hook_substrate"), hint: t("hook_substrate_hint") },
    { id: "substitute", label: t("hook_substitute"), hint: t("hook_substitute_hint") },
    { id: "none", label: t("hook_none"), hint: t("hook_none_hint") },
  ];

  const currentModeObj = signingModes.find((m) => m.id === selectedItem?.options.signingMode);
  const currentHookObj = hookFrameworks.find((h) => h.id === selectedItem?.options.hookFramework);
  const runtimeNames = currentHookObj?.id === "cydia_substrate" ? "CydiaSubstrate.framework"
    : currentHookObj?.id === "substitute" ? "Substitute.framework / CydiaSubstrate.framework"
    : "ElleKit.framework / CydiaSubstrate.framework";
  const hasRuntime = cachedFrameworks.includes("CydiaSubstrate.framework") ||
    (currentHookObj?.id === "substitute"
      ? cachedFrameworks.includes("Substitute.framework")
      : currentHookObj?.id !== "cydia_substrate" && cachedFrameworks.includes("ElleKit.framework"));

  return (
    <div className="h-full grid grid-cols-[clamp(310px,26vw,360px)_minmax(0,1fr)] gap-3 px-3.5 pb-3 overflow-hidden">
      {/* LEFT RAIL: BORDERLESS BATCH QUEUE */}
      <aside className="rounded-[18px] bg-[#11141c] p-3 flex flex-col gap-2.5 min-h-0 overflow-hidden">
        <div className="flex items-center justify-between gap-2 px-1 pt-0.5">
          <div className="flex items-center gap-2 min-w-0">
            {queue.length > 1 && (
              <TonalCheckbox
                checked={allEnabled}
                indeterminate={someEnabled}
                disabled={isRunning}
                ariaLabel={t(allEnabled ? "queue_deselect_all" : "queue_select_all")}
                title={t(allEnabled ? "queue_deselect_all" : "queue_select_all")}
                onChange={() => onSetAllJobsEnabled(!allEnabled)}
              />
            )}
            <span className="truncate text-[11px] font-bold uppercase tracking-wider text-slate-400">
              {t("queue_title")} (
              {queue.length > 1 && enabledQueue.length < queue.length
                ? `${enabledQueue.length}/${queue.length + pendingIpaPaths.length}`
                : queue.length + pendingIpaPaths.length}
              )
            </span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {showSelectNeeded && !isRunning && (
              <button
                type="button"
                onClick={onSelectNeededJobs}
                title={t("queue_select_needed_tip")}
                className="px-2 py-1 rounded-lg bg-emerald-500/14 hover:bg-emerald-500/24 text-emerald-300 text-[10.5px] font-semibold transition-colors cursor-pointer"
              >
                {t("queue_select_needed")}
              </button>
            )}
            {hasCompletedJobs && !isRunning && (
              <button
                onClick={onClearCompleted}
                title={lang === "vi" ? "Dọn các IPA đã xong" : "Clear completed"}
                className="p-1 rounded-lg bg-emerald-500/14 hover:bg-emerald-500/24 text-emerald-300 transition-colors cursor-pointer"
              >
                <CheckCheck className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              onClick={handleBrowseIpas}
              disabled={isRunning}
              className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-500/18 hover:bg-indigo-500/28 disabled:opacity-40 text-indigo-300 text-[11px] font-semibold transition-colors cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              {t("add")}
            </button>
          </div>
        </div>

        {importReport && (
          <IpaImportFeedback
            key={importReport.id}
            report={importReport}
            queue={queue}
            onGoTo={focusQueueItem}
            onDismiss={onDismissImportReport}
          />
        )}

        {/* Queue items */}
        <div className="flex-1 overflow-y-auto space-y-2 pr-0.5">
          {queue.length === 0 && pendingIpaPaths.length === 0 ? (
            <button
              onClick={handleBrowseIpas}
              disabled={isRunning}
              className="w-full h-44 rounded-2xl bg-[#181c27] hover:bg-[#202534] transition-colors flex flex-col items-center justify-center text-center px-4 cursor-pointer group"
            >
              <div className="w-10 h-10 rounded-xl bg-indigo-500/15 flex items-center justify-center mb-2.5 group-hover:scale-105 transition-transform">
                <FilePlus2 className="w-5 h-5 text-indigo-300" />
              </div>
              <p className="text-xs font-semibold text-slate-200">{t("queue_empty")}</p>
              <p className="text-[11px] mt-1 text-slate-400 leading-relaxed">
                {t("queue_empty_hint")}
              </p>
            </button>
          ) : (
            queue.map((item) => {
              const isSelected = selectedItem?.jobId === item.jobId;
              const displayTitle = item.options.customDisplayName || item.ipa.displayName;
              const bid =
                item.options.bundleIdMode === "custom" && item.options.customBundleId
                  ? item.options.customBundleId
                  : item.ipa.bundleId;
              const variants = getQueueVariants(item);
              const activePathKey = normalizeIpaPath(item.ipa.path);
              const variantsExpanded = expandedVariantJobs[item.jobId] ?? true;
              const samePathDuplicates = samePathDuplicatesByJob.get(item.jobId) ?? [];
              const enabled = isQueueItemEnabled(item);
              const deviceStatus = statusByJob.get(item.jobId) ?? null;

              return (
                <div
                  key={item.jobId}
                  id={`queue-ipa-${item.jobId}`}
                  tabIndex={-1}
                  onClick={() => onSelectJob(item.jobId)}
                  className={`anim-rise p-2.5 rounded-[14px] transition-all duration-200 cursor-pointer focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-indigo-400 ${
                    isSelected
                      ? "bg-gradient-to-br from-indigo-500/24 to-sky-500/10 ring-1 ring-inset ring-indigo-400/28 shadow-lg shadow-black/25"
                      : "bg-[#181c27] hover:bg-[#1f2434] ring-1 ring-inset ring-transparent hover:ring-white/[0.06]"
                  } ${!enabled ? (isSelected ? "opacity-80" : "opacity-55 hover:opacity-85") : ""}`}
                >
                  <div className="flex items-start gap-2.5">
                    <div className="flex items-center gap-2 shrink-0">
                      <TonalCheckbox
                        checked={enabled}
                        disabled={isRunning}
                        stopPropagation
                        ariaLabel={`${t("queue_toggle_item")}: ${displayTitle}`}
                        title={t("queue_toggle_item")}
                        onChange={() => onToggleJobEnabled(item.jobId)}
                      />
                      {item.ipa.iconBase64 ? (
                        <img
                          src={item.ipa.iconBase64}
                          alt={displayTitle}
                          className="w-9 h-9 rounded-[10px] object-cover shrink-0 shadow-md shadow-black/30"
                        />
                      ) : (
                        <div className="w-9 h-9 rounded-[10px] bg-gradient-to-br from-indigo-500/35 to-cyan-500/25 flex items-center justify-center shrink-0">
                          <Package className="w-4 h-4 text-indigo-200" />
                        </div>
                      )}
                    </div>

                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-1">
                        <p className="text-xs font-semibold text-white truncate">{displayTitle}</p>
                        <button
                          disabled={isRunning}
                          onClick={(e) => {
                            e.stopPropagation();
                            onRemoveJob(item.jobId);
                          }}
                          className="p-0.5 rounded text-slate-500 hover:text-rose-400 disabled:opacity-30 transition-colors cursor-pointer"
                          title={t("remove_from_queue")}
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      <p className="text-[10.5px] text-slate-400 truncate font-mono">{bid}</p>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 mt-2 flex-wrap">
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-white/[0.06] text-slate-300 font-medium">
                      v{item.options.customVersion || item.ipa.version}
                    </span>
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-white/[0.05] text-slate-400">
                      {formatBytes(item.ipa.fileSize)}
                    </span>
                    {usesTeamId(item) || (item.options.bundleIdMode === "preserve_original" && !item.options.keepNotifications) ? null
                      : item.options.keepNotifications ? (
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 font-medium">
                        {t("tag_push_id")}
                      </span>
                    ) : (
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-300 font-medium">
                        {t("tag_duplicate")}
                      </span>
                    )}
                    {item.options.tweaks.length > 0 && (
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-300 font-medium">
                        +{item.options.tweaks.length} tweak
                      </span>
                    )}
                    {item.ipa.isEncrypted && (
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-rose-500/20 text-rose-300 font-medium">
                        {t("tag_encrypted")}
                      </span>
                    )}
                    {deviceStatus && (
                      deviceStatus.kind === "not_installed" ? (
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-sky-500/14 text-sky-300 font-medium">
                          {t("status_not_installed")}
                        </span>
                      ) : deviceStatus.kind === "update" ? (
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-200 font-semibold">
                          {t("status_update")} v{deviceStatus.installedVersion} → v{item.ipa.version}
                        </span>
                      ) : deviceStatus.kind === "same_version" ? (
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-white/[0.06] text-slate-400 font-medium">
                          {t("status_installed_same")} · v{deviceStatus.installedVersion}
                        </span>
                      ) : deviceStatus.kind === "downgrade" ? (
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-500/16 text-amber-200 font-medium">
                          {t("status_downgrade")} (v{deviceStatus.installedVersion})
                        </span>
                      ) : (
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-500/18 text-amber-200 font-medium">
                          {t(deviceStatus.appStore ? "status_app_store" : "status_other_signer")}
                        </span>
                      )
                    )}
                  </div>

                  {/* Inline Duplicate Variants Switcher */}
                  {variants.length > 1 && (
                    <div
                      className="mt-2.5 border-t border-white/[0.07] pt-2"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        aria-expanded={variantsExpanded}
                        onClick={() =>
                          setExpandedVariantJobs((prev) => ({
                            ...prev,
                            [item.jobId]: !variantsExpanded,
                          }))
                        }
                        className="flex w-full items-center justify-between gap-1.5 rounded-md px-1 py-0.5 text-[10.5px] font-semibold text-indigo-200 hover:bg-white/[0.05] transition-colors cursor-pointer"
                      >
                        <span className="inline-flex items-center gap-1.5">
                          <Layers aria-hidden className="size-3 text-indigo-300" />
                          {t("queue_variants_count").replace("{count}", String(variants.length))}
                        </span>
                        <ChevronDown
                          aria-hidden
                          className={`size-3 text-slate-400 transition-transform duration-200 ${variantsExpanded ? "rotate-180" : ""}`}
                        />
                      </button>

                      <div className="accordion" data-open={variantsExpanded ? "true" : "false"}>
                        <div className="accordion-inner">
                          <div className="mt-1.5 space-y-1">
                            {variants.map((variant) => {
                              const active = normalizeIpaPath(variant.path) === activePathKey;
                              const fileName = variant.fileName || ipaFileName(variant.path);
                              const hasPush = hasNotificationExtension(variant);
                              const embeddedTweaks = extractEmbeddedTweaks(variant.dylibs);
                              const tweakSummary = embeddedTweaks.length <= 2
                                ? embeddedTweaks.join(", ")
                                : `${embeddedTweaks.slice(0, 2).join(", ")} +${embeddedTweaks.length - 2}`;

                              return (
                                <div
                                  key={variant.path}
                                  className={`group flex items-center gap-1 rounded-lg transition-all duration-150 ${
                                    active
                                      ? "bg-indigo-500/20 ring-1 ring-inset ring-indigo-400/35"
                                      : "bg-[#11141c]/80 hover:bg-white/[0.06] ring-1 ring-inset ring-white/[0.05]"
                                  }`}
                                >
                                  <button
                                    type="button"
                                    disabled={isRunning || readiness.busy}
                                    aria-pressed={active}
                                    onClick={() => onSwitchVariant(item.jobId, variant)}
                                    title={variant.path}
                                    className="flex min-w-0 flex-1 items-start gap-2 px-2 py-1.5 text-left cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
                                  >
                                    <span
                                      aria-hidden
                                      className={`mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full border transition-colors ${
                                        active
                                          ? "border-indigo-300 bg-indigo-400"
                                          : "border-slate-500 group-hover:border-slate-300"
                                      }`}
                                    >
                                      {active && <span className="check-pop size-1.5 rounded-full bg-[#0b0d12]" />}
                                    </span>
                                    <span className="min-w-0 flex-1">
                                      <span className="flex items-center justify-between gap-1.5">
                                        <span
                                          className={`truncate text-[11px] leading-4 ${
                                            active ? "font-semibold text-white" : "font-medium text-slate-200"
                                          }`}
                                        >
                                          {fileName}
                                        </span>
                                        {active && (
                                          <span className="shrink-0 rounded bg-indigo-400/20 px-1.5 py-0 text-[9.5px] font-semibold text-indigo-200">
                                            {t("queue_variant_active")}
                                          </span>
                                        )}
                                      </span>
                                      <span className="block truncate text-[10px] leading-4 text-slate-400">
                                        v{variant.version}
                                        {variant.buildNumber ? ` (${variant.buildNumber})` : ""} · {formatBytes(variant.fileSize)}
                                      </span>
                                      <span className="mt-1 flex flex-wrap items-center gap-1">
                                        <span
                                          className={`rounded px-1.5 py-0 text-[9.5px] font-semibold ${
                                            hasPush
                                              ? "bg-emerald-500/15 text-emerald-300"
                                              : "bg-amber-500/15 text-amber-300"
                                          }`}
                                        >
                                          {t(hasPush ? "variant_push_ok" : "variant_push_missing")}
                                        </span>
                                        {embeddedTweaks.length > 0 && (
                                          <span
                                            title={`${t("variant_tweaks_tip")}: ${embeddedTweaks.join(", ")}`}
                                            className="max-w-[180px] truncate rounded bg-sky-500/14 px-1.5 py-0 text-[9.5px] font-medium text-sky-200"
                                          >
                                            {tweakSummary}
                                          </span>
                                        )}
                                      </span>
                                    </span>
                                  </button>
                                  {!active && (
                                    <button
                                      type="button"
                                      disabled={isRunning || readiness.busy}
                                      onClick={() => onRemoveVariant(item.jobId, variant.path)}
                                      title={t("queue_variant_remove")}
                                      aria-label={t("queue_variant_remove")}
                                      className="mr-1 shrink-0 rounded p-1 text-slate-500 hover:bg-white/10 hover:text-rose-400 disabled:opacity-30 transition-colors cursor-pointer"
                                    >
                                      <X className="size-3" />
                                    </button>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Inline Same-Path Duplicate Notice */}
                  {samePathDuplicates.length > 0 && (
                    <div
                      onClick={(e) => e.stopPropagation()}
                      className="mt-2 flex items-center justify-between gap-1.5 rounded-lg bg-white/[0.04] px-2 py-1 text-[10.5px] text-slate-300"
                    >
                      <span
                        className="min-w-0 truncate"
                        title={samePathDuplicates.map(ipaFileName).join(", ")}
                      >
                        {t("queue_import_same_path")}:{" "}
                        <span className="font-medium text-slate-200">
                          {samePathDuplicates.map(ipaFileName).join(", ")}
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={() => onDismissJobDuplicates(item.jobId)}
                        title={t("queue_import_dismiss")}
                        aria-label={t("queue_import_dismiss")}
                        className="shrink-0 rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-white cursor-pointer"
                      >
                        <X className="size-3" />
                      </button>
                    </div>
                  )}

                  {/* Progress Bar */}
                  {item.status !== "queued" && (
                    <div className="mt-2.5 pt-2">
                      <div className="flex items-center justify-between text-[10.5px] mb-1">
                        <span
                          className={`truncate ${
                            item.status === "success"
                              ? "text-emerald-300 font-medium"
                              : item.status === "error"
                              ? "text-rose-300 font-medium"
                              : "text-indigo-200"
                          }`}
                        >
                          {item.status === "error" ? explainError(item.message, lang) : item.message}
                        </span>
                        <span className="text-slate-400 font-mono shrink-0 ml-2">
                          {item.percent}%
                        </span>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-black/35 overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all duration-300 ${
                            item.status === "success"
                              ? "bg-emerald-400"
                              : item.status === "error"
                              ? "bg-rose-500"
                              : "progress-sheen"
                          }`}
                          style={{ width: `${item.percent}%` }}
                        />
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
          <div role="status" className="empty:hidden space-y-2">
            {pendingIpaPaths.map((path) => (
              <div key={path} className="flex items-center gap-2.5 rounded-[14px] bg-[#181c27] p-2.5">
                <div className="flex size-9 shrink-0 items-center justify-center rounded-[10px] bg-indigo-500/15">
                  <Loader2 aria-hidden className="size-4 animate-spin text-indigo-300 motion-reduce:animate-none" />
                </div>
                <div className="min-w-0">
                  <p className="truncate text-xs font-semibold text-slate-100" title={path}>{ipaFileName(path)}</p>
                  <p className="mt-0.5 text-[11px] text-slate-400">{t("queue_inspecting")}</p>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Queue Footer: Summary + Compact Drop Trigger */}
        <div className="space-y-2 shrink-0 pt-1">
          {queue.length > 0 && (
            <div className="rounded-xl bg-white/[0.025] px-3 py-2 space-y-1 text-[11px]">
              {queue.length > 1 && (
                <div className="flex items-center justify-between text-slate-400">
                  <span>{t("batch_selected_count")}</span>
                  <span className={`font-semibold ${enabledQueue.length > 0 ? "text-indigo-200" : "text-slate-500"}`}>
                    {enabledQueue.length} / {queue.length} IPA
                  </span>
                </div>
              )}
              <div className="flex items-center justify-between text-slate-400">
                <span>{t("batch_total_size")}</span>
                <span className="font-semibold text-slate-200">{formatBytes(totalQueueSize)}</span>
              </div>
              {presets.length > 0 && (
                <div className="flex items-center justify-between text-slate-400">
                  <span>{t("batch_preset_match")}</span>
                  <span className="font-semibold text-emerald-300">
                    {matchedPresetCount} / {enabledQueue.length}
                  </span>
                </div>
              )}
            </div>
          )}

          <button
            onClick={handleBrowseIpas}
            disabled={isRunning}
            className="w-full py-2.5 px-3 rounded-xl bg-[#181c27] hover:bg-indigo-500/18 text-slate-300 hover:text-indigo-200 text-[11.5px] font-medium flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            {t("drop_compact_hint")}
          </button>
        </div>
      </aside>

      {/* RIGHT WORKSPACE: SMART BORDERLESS INSPECTOR */}
      <section className="rounded-[18px] bg-[#11141c] p-4 overflow-y-auto min-w-0">
        {!selectedItem && pendingIpaPaths.length > 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-slate-200">
            <Loader2 aria-hidden className="size-7 animate-spin text-indigo-300 motion-reduce:animate-none" />
            <p className="text-sm font-semibold">{t("queue_inspecting")}</p>
          </div>
        ) : !selectedItem ? (
          <div className="h-full flex flex-col items-center justify-center text-center max-w-md mx-auto">
            <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-indigo-500/20 to-sky-500/20 flex items-center justify-center mb-4 shadow-xl shadow-indigo-500/10">
              <Sparkles className="w-8 h-8 text-indigo-300" />
            </div>
            <h3 className="text-base font-bold text-white">{t("guide_first_install")}</h3>
            <p className="text-xs text-slate-400 mt-2 leading-relaxed">{t("guide_first_desc")}</p>
            <button
              onClick={handleBrowseIpas}
              disabled={isRunning}
              className="mt-5 px-4 py-2.5 rounded-xl bg-gradient-to-r from-indigo-500 to-sky-500 hover:brightness-110 text-white text-xs font-semibold flex items-center gap-2 transition-all shadow-lg shadow-indigo-500/25 cursor-pointer"
            >
              <FilePlus2 className="w-4 h-4" />
              {t("select_ipa_files")}
            </button>
          </div>
        ) : (
          <div key={`${selectedItem.jobId}:${selectedItem.ipa.path}`} className="anim-inspect max-w-5xl mx-auto space-y-3">
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-xs font-semibold text-slate-100"><span className="mr-2 text-indigo-300">1.</span>{" "}{t("guide_ipa")}</h3>
              <button type="button" onClick={() => setAdvanced((open) => !open)} aria-expanded={advanced}
                className="rounded-lg bg-[#202534] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-[#2b3345] transition-colors cursor-pointer">
                {t(advanced ? "guide_hide_advanced" : "guide_advanced")}
              </button>
            </div>
            <div className="flex items-center justify-between gap-4 flex-wrap">
              <div className="flex items-center gap-3.5 min-w-0 flex-1">
                <button
                  onClick={advanced ? handlePickCustomIcon : undefined}
                  disabled={!advanced || isRunning}
                  title={t("change_icon")}
                  className="relative group shrink-0 cursor-pointer"
                >
                  {selectedItem.ipa.iconBase64 ? (
                    <img
                      src={selectedItem.ipa.iconBase64}
                      alt={selectedItem.ipa.displayName}
                      className="w-10 h-10 rounded-[11px] object-cover shadow-lg shadow-black/35"
                    />
                  ) : (
                    <div className="w-10 h-10 rounded-[11px] bg-gradient-to-br from-indigo-500/35 to-cyan-500/25 flex items-center justify-center">
                      <Package className="w-5 h-5 text-indigo-200" />
                    </div>
                  )}
                  <div className="absolute inset-0 rounded-[11px] bg-black/60 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                    <ImageIcon className="w-4 h-4 text-white" />
                  </div>
                </button>

                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h2 className="text-[15.5px] font-bold text-white truncate">
                      {selectedItem.options.customDisplayName || selectedItem.ipa.displayName}
                    </h2>
                    <span className="px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-white/[0.06] text-slate-300">
                      v{selectedItem.ipa.version} · iOS {selectedItem.ipa.minIosVersion}+
                    </span>
                    {(() => {
                      const tweaks = extractEmbeddedTweaks(selectedItem.ipa.dylibs);
                      if (tweaks.length === 0) return null;
                      const label = tweaks.length <= 2 ? tweaks.join(", ") : `${tweaks.slice(0, 2).join(", ")} +${tweaks.length - 2}`;
                      return (
                        <span
                          title={`${t("variant_tweaks_tip")}: ${tweaks.join(", ")}`}
                          className="max-w-[240px] truncate px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-sky-500/14 text-sky-200"
                        >
                          {label}
                        </span>
                      );
                    })()}
                    {advanced && (selectedItem.ipa.isEncrypted ? (
                      <span className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-rose-500/18 text-rose-300">
                        {t("encrypted_warn")}
                      </span>
                    ) : (
                      <span className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-emerald-500/15 text-emerald-300">
                        {t("decrypted_ok")}
                      </span>
                    ))}
                    {advanced && selectedItem.options.customIconPath && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-indigo-500/20 text-indigo-200">
                        Icon: {selectedItem.options.customIconPath.split(/[\\/]/).pop()}
                        <button
                          type="button"
                          onClick={() =>
                            onUpdateOptions(selectedItem.jobId, { customIconPath: null })
                          }
                          className="hover:text-rose-300 cursor-pointer"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-slate-400 font-mono mt-0.5 truncate">
                    {advanced ? `${selectedItem.ipa.bundleId} · ${selectedItem.ipa.path}` : selectedItem.ipa.fileName}
                  </p>
                </div>
              </div>

              {/* Preset Controls */}
              {advanced && <div className="flex items-center gap-2 shrink-0">
                {presets.length > 0 && (
                  <TonalSelect
                    value=""
                    onChange={(val) => {
                      if (val) handlePresetApply(val);
                    }}
                    placeholder={t("apply_preset")}
                    compact
                    align="right"
                    className="w-40"
                    triggerClassName="bg-[#181c27] hover:bg-[#272d40]"
                    options={presets.map((p) => ({
                      value: p.id,
                      label: p.name,
                      sublabel: p.matchBundleId,
                      badge:
                        p.options.keepNotifications ? t("tag_push_id")
                          : p.options.bundleIdMode === "custom" ? t("tag_duplicate") : undefined,
                      badgeTone: p.options.keepNotifications ? "emerald" : "amber",
                    }))}
                  />
                )}
                <button
                  onClick={() => {
                    setPresetNameInput(
                      selectedItem.options.customDisplayName || selectedItem.ipa.displayName
                    );
                    setShowPresetModal(true);
                  }}
                  className="px-3 py-1.5 rounded-lg bg-[#181c27] hover:bg-[#272d40] text-xs font-medium text-slate-200 flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <Bookmark className="w-3.5 h-3.5 text-indigo-400" />
                  {t("save_preset")}
                </button>
                {queue.length > 1 && (
                  <button
                    onClick={() => onApplyOptionsToAll(selectedItem.options)}
                    className="px-3 py-1.5 rounded-lg bg-indigo-500/18 hover:bg-indigo-500/28 text-xs font-semibold text-indigo-300 transition-colors cursor-pointer"
                  >
                    {t("apply_all")}
                  </button>
                )}
              </div>}
            </div>

            <SigningReadiness key={`${selectedItem.jobId}:${selectedItem.ipa.path}`} item={selectedItem} {...readiness} />

            {/* Inline Save Preset Drawer */}
            {advanced && showPresetModal && (
              <div className="p-3 rounded-xl bg-indigo-500/12 flex items-center gap-2.5">
                <input
                  type="text"
                  value={presetNameInput}
                  onChange={(e) => setPresetNameInput(e.target.value)}
                  placeholder={t("preset_placeholder")}
                  className="flex-1 px-3 py-1.5 rounded-lg bg-[#0b0d12] text-xs text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/50"
                />
                <button
                  onClick={handleConfirmSavePreset}
                  className="px-3.5 py-1.5 rounded-lg bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-semibold cursor-pointer"
                >
                  {t("save")}
                </button>
                <button
                  onClick={() => setShowPresetModal(false)}
                  className="px-3 py-1.5 rounded-lg bg-[#181c27] hover:bg-[#272d40] text-slate-300 text-xs cursor-pointer"
                >
                  {t("cancel")}
                </button>
              </div>
            )}

            {/* Borderless Segmented Sub-tabs */}
            {advanced && <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="inline-flex items-center gap-1 p-0.5 rounded-lg bg-[#0b0d12]">
                {[
                  { id: "signing", label: t("tab_signing") },
                  {
                    id: "tweaks",
                    label: `${t("tab_tweaks")} (${selectedItem.options.tweaks.length})`,
                  },
                  {
                    id: "patcher",
                    label: `${t("tab_patcher")} (${selectedItem.ipa.plugins.length})`,
                  },
                ].map((tab) => {
                  const active = inspectorTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      onClick={() => setInspectorTab(tab.id as typeof inspectorTab)}
                      className={`px-3 py-1 rounded-md text-xs transition-all cursor-pointer ${
                        active
                          ? "bg-[#202534] text-white font-semibold shadow-sm"
                          : "text-slate-400 hover:text-slate-200 font-medium"
                      }`}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            </div>}

            {/* TAB 1: SIGNING & IDENTITY */}
            {advanced && inspectorTab === "signing" && (
              <div className="rounded-[14px] bg-[#181c27] p-3 grid grid-cols-[104px_minmax(0,1fr)] items-center gap-x-3 gap-y-2">
                <span className={rowLabel}>{t("signing_mode")}</span>
                <div className="grid grid-cols-4 gap-1 p-0.5 rounded-lg bg-[#0b0d12]">
                  {signingModes.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      title={m.desc}
                      aria-pressed={selectedItem.options.signingMode === m.id}
                      onClick={() => onUpdateOptions(selectedItem.jobId, { signingMode: m.id })}
                      className={segment(selectedItem.options.signingMode === m.id)}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
                <p className="col-start-2 -mt-1 text-[11px] text-slate-400">{currentModeObj?.desc}</p>

                {(selectedItem.options.signingMode === "certificate_sign" ||
                  selectedItem.options.signingMode === "export_ipa") && (
                  <>
                    <span className={rowLabel}>{t("row_signing_files")}</span>
                    <div className="grid grid-cols-2 gap-2">
                      <TonalSelect
                        value={selectedItem.options.certId ?? ""}
                        onChange={(val) => onUpdateOptions(selectedItem.jobId, { certId: val || null })}
                        placeholder={t(readiness.hasAppleConfig ? "select_auto" : "select_cert")}
                        disabled={isRunning}
                        compact
                        options={certificates.map((c) => ({
                          value: c.id,
                          label: c.commonName,
                          sublabel: `${c.source === "keychain" ? "macOS Keychain" : c.source === "apple_api" ? "Apple API" : ".p12 Vault"}${
                            c.teamId ? ` · ${c.teamId}` : ""
                          }`,
                          badge: c.certType,
                          badgeTone: c.certType === "Distribution" ? "emerald" : "amber",
                        }))}
                      />
                      <TonalSelect
                        value={selectedItem.options.profileId ?? ""}
                        onChange={(val) => onUpdateOptions(selectedItem.jobId, { profileId: val || null })}
                        placeholder={t(readiness.hasAppleConfig ? "select_auto" : "select_profile")}
                        disabled={isRunning}
                        align="right"
                        compact
                        options={profiles.map((p) => ({
                          value: p.id,
                          label: p.name,
                          sublabel: `${p.appId}${p.apsEnvironment ? ` · Push: ${p.apsEnvironment}` : ""}`,
                          badge: p.profileType,
                          badgeTone: p.profileType === "Ad Hoc" ? "indigo" : "amber",
                        }))}
                      />
                    </div>
                    {selectedProfile && (
                      <p className="col-start-2 -mt-1 text-[11px] text-slate-400">
                        {selectedProfile.profileType} · {t("badge_push")}: {selectedProfile.apsEnvironment ?? t("none")} ·{" "}
                        {t("badge_groups")}: {selectedProfile.appGroups.length} · {t("badge_photos")}:{" "}
                        {t(selectedProfile.communicationNotifications ? "yes" : "no")} ·{" "}
                        {selectedProfile.provisionedDevices.length} {t("devices_word")} · {selectedProfile.daysLeft} {t("days_left")}
                      </p>
                    )}
                  </>
                )}

                <span className={rowLabel}>Bundle ID</span>
                <div className="grid grid-cols-2 gap-2">
                  <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-[#0b0d12]">
                    {(
                      [
                        { id: "preserve_original", title: t("strat_push_title"), desc: t("strat_push_desc") },
                        { id: "custom", title: t("strat_dup_title"), desc: t("strat_dup_desc") },
                      ] as { id: BundleIdMode; title: string; desc: string }[]
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        title={opt.desc}
                        aria-pressed={selectedItem.options.bundleIdMode === opt.id}
                        onClick={() => onUpdateOptions(selectedItem.jobId, { bundleIdMode: opt.id })}
                        className={segment(selectedItem.options.bundleIdMode === opt.id)}
                      >
                        {opt.title}
                      </button>
                    ))}
                  </div>
                  <input
                    type="text"
                    aria-label="Bundle ID"
                    disabled={selectedItem.options.bundleIdMode !== "custom"}
                    value={
                      selectedItem.options.bundleIdMode === "custom"
                        ? selectedItem.options.customBundleId ?? ""
                        : selectedItem.ipa.bundleId
                    }
                    onChange={(e) => onUpdateOptions(selectedItem.jobId, { customBundleId: e.target.value || null })}
                    placeholder="com.example.app"
                    className={`${compactField} font-mono disabled:opacity-55`}
                  />
                </div>

                <span className={rowLabel}>{t("row_app_info")}</span>
                <div className="grid grid-cols-[2fr_1fr_1fr] gap-2">
                  {(
                    [
                      { key: "customDisplayName", label: t("field_display_name"), original: selectedItem.ipa.displayName },
                      { key: "customVersion", label: t("field_version"), original: selectedItem.ipa.version },
                      { key: "customMinIos", label: t("field_min_ios"), original: selectedItem.ipa.minIosVersion },
                    ] as const
                  ).map((entry) => (
                    <label key={entry.key} className="flex items-center gap-2 rounded-lg bg-[#202534] pl-2.5 text-[11px] text-slate-400 focus-within:ring-2 focus-within:ring-indigo-500/45">
                      <span className="shrink-0">{entry.label}</span>
                      <input
                        type="text"
                        value={selectedItem.options[entry.key] ?? ""}
                        onChange={(e) => onUpdateOptions(selectedItem.jobId, { [entry.key]: e.target.value || null })}
                        placeholder={entry.original}
                        className="min-w-0 flex-1 bg-transparent py-1.5 pr-2.5 text-xs text-white placeholder:text-slate-500 focus:outline-none"
                      />
                    </label>
                  ))}
                </div>
              </div>
            )}

            {/* TAB 2: TWEAKS & INJECTION */}
            {advanced && inspectorTab === "tweaks" && (
              <div className="space-y-2">
                <div className="p-3 rounded-[14px] bg-[#181c27] space-y-2">
                  <div className="flex items-center justify-between gap-3">
                    <h3 className="text-xs font-semibold text-slate-200" title={t("tweaks_desc")}>{t("tweaks_title")}</h3>
                    <button
                      onClick={handleAddTweaks}
                      className="px-3 py-1.5 rounded-lg bg-sky-500/18 hover:bg-sky-500/28 text-sky-300 text-xs font-semibold flex items-center gap-1.5 cursor-pointer shrink-0"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      {t("add_tweak")}
                    </button>
                  </div>

                  {selectedItem.options.tweaks.length === 0 ? (
                    <div className="text-[11px] text-slate-400">
                      {t("no_tweaks")}{" "}
                      <span className="text-white font-semibold">
                        {selectedItem.ipa.dylibs.length}
                      </span>
                    </div>
                  ) : (
                    <div className="rounded-xl overflow-hidden bg-[#11141c]">
                      <table className="w-full text-left border-collapse">
                        <thead>
                          <tr className="text-[10.5px] uppercase tracking-wider text-slate-400 bg-white/[0.02]">
                            <th className="py-1 px-3 font-semibold">{t("type")}</th>
                            <th className="py-1 px-3 font-semibold">{t("name")}</th>
                            <th className="py-1 px-3 font-semibold text-right">{t("actions")}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {selectedItem.options.tweaks.map((tw, idx) => (
                            <tr
                              key={`${tw.path}-${idx}`}
                              className="odd:bg-white/[0.015] hover:bg-white/[0.04] transition-colors"
                            >
                              <td className="py-1 px-3 w-20">
                                <span className="px-2 py-0.5 rounded-md bg-sky-500/15 text-sky-300 text-[10px] font-mono font-bold uppercase">
                                  .{tw.kind}
                                </span>
                              </td>
                              <td className="py-1 px-3">
                                <div className="text-xs font-medium text-white truncate">
                                  {tw.name}
                                </div>
                                <div className="text-[10.5px] text-slate-500 truncate font-mono">
                                  {tw.path}
                                </div>
                                {tw.kind === "dylib" && <label className="mt-0.5 flex w-fit cursor-pointer items-center gap-1.5 text-[11px] text-slate-300" title={t("tweak_extensions_hint")}>
                                  <input type="checkbox" className="accent-indigo-500" disabled={isRunning} checked={loadsInExtensions(tw)}
                                    onChange={(event) => { const intoExtensions = event.currentTarget.checked;
                                      onUpdateOptions(selectedItem.jobId, { tweaks: selectedItem.options.tweaks.map((other, i) => i === idx ? { ...other, intoExtensions } : other) }); }} />
                                  {t("tweak_extensions")}
                                </label>}
                              </td>
                              <td className="py-1 px-3 text-right">
                                <button
                                  onClick={() =>
                                    onUpdateOptions(selectedItem.jobId, {
                                      tweaks: selectedItem.options.tweaks.filter(
                                        (_, i) => i !== idx
                                      ),
                                    })
                                  }
                                  className="p-1.5 rounded-lg hover:bg-rose-500/15 text-slate-400 hover:text-rose-300 cursor-pointer"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                {/* Hooking Framework Selector */}
                <div className="p-3 rounded-[14px] bg-[#181c27] space-y-2">
                  <div className="flex items-center justify-between gap-3 flex-wrap">
                    <h3 className="text-xs font-semibold text-slate-200 flex items-center gap-1.5" title={t("hook_desc")}>
                      <Cpu className="w-3.5 h-3.5 text-indigo-400" />
                      {t("hook_title")}
                    </h3>
                    <div className="flex items-center gap-2 flex-wrap">
                      {currentHookObj && (
                        <span className="text-[11px] text-slate-400">
                          {currentHookObj.hint}
                        </span>
                      )}
                    </div>
                  </div>

                  {runtimeError && <p className="text-xs text-amber-200">{t("hook_inspect_error")} {runtimeError}</p>}
                  {runtimeNeeded && (!hasRuntime || selectedItem.options.hookFramework === "none") && (
                    <div className="p-3 rounded-xl bg-amber-500/12 flex items-center gap-2 text-[11.5px] text-amber-200 flex-wrap">
                      <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                      <span className="flex-1">{t(selectedItem.options.hookFramework === "none" ? "hook_enable_runtime" : "hook_missing_runtime")} {runtimeNames}</span>
                      {selectedItem.options.hookFramework !== "none" && (
                        <button
                          type="button"
                          disabled={installingFramework || isRunning}
                          onClick={handleInstallFramework}
                          className="px-2.5 py-1.5 rounded-lg bg-indigo-500/20 hover:bg-indigo-500/30 text-indigo-100 text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                        >
                          {installingFramework ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                          {t("hook_install_zip")}
                        </button>
                      )}
                    </div>
                  )}

                  <div className="grid grid-cols-5 gap-1 p-0.5 rounded-lg bg-[#0b0d12]">
                    {hookFrameworks.map((fw) => {
                      const active = selectedItem.options.hookFramework === fw.id;
                      return (
                        <button
                          key={fw.id}
                          onClick={() =>
                            onUpdateOptions(selectedItem.jobId, { hookFramework: fw.id })
                          }
                          className={segment(active)}
                        >
                          {fw.label}
                        </button>
                      );
                    })}
                  </div>

                  {/* Sideload Spoofer Borderless Switch Card */}
                  <button
                    type="button"
                    onClick={() =>
                      onUpdateOptions(selectedItem.jobId, {
                        sideloadSpoofer: !selectedItem.options.sideloadSpoofer,
                      })
                    }
                    className="w-full flex items-center justify-between gap-4 px-2.5 py-1.5 rounded-lg bg-[#202534] hover:bg-[#272d40] text-left transition-colors cursor-pointer"
                  >
                    <span className="min-w-0 truncate text-[11px] text-slate-400" title={t("spoofer_desc")}>
                      <span className="mr-2 text-xs font-medium text-slate-100">{t("spoofer_title")}</span>
                      {t("spoofer_desc")}
                    </span>
                    <TonalSwitch checked={selectedItem.options.sideloadSpoofer} />
                  </button>
                </div>
              </div>
            )}

            {/* TAB 3: PATCHER & PLUGINS */}
            {advanced && inspectorTab === "patcher" && (
              <div className="space-y-2">
                <div className="p-3 rounded-[14px] bg-[#181c27] space-y-2">
                  <h3 className="text-xs font-semibold text-slate-200">
                    {t("patcher_title")}
                  </h3>
                  <div className="grid grid-cols-2 gap-1.5">
                    {[
                      { key: "fixKeychainGroups", label: t("p_keychain"), desc: t("p_keychain_d") },
                      { key: "enableFileSharing", label: t("p_files"), desc: t("p_files_d") },
                      {
                        key: "removeSupportedDevices",
                        label: t("p_devices"),
                        desc: t("p_devices_d"),
                      },
                      { key: "removeWatchApp", label: t("p_watch"), desc: t("p_watch_d") },
                      {
                        key: "ignorePreflightErrors",
                        label: t("p_preflight"),
                        desc: t("p_preflight_d"),
                      },
                    ].map((item) => {
                      const on = Boolean(selectedItem.options[item.key as keyof SigningOptions]);
                      return (
                        <button
                          key={item.key}
                          type="button"
                          title={item.desc}
                          onClick={() =>
                            onUpdateOptions(selectedItem.jobId, {
                              [item.key]: !on,
                            } as Partial<SigningOptions>)
                          }
                          className="flex items-center justify-between gap-3 px-2.5 py-1.5 rounded-lg bg-[#202534] hover:bg-[#272d40] text-left transition-colors cursor-pointer"
                        >
                          <span className="min-w-0 truncate text-xs font-medium text-slate-100">{item.label}</span>
                          <TonalSwitch checked={on} />
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* PlugIns Borderless Table */}
                <div className="p-3 rounded-[14px] bg-[#181c27] space-y-2">
                  <div className="flex items-center justify-between gap-3 flex-wrap">
                    <h3 className="text-xs font-semibold text-slate-200 flex items-center gap-1.5" title={t("plugins_desc")}>
                      <Layers className="w-3.5 h-3.5 text-sky-400" />
                      {t("plugins_title")} ({selectedItem.ipa.plugins.length})
                    </h3>
                    <button
                      type="button"
                      onClick={() =>
                        onUpdateOptions(selectedItem.jobId, {
                          keepAllPlugins: !selectedItem.options.keepAllPlugins,
                        })
                      }
                      className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                        selectedItem.options.keepAllPlugins
                          ? "bg-sky-500/20 text-sky-300"
                          : "bg-[#202534] text-slate-300 hover:bg-[#272d40]"
                      }`}
                    >
                      {t("keep_all_plugins")}
                    </button>
                  </div>

                  {selectedItem.ipa.plugins.length === 0 ? (
                    <div className="text-xs text-slate-400 py-3">{t("no_plugins")}</div>
                  ) : (
                    <div className="rounded-xl overflow-hidden bg-[#11141c]">
                      <table className="w-full text-left border-collapse">
                        <thead>
                          <tr className="text-[10.5px] uppercase tracking-wider text-slate-400 bg-white/[0.02]">
                            <th className="py-1 px-3 w-10"></th>
                            <th className="py-1 px-3 font-semibold">{t("name")}</th>
                            <th className="py-1 px-3 font-semibold">Extension Point</th>
                            <th className="py-1 px-3 font-semibold text-right">{t("type")}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {selectedItem.ipa.plugins.map((pl) => {
                            const kept =
                              selectedItem.options.keepAllPlugins ||
                              selectedItem.options.keepPlugins.includes(pl.name);
                            return (
                              <tr
                                key={pl.name}
                                onClick={() => togglePlugin(pl.name)}
                                className={`cursor-pointer transition-colors ${
                                  kept
                                    ? "bg-emerald-500/[0.06] hover:bg-emerald-500/[0.1]"
                                    : "odd:bg-white/[0.015] hover:bg-white/[0.04] opacity-60"
                                }`}
                              >
                                <td className="py-1 px-3">
                                  <TonalCheckbox
                                    checked={kept}
                                    onChange={() => togglePlugin(pl.name)}
                                    tone="emerald"
                                    stopPropagation
                                  />
                                </td>
                                <td className="py-1 px-3 text-xs font-medium text-white">
                                  {pl.name}
                                </td>
                                <td className="py-1 px-3 text-[11px] font-mono text-slate-400 truncate max-w-[260px]">
                                  {pl.extensionPoint || pl.bundleId}
                                </td>
                                <td className="py-1 px-3 text-right">
                                  <span
                                    className={`text-[10px] px-2 py-0.5 rounded-full font-semibold ${
                                      pl.isNotification
                                        ? "bg-emerald-500/15 text-emerald-300"
                                        : pl.category === "safari"
                                        ? "bg-sky-500/15 text-sky-300"
                                        : "bg-white/[0.07] text-slate-400"
                                    }`}
                                  >
                                    {pl.category.replace("_", " ")}
                                  </span>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                {/* Output Directory & Upload Chunk */}
                <div className="p-3 rounded-[14px] bg-[#181c27] grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-300 mb-1">
                      {t("output_folder")}
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        readOnly
                        value={selectedItem.options.outputDir ?? t("output_default")}
                        className="flex-1 px-2.5 py-1.5 rounded-lg bg-[#202534] text-xs text-slate-300 truncate focus:outline-none"
                      />
                      <button
                        onClick={handlePickOutputDir}
                        className="px-2.5 py-1.5 rounded-lg bg-[#202534] hover:bg-[#272d40] text-xs text-slate-200 font-medium flex items-center gap-1.5 cursor-pointer"
                      >
                        <FolderOpen className="w-3.5 h-3.5" />
                        {t("browse")}
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium text-slate-300 mb-1">
                      {t("chunk_size")}:{" "}
                      <span className="text-indigo-300 font-mono font-semibold">
                        {selectedItem.options.uploadChunkMb} MB
                      </span>
                    </label>
                    <TonalSlider
                      min={1}
                      max={16}
                      value={selectedItem.options.uploadChunkMb}
                      onChange={(val) =>
                        onUpdateOptions(selectedItem.jobId, { uploadChunkMb: val })
                      }
                    />
                    <div className="flex justify-between text-[10px] text-slate-400 mt-1">
                      <span>{t("chunk_wifi")}</span>
                      <span>{t("chunk_usb")}</span>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
};
