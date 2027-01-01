import React, { useMemo, useState } from "react";
import {
  CheckCircle2,
  CloudDownload,
  ExternalLink,
  FileArchive,
  FolderOpen,
  GitBranch,
  Hammer,
  Loader2,
  Play,
  Plus,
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
import { defaultAssets, forgetIpa, recentIpas, rememberIpa, toBaseIpa, type BaseIpa } from "../lib/baseIpas";
import { useI18n } from "../lib/i18n";
import type { GithubReleaseInfo, GithubWorkflowRunInfo, HookFramework, IpaInfo } from "../types";

const field = "w-full px-2.5 py-1.5 rounded-lg bg-[#202534] text-xs text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/45";

interface GithubBuilderPageProps {
  githubToken: string | null;
  queueIpas: IpaInfo[];
  buildsDir: string;
  onAddBuiltIpaToQueue: (ipaPath: string) => Promise<void>;
  onNotify: (msg: string, type?: "success" | "error") => void;
}

export const GithubBuilderPage: React.FC<GithubBuilderPageProps> = ({
  githubToken,
  queueIpas,
  buildsDir,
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
  const [localTweaks, setLocalTweaks] = useState<string[]>([]);
  const [base, setBase] = useState<BaseIpa | null>(null);
  const [checkingBase, setCheckingBase] = useState(false);
  const [buildError, setBuildError] = useState<string | null>(null);
  const [recent, setRecent] = useState(recentIpas);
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
      setSelectedAssetUrls(defaultAssets(info.assets));
      setLocalTweaks([]);
      setBuildError(null);
      setLastBuiltPath(null);
      const previous = recentIpas().find((ipa) => ipa.repo === info.repo);
      if (previous) await chooseBase(previous.path);
      setOutputName(`${info.repo.split("/")[1]}_${info.tagName}.ipa`);
      onNotify(`Release ${info.repo} ${info.tagName}`, "success");
    } catch (e: unknown) {
      onNotify(String(e), "error");
    } finally {
      setLoadingRelease(false);
    }
  };

  const isIpaAsset = (url: string) => release?.assets.find((a) => a.downloadUrl === url)?.kind === "ipa";

  // A finished IPA is used on its own, so it cannot be combined with tweaks.
  const toggleAsset = (url: string) => {
    setBuildError(null);
    setSelectedAssetUrls((prev) => {
      if (prev.includes(url)) return prev.filter((u) => u !== url);
      return isIpaAsset(url) ? [url] : [...prev.filter((u) => !isIpaAsset(u)), url];
    });
  };

  const readyMade = selectedAssetUrls.length === 1 && isIpaAsset(selectedAssetUrls[0]);
  const hasTweaks = selectedAssetUrls.length + localTweaks.length > 0;
  const hasBase = base !== null || baseIpaUrl.trim() !== "";

  const suggestions = useMemo(() => {
    const queued = queueIpas.filter((ipa) => !ipa.isEncrypted).map(toBaseIpa);
    const unique = new Map([...recent, ...queued].map((ipa) => [ipa.path, ipa]));
    // Files SignStudio built already contain tweaks.
    return [...unique.values()].filter((ipa) => !buildsDir || !ipa.path.startsWith(buildsDir)).slice(0, 8);
  }, [queueIpas, recent, buildsDir]);

  async function chooseBase(path: string) {
    setCheckingBase(true);
    setBuildError(null);
    try {
      const ipa = await api.inspectIpa(path);
      if (ipa.isEncrypted) {
        setBase(null);
        setBuildError(`${ipa.displayName}: ${t("gh_base_encrypted")}`);
        return;
      }
      setBase(toBaseIpa(ipa));
      setBaseIpaUrl("");
      rememberIpa(toBaseIpa(ipa));
    } catch (e: unknown) {
      forgetIpa(path);
      setBase(null);
      setBuildError(String(e));
    } finally {
      setRecent(recentIpas());
      setCheckingBase(false);
    }
  }

  const handleAddLocalTweaks = async () => {
    const paths = await pickFiles({
      title: t("gh_add_local"),
      multiple: true,
      filters: [{ name: "iOS Tweaks", extensions: ["deb", "dylib", "zip"] }],
    });
    if (paths.length === 0) return;
    setBuildError(null);
    setSelectedAssetUrls((prev) => prev.filter((url) => !isIpaAsset(url)));
    setLocalTweaks((prev) => [...new Set([...prev, ...paths])]);
  };

  const handlePickBaseIpa = async () => {
    const files = await pickFiles({
      title: t("gh_local_ipa"),
      filters: [{ name: "iOS App Archive", extensions: ["ipa"] }],
    });
    if (files[0]) await chooseBase(files[0]);
  };

  const handleBuildLocal = async () => {
    setBuildingLocal(true);
    setBuildError(null);
    setLastBuiltPath(null);
    try {
      const outPath = await api.githubBuildIpaLocal({
        baseIpaPath: readyMade ? null : base?.path ?? null,
        baseIpaUrl: readyMade ? null : baseIpaUrl.trim() || null,
        assetUrls: readyMade ? selectedAssetUrls : [...selectedAssetUrls, ...localTweaks],
        outputName: outputName.trim() || null,
        includeSafariExtension: includeSafariExt,
        hookFramework,
      });
      setLastBuiltPath(outPath);
      if (base && release && !readyMade) {
        rememberIpa({ ...base, repo: release.repo });
        setRecent(recentIpas());
      }
      onNotify(
        lang === "vi"
          ? "Đã build IPA thành công và đưa vào hàng đợi!"
          : "Built IPA successfully! Added to Signing Queue.",
        "success"
      );
      await onAddBuiltIpaToQueue(outPath);
    } catch (e: unknown) {
      const message = String(e);
      const missing = message.split("MISSING_LIBRARIES:")[1];
      setBuildError(missing ? `${t("gh_missing_libraries")} ${missing}. ${t("gh_missing_hint")}` : message);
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
      <div className="rounded-[18px] bg-[#11141c] p-3.5 min-h-full">
        <div className="max-w-5xl mx-auto space-y-2.5">
          {/* Header + Mode Switch */}
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <h1 className="text-sm font-bold text-white flex items-center gap-2" title={t("gh_desc")}>
              <GitBranch className="w-4 h-4 text-indigo-400" />
              {t("gh_title")}
            </h1>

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
              <div className="p-3 rounded-xl bg-[#181c27] space-y-2.5">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-400">
                  {t("gh_step1")}
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={repoUrl}
                    onChange={(e) => setRepoUrl(e.target.value)}
                    placeholder="https://github.com/mumuisdog/ThreadsPulse/releases/tag/v1.38.0"
                    className="flex-1 px-2.5 py-1.5 rounded-lg bg-[#202534] text-xs text-white font-mono placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
                  />
                  <button
                    onClick={handleFetchRelease}
                    disabled={loadingRelease}
                    className="px-3 py-1.5 rounded-lg bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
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
                <div className="p-3 rounded-xl bg-[#181c27] space-y-2.5">
                  <div className="flex items-center justify-between gap-3">
                    <h3 className="min-w-0 truncate text-xs font-bold text-white" title={release.name}>
                      {release.repo} <span className="text-indigo-300 font-mono">{release.tagName}</span>
                    </h3>
                    <button
                      type="button"
                      onClick={() => void handleAddLocalTweaks()}
                      className="px-2.5 py-1 rounded-lg bg-[#202534] hover:bg-[#272d40] text-[11px] font-semibold text-slate-200 flex items-center gap-1 cursor-pointer shrink-0"
                    >
                      <Plus className="w-3 h-3" /> {t("gh_add_local")}
                    </button>
                  </div>

                  <div className="rounded-xl bg-[#11141c] overflow-hidden">
                    <table className="w-full text-left border-collapse">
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
                              <td className="w-px py-1.5 pl-3 pr-2" onClick={(e) => e.stopPropagation()}>
                                <TonalCheckbox
                                  checked={checked}
                                  onChange={() => toggleAsset(asset.downloadUrl)}
                                  tone="indigo"
                                />
                              </td>
                              <td className="w-px py-1.5 px-2 whitespace-nowrap">
                                <span className="px-2 py-0.5 rounded-md bg-sky-500/15 text-sky-300 text-[10px] font-mono font-bold uppercase">
                                  .{asset.kind}
                                </span>
                              </td>
                              <td className="py-1.5 px-3 text-xs font-medium text-white">
                                {asset.name}
                              </td>
                              <td className="w-px whitespace-nowrap py-1.5 pl-3 pr-4 text-right text-[11px] font-mono text-slate-300">
                                {formatBytes(asset.size)}
                              </td>
                            </tr>
                          );
                        })}
                        {localTweaks.map((path) => (
                          <tr key={path} className="bg-indigo-500/14">
                            <td className="w-px py-1.5 pl-3 pr-2">
                              <TonalCheckbox checked onChange={() => setLocalTweaks((prev) => prev.filter((p) => p !== path))} tone="indigo" />
                            </td>
                            <td className="w-px py-1.5 px-2 whitespace-nowrap">
                              <span className="px-2 py-0.5 rounded-md bg-sky-500/15 text-sky-300 text-[10px] font-mono font-bold uppercase">
                                .{path.split(".").pop()}
                              </span>
                            </td>
                            <td className="py-1.5 px-3 text-xs font-medium text-white" colSpan={2}>{path.split(/[\\/]/).pop()}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Step 2: Base IPA & Build */}
              {release && (
                <div className="p-3 rounded-xl bg-[#181c27] space-y-2.5">
                  <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-400">{t("gh_step2")}</h3>

                  {readyMade ? (
                    <p className="text-xs text-emerald-300">{t("gh_ready_made")}</p>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {suggestions.map((ipa) => {
                          const active = base?.path === ipa.path;
                          return (
                            <button
                              key={ipa.path}
                              type="button"
                              title={ipa.path}
                              aria-pressed={active}
                              disabled={checkingBase || buildingLocal}
                              onClick={() => void chooseBase(ipa.path)}
                              className={`px-2.5 py-1.5 rounded-lg text-xs font-medium cursor-pointer disabled:opacity-50 ${
                                active ? "bg-indigo-500/28 text-white" : "bg-[#202534] hover:bg-[#272d40] text-slate-200"
                              }`}
                            >
                              {ipa.name} <span className="text-slate-400">{ipa.version}</span>
                            </button>
                          );
                        })}
                        <button
                          type="button"
                          onClick={() => void handlePickBaseIpa()}
                          disabled={checkingBase || buildingLocal}
                          className="px-2.5 py-1.5 rounded-lg bg-indigo-500/18 hover:bg-indigo-500/28 text-xs font-semibold text-indigo-200 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                        >
                          {checkingBase ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FolderOpen className="w-3.5 h-3.5" />}
                          {t("gh_choose_ipa")}
                        </button>
                      </div>
                      {!hasBase && <p className="text-[11px] leading-relaxed text-slate-400">{t("gh_base_hint")}</p>}
                    </>
                  )}

                  <details className="text-xs">
                    <summary className="w-fit cursor-pointer text-[11px] font-semibold text-slate-400 hover:text-white">{t("gh_more_options")}</summary>
                    <div className="grid grid-cols-2 gap-2 pt-2">
                      <label className="space-y-1 text-[11px] text-slate-400">
                        <span>{t("gh_output_name")}</span>
                        <input type="text" value={outputName} onChange={(e) => setOutputName(e.target.value)} className={field} />
                      </label>
                      {!readyMade && (
                        <>
                          <label className="space-y-1 text-[11px] text-slate-400">
                            <span>{t("gh_direct_url")}</span>
                            <input
                              type="url"
                              value={baseIpaUrl}
                              onChange={(e) => {
                                setBaseIpaUrl(e.target.value);
                                if (e.target.value.trim()) setBase(null);
                              }}
                              placeholder="https://"
                              className={field}
                            />
                          </label>
                          <div className="space-y-1 text-[11px] text-slate-400">
                            <span>{t("gh_hook_runtime")}</span>
                            <TonalSelect
                              value={hookFramework}
                              onChange={(val) => setHookFramework(val as HookFramework)}
                              compact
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
                            className="flex items-center justify-between gap-2 self-end py-1.5 px-2.5 rounded-lg bg-[#202534] hover:bg-[#272d40] text-xs font-medium text-slate-200 cursor-pointer"
                          >
                            <span>{t("gh_include_ext")}</span>
                            <TonalSwitch checked={includeSafariExt} />
                          </button>
                        </>
                      )}
                    </div>
                  </details>

                  {buildError && <p role="alert" className="break-words text-xs text-rose-300">{buildError}</p>}
                  {lastBuiltPath && (
                    <p className="flex items-center gap-1.5 text-xs text-emerald-300">
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">{t("gh_built_ok")} {lastBuiltPath}</span>
                    </p>
                  )}

                  <div className="flex items-center justify-end gap-3">
                    {!readyMade && (!hasTweaks || !hasBase) && (
                      <span className="text-[11px] text-slate-400">{t(hasTweaks ? "gh_need_base" : "gh_need_tweak")}</span>
                    )}
                    <button
                      onClick={handleBuildLocal}
                      disabled={buildingLocal || checkingBase || (!readyMade && (!hasTweaks || !hasBase))}
                      className="py-1.5 px-4 rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-semibold flex items-center gap-2 cursor-pointer"
                    >
                      {buildingLocal ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileArchive className="w-3.5 h-3.5" />}
                      {t(buildingLocal ? "gh_building" : readyMade ? "gh_download_queue" : "gh_build_btn")}
                    </button>
                  </div>
                </div>
              )}
            </>
          ) : (
            /* REMOTE GITHUB ACTIONS MODE */
            <div className="space-y-4">
              <div className="p-3 rounded-xl bg-[#181c27] space-y-2.5">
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
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[#202534] text-xs text-white font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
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
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[#202534] text-xs text-white font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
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
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[#202534] text-xs text-white font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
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
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[#202534] text-xs text-white font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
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
                    className="px-3 py-1.5 rounded-lg bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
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
                    className="px-3 py-1.5 rounded-lg bg-[#202534] hover:bg-[#272d40] text-slate-200 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    {t("gh_refresh_runs")}
                  </button>
                </div>
              </div>

              {runs.length > 0 && (
                <div className="p-3 rounded-xl bg-[#181c27] space-y-2.5">
                  <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                    {t("gh_recent_runs")}
                  </h3>
                  <div className="rounded-xl bg-[#11141c] overflow-hidden">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="text-[10.5px] font-bold uppercase tracking-wider text-slate-400 bg-white/[0.025]">
                          <th className="py-1.5 pl-4 pr-3">{t("col_workflow")}</th>
                          <th className="py-1.5 px-3">{t("status")}</th>
                          <th className="py-1.5 px-3">{t("col_run_id")}</th>
                          <th className="py-1.5 pl-3 pr-4 text-right">{t("actions")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {runs.map((r) => (
                          <tr
                            key={r.id}
                            className="odd:bg-white/[0.015] hover:bg-white/[0.045] transition-colors"
                          >
                            <td className="py-1.5 pl-4 pr-3 text-xs font-semibold text-white">
                              {r.name}
                            </td>
                            <td className="py-1.5 px-3">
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
                            <td className="py-1.5 px-3 text-[11px] font-mono text-slate-400">
                              #{r.id} · {r.createdAt}
                            </td>
                            <td className="py-1.5 pl-3 pr-4 text-right">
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
