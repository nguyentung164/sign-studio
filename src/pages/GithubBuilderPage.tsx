import React, { useState } from "react";
import {
  ArrowRight,
  CheckCircle2,
  CloudDownload,
  ExternalLink,
  FileArchive,
  GitBranch,
  Hammer,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Workflow,
} from "lucide-react";
import {
  TonalCheckbox,
  TonalPasswordInput,
  TonalSelect,
  TonalSwitch,
} from "../components/FormControls";
import { api, formatBytes, pickFiles } from "../lib/api";
import { useI18n } from "../lib/i18n";
import type { GithubReleaseInfo, GithubWorkflowRunInfo, HookFramework } from "../types";

interface GithubBuilderPageProps {
  githubToken: string | null;
  onAddBuiltIpaToQueue: (ipaPath: string) => Promise<void>;
  onNotify: (msg: string, type?: "success" | "error") => void;
}

export const GithubBuilderPage: React.FC<GithubBuilderPageProps> = ({
  githubToken,
  onAddBuiltIpaToQueue,
  onNotify,
}) => {
  const { lang, t } = useI18n();
  const [mode, setMode] = useState<"local" | "actions">("local");

  // Local Release Builder state
  const [repoUrl, setRepoUrl] = useState(
    "https://github.com/mumuisdog/ThreadsPulse/releases/tag/v1.38.0"
  );
  const [loadingRelease, setLoadingRelease] = useState(false);
  const [release, setRelease] = useState<GithubReleaseInfo | null>(null);
  const [selectedAssetUrls, setSelectedAssetUrls] = useState<string[]>([]);
  const [baseIpaPath, setBaseIpaPath] = useState("");
  const [baseIpaUrl, setBaseIpaUrl] = useState("");
  const [outputName, setOutputName] = useState("");
  const [includeSafariExt, setIncludeSafariExt] = useState(true);
  const [hookFramework, setHookFramework] = useState<HookFramework>("auto");
  const [buildingLocal, setBuildingLocal] = useState(false);
  const [lastBuiltPath, setLastBuiltPath] = useState<string | null>(null);

  // Remote GitHub Actions state
  const [actionsRepo, setActionsRepo] = useState("");
  const [workflowFile, setWorkflowFile] = useState("build.yml");
  const [gitRef, setGitRef] = useState("main");
  const [actionsToken, setActionsToken] = useState(githubToken ?? "");
  const [actionsIpaUrl, setActionsIpaUrl] = useState("");
  const [actionsVariant, setActionsVariant] = useState("sideload");
  const [runs, setRuns] = useState<GithubWorkflowRunInfo[]>([]);
  const [loadingActions, setLoadingActions] = useState(false);

  const handleFetchRelease = async () => {
    if (!repoUrl.trim()) return;
    setLoadingRelease(true);
    try {
      const info = await api.githubFetchRelease(repoUrl.trim());
      setRelease(info);
      const auto = info.assets
        .filter((a) => a.kind === "deb" || a.kind === "dylib")
        .slice(0, 1)
        .map((a) => a.downloadUrl);
      setSelectedAssetUrls(auto);
      setOutputName(`${info.repo.split("/")[1]}_${info.tagName}.ipa`);
      onNotify(`Release ${info.repo} ${info.tagName}`, "success");
    } catch (e: unknown) {
      onNotify(String(e), "error");
    } finally {
      setLoadingRelease(false);
    }
  };

  const toggleAsset = (url: string) => {
    setSelectedAssetUrls((prev) =>
      prev.includes(url) ? prev.filter((u) => u !== url) : [...prev, url]
    );
  };

  const handlePickBaseIpa = async () => {
    const files = await pickFiles({
      title: t("gh_local_ipa"),
      filters: [{ name: "iOS App Archive", extensions: ["ipa"] }],
    });
    if (files[0]) {
      setBaseIpaPath(files[0]);
      setBaseIpaUrl("");
    }
  };

  const handleBuildLocal = async () => {
    setBuildingLocal(true);
    try {
      const outPath = await api.githubBuildIpaLocal({
        baseIpaPath: baseIpaPath.trim() || null,
        baseIpaUrl: baseIpaUrl.trim() || null,
        assetUrls: selectedAssetUrls,
        outputName: outputName.trim() || null,
        includeSafariExtension: includeSafariExt,
        hookFramework,
      });
      setLastBuiltPath(outPath);
      onNotify(
        lang === "vi"
          ? "Đã build IPA thành công và đưa vào hàng đợi!"
          : "Built IPA successfully! Added to Signing Queue.",
        "success"
      );
      await onAddBuiltIpaToQueue(outPath);
    } catch (e: unknown) {
      onNotify(String(e), "error");
    } finally {
      setBuildingLocal(false);
    }
  };

  const handleTriggerWorkflow = async () => {
    if (!actionsRepo.trim() || !actionsToken.trim()) {
      onNotify(
        lang === "vi"
          ? "Vui lòng nhập Repo đã fork và GitHub Personal Access Token."
          : "Please enter your forked GitHub repo and Personal Access Token.",
        "error"
      );
      return;
    }
    setLoadingActions(true);
    try {
      const inputs: Record<string, string> = {};
      if (actionsIpaUrl.trim()) inputs.ipa_url = actionsIpaUrl.trim();
      if (actionsVariant.trim()) inputs.variant = actionsVariant.trim();
      await api.githubTriggerWorkflow({
        repo: actionsRepo.trim(),
        workflowFile: workflowFile.trim(),
        gitRef: gitRef.trim() || "main",
        githubToken: actionsToken.trim(),
        inputs,
      });
      onNotify(
        lang === "vi"
          ? "Đã kích hoạt GitHub Actions workflow!"
          : "Triggered GitHub Actions workflow!",
        "success"
      );
      const list = await api.githubListWorkflowRuns(actionsRepo.trim(), actionsToken.trim());
      setRuns(list);
    } catch (e: unknown) {
      onNotify(String(e), "error");
    } finally {
      setLoadingActions(false);
    }
  };

  const handleRefreshRuns = async () => {
    if (!actionsRepo.trim() || !actionsToken.trim()) return;
    setLoadingActions(true);
    try {
      const list = await api.githubListWorkflowRuns(actionsRepo.trim(), actionsToken.trim());
      setRuns(list);
    } catch (e: unknown) {
      onNotify(String(e), "error");
    } finally {
      setLoadingActions(false);
    }
  };

  const handleDownloadRunArtifact = async (runId: number) => {
    setLoadingActions(true);
    try {
      const outPath = await api.githubDownloadWorkflowIpa(
        actionsRepo.trim(),
        runId,
        actionsToken.trim()
      );
      onNotify(
        lang === "vi"
          ? "Đã tải tệp IPA từ artifact và đưa vào hàng đợi!"
          : "Downloaded IPA artifact and added to Signing Queue!",
        "success"
      );
      await onAddBuiltIpaToQueue(outPath);
    } catch (e: unknown) {
      onNotify(String(e), "error");
    } finally {
      setLoadingActions(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto px-3.5 pb-3">
      <div className="rounded-[18px] bg-[#11141c] p-5 min-h-full">
        <div className="max-w-5xl mx-auto space-y-5">
          {/* Header + Mode Switch */}
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <div>
              <h1 className="text-base font-bold text-white flex items-center gap-2">
                <GitBranch className="w-4.5 h-4.5 text-indigo-400" />
                {t("gh_title")}
              </h1>
              <p className="text-xs text-slate-400 mt-0.5">{t("gh_desc")}</p>
            </div>

            <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-[#0b0d12]">
              <button
                onClick={() => setMode("local")}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer ${
                  mode === "local"
                    ? "bg-[#202534] text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <Hammer className="w-3.5 h-3.5" />
                {t("gh_mode_local")}
              </button>
              <button
                onClick={() => setMode("actions")}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer ${
                  mode === "actions"
                    ? "bg-[#202534] text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <Workflow className="w-3.5 h-3.5" />
                {t("gh_mode_actions")}
              </button>
            </div>
          </div>

          {mode === "local" ? (
            <>
              {/* Step 1: Fetch Release */}
              <div className="p-4 rounded-2xl bg-[#181c27] space-y-3">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-400">
                  {t("gh_step1")}
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={repoUrl}
                    onChange={(e) => setRepoUrl(e.target.value)}
                    placeholder="https://github.com/mumuisdog/ThreadsPulse/releases/tag/v1.38.0"
                    className="flex-1 px-3 py-2 rounded-xl bg-[#202534] text-xs text-white font-mono placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
                  />
                  <button
                    onClick={handleFetchRelease}
                    disabled={loadingRelease}
                    className="px-4 py-2 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    {loadingRelease ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Search className="w-3.5 h-3.5" />
                    )}
                    {t("gh_fetch")}
                  </button>
                </div>
                <div className="flex items-center gap-2 flex-wrap text-[11px] text-slate-400">
                  <span>{t("gh_quick")}</span>
                  {[
                    {
                      label: "ThreadsPulse v1.38.0",
                      url: "https://github.com/mumuisdog/ThreadsPulse/releases/tag/v1.38.0",
                    },
                    { label: "EeveeSpotify (Latest)", url: "whoeevee/EeveeSpotifyReborn" },
                    { label: "BHTwitter (Latest)", url: "BandarHL/BHTwitter" },
                  ].map((ex) => (
                    <button
                      key={ex.label}
                      onClick={() => setRepoUrl(ex.url)}
                      className="px-2.5 py-1 rounded-lg bg-[#202534] hover:bg-[#272d40] text-slate-200 cursor-pointer transition-colors"
                    >
                      {ex.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Release Assets Borderless Table */}
              {release && (
                <div className="p-4 rounded-2xl bg-[#181c27] space-y-3">
                  <div className="flex items-center justify-between">
                    <div>
                      <h3 className="text-sm font-bold text-white">
                        {release.repo}{" "}
                        <span className="text-indigo-300 font-mono">{release.tagName}</span>
                      </h3>
                      <p className="text-[11px] text-slate-400 mt-0.5">{release.name}</p>
                    </div>
                    <span className="text-[11px] text-slate-400">
                      {release.assets.length} {t("gh_assets_count")}
                    </span>
                  </div>

                  <div className="rounded-xl bg-[#11141c] overflow-hidden">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="text-[10.5px] font-bold uppercase tracking-wider text-slate-400 bg-white/[0.025]">
                          <th className="py-2.5 pl-3 pr-2 w-10"></th>
                          <th className="py-2.5 px-3 w-20">{t("type")}</th>
                          <th className="py-2.5 px-3">{t("col_asset")}</th>
                          <th className="py-2.5 pl-3 pr-4 text-right">{t("size")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {release.assets.map((asset) => {
                          const checked = selectedAssetUrls.includes(asset.downloadUrl);
                          return (
                            <tr
                              key={asset.downloadUrl}
                              onClick={() => toggleAsset(asset.downloadUrl)}
                              className={`cursor-pointer transition-colors ${
                                checked
                                  ? "bg-indigo-500/14"
                                  : "odd:bg-white/[0.015] hover:bg-white/[0.045]"
                              }`}
                            >
                              <td className="py-2.5 pl-3 pr-2" onClick={(e) => e.stopPropagation()}>
                                <TonalCheckbox
                                  checked={checked}
                                  onChange={() => toggleAsset(asset.downloadUrl)}
                                  tone="indigo"
                                />
                              </td>
                              <td className="py-2.5 px-3">
                                <span className="px-2 py-0.5 rounded-md bg-sky-500/15 text-sky-300 text-[10px] font-mono font-bold uppercase">
                                  .{asset.kind}
                                </span>
                              </td>
                              <td className="py-2.5 px-3 text-xs font-medium text-white">
                                {asset.name}
                              </td>
                              <td className="py-2.5 pl-3 pr-4 text-right text-[11px] font-mono text-slate-300">
                                {formatBytes(asset.size)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Step 2: Base Decrypted IPA & Build */}
              <div className="p-4 rounded-2xl bg-[#181c27] space-y-4">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-400">
                  {t("gh_step2")}
                </label>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t("gh_local_ipa")}
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={baseIpaPath}
                        onChange={(e) => setBaseIpaPath(e.target.value)}
                        placeholder="/path/to/Threads_decrypted.ipa"
                        className="flex-1 px-3 py-2 rounded-xl bg-[#202534] text-xs text-white truncate placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
                      />
                      <button
                        onClick={handlePickBaseIpa}
                        className="px-3 py-2 rounded-xl bg-[#202534] hover:bg-[#272d40] text-xs font-semibold text-slate-200 cursor-pointer"
                      >
                        {t("browse")}
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t("gh_direct_url")}
                    </label>
                    <input
                      type="text"
                      value={baseIpaUrl}
                      onChange={(e) => setBaseIpaUrl(e.target.value)}
                      placeholder="https://.../Threads_decrypted.ipa?dl=1"
                      className="w-full px-3 py-2 rounded-xl bg-[#202534] text-xs text-white font-mono placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-3 items-end">
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t("gh_output_name")}
                    </label>
                    <input
                      type="text"
                      value={outputName}
                      onChange={(e) => setOutputName(e.target.value)}
                      placeholder="ThreadsPulse_v1.38.0.ipa"
                      className="w-full px-3 py-2 rounded-xl bg-[#202534] text-xs text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t("gh_hook_runtime")}
                    </label>
                    <TonalSelect
                      value={hookFramework}
                      onChange={(val) => setHookFramework(val as HookFramework)}
                      options={[
                        { value: "auto", label: t("hook_auto"), sublabel: t("hook_auto_hint") },
                        { value: "elle_kit", label: "ElleKit", badge: "iOS 16–27+", badgeTone: "emerald" },
                        { value: "cydia_substrate", label: "Cydia Substrate" },
                        { value: "substitute", label: "Substitute" },
                        { value: "none", label: t("hook_none") },
                      ]}
                    />
                  </div>

                  <button
                    type="button"
                    onClick={() => setIncludeSafariExt((v) => !v)}
                    className="flex items-center justify-between gap-2 py-2 px-3 rounded-xl bg-[#202534] hover:bg-[#272d40] text-xs font-medium text-slate-200 cursor-pointer transition-colors"
                  >
                    <span>{t("gh_include_ext")}</span>
                    <TonalSwitch checked={includeSafariExt} />
                  </button>
                </div>

                <button
                  onClick={handleBuildLocal}
                  disabled={buildingLocal || selectedAssetUrls.length === 0}
                  className="w-full py-2.5 px-4 rounded-xl bg-gradient-to-r from-[#7c6cff] to-[#38bdf8] hover:brightness-110 disabled:opacity-40 text-white text-xs font-bold flex items-center justify-center gap-2 cursor-pointer shadow-lg shadow-indigo-500/25"
                >
                  {buildingLocal ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      {t("gh_building")}
                    </>
                  ) : (
                    <>
                      <FileArchive className="w-4 h-4" />
                      {t("gh_build_btn")}
                      <ArrowRight className="w-3.5 h-3.5" />
                    </>
                  )}
                </button>

                {lastBuiltPath && (
                  <div className="p-3 rounded-xl bg-emerald-500/12 flex items-center gap-2 text-xs text-emerald-300">
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span className="truncate">
                      {t("gh_built_ok")} {lastBuiltPath}
                    </span>
                  </div>
                )}
              </div>
            </>
          ) : (
            /* REMOTE GITHUB ACTIONS MODE */
            <div className="space-y-4">
              <div className="p-4 rounded-2xl bg-[#181c27] space-y-3">
                <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                  {t("gh_actions_title")}
                </h3>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t("gh_fork_repo")}
                    </label>
                    <input
                      type="text"
                      value={actionsRepo}
                      onChange={(e) => setActionsRepo(e.target.value)}
                      placeholder="nguyentung164/ThreadsPulse"
                      className="w-full px-3 py-2 rounded-xl bg-[#202534] text-xs text-white font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">{t("gh_pat")}</label>
                    <TonalPasswordInput
                      value={actionsToken}
                      onChange={setActionsToken}
                      placeholder="ghp_..."
                      inputClassName="font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t("gh_workflow_file")}
                    </label>
                    <input
                      type="text"
                      value={workflowFile}
                      onChange={(e) => setWorkflowFile(e.target.value)}
                      placeholder="build.yml"
                      className="w-full px-3 py-2 rounded-xl bg-[#202534] text-xs text-white font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t("gh_branch")}
                    </label>
                    <input
                      type="text"
                      value={gitRef}
                      onChange={(e) => setGitRef(e.target.value)}
                      placeholder="main"
                      className="w-full px-3 py-2 rounded-xl bg-[#202534] text-xs text-white font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t("gh_ipa_url_input")}
                    </label>
                    <input
                      type="text"
                      value={actionsIpaUrl}
                      onChange={(e) => setActionsIpaUrl(e.target.value)}
                      placeholder="https://dropbox.com/.../Threads.ipa?dl=1"
                      className="w-full px-3 py-2 rounded-xl bg-[#202534] text-xs text-white font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t("gh_variant_input")}
                    </label>
                    <TonalSelect
                      value={actionsVariant}
                      onChange={setActionsVariant}
                      align="right"
                      options={[
                        {
                          value: "sideload",
                          label: "sideload",
                          sublabel: "Keep extensions + fix notifications",
                          badge: "Push",
                          badgeTone: "emerald",
                        },
                        {
                          value: "noplugins",
                          label: "noplugins",
                          sublabel: "Strip all extensions",
                        },
                      ]}
                    />
                  </div>
                </div>

                <div className="flex gap-2">
                  <button
                    onClick={handleTriggerWorkflow}
                    disabled={loadingActions}
                    className="px-4 py-2 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                  >
                    {loadingActions ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Play className="w-3.5 h-3.5" />
                    )}
                    {t("gh_trigger")}
                  </button>
                  <button
                    onClick={handleRefreshRuns}
                    disabled={loadingActions}
                    className="px-3.5 py-2 rounded-xl bg-[#202534] hover:bg-[#272d40] text-slate-200 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    {t("gh_refresh_runs")}
                  </button>
                </div>
              </div>

              {runs.length > 0 && (
                <div className="p-4 rounded-2xl bg-[#181c27] space-y-3">
                  <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                    {t("gh_recent_runs")}
                  </h3>
                  <div className="rounded-xl bg-[#11141c] overflow-hidden">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="text-[10.5px] font-bold uppercase tracking-wider text-slate-400 bg-white/[0.025]">
                          <th className="py-2.5 pl-4 pr-3">{t("col_workflow")}</th>
                          <th className="py-2.5 px-3">{t("status")}</th>
                          <th className="py-2.5 px-3">{t("col_run_id")}</th>
                          <th className="py-2.5 pl-3 pr-4 text-right">{t("actions")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {runs.map((r) => (
                          <tr
                            key={r.id}
                            className="odd:bg-white/[0.015] hover:bg-white/[0.045] transition-colors"
                          >
                            <td className="py-2.5 pl-4 pr-3 text-xs font-semibold text-white">
                              {r.name}
                            </td>
                            <td className="py-2.5 px-3">
                              <span
                                className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                                  r.conclusion === "success"
                                    ? "bg-emerald-500/15 text-emerald-300"
                                    : r.status === "in_progress" || r.status === "queued"
                                    ? "bg-amber-500/15 text-amber-300"
                                    : "bg-rose-500/15 text-rose-300"
                                }`}
                              >
                                {r.conclusion || r.status}
                              </span>
                            </td>
                            <td className="py-2.5 px-3 text-[11px] font-mono text-slate-400">
                              #{r.id} · {r.createdAt}
                            </td>
                            <td className="py-2.5 pl-3 pr-4 text-right">
                              <div className="inline-flex items-center gap-2">
                                {r.conclusion === "success" && (
                                  <button
                                    onClick={() => handleDownloadRunArtifact(r.id)}
                                    className="px-3 py-1 rounded-lg bg-emerald-500/18 hover:bg-emerald-500/28 text-emerald-300 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                                  >
                                    <CloudDownload className="w-3.5 h-3.5" />
                                    {t("gh_download_ipa")}
                                  </button>
                                )}
                                <a
                                  href={r.htmlUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="p-1.5 rounded-lg bg-[#202534] hover:bg-[#272d40] text-slate-300"
                                >
                                  <ExternalLink className="w-3.5 h-3.5" />
                                </a>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
