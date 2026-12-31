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
  isRunning: boolean;
  onRefreshAll: () => Promise<void>;
  onNotify: (msg: string, type?: "success" | "error") => void;
}

export const SettingsPage: React.FC<SettingsPageProps> = ({
  presets,
  githubToken,
  autoCleanupAfterInstall,
  platformInfo,
  updater,
  isRunning,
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

          {/* In-app Updates */}
          <div className="p-4 rounded-2xl bg-[#181c27] space-y-3">
            <div className="flex items-center justify-between gap-4 flex-wrap">
              <div>
                <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-2">
                  <RefreshCw className="w-4 h-4 text-emerald-400" />
                  {lang === "vi" ? "Cập nhật ứng dụng" : "App Updates"}
                  {updater.currentVersion && (
                    <span className="px-2 py-0.5 rounded-md bg-white/[0.06] text-slate-300 font-mono normal-case tracking-normal">
                      v{updater.currentVersion}
                    </span>
                  )}
                </h2>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  {lang === "vi"
                    ? "Tự kiểm tra & tải ngầm bản mới từ GitHub Releases (có xác thực chữ ký). Không tự khởi động lại khi đang ký/cài."
                    : "Silently checks and downloads signed updates from GitHub Releases. Never restarts during a signing/install job."}
                </p>
              </div>
              <TonalSwitch checked={updater.autoUpdate} onChange={updater.setAutoUpdate} tone="emerald" />
            </div>

            <div className="p-3 rounded-xl bg-[#11141c] flex items-center justify-between gap-3 flex-wrap text-xs">
              <div className="text-slate-300">
                {updater.phase === "checking" && (lang === "vi" ? "Đang kiểm tra..." : "Checking...")}
                {updater.phase === "downloading" &&
                  (lang === "vi"
                    ? `Đang tải ngầm v${updater.newVersion}... ${updater.progress ?? 0}%`
                    : `Downloading v${updater.newVersion}... ${updater.progress ?? 0}%`)}
                {updater.phase === "ready" &&
                  (lang === "vi"
                    ? `v${updater.newVersion} đã sẵn sàng — khởi động lại để áp dụng.`
                    : `v${updater.newVersion} is ready — restart to apply.`)}
                {updater.phase === "installing" && (lang === "vi" ? "Đang cài đặt..." : "Installing...")}
                {updater.phase === "upToDate" &&
                  (lang === "vi" ? "Bạn đang dùng bản mới nhất." : "You're on the latest version.")}
                {updater.phase === "error" && (
                  <span className="text-rose-300 break-all">{updater.error}</span>
                )}
                {updater.phase === "idle" &&
                  (updater.lastChecked
                    ? `${lang === "vi" ? "Kiểm tra lần cuối" : "Last checked"}: ${updater.lastChecked.toLocaleTimeString()}`
                    : lang === "vi"
                    ? "Chưa kiểm tra."
                    : "Not checked yet.")}
              </div>

              {updater.phase === "ready" || updater.phase === "installing" ? (
                <button
                  onClick={updater.restartToUpdate}
                  disabled={isRunning || updater.phase === "installing"}
                  className="px-3.5 py-1.5 rounded-lg bg-emerald-500/18 hover:bg-emerald-500/28 disabled:opacity-40 text-emerald-200 text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  {lang === "vi" ? "Khởi động lại & cập nhật" : "Restart & Update"}
                </button>
              ) : (
                <button
                  onClick={updater.checkNow}
                  disabled={updater.phase === "checking" || updater.phase === "downloading"}
                  className="px-3.5 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.1] disabled:opacity-40 text-slate-200 text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  {updater.phase === "checking" || updater.phase === "downloading" ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="w-3.5 h-3.5" />
                  )}
                  {lang === "vi" ? "Kiểm tra cập nhật" : "Check for updates"}
                </button>
              )}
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
