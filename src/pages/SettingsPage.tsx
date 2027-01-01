import React, { useEffect, useState } from "react";
import {
  Bookmark,
  Cpu,
  FolderOpen,
  HardDrive,
  Key,
  Languages,
  Loader2,
  Plus,
  RefreshCw,
  Settings,
  Trash2,
} from "lucide-react";
import { TonalPasswordInput, TonalSwitch } from "../components/FormControls";
import { api, formatBytes, pickFiles } from "../lib/api";
import { useI18n } from "../lib/i18n";
import type { AppUpdaterState } from "../lib/updater";
import type { AppPreset, PlatformInfo } from "../types";

interface SettingsPageProps {
  presets: AppPreset[];
  githubToken: string | null;
  autoCleanupAfterInstall: boolean;
  platformInfo: PlatformInfo | null;
  updater: AppUpdaterState;
  onCheckForUpdate: () => Promise<void>;
  onOpenUpdateDetails: () => void;
  onRefreshAll: () => Promise<void>;
  onNotify: (msg: string, type?: "success" | "error") => void;
}

export const SettingsPage: React.FC<SettingsPageProps> = ({
  presets,
  githubToken,
  autoCleanupAfterInstall,
  platformInfo,
  updater,
  onCheckForUpdate,
  onOpenUpdateDetails,
  onRefreshAll,
  onNotify,
}) => {
  const { lang, setLang, t } = useI18n();
  const [tokenInput, setTokenInput] = useState(githubToken ?? "");
  const [clearingCache, setClearingCache] = useState(false);

  const totalCacheBytes =
    (platformInfo?.buildsSizeBytes ?? 0) + (platformInfo?.downloadsSizeBytes ?? 0);

  const handleToggleAutoCleanup = async (enabled: boolean) => {
    await api.setAutoCleanup(enabled);
    await onRefreshAll();
    onNotify(
      lang === "vi"
        ? enabled
          ? "Đã bật tự động xoá IPA tạm sau khi cài"
          : "Đã tắt tự động xoá IPA tạm"
        : enabled
        ? "Enabled auto-cleanup after install"
        : "Disabled auto-cleanup after install",
      "success"
    );
  };

  const handleClearCache = async () => {
    setClearingCache(true);
    try {
      const freed = await api.clearCacheDirs();
      await onRefreshAll();
      onNotify(
        lang === "vi"
          ? `Đã dọn sạch ${formatBytes(freed)} bộ nhớ đệm!`
          : `Freed ${formatBytes(freed)} of cached builds & downloads!`,
        "success"
      );
    } catch (e: unknown) {
      onNotify(String(e), "error");
    } finally {
      setClearingCache(false);
    }
  };

  useEffect(() => {
    if (githubToken) {
      setTokenInput((prev) => prev || githubToken);
    }
  }, [githubToken]);

  const handleImportFramework = async () => {
    const files = await pickFiles({
      title: t("set_fw_dylib"),
      multiple: true,
      filters: [{ name: "Runtime (.dylib, .zip)", extensions: ["dylib", "zip"] }],
    });
    if (files.length === 0) return;
    try {
      for (const f of files) {
        await api.importHookFramework(f);
      }
      await onRefreshAll();
      onNotify(
        lang === "vi"
          ? `Đã lưu ${files.length} thư viện Hook vào bộ nhớ đệm!`
          : `Imported ${files.length} runtime framework(s) into cache!`,
        "success"
      );
    } catch (e: unknown) {
      onNotify(String(e), "error");
    }
  };

  const handleImportFrameworkDir = async () => {
    const dirs = await pickFiles({
      title: t("set_fw_folder"),
      directory: true,
    });
    if (!dirs[0]) return;
    try {
      const name = await api.importHookFramework(dirs[0]);
      await onRefreshAll();
      onNotify(
        lang === "vi" ? `Đã nhập ${name} thành công!` : `Imported ${name} into runtime cache!`,
        "success"
      );
    } catch (e: unknown) {
      onNotify(String(e), "error");
    }
  };

  const handleSaveToken = async () => {
    await api.saveGithubToken(tokenInput.trim() || null);
    await onRefreshAll();
    onNotify(lang === "vi" ? "Đã lưu GitHub Token!" : "Saved GitHub token!", "success");
  };

  return (
    <div className="h-full overflow-y-auto px-3.5 pb-3">
      <div className="rounded-[18px] bg-[#11141c] p-5 min-h-full">
        <div className="max-w-5xl mx-auto space-y-5">
          <div>
            <h1 className="text-base font-bold text-white flex items-center gap-2">
              <Settings className="w-4.5 h-4.5 text-slate-300" />
              {t("set_title")}
            </h1>
            <p className="text-xs text-slate-400 mt-0.5">{t("set_desc")}</p>
          </div>

          {/* Language Selector */}
          <div className="p-4 rounded-2xl bg-[#181c27] flex items-center justify-between gap-4 flex-wrap">
            <div>
              <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-2">
                <Languages className="w-4 h-4 text-indigo-400" />
                {t("set_lang_title")}
              </h2>
              <p className="text-[11px] text-slate-400 mt-0.5">{t("set_lang_desc")}</p>
            </div>
            <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-[#0b0d12]">
              <button
                onClick={() => setLang("vi")}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                  lang === "vi"
                    ? "bg-indigo-500/28 text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                Tiếng Việt (VI)
              </button>
              <button
                onClick={() => setLang("en")}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                  lang === "en"
                    ? "bg-indigo-500/28 text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                English (EN)
              </button>
            </div>
          </div>

          <div className="p-4 rounded-2xl bg-[#181c27] space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <div className="grid size-9 shrink-0 place-items-center rounded-xl bg-indigo-400/15 text-indigo-200">
                  <RefreshCw className="size-4" aria-hidden="true" />
                </div>
                <div>
                  <h2 className="flex flex-wrap items-center gap-2 text-[13px] font-semibold text-white">
                    {t("update_title")}
                    {updater.currentVersion && (
                      <span className="rounded-md bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-slate-300">
                        v{updater.currentVersion}
                      </span>
                    )}
                  </h2>
                  <p id="auto-update-label" className="mt-0.5 text-xs text-slate-400">{t("update_auto")}</p>
                </div>
              </div>
              <TonalSwitch
                checked={updater.autoUpdate}
                onChange={updater.setAutoUpdate}
                labelledBy="auto-update-label"
                tone="emerald"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-[#11141c] p-3 text-xs">
              <div className="min-w-0 flex-1 text-slate-300">
                <p role="status">
                  {updater.phase === "checking" && t("update_checking")}
                  {updater.phase === "available" && t(updater.error ? "update_download_error" : "update_available")}
                  {updater.phase === "downloading" && t("update_downloading")}
                  {updater.phase === "verifying" && t("update_verifying")}
                  {updater.phase === "ready" && t(updater.installed ? "update_installed" : "update_verified")}
                  {updater.phase === "installing" && t("update_installing")}
                  {updater.phase === "upToDate" && t("update_current")}
                  {updater.phase === "idle" && (updater.error ? t("update_check_error")
                    : updater.lastChecked
                      ? `${t("update_last_checked")} · ${updater.lastChecked.toLocaleTimeString(lang === "vi" ? "vi-VN" : "en")}`
                      : t("update_not_checked"))}
                </p>
                {!updater.update && updater.error && (
                  <details className="mt-1 text-rose-300">
                    <summary className="cursor-pointer">{t("update_error_details")}</summary>
                    <p className="mt-1 select-text break-words">{updater.error}</p>
                  </details>
                )}
              </div>
              <button
                type="button"
                onClick={updater.update ? onOpenUpdateDetails : onCheckForUpdate}
                disabled={updater.phase === "checking"}
                className={`flex min-h-8 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-indigo-400 disabled:opacity-40 ${updater.update
                  ? "bg-indigo-400/15 text-indigo-200 hover:bg-indigo-400/25"
                  : "bg-white/[0.06] text-slate-200 hover:bg-white/[0.1]"}`}
              >
                {updater.phase === "checking" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                {t(updater.update ? "update_details" : "update_check")}
              </button>
            </div>
          </div>

          {/* Saved App Presets Borderless Table */}
          <div className="p-4 rounded-2xl bg-[#181c27] space-y-3">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-2">
              <Bookmark className="w-4 h-4 text-indigo-400" />
              {t("set_presets_title")} ({presets.length})
            </h2>
            {presets.length === 0 ? (
              <p className="text-xs text-slate-400">{t("set_presets_empty")}</p>
            ) : (
              <div className="rounded-xl bg-[#11141c] overflow-hidden">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="text-[10.5px] font-bold uppercase tracking-wider text-slate-400 bg-white/[0.025]">
                      <th className="py-2.5 pl-4 pr-3">{t("col_preset_name")}</th>
                      <th className="py-2.5 px-3">{t("col_match_bid")}</th>
                      <th className="py-2.5 px-3">{t("col_strategy")}</th>
                      <th className="py-2.5 pl-3 pr-4 text-right w-16">{t("actions")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {presets.map((p) => (
                      <tr
                        key={p.id}
                        className="odd:bg-white/[0.015] hover:bg-white/[0.045] transition-colors"
                      >
                        <td className="py-2.5 pl-4 pr-3 text-xs font-semibold text-white">
                          {p.name}
                        </td>
                        <td className="py-2.5 px-3 text-[11px] font-mono text-slate-300">
                          {p.matchBundleId}
                        </td>
                        <td className="py-2.5 px-3">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold ${
                              p.options.bundleIdMode === "preserve_original"
                                ? "bg-emerald-500/15 text-emerald-300"
                                : "bg-amber-500/15 text-amber-300"
                            }`}
                          >
                            {p.options.bundleIdMode === "preserve_original"
                              ? t("tag_push_id")
                              : t("tag_duplicate")}
                          </span>
                        </td>
                        <td className="py-2.5 pl-3 pr-4 text-right">
                          <button
                            onClick={async () => {
                              await api.removePreset(p.id);
                              await onRefreshAll();
                            }}
                            className="p-1.5 rounded-lg hover:bg-rose-500/20 text-slate-400 hover:text-rose-300 cursor-pointer"
                            title={t("delete")}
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

          {/* Runtime Hooking Frameworks Cache */}
          <div className="p-4 rounded-2xl bg-[#181c27] space-y-3">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div>
                <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-2">
                  <Cpu className="w-4 h-4 text-sky-400" />
                  {t("set_fw_title")}
                </h2>
                <p className="text-[11px] text-slate-400 mt-0.5">{t("set_fw_desc")}</p>
              </div>
              <div className="flex gap-2">
                <button
                  onClick={handleImportFrameworkDir}
                  className="px-3 py-1.5 rounded-lg bg-sky-500/18 hover:bg-sky-500/28 text-sky-300 text-xs font-semibold flex items-center gap-1 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  {t("set_fw_folder")}
                </button>
                <button
                  onClick={handleImportFramework}
                  className="px-3 py-1.5 rounded-lg bg-[#202534] hover:bg-[#272d40] text-slate-200 text-xs font-semibold flex items-center gap-1 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  {t("set_fw_dylib")}
                </button>
              </div>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              {platformInfo && platformInfo.cachedFrameworks.length > 0 ? (
                platformInfo.cachedFrameworks.map((fw) => (
                  <span
                    key={fw}
                    className="px-2.5 py-1 rounded-lg bg-emerald-500/15 text-emerald-300 text-xs font-mono font-medium"
                  >
                    {fw}
                  </span>
                ))
              ) : (
                <span className="text-xs text-slate-500">{t("set_fw_empty")}</span>
              )}
            </div>
          </div>

          {/* GitHub Token */}
          <div className="p-4 rounded-2xl bg-[#181c27] space-y-3">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-2">
              <Key className="w-4 h-4 text-amber-400" />
              {t("set_gh_token_title")}
            </h2>
            <div className="flex gap-2">
              <TonalPasswordInput
                value={tokenInput}
                onChange={setTokenInput}
                placeholder={t("set_gh_token_ph")}
                className="flex-1"
                inputClassName="font-mono"
              />
              <button
                onClick={handleSaveToken}
                className="px-4 py-2 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-semibold cursor-pointer"
              >
                {t("save")}
              </button>
            </div>
          </div>

          {/* Storage & Auto-Cleanup */}
          <div className="p-4 rounded-2xl bg-[#181c27] space-y-3">
            <div className="flex items-center justify-between gap-4 flex-wrap">
              <div>
                <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-2">
                  <HardDrive className="w-4 h-4 text-emerald-400" />
                  {lang === "vi" ? "Bộ nhớ tạm & Tự động dọn dẹp" : "Temp Storage & Auto-Cleanup"}
                </h2>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  {lang === "vi"
                    ? "Tự động xoá tệp .ipa tạm sau khi cài xong lên thiết bị (chế độ Xuất IPA hoặc chọn thư mục riêng vẫn luôn được giữ lại)."
                    : "Automatically deletes temporary signed .ipa files after device install completes (Export IPA mode and custom output folders are always preserved)."}
                </p>
              </div>
              <TonalSwitch
                checked={autoCleanupAfterInstall}
                onChange={handleToggleAutoCleanup}
                tone="emerald"
              />
            </div>

            {platformInfo && (
              <div className="p-3 rounded-xl bg-[#11141c] flex items-center justify-between gap-3 flex-wrap">
                <div className="flex items-center gap-3 text-xs flex-wrap">
                  <span className="px-2.5 py-1 rounded-lg bg-white/[0.05] text-slate-300">
                    builds:{" "}
                    <strong className="text-white font-mono">
                      {formatBytes(platformInfo.buildsSizeBytes)}
                    </strong>
                  </span>
                  <span className="px-2.5 py-1 rounded-lg bg-white/[0.05] text-slate-300">
                    downloads:{" "}
                    <strong className="text-white font-mono">
                      {formatBytes(platformInfo.downloadsSizeBytes)}
                    </strong>
                  </span>
                </div>

                <button
                  onClick={handleClearCache}
                  disabled={clearingCache || totalCacheBytes === 0}
                  className="px-3.5 py-1.5 rounded-lg bg-rose-500/18 hover:bg-rose-500/28 disabled:opacity-40 text-rose-200 text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  {lang === "vi"
                    ? `Dọn rác ngay (${formatBytes(totalCacheBytes)})`
                    : `Clear Cache (${formatBytes(totalCacheBytes)})`}
                </button>
              </div>
            )}
          </div>

          {/* Environment & Storage */}
          {platformInfo && (
            <div className="p-4 rounded-2xl bg-[#181c27] space-y-2.5 text-xs">
              <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-2">
                <FolderOpen className="w-4 h-4 text-slate-400" />
                {t("set_env_title")}
              </h2>
              <div className="grid grid-cols-2 gap-2.5 text-[11.5px]">
                <div className="p-3 rounded-xl bg-[#11141c]">
                  <div className="text-slate-500">{t("set_platform")}</div>
                  <div className="text-slate-200 font-mono mt-0.5">
                    {platformInfo.os} ({platformInfo.arch})
                  </div>
                </div>
                <div className="p-3 rounded-xl bg-[#11141c]">
                  <div className="text-slate-500">{t("set_builds_dir")}</div>
                  <div className="text-slate-200 font-mono mt-0.5 truncate">
                    {platformInfo.buildsDir}
                  </div>
                </div>
                <div className="p-3 rounded-xl bg-[#11141c] col-span-2">
                  <div className="text-slate-500">{t("set_data_dir")}</div>
                  <div className="text-slate-200 font-mono mt-0.5 truncate">
                    {platformInfo.dataDir}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
