import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  Bookmark,
  CheckCheck,
  Cpu,
  FilePlus2,
  FolderOpen,
  Image as ImageIcon,
  Layers,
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
import { formatBytes, pickFiles } from "../lib/api";
import { useI18n } from "../lib/i18n";
import type {
  AppPreset,
  BundleIdMode,
  HookFramework,
  QueueItem,
  SigningMode,
  SigningOptions,
  VaultCertificate,
  VaultProfile,
} from "../types";

interface SignerPageProps {
  queue: QueueItem[];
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
  onSavePreset: (name: string, matchBundleId: string, options: SigningOptions) => Promise<void>;
}

export const SignerPage: React.FC<SignerPageProps> = ({
  queue,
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
  onSavePreset,
}) => {
  const { lang, t } = useI18n();
  const [inspectorTab, setInspectorTab] = useState<"signing" | "tweaks" | "patcher">("signing");
  const [presetNameInput, setPresetNameInput] = useState("");
  const [showPresetModal, setShowPresetModal] = useState(false);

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

  // Live preflight diagnostics for the selected IPA
  const preflightWarnings = useMemo(() => {
    if (!selectedItem) return [] as string[];
    const warnings: string[] = [];
    const mode = selectedItem.options.signingMode;
    const needsCert = mode === "certificate_sign" || mode === "export_ipa";

    if (selectedItem.ipa.isEncrypted) {
      warnings.push(
        lang === "vi"
          ? "IPA này vẫn bị mã hóa FairPlay (chưa decrypt) — cài lên máy sẽ bị văng ngay khi mở."
          : "This IPA is FairPlay encrypted — sideloaded app will crash immediately on launch."
      );
    }

    if (needsCert) {
      if (selectedProfile && selectedProfile.expiresAt && selectedProfile.daysLeft < 0) {
        warnings.push(
          lang === "vi"
            ? `Hồ sơ cấp phép "${selectedProfile.name}" đã hết hạn ${-selectedProfile.daysLeft} ngày.`
            : `Provisioning profile "${selectedProfile.name}" expired ${-selectedProfile.daysLeft} day(s) ago.`
        );
      }
      if (selectedProfile && selectedProfile.profileType === "App Store") {
        warnings.push(
          lang === "vi"
            ? "Profile loại App Store không thể cài sideload — hãy chọn profile Ad Hoc hoặc Development."
            : "App Store profiles cannot be sideloaded — select an Ad Hoc or Development profile."
        );
      }
      if (selectedCert && selectedCert.expiresAt && selectedCert.daysLeft < 0) {
        warnings.push(
          lang === "vi"
            ? `Chứng chỉ ký "${selectedCert.commonName}" đã hết hạn.`
            : `Signing certificate "${selectedCert.commonName}" has expired.`
        );
      }
      if (
        selectedCert &&
        selectedProfile &&
        selectedCert.teamId &&
        selectedProfile.teamId &&
        selectedCert.teamId !== selectedProfile.teamId
      ) {
        warnings.push(
          lang === "vi"
            ? `Lệch Team ID: Chứng chỉ (${selectedCert.teamId}) khác Profile (${selectedProfile.teamId}).`
            : `Team ID mismatch: Certificate (${selectedCert.teamId}) vs Profile (${selectedProfile.teamId}).`
        );
      }
      if (
        selectedCert &&
        selectedProfile &&
        ((selectedProfile.profileType === "Development" &&
          selectedCert.certType === "Distribution") ||
          ((selectedProfile.profileType === "Ad Hoc" ||
            selectedProfile.profileType === "Enterprise") &&
            selectedCert.certType === "Development"))
      ) {
        warnings.push(
          lang === "vi"
            ? `Lệch loại chứng chỉ: Profile ${selectedProfile.profileType} không khớp với chứng chỉ ${selectedCert.certType}.`
            : `Type mismatch: ${selectedProfile.profileType} profile does not match ${selectedCert.certType} certificate.`
        );
      }
    }

    if (selectedItem.options.bundleIdMode === "custom") {
      const bid = (selectedItem.options.customBundleId ?? "").trim();
      if (
        !bid ||
        !/^[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*(?:\.[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*)+$/.test(bid)
      ) {
        warnings.push(
          lang === "vi"
            ? "Bundle ID tùy chỉnh chưa hợp lệ — hãy nhập đúng định dạng (vd: com.tenban.app)."
            : "Custom Bundle ID is empty or invalid — use reverse-DNS format (e.g. com.example.app)."
        );
      }
    }
    return warnings;
  }, [selectedItem, selectedProfile, selectedCert, lang]);

  const matchedPresetCount = useMemo(
    () => queue.filter((q) => presets.some((p) => p.matchBundleId === q.ipa.bundleId)).length,
    [queue, presets]
  );

  const totalQueueSize = useMemo(
    () => queue.reduce((sum, item) => sum + item.ipa.fileSize, 0),
    [queue]
  );

  const handleBrowseIpas = async () => {
    const paths = await pickFiles({
      title: t("select_ipa_files"),
      multiple: true,
      filters: [{ name: "iOS App Archive", extensions: ["ipa"] }],
    });
    if (paths.length > 0) {
      await onAddIpas(paths);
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

  return (
    <div className="h-full grid grid-cols-[260px_minmax(0,1fr)] gap-3 px-3.5 pb-3 overflow-hidden">
      {/* LEFT RAIL: BORDERLESS BATCH QUEUE */}
      <aside className="rounded-[18px] bg-[#11141c] p-3 flex flex-col gap-2.5 min-h-0 overflow-hidden">
        <div className="flex items-center justify-between px-1 pt-0.5">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
            {t("queue_title")} ({queue.length})
          </span>
          <div className="flex items-center gap-1">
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

        {/* Queue items */}
        <div className="flex-1 overflow-y-auto space-y-2 pr-0.5">
          {queue.length === 0 ? (
            <button
              onClick={handleBrowseIpas}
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
              return (
                <div
                  key={item.jobId}
                  onClick={() => onSelectJob(item.jobId)}
                  className={`p-2.5 rounded-[14px] transition-all cursor-pointer ${
                    isSelected
                      ? "bg-gradient-to-br from-indigo-500/24 to-sky-500/10 shadow-lg shadow-black/25"
                      : "bg-[#181c27] hover:bg-[#202534]"
                  }`}
                >
                  <div className="flex items-start gap-2.5">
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
                    {item.options.bundleIdMode === "preserve_original" ? (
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
                  </div>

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
                          {item.message}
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
                              : "bg-gradient-to-r from-indigo-500 to-sky-400"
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
        </div>

        {/* Queue Footer: Summary + Compact Drop Trigger */}
        <div className="space-y-2 shrink-0 pt-1">
          {queue.length > 0 && (
            <div className="rounded-xl bg-white/[0.025] px-3 py-2 space-y-1 text-[11px]">
              <div className="flex items-center justify-between text-slate-400">
                <span>{t("batch_total_size")}</span>
                <span className="font-semibold text-slate-200">{formatBytes(totalQueueSize)}</span>
              </div>
              <div className="flex items-center justify-between text-slate-400">
                <span>{t("batch_preset_match")}</span>
                <span className="font-semibold text-emerald-300">
                  {matchedPresetCount} / {queue.length}
                </span>
              </div>
            </div>
          )}

          <button
            onClick={handleBrowseIpas}
            className="w-full py-2.5 px-3 rounded-xl bg-[#181c27] hover:bg-indigo-500/18 text-slate-300 hover:text-indigo-200 text-[11.5px] font-medium flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            {t("drop_compact_hint")}
          </button>
        </div>
      </aside>

      {/* RIGHT WORKSPACE: SMART BORDERLESS INSPECTOR */}
      <section className="rounded-[18px] bg-[#11141c] p-5 overflow-y-auto min-w-0">
        {!selectedItem ? (
          <div className="h-full flex flex-col items-center justify-center text-center max-w-md mx-auto">
            <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-indigo-500/20 to-sky-500/20 flex items-center justify-center mb-4 shadow-xl shadow-indigo-500/10">
              <Sparkles className="w-8 h-8 text-indigo-300" />
            </div>
            <h3 className="text-base font-bold text-white">{t("ready_title")}</h3>
            <p className="text-xs text-slate-400 mt-2 leading-relaxed">{t("ready_desc")}</p>
            <button
              onClick={handleBrowseIpas}
              className="mt-5 px-4 py-2.5 rounded-xl bg-gradient-to-r from-indigo-500 to-sky-500 hover:brightness-110 text-white text-xs font-semibold flex items-center gap-2 transition-all shadow-lg shadow-indigo-500/25 cursor-pointer"
            >
              <FilePlus2 className="w-4 h-4" />
              {t("select_ipa_files")}
            </button>
          </div>
        ) : (
          <div className="max-w-5xl mx-auto space-y-4">
            {/* Compact 1-Row Hero App Header */}
            <div className="flex items-center justify-between gap-4 flex-wrap">
              <div className="flex items-center gap-3.5 min-w-0 flex-1">
                <button
                  onClick={handlePickCustomIcon}
                  title={t("change_icon")}
                  className="relative group shrink-0 cursor-pointer"
                >
                  {selectedItem.ipa.iconBase64 ? (
                    <img
                      src={selectedItem.ipa.iconBase64}
                      alt={selectedItem.ipa.displayName}
                      className="w-12 h-12 rounded-[13px] object-cover shadow-lg shadow-black/35"
                    />
                  ) : (
                    <div className="w-12 h-12 rounded-[13px] bg-gradient-to-br from-indigo-500/35 to-cyan-500/25 flex items-center justify-center">
                      <Package className="w-6 h-6 text-indigo-200" />
                    </div>
                  )}
                  <div className="absolute inset-0 rounded-[13px] bg-black/60 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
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
                    {selectedItem.ipa.isEncrypted ? (
                      <span className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-rose-500/18 text-rose-300">
                        {t("encrypted_warn")}
                      </span>
                    ) : (
                      <span className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-emerald-500/15 text-emerald-300">
                        {t("decrypted_ok")}
                      </span>
                    )}
                    {selectedItem.options.customIconPath && (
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
                    {selectedItem.ipa.bundleId} · {selectedItem.ipa.path}
                  </p>
                </div>
              </div>

              {/* Preset Controls */}
              <div className="flex items-center gap-2 shrink-0">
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
                        p.options.bundleIdMode === "preserve_original"
                          ? t("tag_push_id")
                          : t("tag_duplicate"),
                      badgeTone:
                        p.options.bundleIdMode === "preserve_original" ? "emerald" : "amber",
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
              </div>
            </div>

            {/* Inline Save Preset Drawer */}
            {showPresetModal && (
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
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-[#0b0d12]">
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
                      className={`px-3.5 py-1.5 rounded-lg text-xs transition-all cursor-pointer ${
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
            </div>

            {/* Live Preflight Warnings Banner */}
            {preflightWarnings.length > 0 && (
              <div className="p-3 rounded-xl bg-amber-500/12 space-y-1">
                {preflightWarnings.map((w, i) => (
                  <div key={i} className="flex items-start gap-2 text-xs text-amber-200">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                    <span>{w}</span>
                  </div>
                ))}
              </div>
            )}

            {/* TAB 1: SIGNING & IDENTITY — Fits above the fold with zero scroll! */}
            {inspectorTab === "signing" && (
              <div className="space-y-3.5">
                {/* Compact 4-Segment Signing Mode */}
                <div className="p-3.5 rounded-[14px] bg-[#181c27] space-y-2.5">
                  <div className="flex items-center justify-between gap-3 flex-wrap">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                      {t("signing_mode")}
                    </span>
                    <span className="text-[11.5px] text-slate-300 flex items-center gap-2">
                      <span className="w-1.5 h-1.5 rounded-full bg-indigo-400 shrink-0" />
                      {currentModeObj?.desc}
                    </span>
                  </div>
                  <div className="grid grid-cols-4 gap-1 p-1 rounded-xl bg-[#0b0d12]">
                    {signingModes.map((m) => {
                      const active = selectedItem.options.signingMode === m.id;
                      return (
                        <button
                          key={m.id}
                          onClick={() =>
                            onUpdateOptions(selectedItem.jobId, { signingMode: m.id })
                          }
                          className={`py-2 px-2 rounded-lg text-xs transition-all cursor-pointer truncate ${
                            active
                              ? "bg-indigo-500/28 text-white font-semibold"
                              : "text-slate-400 hover:text-slate-200 font-medium"
                          }`}
                        >
                          {m.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Certificate & Profile + Health Strip */}
                {(selectedItem.options.signingMode === "certificate_sign" ||
                  selectedItem.options.signingMode === "export_ipa") && (
                  <div className="p-3.5 rounded-[14px] bg-[#181c27] space-y-3">
                    <div className="grid grid-cols-2 gap-3.5">
                      <div>
                        <label className="block text-[11px] font-medium text-slate-400 mb-1.5">
                          {t("label_cert")}
                        </label>
                        <TonalSelect
                          value={selectedItem.options.certId ?? ""}
                          onChange={(val) =>
                            onUpdateOptions(selectedItem.jobId, { certId: val || null })
                          }
                          placeholder={t("select_cert")}
                          disabled={isRunning}
                          options={certificates.map((c) => ({
                            value: c.id,
                            label: c.commonName,
                            sublabel: `${c.source === "keychain" ? "macOS Keychain" : ".p12 Vault"}${
                              c.teamId ? ` · ${c.teamId}` : ""
                            }`,
                            badge: c.certType,
                            badgeTone: c.certType === "Distribution" ? "emerald" : "amber",
                          }))}
                        />
                      </div>

                      <div>
                        <label className="block text-[11px] font-medium text-slate-400 mb-1.5">
                          {t("label_profile")}
                        </label>
                        <TonalSelect
                          value={selectedItem.options.profileId ?? ""}
                          onChange={(val) =>
                            onUpdateOptions(selectedItem.jobId, { profileId: val || null })
                          }
                          placeholder={t("select_profile")}
                          disabled={isRunning}
                          align="right"
                          options={profiles.map((p) => ({
                            value: p.id,
                            label: p.name,
                            sublabel: `${p.appId}${
                              p.apsEnvironment ? ` · Push: ${p.apsEnvironment}` : ""
                            }`,
                            badge: p.profileType,
                            badgeTone: p.profileType === "Ad Hoc" ? "indigo" : "amber",
                          }))}
                        />
                      </div>
                    </div>

                    {selectedProfile && (
                      <div className="px-3 py-2 rounded-xl bg-[#0b0d12]/60 flex items-center flex-wrap gap-2 text-[11px]">
                        <span className="px-2.5 py-0.5 rounded-full bg-indigo-500/18 text-indigo-300 font-semibold">
                          {selectedProfile.profileType}
                        </span>
                        <span
                          className={`px-2.5 py-0.5 rounded-full font-semibold ${
                            selectedProfile.apsEnvironment === "production"
                              ? "bg-emerald-500/15 text-emerald-300"
                              : "bg-amber-500/15 text-amber-300"
                          }`}
                        >
                          {t("badge_push")}: {selectedProfile.apsEnvironment ?? t("none")}
                        </span>
                        <span
                          className={`px-2.5 py-0.5 rounded-full font-semibold ${
                            selectedProfile.appGroups.length > 0
                              ? "bg-emerald-500/15 text-emerald-300"
                              : "bg-white/[0.06] text-slate-400"
                          }`}
                        >
                          {t("badge_groups")}: {selectedProfile.appGroups.length}
                        </span>
                        <span
                          className={`px-2.5 py-0.5 rounded-full font-semibold ${
                            selectedProfile.communicationNotifications
                              ? "bg-emerald-500/15 text-emerald-300"
                              : "bg-white/[0.06] text-slate-400"
                          }`}
                        >
                          {t("badge_photos")}:{" "}
                          {selectedProfile.communicationNotifications ? `${t("yes")} ✓` : t("no")}
                        </span>
                        <span className="ml-auto px-2.5 py-0.5 rounded-full bg-white/[0.06] text-slate-300 font-medium">
                          {selectedProfile.provisionedDevices.length} {t("devices_word")} ·{" "}
                          {selectedProfile.daysLeft} {t("days_left")}
                        </span>
                      </div>
                    )}
                  </div>
                )}

                {/* App Identity & Bundle ID Strategy */}
                <div className="p-3.5 rounded-[14px] bg-[#181c27] space-y-3">
                  <div className="flex items-center justify-between gap-3 flex-wrap">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                      {t("identity_title")}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        onUpdateOptions(selectedItem.jobId, {
                          autoReplaceMismatched: !selectedItem.options.autoReplaceMismatched,
                        })
                      }
                      title={t("p_auto_replace_d")}
                      className="inline-flex items-center gap-2 px-2.5 py-1 rounded-lg bg-[#202534] hover:bg-[#272d40] transition-colors cursor-pointer"
                    >
                      <span className="text-[11px] font-medium text-slate-200">
                        {t("p_auto_replace")}
                      </span>
                      <TonalSwitch
                        checked={Boolean(selectedItem.options.autoReplaceMismatched)}
                        tone="emerald"
                      />
                    </button>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    {(
                      [
                        {
                          id: "preserve_original",
                          title: t("strat_push_title"),
                          desc: t("strat_push_desc"),
                          tone: "emerald",
                        },
                        {
                          id: "custom",
                          title: t("strat_dup_title"),
                          desc: t("strat_dup_desc"),
                          tone: "amber",
                        },
                      ] as {
                        id: BundleIdMode;
                        title: string;
                        desc: string;
                        tone: "emerald" | "amber";
                      }[]
                    ).map((opt) => {
                      const active = selectedItem.options.bundleIdMode === opt.id;
                      const activeCls =
                        opt.tone === "emerald"
                          ? "bg-emerald-500/14 shadow-md shadow-black/20"
                          : "bg-amber-500/14 shadow-md shadow-black/20";
                      const dotCls = active
                        ? opt.tone === "emerald"
                          ? "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.75)]"
                          : "bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.75)]"
                        : "bg-slate-600";
                      const titleCls = active
                        ? opt.tone === "emerald"
                          ? "text-emerald-300"
                          : "text-amber-200"
                        : "text-white";
                      return (
                        <button
                          key={opt.id}
                          onClick={() =>
                            onUpdateOptions(selectedItem.jobId, { bundleIdMode: opt.id })
                          }
                          className={`p-3 rounded-xl text-left transition-all cursor-pointer ${
                            active ? activeCls : "bg-[#202534] hover:bg-[#272d40]"
                          }`}
                        >
                          <div className={`text-xs font-semibold flex items-center gap-2 ${titleCls}`}>
                            <span className={`w-2 h-2 rounded-full shrink-0 ${dotCls}`} />
                            {opt.title}
                          </div>
                          <p className="text-[11px] text-slate-400 mt-1 leading-relaxed">
                            {opt.desc}
                          </p>
                        </button>
                      );
                    })}
                  </div>

                  {/* 4-Column Identity Inputs */}
                  <div className="grid grid-cols-12 gap-2.5">
                    <div className="col-span-4">
                      <label className="block text-[11px] font-medium text-slate-400 mb-1">
                        {t("field_display_name")}
                      </label>
                      <input
                        type="text"
                        value={selectedItem.options.customDisplayName ?? ""}
                        onChange={(e) =>
                          onUpdateOptions(selectedItem.jobId, {
                            customDisplayName: e.target.value || null,
                          })
                        }
                        placeholder={selectedItem.ipa.displayName}
                        className="w-full px-3 py-2 rounded-xl bg-[#202534] hover:bg-[#272d40] text-xs text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
                      />
                    </div>

                    <div className="col-span-4">
                      <label className="block text-[11px] font-medium text-slate-400 mb-1">
                        {selectedItem.options.bundleIdMode === "custom"
                          ? t("field_bid_custom")
                          : t("field_bid_locked")}
                      </label>
                      <input
                        type="text"
                        disabled={selectedItem.options.bundleIdMode !== "custom"}
                        value={
                          selectedItem.options.bundleIdMode === "custom"
                            ? selectedItem.options.customBundleId ?? ""
                            : selectedItem.ipa.bundleId
                        }
                        onChange={(e) =>
                          onUpdateOptions(selectedItem.jobId, {
                            customBundleId: e.target.value || null,
                          })
                        }
                        placeholder="com.example.app"
                        className="w-full px-3 py-2 rounded-xl bg-[#202534] text-xs text-white font-mono disabled:opacity-55 focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
                      />
                    </div>

                    <div className="col-span-2">
                      <label className="block text-[11px] font-medium text-slate-400 mb-1">
                        {t("field_version")}
                      </label>
                      <input
                        type="text"
                        value={selectedItem.options.customVersion ?? ""}
                        onChange={(e) =>
                          onUpdateOptions(selectedItem.jobId, {
                            customVersion: e.target.value || null,
                          })
                        }
                        placeholder={selectedItem.ipa.version}
                        className="w-full px-3 py-2 rounded-xl bg-[#202534] hover:bg-[#272d40] text-xs text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
                      />
                    </div>

                    <div className="col-span-2">
                      <label className="block text-[11px] font-medium text-slate-400 mb-1">
                        {t("field_min_ios")}
                      </label>
                      <input
                        type="text"
                        value={selectedItem.options.customMinIos ?? ""}
                        onChange={(e) =>
                          onUpdateOptions(selectedItem.jobId, {
                            customMinIos: e.target.value || null,
                          })
                        }
                        placeholder={selectedItem.ipa.minIosVersion}
                        className="w-full px-3 py-2 rounded-xl bg-[#202534] hover:bg-[#272d40] text-xs text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
                      />
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* TAB 2: TWEAKS & INJECTION */}
            {inspectorTab === "tweaks" && (
              <div className="space-y-3.5">
                <div className="p-4 rounded-[14px] bg-[#181c27] space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                        {t("tweaks_title")}
                      </h3>
                      <p className="text-[11px] text-slate-400 mt-0.5">{t("tweaks_desc")}</p>
                    </div>
                    <button
                      onClick={handleAddTweaks}
                      className="px-3 py-1.5 rounded-lg bg-sky-500/18 hover:bg-sky-500/28 text-sky-300 text-xs font-semibold flex items-center gap-1.5 cursor-pointer shrink-0"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      {t("add_tweak")}
                    </button>
                  </div>

                  {selectedItem.options.tweaks.length === 0 ? (
                    <div className="p-5 rounded-xl bg-[#11141c] text-center text-xs text-slate-400">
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
                            <th className="py-2.5 px-3 font-semibold">{t("type")}</th>
                            <th className="py-2.5 px-3 font-semibold">{t("name")}</th>
                            <th className="py-2.5 px-3 font-semibold text-right">{t("actions")}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {selectedItem.options.tweaks.map((tw, idx) => (
                            <tr
                              key={`${tw.path}-${idx}`}
                              className="odd:bg-white/[0.015] hover:bg-white/[0.04] transition-colors"
                            >
                              <td className="py-2.5 px-3 w-20">
                                <span className="px-2 py-0.5 rounded-md bg-sky-500/15 text-sky-300 text-[10px] font-mono font-bold uppercase">
                                  .{tw.kind}
                                </span>
                              </td>
                              <td className="py-2.5 px-3">
                                <div className="text-xs font-medium text-white truncate">
                                  {tw.name}
                                </div>
                                <div className="text-[10.5px] text-slate-500 truncate font-mono">
                                  {tw.path}
                                </div>
                              </td>
                              <td className="py-2.5 px-3 text-right">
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
                <div className="p-4 rounded-[14px] bg-[#181c27] space-y-3">
                  <div className="flex items-center justify-between gap-3 flex-wrap">
                    <div>
                      <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                        <Cpu className="w-3.5 h-3.5 text-indigo-400" />
                        {t("hook_title")}
                      </h3>
                      <p className="text-[11px] text-slate-400 mt-0.5">{t("hook_desc")}</p>
                    </div>
                    {currentHookObj && (
                      <span className="text-[11px] text-indigo-300 bg-indigo-500/14 px-2.5 py-1 rounded-full font-medium">
                        {currentHookObj.hint}
                      </span>
                    )}
                  </div>

                  {selectedItem.options.tweaks.length > 0 &&
                    selectedItem.options.hookFramework !== "none" &&
                    cachedFrameworks.length === 0 && (
                      <div className="p-3 rounded-xl bg-amber-500/12 flex items-start gap-2 text-[11.5px] text-amber-200">
                        <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                        <span>
                          {lang === "vi"
                            ? "Chưa có ElleKit.framework / CydiaSubstrate.framework trong bộ nhớ đệm (mục Cài đặt). Nếu tweak của bạn cần Substrate, hãy nhập framework để app không bị văng trên máy chưa Jailbreak."
                            : "No ElleKit.framework / CydiaSubstrate.framework cached yet (Settings). If your tweak depends on Substrate, import a runtime framework so the app won't crash on jailed iOS."}
                        </span>
                      </div>
                    )}

                  <div className="grid grid-cols-5 gap-1 p-1 rounded-xl bg-[#0b0d12]">
                    {hookFrameworks.map((fw) => {
                      const active = selectedItem.options.hookFramework === fw.id;
                      return (
                        <button
                          key={fw.id}
                          onClick={() =>
                            onUpdateOptions(selectedItem.jobId, { hookFramework: fw.id })
                          }
                          className={`py-2 px-2 rounded-lg text-xs transition-all cursor-pointer ${
                            active
                              ? "bg-indigo-500/28 text-white font-semibold"
                              : "text-slate-400 hover:text-slate-200 font-medium"
                          }`}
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
                    className="w-full flex items-center justify-between gap-4 p-3 rounded-xl bg-[#202534] hover:bg-[#272d40] text-left transition-colors cursor-pointer"
                  >
                    <div>
                      <div className="text-xs font-semibold text-white">{t("spoofer_title")}</div>
                      <p className="text-[11px] text-slate-400 mt-0.5">{t("spoofer_desc")}</p>
                    </div>
                    <TonalSwitch checked={selectedItem.options.sideloadSpoofer} />
                  </button>
                </div>
              </div>
            )}

            {/* TAB 3: PATCHER & PLUGINS */}
            {inspectorTab === "patcher" && (
              <div className="space-y-3.5">
                <div className="p-4 rounded-[14px] bg-[#181c27] space-y-3">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400">
                    {t("patcher_title")}
                  </h3>
                  <div className="grid grid-cols-2 gap-2.5">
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
                      {
                        key: "autoReplaceMismatched",
                        label: t("p_auto_replace"),
                        desc: t("p_auto_replace_d"),
                      },
                    ].map((item) => {
                      const on = Boolean(selectedItem.options[item.key as keyof SigningOptions]);
                      return (
                        <button
                          key={item.key}
                          type="button"
                          onClick={() =>
                            onUpdateOptions(selectedItem.jobId, {
                              [item.key]: !on,
                            } as Partial<SigningOptions>)
                          }
                          className="flex items-center justify-between gap-3 p-3 rounded-xl bg-[#202534] hover:bg-[#272d40] text-left transition-colors cursor-pointer"
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-white">{item.label}</div>
                            <div className="text-[10.5px] text-slate-400 mt-0.5 leading-snug">
                              {item.desc}
                            </div>
                          </div>
                          <TonalSwitch checked={on} />
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* PlugIns Borderless Table */}
                <div className="p-4 rounded-[14px] bg-[#181c27] space-y-3">
                  <div className="flex items-center justify-between gap-3 flex-wrap">
                    <div>
                      <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                        <Layers className="w-3.5 h-3.5 text-sky-400" />
                        {t("plugins_title")} ({selectedItem.ipa.plugins.length})
                      </h3>
                      <p className="text-[11px] text-slate-400 mt-0.5">{t("plugins_desc")}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        onUpdateOptions(selectedItem.jobId, {
                          keepAllPlugins: !selectedItem.options.keepAllPlugins,
                        })
                      }
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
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
                            <th className="py-2 px-3 w-10"></th>
                            <th className="py-2 px-3 font-semibold">{t("name")}</th>
                            <th className="py-2 px-3 font-semibold">Extension Point</th>
                            <th className="py-2 px-3 font-semibold text-right">{t("type")}</th>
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
                                <td className="py-2.5 px-3">
                                  <TonalCheckbox
                                    checked={kept}
                                    onChange={() => togglePlugin(pl.name)}
                                    tone="emerald"
                                    stopPropagation
                                  />
                                </td>
                                <td className="py-2.5 px-3 text-xs font-medium text-white">
                                  {pl.name}
                                </td>
                                <td className="py-2.5 px-3 text-[11px] font-mono text-slate-400 truncate max-w-[260px]">
                                  {pl.extensionPoint || pl.bundleId}
                                </td>
                                <td className="py-2.5 px-3 text-right">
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
                <div className="p-4 rounded-[14px] bg-[#181c27] grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-300 mb-1.5">
                      {t("output_folder")}
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        readOnly
                        value={selectedItem.options.outputDir ?? t("output_default")}
                        className="flex-1 px-3 py-2 rounded-xl bg-[#202534] text-xs text-slate-300 truncate focus:outline-none"
                      />
                      <button
                        onClick={handlePickOutputDir}
                        className="px-3 py-2 rounded-xl bg-[#202534] hover:bg-[#272d40] text-xs text-slate-200 font-medium flex items-center gap-1.5 cursor-pointer"
                      >
                        <FolderOpen className="w-3.5 h-3.5" />
                        {t("browse")}
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium text-slate-300 mb-2">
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
