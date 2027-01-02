import { useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  AlertCircle,
  ArrowRight,
  Download,
  ExternalLink,
  Loader2,
  RefreshCw,
  ShieldCheck,
  X,
} from "lucide-react";
import appLogo from "../assets/logo.png";
import { formatBytes } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { RELEASES_URL, type AppUpdaterState } from "../lib/updater";

interface AppUpdateDialogProps {
  updater: AppUpdaterState;
  isRunning: boolean;
  queuedCount: number;
  onClose: () => void;
}

function ReleaseNotes({ notes }: { notes: string }) {
  const lines = notes.trim().split(/\r?\n/).filter((line) => line.trim());
  return (
    <div className="space-y-2.5 text-[13px] leading-relaxed wrap-anywhere text-slate-300">
      {lines.map((line, index) => {
        const heading = line.match(/^\s{0,3}#{1,6}\s+(.+)$/);
        if (heading) return <h4 key={index} className="mt-3 font-semibold text-white first:mt-0">{heading[1]}</h4>;

        const bullet = line.match(/^\s*[-*]\s+(.+)$/);
        const parts = (bullet?.[1] ?? line).split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
        return (
          <p key={index} className={bullet ? "relative pl-4" : undefined}>
            {bullet && <span aria-hidden="true" className="absolute top-[0.65em] left-0 size-1.5 rounded-full bg-indigo-400" />}
            {parts.map((part, partIndex) => {
              if (partIndex % 2 === 0) return part;
              if (part.startsWith("**")) {
                return <strong key={partIndex} className="font-semibold text-white">{part.slice(2, -2)}</strong>;
              }
              return <code key={partIndex} className="rounded bg-white/[0.08] px-1 py-0.5 text-[0.9em] text-indigo-200">{part.slice(1, -1)}</code>;
            })}
          </p>
        );
      })}
    </div>
  );
}

export function AppUpdateDialog({ updater, isRunning, queuedCount, onClose }: AppUpdateDialogProps) {
  const { lang, t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [linkError, setLinkError] = useState(false);
  const { update, phase, error, progress, installed } = updater;

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  if (!update) return null;

  const installing = phase === "installing";
  const downloading = phase === "downloading";
  const verifying = phase === "verifying";
  const checking = phase === "checking";
  const ready = phase === "ready";
  const working = downloading || verifying || installing || checking;
  const pct = progress?.total ? Math.min(100, Math.floor(progress.received / progress.total * 100)) : undefined;
  const date = update.publishedAt ? new Date(update.publishedAt) : null;
  const validDate = date && Number.isFinite(date.getTime()) ? date : null;
  const published = validDate?.toLocaleDateString(lang === "vi" ? "vi-VN" : "en", { dateStyle: "medium" });
  const releaseUrl = `${RELEASES_URL}/tag/v${encodeURIComponent(update.version)}`;
  const handleReleaseLink = () => {
    setLinkError(false);
    void openUrl(releaseUrl).catch(() => setLinkError(true));
  };
  const status = installing ? t("update_installing")
    : verifying ? t("update_verifying")
    : downloading ? t("update_downloading")
    : checking ? t("update_checking")
    : installed ? t("update_installed")
    : t("update_verified");

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="app-update-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!installing) onClose();
      }}
      className="m-auto max-h-[min(90dvh,640px)] w-[calc(100%-2rem)] max-w-[520px] overflow-hidden rounded-3xl bg-[#181c27] text-slate-200 shadow-2xl shadow-black/70 ring-1 ring-white/10 backdrop:bg-[#070910]/75 backdrop:backdrop-blur-sm"
    >
      <div className="flex max-h-[min(90dvh,640px)] flex-col">
        <header className="relative shrink-0 bg-[radial-gradient(ellipse_at_top_left,rgba(124,108,255,0.23),transparent_76%)] px-5 pt-5 pb-4 sm:px-6 sm:pt-6">
          <button
            type="button"
            onClick={onClose}
            disabled={installing}
            aria-label={t("update_close")}
            className="absolute top-4 right-4 grid size-8 place-items-center rounded-xl text-slate-400 transition-colors hover:bg-white/[0.08] hover:text-white focus-visible:outline-2 focus-visible:outline-indigo-400 disabled:opacity-40"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
          <div className="flex items-start gap-3.5 pr-8">
            <img
              src={appLogo}
              alt=""
              aria-hidden="true"
              draggable={false}
              className="size-11 shrink-0 rounded-[12px] shadow-lg shadow-indigo-950/45"
            />
            <div className="min-w-0">
              <h2 id="app-update-title" className="text-[17px] leading-tight font-semibold tracking-tight text-white">
                {phase === "available" && !error ? t("update_available") : t("update_title")}
              </h2>
              <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5 font-mono tabular-nums">
                  <span className="text-slate-400">v{update.currentVersion}</span>
                  <ArrowRight className="size-3.5 text-slate-500" aria-label={t("update_to_version")} />
                  <span className="rounded-md bg-indigo-400/15 px-1.5 py-0.5 font-semibold text-indigo-200">v{update.version}</span>
                </span>
                {published && <span className="text-slate-400">{published}</span>}
              </div>
            </div>
          </div>
        </header>

        <div className="min-h-0 space-y-3 overflow-y-auto px-5 py-1 sm:px-6">
          <section className="rounded-2xl bg-[#11141c] px-4 py-3.5">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
              <h3 className="text-[13px] font-semibold text-white">{t("update_notes")}</h3>
              <button
                type="button"
                onClick={handleReleaseLink}
                className="flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-medium text-indigo-200 transition-colors hover:bg-indigo-400/10 focus-visible:outline-2 focus-visible:outline-indigo-400"
              >
                GitHub Releases <ExternalLink className="size-3" aria-hidden="true" />
              </button>
            </div>
            {linkError && <p role="alert" className="mt-2 text-xs text-rose-300">{t("update_link_error")}</p>}
            <div className="mt-2.5 select-text">
              {update.notes?.trim() ? <ReleaseNotes notes={update.notes} /> : (
                <p className="text-[13px] leading-relaxed text-slate-400">{t("update_no_notes")}</p>
              )}
            </div>
          </section>

          {(working || ready) && (
            <div className={`rounded-2xl px-4 py-3.5 ${ready ? "bg-emerald-500/[0.09]" : "bg-[#11141c]"}`}>
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                <p role="status" className={`flex items-center gap-2 text-xs font-medium ${ready ? "text-emerald-200" : "text-slate-200"}`}>
                  {working
                    ? <Loader2 className="size-4 shrink-0 animate-spin text-indigo-300 motion-reduce:animate-none" aria-hidden="true" />
                    : <ShieldCheck className="size-4 shrink-0 text-emerald-300" aria-hidden="true" />}
                  {status}
                </p>
                {downloading && pct !== undefined && <span className="font-mono text-xs font-semibold text-indigo-200 tabular-nums">{pct}%</span>}
              </div>
              {downloading && (
                <>
                  <progress aria-label={t("update_downloading")} value={pct} max={100} className="update-progress mt-3 block h-1.5 w-full" />
                  {progress && progress.received > 0 && (
                    <p className="mt-1.5 text-right font-mono text-[11px] text-slate-400 tabular-nums">
                      {formatBytes(progress.received)}{progress.total ? ` / ${formatBytes(progress.total)}` : ""}
                    </p>
                  )}
                </>
              )}
            </div>
          )}

          {error && !working && (
            <div role="alert" className="flex gap-2.5 rounded-2xl bg-rose-500/10 px-4 py-3 text-xs leading-relaxed text-rose-200">
              <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <div className="min-w-0">
                <p className="font-medium">{installed ? t("update_restart_error") : ready ? t("update_install_error") : t("update_download_error")}</p>
                <details className="mt-1">
                  <summary className="cursor-pointer">{t("update_error_details")}</summary>
                  <p className="mt-1 select-text wrap-anywhere">{error}</p>
                </details>
              </div>
            </div>
          )}

          {ready && (isRunning || queuedCount > 0) && (
            <p className="flex items-start gap-2 rounded-xl bg-amber-500/[0.08] px-3.5 py-2.5 text-xs leading-relaxed text-amber-200">
              <AlertCircle className="mt-px size-3.5 shrink-0" aria-hidden="true" />
              {t(isRunning ? "update_wait_for_batch" : "update_queue_warning")}
            </p>
          )}
        </div>

        <footer className="mt-3 flex shrink-0 flex-wrap items-center justify-end gap-x-3 gap-y-2 bg-black/10 px-5 py-3.5 sm:px-6">
          {!working && !installed && (
            <button type="button" onClick={() => { updater.skipVersion(); onClose(); }}
              className="mr-auto rounded-lg px-1.5 py-2 text-xs font-medium text-slate-400 transition-colors hover:text-white focus-visible:outline-2 focus-visible:outline-indigo-400">
              {t("update_skip")}
            </button>
          )}
          <div className="ml-auto flex flex-wrap justify-end gap-2">
            <button type="button" disabled={installing} onClick={onClose}
              className="min-h-9 rounded-[10px] bg-white/[0.06] px-3.5 py-2 text-xs font-medium transition-colors hover:bg-white/[0.1] focus-visible:outline-2 focus-visible:outline-indigo-400 disabled:opacity-40">
              {t("update_later")}
            </button>
            {(ready || phase === "available") && (
              <button
                type="button"
                disabled={ready && isRunning}
                onClick={ready ? updater.restartToUpdate : updater.downloadNow}
                className={`flex min-h-9 items-center gap-2 rounded-[10px] px-3.5 py-2 text-xs font-semibold text-white transition-[filter] hover:brightness-115 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-400 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:brightness-100 ${ready
                  ? "bg-gradient-to-r from-emerald-700 to-teal-700"
                  : "bg-gradient-to-r from-indigo-600 to-[#6345c0]"}`}
              >
                {ready ? <RefreshCw className="size-3.5" aria-hidden="true" /> : <Download className="size-3.5" aria-hidden="true" />}
                {ready ? t(installed ? "update_restart" : "update_install") : t(error ? "update_retry_download" : "update_download")}
              </button>
            )}
          </div>
        </footer>
      </div>
    </dialog>
  );
}
