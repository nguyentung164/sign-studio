import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ChevronUp, RefreshCw, Search, Smartphone, Usb, Wifi } from "lucide-react";
import { useI18n } from "../lib/i18n";
import type { DeviceInfo, VaultProfile } from "../types";
import type { PendingDevice } from "../lib/deviceEvents";
import { TonalCheckbox } from "./FormControls";
import { PendingDevices } from "./PendingDevices";

interface DeviceDockPickerProps {
  devices: DeviceInfo[];
  pending: PendingDevice[];
  selectedUdids: string[];
  activeProfile: VaultProfile | null;
  disabled?: boolean;
  onToggleDevice: (udid: string) => void;
  onSelectAll: (udids: string[]) => void;
  onClearAll: () => void;
  onRefresh: () => void;
}

/**
 * Minimal, borderless device selector for the Bottom Action Dock:
 * - For 1–3 devices: shows clean 1-click inline chips (never auto-selected).
 * - For 4+ devices (e.g. 10 devices): shows a calm summary pill + slide-up in-place checklist popover
 *   with Select All / Clear and search (when >= 6 devices), keeping the dock clean without leaving the page.
 */
export const DeviceDockPicker: React.FC<DeviceDockPickerProps> = ({
  devices,
  pending,
  selectedUdids,
  activeProfile,
  disabled = false,
  onToggleDevice,
  onSelectAll,
  onClearAll,
  onRefresh,
}) => {
  const { lang, t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const isMissingFromProfile = (udid: string) =>
    Boolean(
      activeProfile &&
        activeProfile.provisionedDevices.length > 0 &&
        !activeProfile.provisionedDevices.some((u) => u.toLowerCase() === udid.toLowerCase())
    );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return devices;
    return devices.filter(
      (d) =>
        d.name.toLowerCase().includes(q) ||
        d.udid.toLowerCase().includes(q) ||
        d.iosVersion.toLowerCase().includes(q)
    );
  }, [devices, query]);

  const selectedDevices = useMemo(
    () => devices.filter((d) => selectedUdids.includes(d.udid)),
    [devices, selectedUdids]
  );

  const compactMode = devices.length > 3;

  return (
    <div ref={rootRef} className="relative flex items-center gap-1.5 min-w-0 flex-1">
      <span className="text-[11px] font-semibold text-slate-400 mr-1 shrink-0">
        {t("target_devices")}
      </span>

      <PendingDevices devices={pending} compact />
      {devices.length === 0 ? pending.length > 0 ? null : (
        <span className="text-[11px] text-slate-500 px-2.5 py-1.5 rounded-lg bg-[#202534]">
          {t("no_devices_short")}
        </span>
      ) : !compactMode ? (
        /* 1–3 devices: direct 1-click inline chips (minimal & immediate) */
        <div className="flex items-center gap-1.5 min-w-0 overflow-x-auto">
          {devices.map((dev) => {
            const selected = selectedUdids.includes(dev.udid);
            const missing = isMissingFromProfile(dev.udid);
            return (
              <button
                key={dev.udid}
                type="button"
                disabled={disabled}
                onClick={() => onToggleDevice(dev.udid)}
                title={missing ? t("not_in_profile_tip") : `${dev.name} · iOS ${dev.iosVersion}`}
                className={`anim-pop px-2.5 py-1.5 rounded-lg text-[11px] flex items-center gap-1.5 transition-colors shrink-0 cursor-pointer disabled:opacity-50 ${
                  selected
                    ? "bg-sky-500/20 text-sky-100 font-semibold"
                    : "bg-[#202534] text-slate-300 hover:bg-[#272d40] hover:text-white font-medium"
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full transition-colors ${
                    selected
                      ? "bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.85)]"
                      : "bg-slate-600"
                  }`}
                />
                <span className="max-w-[140px] truncate">{dev.name}</span>
                <span className="text-[10px] opacity-55">
                  {dev.connection.includes("USB") ? "USB" : "Wi-Fi"}
                </span>
                {missing && <span className="text-amber-400 font-extrabold text-[10.5px]">!</span>}
              </button>
            );
          })}
        </div>
      ) : (
        /* 4+ devices (scales cleanly to 10+): clean summary picker trigger + inline selected preview */
        <div className="flex items-center gap-1.5 min-w-0">
          <button
            type="button"
            disabled={disabled}
            onClick={() => setOpen((o) => !o)}
            className={`px-3 py-1.5 rounded-lg text-[11.5px] font-semibold flex items-center gap-2 transition-all shrink-0 cursor-pointer disabled:opacity-50 ${
              open
                ? "bg-[#272d40] ring-2 ring-sky-400/40 text-white"
                : selectedUdids.length > 0
                ? "bg-sky-500/18 hover:bg-sky-500/25 text-sky-100"
                : "bg-[#202534] hover:bg-[#272d40] text-slate-200"
            }`}
          >
            <Smartphone className="w-3.5 h-3.5 text-sky-400" />
            <span>
              {selectedUdids.length === 0
                ? lang === "vi"
                  ? `Chọn thiết bị (0/${devices.length})`
                  : `Select Devices (0/${devices.length})`
                : lang === "vi"
                ? `Đã chọn ${selectedUdids.length}/${devices.length} máy`
                : `${selectedUdids.length}/${devices.length} Selected`}
            </span>
            <ChevronUp
              className={`w-3.5 h-3.5 text-slate-400 transition-transform duration-150 ${
                open ? "rotate-180 text-sky-300" : ""
              }`}
            />
          </button>

          {/* Subtle preview of up to 2 selected devices */}
          {selectedDevices.slice(0, 2).map((dev) => (
            <span
              key={dev.udid}
              className="px-2 py-1 rounded-lg bg-white/[0.04] text-[10.5px] text-slate-300 max-w-[120px] truncate hidden sm:inline-block"
            >
              {dev.name}
            </span>
          ))}
          {selectedDevices.length > 2 && (
            <span className="px-2 py-1 rounded-lg bg-white/[0.04] text-[10.5px] text-slate-400 shrink-0 hidden sm:inline-block">
              +{selectedDevices.length - 2}
            </span>
          )}
        </div>
      )}

      {/* Refresh Devices button */}
      <button
        type="button"
        onClick={onRefresh}
        disabled={disabled}
        title={t("dev_refresh")}
        className="p-1.5 rounded-lg bg-[#202534] hover:bg-[#272d40] text-slate-400 hover:text-white transition-colors shrink-0 cursor-pointer disabled:opacity-40"
      >
        <RefreshCw className="w-3.5 h-3.5" />
      </button>

      {/* Slide-up Borderless Popover Checklist (for 4+ devices) */}
      {open && compactMode && (
        <div className="absolute left-0 bottom-full mb-2.5 z-50 w-[360px] max-w-[calc(100vw-32px)] rounded-2xl bg-[#181c27] p-3 shadow-2xl shadow-black/70 ring-1 ring-white/[0.05] space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
              {lang === "vi"
                ? `Thiết bị đích (${selectedUdids.length}/${devices.length})`
                : `Target Devices (${selectedUdids.length}/${devices.length})`}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => onSelectAll(devices.map((d) => d.udid))}
                className="px-2 py-0.5 rounded-md bg-sky-500/15 hover:bg-sky-500/25 text-sky-300 text-[10.5px] font-semibold cursor-pointer"
              >
                {lang === "vi" ? "Chọn tất cả" : "Select All"}
              </button>
              {selectedUdids.length > 0 && (
                <button
                  type="button"
                  onClick={onClearAll}
                  className="px-2 py-0.5 rounded-md bg-white/[0.06] hover:bg-white/[0.12] text-slate-300 text-[10.5px] font-medium cursor-pointer"
                >
                  {lang === "vi" ? "Bỏ chọn" : "Clear"}
                </button>
              )}
            </div>
          </div>

          {devices.length >= 6 && (
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={lang === "vi" ? "Tìm tên máy hoặc iOS..." : "Filter devices..."}
                className="w-full pl-8 pr-2.5 py-1.5 rounded-lg bg-[#11141c] text-xs text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-sky-400/40"
              />
            </div>
          )}

          <div className="max-h-60 overflow-y-auto space-y-1 pr-0.5">
            {filtered.map((dev) => {
              const checked = selectedUdids.includes(dev.udid);
              const missing = isMissingFromProfile(dev.udid);
              return (
                <div
                  key={dev.udid}
                  onClick={() => onToggleDevice(dev.udid)}
                  className={`px-2.5 py-2 rounded-xl flex items-center justify-between gap-2.5 cursor-pointer transition-colors ${
                    checked ? "bg-sky-500/14" : "bg-[#11141c] hover:bg-[#202534]"
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <TonalCheckbox
                      checked={checked}
                      onChange={() => onToggleDevice(dev.udid)}
                      tone="sky"
                      stopPropagation
                    />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-white truncate flex items-center gap-1.5">
                        <span className="truncate">{dev.name}</span>
                        {missing && (
                          <span title={t("not_in_profile_tip")}>
                            <AlertTriangle className="w-3 h-3 text-amber-400 shrink-0" />
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] text-slate-400 flex items-center gap-1.5 mt-0.5">
                        <span>iOS {dev.iosVersion || "?"}</span>
                        <span>·</span>
                        <span className="font-mono truncate max-w-[140px]">{dev.udid}</span>
                      </div>
                    </div>
                  </div>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-semibold inline-flex items-center gap-1 shrink-0 ${
                      dev.connection.includes("USB")
                        ? "bg-emerald-500/15 text-emerald-300"
                        : "bg-sky-500/15 text-sky-300"
                    }`}
                  >
                    {dev.connection.includes("USB") ? (
                      <Usb className="w-2.5 h-2.5" />
                    ) : (
                      <Wifi className="w-2.5 h-2.5" />
                    )}
                    {dev.connection.includes("USB") ? "USB" : "Wi-Fi"}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
