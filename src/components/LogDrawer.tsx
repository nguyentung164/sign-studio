import React, { useEffect, useRef, useState } from "react";
import { Check, Copy, Search, Terminal, Trash2, X } from "lucide-react";
import { useI18n } from "../lib/i18n";
import { redactLog } from "../lib/redactLog";
import type { LogEvent } from "../types";

interface LogDrawerProps {
  logs: LogEvent[];
  open: boolean;
  onClose: () => void;
  onClear: () => void;
}

export const LogDrawer: React.FC<LogDrawerProps> = ({
  logs,
  open,
  onClose,
  onClear,
}) => {
  const { t } = useI18n();
  const [filter, setFilter] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [copied, setCopied] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);

  const filtered = logs.filter((l) => {
    if (filter !== "all" && l.level !== filter) return false;
    if (
      query.trim() &&
      !l.message.toLowerCase().includes(query.toLowerCase()) &&
      !l.stage.toLowerCase().includes(query.toLowerCase())
    ) {
      return false;
    }
    return true;
  });

  useEffect(() => {
    if (open) {
      bottomRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [filtered.length, open]);

  if (!open) return null;

  const handleCopy = async () => {
    const text = filtered
      .map((l) => `[${l.timestamp}] [${l.level.toUpperCase()}] [${l.stage}] ${l.message}`)
      .join("\n");
    await navigator.clipboard.writeText(redactLog(text));
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const levelBadge = (level: LogEvent["level"]) => {
    switch (level) {
      case "success":
        return "text-emerald-300 bg-emerald-500/15";
      case "warn":
        return "text-amber-300 bg-amber-500/15";
      case "error":
        return "text-rose-300 bg-rose-500/15";
      default:
        return "text-sky-300 bg-sky-500/15";
    }
  };

  return (
    <div className="anim-sheet mx-3 mb-3 rounded-2xl bg-[#080a0f] shadow-2xl shadow-black/50 flex flex-col shrink-0 overflow-hidden">
      {/* Borderless Log Sheet Header */}
      <div className="px-4 py-2.5 bg-[#11141c] flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
          <Terminal className="w-3.5 h-3.5 text-indigo-400" />
          <span>{t("log_title")}</span>
          <span className="px-1.5 py-0.5 rounded-full bg-white/[0.07] text-[10px] text-slate-400 font-mono">
            {logs.length}
          </span>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex items-center bg-[#0b0d12] rounded-lg p-0.5">
            {["all", "info", "success", "warn", "error"].map((lv) => (
              <button
                key={lv}
                onClick={() => setFilter(lv)}
                className={`px-2 py-0.5 rounded-md text-[10px] uppercase font-semibold transition-colors cursor-pointer ${
                  filter === lv
                    ? "bg-[#202534] text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                {lv === "all" ? t("log_all") : lv}
              </button>
            ))}
          </div>

          <div className="relative">
            <Search className="w-3 h-3 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("log_filter_ph")}
              className="w-36 pl-7 pr-2.5 py-1 text-[11px] bg-[#181c27] rounded-lg text-slate-200 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
            />
          </div>

          <button
            onClick={handleCopy}
            className="p-1.5 rounded-lg bg-[#181c27] hover:bg-[#272d40] text-slate-300 transition-colors cursor-pointer"
            title={t("copy")}
          >
            {copied ? (
              <Check className="w-3.5 h-3.5 text-emerald-400" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
          </button>
          <button
            onClick={onClear}
            className="p-1.5 rounded-lg bg-[#181c27] hover:bg-rose-500/20 text-slate-300 hover:text-rose-300 transition-colors cursor-pointer"
            title={t("clear")}
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg bg-[#181c27] hover:bg-[#272d40] text-slate-300 transition-colors cursor-pointer"
            title={t("hide")}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Log Stream */}
      <div className="h-44 overflow-y-auto px-4 py-3 font-mono text-[11px] leading-relaxed">
        {filtered.length === 0 ? (
          <div className="h-full flex items-center justify-center text-slate-500 text-xs font-sans">
            {t("log_empty")}
          </div>
        ) : (
          <div className="space-y-1">
            {filtered.map((entry, idx) => (
              <div
                key={idx}
                className="flex items-start gap-2 hover:bg-white/[0.025] px-2 py-0.5 rounded-md"
              >
                <span className="text-slate-500 shrink-0">{entry.timestamp}</span>
                <span
                  className={`px-1.5 py-0 rounded-md text-[10px] font-semibold uppercase shrink-0 ${levelBadge(
                    entry.level
                  )}`}
                >
                  {entry.level}
                </span>
                <span className="text-indigo-300/80 shrink-0">[{entry.stage}]</span>
                <span className="text-slate-200 break-all">{entry.message}</span>
              </div>
            ))}
            <div ref={bottomRef} />
          </div>
        )}
      </div>
    </div>
  );
};
