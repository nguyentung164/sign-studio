import React, { useState } from "react";
import { Download, Globe, Loader2, Package, Plus, Search, Trash2 } from "lucide-react";
import { api, formatBytes } from "../lib/api";
import { useI18n } from "../lib/i18n";
import type { AltStoreApp, AltStoreSource } from "../types";

interface SourcesPageProps {
  sources: AltStoreSource[];
  onRefreshVault: () => Promise<void>;
  onAddDownloadedIpaToQueue: (ipaPath: string) => Promise<void>;
  onNotify: (msg: string, type?: "success" | "error") => void;
}

export const SourcesPage: React.FC<SourcesPageProps> = ({
  sources,
  onRefreshVault,
  onAddDownloadedIpaToQueue,
  onNotify,
}) => {
  const { lang, t } = useI18n();
  const [urlInput, setUrlInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [apps, setApps] = useState<AltStoreApp[]>([]);
  const [query, setQuery] = useState("");
  const [downloadingUrl, setDownloadingUrl] = useState<string | null>(null);

  const handleAddSource = async () => {
    if (!urlInput.trim()) return;
    setLoading(true);
    try {
      const [source, list] = await api.addAltstoreSource(urlInput.trim());
      setApps(list);
      setUrlInput("");
      await onRefreshVault();
      onNotify(
        lang === "vi"
          ? `Đã thêm nguồn "${source.name}" (${list.length} ứng dụng)`
          : `Added source "${source.name}" (${list.length} apps)`,
        "success"
      );
    } catch (e: unknown) {
      onNotify(String(e), "error");
    } finally {
      setLoading(false);
    }
  };

  const handleLoadSource = async (url: string) => {
    setLoading(true);
    try {
      const list = await api.fetchAltstoreApps(url);
      setApps(list);
    } catch (e: unknown) {
      onNotify(String(e), "error");
    } finally {
      setLoading(false);
    }
  };

  const handleDownloadAndQueue = async (app: AltStoreApp) => {
    setDownloadingUrl(app.downloadUrl);
    try {
      const safeName = `${app.name.replace(/[^a-zA-Z0-9_-]/g, "_")}_${app.version || "latest"}.ipa`;
      const path = await api.downloadRemoteIpa(app.downloadUrl, safeName);
      await onAddDownloadedIpaToQueue(path);
      onNotify(
        lang === "vi"
          ? `Đã tải ${app.name} và đưa vào hàng đợi ký!`
          : `Downloaded ${app.name} and added to Signing Queue!`,
        "success"
      );
    } catch (e: unknown) {
      onNotify(String(e), "error");
    } finally {
      setDownloadingUrl(null);
    }
  };

  const filtered = apps.filter(
    (a) =>
      a.name.toLowerCase().includes(query.toLowerCase()) ||
      a.bundleIdentifier.toLowerCase().includes(query.toLowerCase()) ||
      a.subtitle.toLowerCase().includes(query.toLowerCase())
  );

  return (
    <div className="h-full overflow-y-auto px-3.5 pb-3">
      <div className="rounded-[18px] bg-[#11141c] p-5 min-h-full">
        <div className="max-w-6xl mx-auto space-y-5">
          <div>
            <h1 className="text-base font-bold text-white flex items-center gap-2">
              <Globe className="w-4.5 h-4.5 text-violet-400" />
              {t("src_title")}
            </h1>
            <p className="text-xs text-slate-400 mt-0.5">{t("src_desc")}</p>
          </div>

          {/* Add repo bar */}
          <div className="p-3.5 rounded-2xl bg-[#181c27] flex gap-2">
            <input
              type="text"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="https://example.com/apps.json"
              className="flex-1 px-3 py-2 rounded-xl bg-[#202534] text-xs text-white font-mono placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
            />
            <button
              onClick={handleAddSource}
              disabled={loading || !urlInput.trim()}
              className="px-4 py-2 rounded-xl bg-indigo-500 hover:bg-indigo-400 disabled:opacity-40 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
            >
              {loading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Plus className="w-3.5 h-3.5" />
              )}
              {t("src_add")}
            </button>
          </div>

          {/* Saved sources pills */}
          {sources.length > 0 && (
            <div className="flex items-center gap-2 flex-wrap">
              {sources.map((s) => (
                <div
                  key={s.id}
                  className="flex items-center gap-2 pl-3 pr-2 py-1.5 rounded-xl bg-[#181c27] hover:bg-[#202534] text-xs transition-colors"
                >
                  <button
                    onClick={() => handleLoadSource(s.url)}
                    className="text-slate-200 hover:text-indigo-300 font-semibold cursor-pointer"
                  >
                    {s.name}{" "}
                    <span className="text-[10.5px] text-slate-500 font-normal">({s.appCount})</span>
                  </button>
                  <button
                    onClick={async () => {
                      await api.removeAltstoreSource(s.id);
                      await onRefreshVault();
                    }}
                    className="text-slate-500 hover:text-rose-400 cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Apps Catalog Borderless Table */}
          {apps.length > 0 && (
            <div className="space-y-3">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t("src_filter_ph")}
                  className="w-full pl-9 pr-3 py-2.5 rounded-xl bg-[#181c27] text-xs text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
                />
              </div>

              <div className="rounded-2xl bg-[#181c27] overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="text-[10.5px] font-bold uppercase tracking-wider text-slate-400 bg-white/[0.025]">
                        <th className="py-2.5 pl-4 pr-3">{t("col_app")}</th>
                        <th className="py-2.5 px-3">{t("version")}</th>
                        <th className="py-2.5 px-3">{t("col_dev")}</th>
                        <th className="py-2.5 px-3">{t("size")}</th>
                        <th className="py-2.5 pl-3 pr-4 text-right">{t("actions")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filtered.map((app, i) => (
                        <tr
                          key={`${app.bundleIdentifier}-${i}`}
                          className="odd:bg-white/[0.015] hover:bg-white/[0.045] transition-colors"
                        >
                          <td className="py-2.5 pl-4 pr-3">
                            <div className="flex items-center gap-3">
                              {app.iconUrl ? (
                                <img
                                  src={app.iconUrl}
                                  alt={app.name}
                                  className="w-9 h-9 rounded-xl object-cover shrink-0 shadow-md shadow-black/30"
                                />
                              ) : (
                                <div className="w-9 h-9 rounded-xl bg-[#202534] flex items-center justify-center shrink-0">
                                  <Package className="w-4 h-4 text-slate-400" />
                                </div>
                              )}
                              <div className="min-w-0">
                                <div className="text-xs font-bold text-white truncate">
                                  {app.name}
                                </div>
                                <div className="text-[10.5px] text-slate-400 truncate max-w-[300px]">
                                  {app.subtitle || app.bundleIdentifier}
                                </div>
                              </div>
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-xs font-mono text-slate-300">
                            v{app.version}
                          </td>
                          <td className="py-2.5 px-3 text-xs text-slate-400">
                            {app.developerName || "—"}
                          </td>
                          <td className="py-2.5 px-3 text-xs font-mono text-slate-400">
                            {app.size > 0 ? formatBytes(app.size) : "—"}
                          </td>
                          <td className="py-2.5 pl-3 pr-4 text-right">
                            <button
                              onClick={() => handleDownloadAndQueue(app)}
                              disabled={downloadingUrl === app.downloadUrl}
                              className="px-3 py-1.5 rounded-lg bg-indigo-500/20 hover:bg-indigo-500/30 text-indigo-300 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                            >
                              {downloadingUrl === app.downloadUrl ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <Download className="w-3.5 h-3.5" />
                              )}
                              {t("src_get")}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
