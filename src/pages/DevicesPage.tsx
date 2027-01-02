import React, { useEffect, useState } from "react";
import {
  Check,
  Copy,
  Loader2,
  RefreshCw,
  Search,
  Smartphone,
  Terminal,
  Trash2,
  Usb,
  Wifi,
} from "lucide-react";
import { InstallHistory } from "../components/InstallHistory";
import { PendingDevices } from "../components/PendingDevices";
import type { PendingDevice } from "../lib/deviceEvents";
import { TonalCheckbox } from "../components/FormControls";
import { api } from "../lib/api";
import { useI18n } from "../lib/i18n";
import type { ClaimOperation } from "../lib/renewals";
import type { AppleIdConfig, DeviceInfo, InstalledAppInfo, VaultProfile } from "../types";

interface DevicesPageProps {
  devices: DeviceInfo[];
  pendingDevices: PendingDevice[];
  activeProfile: VaultProfile | null;
  selectedDeviceUdids: string[];
  onToggleDevice: (udid: string) => void;
  onRefreshDevices: () => Promise<unknown>;
  onRestore: (id: string) => Promise<void>;
  appleId: AppleIdConfig | null;
  claim: ClaimOperation;
  reconnect: () => Promise<boolean>;
  busy: boolean;
  onNotify: (msg: string, type?: "success" | "error") => void;
}

