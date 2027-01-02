import { AlertCircle, X } from "lucide-react";
import { ipaFileName } from "../lib/api";
import { explainError } from "../lib/explainError";
import { useI18n } from "../lib/i18n";
import type { IpaImportReport, QueueItem } from "../types";

interface IpaImportFeedbackProps {
  report: IpaImportReport;
  queue: QueueItem[];
  onGoTo: (jobId: string) => void;
  onDismiss: () => void;
}

const countText = (label: string, count: number) => label.replace("{count}", String(count));

export function IpaImportFeedback({ report, queue, onGoTo, onDismiss }: IpaImportFeedbackProps) {
  const { lang, t } = useI18n();

  const duplicateTargets: { jobId: string; name: string }[] = [];
  const seen = new Set<string>();
  for (const duplicate of report.duplicates) {
    if (seen.has(duplicate.jobId)) continue;
    const job = queue.find((item) => item.jobId === duplicate.jobId);
    if (!job) continue;
    seen.add(duplicate.jobId);
    duplicateTargets.push({
      jobId: job.jobId,
      name: job.options.customDisplayName || job.ipa.displayName,
    });
  }

  const hasFailures = report.failures.length > 0;
  const hasDuplicates = duplicateTargets.length > 0;
  if (!hasFailures && !hasDuplicates) return null;

  return (
    <section aria-label={t("queue_import_result")} className="shrink-0 space-y-1.5">
      {hasDuplicates && (
        <div
          role="status"
          className="flex items-center gap-1.5 rounded-xl bg-[#181c27] px-2.5 py-1.5 text-[11px]"
        >
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1">
            {report.added > 0 && (
              <span className="font-semibold text-emerald-300">
                {countText(t("queue_import_added"), report.added)}
              </span>
            )}
            <span className="font-medium text-slate-300">
              {countText(t("queue_import_duplicates"), report.duplicates.length)}:
            </span>
            {duplicateTargets.map((target) => (
              <button
                key={target.jobId}
                type="button"
                onClick={() => onGoTo(target.jobId)}
                className="max-w-[120px] truncate rounded-md bg-indigo-500/18 px-1.5 py-0.5 text-[10.5px] font-semibold text-indigo-200 hover:bg-indigo-500/30 hover:text-white transition-colors cursor-pointer"
                title={target.name}
              >
                {target.name}
              </button>
            ))}
          </div>
          {!hasFailures && (
            <button
              type="button"
              aria-label={t("queue_import_dismiss")}
              title={t("queue_import_dismiss")}
              onClick={onDismiss}
              className="shrink-0 rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-white cursor-pointer"
            >
              <X aria-hidden className="size-3.5" />
            </button>
          )}
        </div>
      )}

      {hasFailures && (
        <div className="rounded-xl bg-rose-500/10 px-2.5 py-2 text-[11px]">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-rose-200">
              {countText(t("queue_import_errors"), report.failures.length)}
            </span>
            <button
              type="button"
              aria-label={t("queue_import_dismiss")}
              title={t("queue_import_dismiss")}
              onClick={onDismiss}
              className="shrink-0 rounded p-0.5 text-rose-200/70 hover:bg-white/10 hover:text-white cursor-pointer"
            >
              <X aria-hidden className="size-3.5" />
            </button>
          </div>
          <ul
            aria-label={t("queue_inspection_failed")}
            className="mt-1.5 max-h-36 space-y-1.5 overflow-y-auto pr-0.5"
          >
            {report.failures.map(({ path, error }, index) => (
              <li key={`${path}-${index}`} className="flex gap-1.5">
                <AlertCircle aria-hidden className="mt-0.5 size-3.5 shrink-0 text-rose-300" />
                <div className="min-w-0">
                  <p className="truncate font-semibold text-rose-200" title={path}>
                    {ipaFileName(path)}
                  </p>
                  <p className="mt-0.5 whitespace-pre-line break-words text-rose-200/85">
                    {explainError(error, lang)}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