export const DevicesPage: React.FC<DevicesPageProps> = ({
  devices,
  pendingDevices,
  activeProfile,
  selectedDeviceUdids,
  onToggleDevice,
  onRefreshDevices,
  onRestore,
  appleId,
  claim,
  reconnect,
  busy,
  onNotify,
}) => {
  const { t } = useI18n();
  const [activeUdid, setActiveUdid] = useState<string | null>(devices[0]?.udid ?? null);
  const [apps, setApps] = useState<InstalledAppInfo[]>([]);
  const [loadingApps, setLoadingApps] = useState(false);
  const [appQuery, setAppQuery] = useState("");
  const [syslog, setSyslog] = useState<string[]>([]);
  const [loadingLog, setLoadingLog] = useState(false);
  const [copiedUdid, setCopiedUdid] = useState<string | null>(null);
  const [confirmUninstallBid, setConfirmUninstallBid] = useState<string | null>(null);

  const selectedDevice = devices.find((d) => d.udid === activeUdid) ?? devices[0] ?? null;

  // Clear stale apps/syslog if the selected device disconnects
  useEffect(() => {
    if (activeUdid && !devices.some((d) => d.udid === activeUdid)) {
      requestId.current++;
      setLoadingApps(false);
      setActiveUdid(devices[0]?.udid ?? null);
      setApps([]);
      setSyslog([]);
      setConfirmUninstallBid(null);
    }
  }, [devices, activeUdid]);

  const requestId = React.useRef(0);
  const handleLoadApps = async (udid: string) => {
    const request = ++requestId.current;
    setApps([]);
    setConfirmUninstallBid(null);
    setSyslog([]);
    setActiveUdid(udid);
    setLoadingApps(true);
    try {
      const list = await api.listDeviceApps(udid);
      if (requestId.current === request) setApps(list);
    } catch (e: unknown) {
      onNotify(String(e), "error");
    } finally {
      if (requestId.current === request) setLoadingApps(false);
    }
  };

  const handleUninstall = async (udid: string, bundleId: string) => {
    try {
      await api.uninstallDeviceApp(udid, bundleId);
      setApps((prev) => prev.filter((a) => a.bundleId !== bundleId));
      onNotify(`${t("uninstall")}: ${bundleId}`, "success");
    } catch (e: unknown) {
      onNotify(String(e), "error");
    }
  };

  const handleCaptureSyslog = async (udid: string) => {
    setLoadingLog(true);
    try {
      const lines = await api.readDeviceSyslog(udid, 120);
      setSyslog(lines);
      onNotify(`Syslog: ${lines.length}`, "success");
    } catch (e: unknown) {
      onNotify(String(e), "error");
    } finally {
      setLoadingLog(false);
    }
  };

  const handleCopyUdid = async (udid: string) => {
    await navigator.clipboard.writeText(udid);
    setCopiedUdid(udid);
    setTimeout(() => setCopiedUdid(null), 1500);
  };

  const filteredApps = apps.filter(
    (a) =>
      a.name.toLowerCase().includes(appQuery.toLowerCase()) ||
      a.bundleId.toLowerCase().includes(appQuery.toLowerCase())
  );

  return (
    <div className="h-full overflow-y-auto px-3.5 pb-3">
      <div className="rounded-[18px] bg-[#11141c] p-3.5 min-h-full">
        <div className="stagger max-w-6xl mx-auto space-y-2.5">
          {/* Header */}
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <h1 className="text-sm font-bold text-white flex items-center gap-2" title={t("dev_desc")}>
              <Smartphone className="w-4 h-4 text-sky-400" />
              {t("dev_title")} ({devices.length})
            </h1>
            <button
              onClick={onRefreshDevices}
              className="px-3 py-1.5 rounded-lg bg-[#181c27] hover:bg-[#272d40] text-xs font-semibold text-slate-200 flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              {t("dev_refresh")}
            </button>
          </div>


          {pendingDevices.length > 0 && <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-2">
            <PendingDevices devices={pendingDevices} />
          </div>}

          {/* BORDERLESS DEVICES TABLE */}
          {devices.length === 0 ? pendingDevices.length > 0 ? null : (
            <div className="p-5 rounded-xl bg-[#181c27] text-center text-xs text-slate-400">
              {t("dev_empty")}
            </div>
          ) : (
            <div className="rounded-xl bg-[#181c27] overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="text-[10.5px] font-bold uppercase tracking-wider text-slate-400 bg-white/[0.025]">
                      <th className="py-1.5 pl-4 pr-2 w-10"></th>
                      <th className="py-1.5 px-3">{t("col_device")}</th>
                      <th className="py-1.5 px-3">{t("col_ios")}</th>
                      <th className="py-1.5 px-3">{t("col_conn")}</th>
                      <th className="py-1.5 px-3">{t("col_udid")}</th>
                      {activeProfile && <th className="py-1.5 px-3">{t("col_profile_status")}</th>}
                      <th className="py-1.5 pl-3 pr-4 text-right">{t("actions")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {devices.map((dev) => {
                      const active = selectedDevice?.udid === dev.udid;
                      const targeted = selectedDeviceUdids.includes(dev.udid);
                      const inProfile =
                        !activeProfile ||
                        activeProfile.provisionedDevices.length === 0 ||
                        activeProfile.provisionedDevices.some(
                          (u) => u.toLowerCase() === dev.udid.toLowerCase()
                        );

                      return (
                        <tr
                          key={dev.udid}
                          title={dev.paired ? undefined : t("device_wait_trust")}
                          onClick={() => handleLoadApps(dev.udid)}
                          className={`anim-rise cursor-pointer transition-colors ${
                            active
                              ? "bg-sky-500/[0.11]"
                              : "odd:bg-white/[0.015] hover:bg-white/[0.045]"
                          }`}
                        >
                          <td
                            className="py-1.5 pl-4 pr-2"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <TonalCheckbox
                              checked={targeted}
                              onChange={() => onToggleDevice(dev.udid)}
                              tone="sky"
                            />
                          </td>
                          <td className="py-1.5 px-3">
                            <span className="text-xs font-bold text-white">{dev.name}</span>{" "}
                            <span className="text-[10.5px] text-slate-400">{dev.model || "Apple Device"}</span>
                          </td>
                          <td className="py-1.5 px-3">
                            <span className="px-2 py-0.5 rounded-full bg-white/[0.07] text-[11px] font-medium text-slate-200">
                              iOS {dev.iosVersion || "?"}
                            </span>
                          </td>
                          <td className="py-1.5 px-3">
                            <span
                              className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${
                                dev.connection.includes("USB")
                                  ? "bg-emerald-500/15 text-emerald-300"
                                  : "bg-sky-500/15 text-sky-300"
                              }`}
                            >
                              {dev.connection.includes("USB") ? (
                                <Usb className="w-3 h-3" />
                              ) : (
                                <Wifi className="w-3 h-3" />
                              )}
                              {dev.connection}
                            </span>
                          </td>
                          <td className="py-1.5 px-3">
                            <span className="text-[11px] font-mono text-slate-300">{dev.udid}</span>
                          </td>
                          {activeProfile && <td className="py-1.5 px-3">
                            {inProfile ? (
                              <span className="px-2.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 text-[10.5px] font-semibold">
                                {t("in_profile_ok")} ✓
                              </span>
                            ) : (
                              <span className="px-2.5 py-0.5 rounded-full bg-amber-500/15 text-amber-300 text-[10.5px] font-semibold">
                                {t("not_in_profile")}
                              </span>
                            )}
                          </td>}
                          <td className="py-1.5 pl-3 pr-4 text-right">
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                handleCopyUdid(dev.udid);
                              }}
                              className="px-2.5 py-1 rounded-lg bg-[#202534] hover:bg-[#272d40] text-[11px] font-medium text-slate-200 inline-flex items-center gap-1 cursor-pointer"
                            >
                              {copiedUdid === dev.udid ? (
                                <>
                                  <Check className="w-3 h-3 text-emerald-400" /> {t("copied")}
                                </>
                              ) : (
                                <>
                                  <Copy className="w-3 h-3" /> UDID
                                </>
                              )}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <InstallHistory onRestore={onRestore} devices={devices} appleId={appleId} claim={claim}
            reconnect={reconnect} busy={busy} notify={onNotify} />

          {/* Selected Device Details: Installed Apps Table + Syslog */}
          {selectedDevice && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {/* Installed Apps Borderless Table */}
              <div className="p-3 rounded-xl bg-[#181c27] flex flex-col h-[340px]">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300 truncate">
                    {t("installed_apps_title")} — {selectedDevice.name}
                  </h2>
                  <button
                    onClick={() => handleLoadApps(selectedDevice.udid)}
                    className="px-2.5 py-1 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 text-sky-300 text-xs font-semibold flex items-center gap-1.5 cursor-pointer shrink-0"
                  >
                    {loadingApps ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="w-3.5 h-3.5" />
                    )}
                    {t("load")}
                  </button>
                </div>

                <div className="relative mb-3">
                  <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={appQuery}
                    onChange={(e) => setAppQuery(e.target.value)}
                    placeholder={t("search_apps_ph")}
                    className="w-full pl-9 pr-3 py-1.5 rounded-lg bg-[#202534] text-xs text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
                  />
                </div>

                <div className="flex-1 overflow-y-auto rounded-xl bg-[#11141c]">
                  {filteredApps.length === 0 ? (
                    <div className="h-full flex items-center justify-center text-xs text-slate-500 px-4 text-center">
                      {t("click_load_apps")}
                    </div>
                  ) : (
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="text-[10px] uppercase tracking-wider text-slate-400 bg-white/[0.02] sticky top-0 backdrop-blur-sm">
                          <th className="py-2 px-3">{t("col_app")}</th>
                          <th className="py-2 px-3">{t("col_bundle_id")}</th>
                          <th className="py-2 px-3 text-right w-14"></th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredApps.map((app) => (
                          <tr
                            key={app.bundleId}
                            className="odd:bg-white/[0.015] hover:bg-white/[0.045] transition-colors"
                          >
                            <td className="py-2 px-3 text-xs font-medium text-white max-w-[150px] truncate">
                              {app.name}{" "}
                              {app.version && (
                                <span className="text-[10px] text-slate-500">v{app.version}</span>
                              )}
                            </td>
                            <td className="py-2 px-3 text-[10.5px] font-mono text-slate-400 max-w-[170px] truncate">
                              {app.bundleId}
                            </td>
                            <td className="py-2 px-3 text-right">
                              {confirmUninstallBid === app.bundleId ? (
                                <button
                                  onClick={() => {
                                    setConfirmUninstallBid(null);
                                    handleUninstall(selectedDevice.udid, app.bundleId);
                                  }}
                                  className="px-2 py-1 rounded-lg bg-rose-500/25 hover:bg-rose-500/35 text-rose-200 text-[10.5px] font-bold cursor-pointer whitespace-nowrap"
                                >
                                  {t("uninstall")}?
                                </button>
                              ) : (
                                <button
                                  onClick={() => {
                                    setConfirmUninstallBid(app.bundleId);
                                    setTimeout(() => {
                                      setConfirmUninstallBid((cur) =>
                                        cur === app.bundleId ? null : cur
                                      );
                                    }, 3000);
                                  }}
                                  className="p-1.5 rounded-lg hover:bg-rose-500/20 text-slate-400 hover:text-rose-300 cursor-pointer"
                                  title={t("uninstall")}
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>

              {/* Live Syslog Capture */}
              <div className="p-3 rounded-xl bg-[#181c27] flex flex-col h-[340px]">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                    <Terminal className="w-3.5 h-3.5 text-indigo-400" />
                    {t("syslog_title")}
                  </h2>
                  <button
                    onClick={() => handleCaptureSyslog(selectedDevice.udid)}
                    disabled={loadingLog}
                    className="px-2.5 py-1 rounded-lg bg-indigo-500/20 hover:bg-indigo-500/30 text-indigo-300 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                  >
                    {loadingLog && <Loader2 className="w-3 h-3 animate-spin" />}
                    {t("capture_syslog")}
                  </button>
                </div>
                <div className="flex-1 overflow-y-auto p-3.5 rounded-xl bg-[#0b0d12] font-mono text-[10.5px] text-slate-300 space-y-1">
                  {syslog.length === 0 ? (
                    <div className="h-full flex items-center justify-center text-slate-500 font-sans text-xs text-center px-6">
                      {t("syslog_empty")}
                    </div>
                  ) : (
                    syslog.map((line, i) => (
                      <div key={i} className="break-all leading-relaxed">
                        {line}
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
