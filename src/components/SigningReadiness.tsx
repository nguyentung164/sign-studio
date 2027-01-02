import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, ChevronDown, LoaderCircle, RefreshCw, Smartphone } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { formatBytes } from "../lib/api";
import { explainError, knownError } from "../lib/explainError";
import { deviceIssues, keptPlugins } from "../lib/installPlan";
import { useI18n } from "../lib/i18n";
import { canSignAutomatically, type BatchJobResult, type DeviceInfo, type DeviceProgress, type InstallGuidance, type PreflightIssue, type QueueItem, type SigningOptions } from "../types";
import type { PendingDevice } from "../lib/deviceEvents";
import { GuidedSigningSetup } from "./GuidedSigningSetup";
import { PendingDevices } from "./PendingDevices";

const action = "rounded-lg bg-[#282e40] px-3 py-1.5 text-xs font-semibold text-slate-100 hover:bg-[#333c55] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-colors";
const primary = "cta-sheen rounded-lg bg-gradient-to-r from-[#7c6cff] via-[#5b7cfa] to-[#38bdf8] px-4 py-1.5 text-[13px] font-semibold text-white hover:brightness-110 shadow-md shadow-indigo-500/25 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-all";
const card = "rounded-[14px] bg-[#181c27] p-3 text-xs space-y-2";

export interface SigningReadinessProps {
  issues: PreflightIssue[] | null;
  error: string | null;
  guidance: InstallGuidance | null;
  devices: DeviceInfo[];
  pendingDevices: PendingDevice[];
  selectedDevices: DeviceInfo[];
  scanning: boolean;
  deviceService: boolean | null;
  os: string | undefined;
  hasAppleConfig: boolean;
  renewalDue: boolean;
  signsWithAppleId: boolean;
  /** A free Apple ID cannot receive push notifications. */
  freeTeam: boolean;
  onKeepNotifications: (enabled: boolean) => void;
  signingIdentity: string;
  onConnectApple: () => void;
  result: BatchJobResult | undefined;
  progress: Record<string, DeviceProgress> | undefined;
  busy: boolean;
  canRun: boolean;
  onToggleDevice: (udid: string) => void;
  onScan: () => Promise<unknown>;
  onRefreshVault: () => Promise<unknown>;
  onPatchOptions: (patch: Partial<SigningOptions>) => void;
  onRun: () => Promise<void>;
  onPrepareCopy: (udid: string) => Promise<void>;
  onRetry: (udids: string[], replace: boolean, verifyFirst: boolean) => Promise<void>;
  onError: (error: string) => void;
}

export function SigningReadiness({ item, ...props }: SigningReadinessProps & { item: QueueItem }) {
  const { t, lang } = useI18n();
  const [importing, setImporting] = useState(false);
  const [expandedConflicts, setExpandedConflicts] = useState<string[]>([]);
  const [expiredRetry, setExpiredRetry] = useState<string | null>(null);
  const { issues, error, result, selectedDevices, guidance, progress } = props;
  const retryUntil = result?.retryUntil ?? null;

  useEffect(() => {
    if (!retryUntil) return;
    const timer = window.setTimeout(() => setExpiredRetry(retryUntil), Math.max(0, Date.parse(retryUntil) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [retryUntil]);

  const canRetry = result?.canRetry && (retryUntil === null || retryUntil !== expiredRetry);
  const mode = item.options.signingMode;
  const exportOnly = mode === "export_ipa" || (mode === "ad_hoc_sign" && selectedDevices.length === 0);
  const requiresSigning = mode === "certificate_sign" || mode === "export_ipa";
  const credentialsHelp = requiresSigning && issues?.some((i) => i.code.startsWith("cert_") || i.code.startsWith("profile_"));
  const plugins = keptPlugins(item);
  const eligible = selectedDevices.filter((device) => !deviceIssues(item.ipa, item.options, device).length);
  const targetsReady = eligible.length > 0;
  const signingIssues = issues?.filter(({ code }) => !["target_unpaired", "target_os", "target_model", "target_space"].includes(code)) ?? null;
  const automatic = !item.manualSigning && targetsReady && canSignAutomatically(mode, signingIssues, props.hasAppleConfig, eligible.length, props.renewalDue || plugins.length > 0);
  // Once Apple is connected, installs sign themselves. Exporting without a device still needs files.
  const manualSigning = credentialsHelp && !automatic && (!props.hasAppleConfig || exportOnly || item.manualSigning);
  const hasChanges = item.options.bundleIdMode === "custom" || item.options.tweaks.length > 0 || item.options.sideloadSpoofer
    || item.options.customDisplayName || item.options.customVersion || item.options.customMinIos
    || item.options.customIconPath || item.options.outputDir || item.options.enableFileSharing;
  const showDirect = guidance?.directInstall && mode === "certificate_sign" && !hasChanges && targetsReady
    && !issues?.some(({ code }) => code === "target_os");
  const visibleIssues = issues?.filter(({ code }) => {
    if (code === "target_missing" || code === "target_unpaired") return false;
    const signingIssue = code.startsWith("cert_") || code.startsWith("profile_");
    return !signingIssue || (manualSigning && ((!showDirect && targetsReady) || exportOnly));
  });
  const deviceName = (udid: string) => {
    const name = props.devices.find((device) => device.udid === udid)?.name;
    if (!name) return "…" + udid.slice(-6);
    return props.devices.filter((d) => d.name === name).length > 1 ? name + " · " + udid.slice(-6) : name;
  };
  const hasTweaks = item.options.tweaks.length > 0 || item.options.sideloadSpoofer;
  const push = !!item.options.keepNotifications;
  const notificationParts = item.ipa.plugins.filter((plugin) => plugin.isNotification);
  const canClone = !push && mode === "certificate_sign" && eligible.length === 1 && !item.manualSigning && props.hasAppleConfig
    && !/\.copy\d+(\.|$)/.test(item.options.customBundleId ?? "") && item.status !== "running"
    && !result?.devices.some((device) => device.conflict);
  const retryable = result?.devices.filter((device) => device.error && !device.preflight && !device.conflict) ?? [];
  const busy = props.busy;
  const targetNames = eligible.map((device) => deviceName(device.udid));
  const taskName = targetNames.length === 1 ? targetNames[0] : `${targetNames.length} ${t("btn_devices_unit")}`;

  return (
    <>
      <section className={card} aria-labelledby="guide-devices-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id="guide-devices-heading" className="font-semibold text-slate-100"><span className="mr-2 text-indigo-300">2.</span>{" "}{t("guide_devices")}</h3>
          <button type="button" className={`${action} inline-flex items-center gap-1.5`} disabled={busy || props.scanning} onClick={() => void props.onScan()}>
            <RefreshCw aria-hidden className={`size-3.5 ${props.scanning ? "animate-spin" : ""}`} />{t("guide_scan")}
          </button>
        </div>
        {exportOnly && <p className="text-slate-400">{t("guide_export_no_device")}</p>}
        {props.devices.length === 0 && props.pendingDevices.length === 0 && !exportOnly && (
          <div className="space-y-2">
            <p className="text-slate-300">{t(props.scanning ? "guide_scanning" : props.os === "windows" && props.deviceService === false ? "guide_windows_service" : "guide_connect_usb")}</p>
            {!props.scanning && props.os === "windows" && <button type="button" className={action}
              onClick={() => void openUrl("https://support.apple.com/108643").catch((error: unknown) => props.onError(String(error)))}>{t("readiness_windows_help")}</button>}
          </div>
        )}
        {props.devices.length + props.pendingDevices.length > 0 && (
          <div className="grid max-h-48 grid-cols-[repeat(auto-fill,minmax(195px,1fr))] gap-2 overflow-y-auto">
            {props.devices.map((device) => {
              const selected = selectedDevices.some((record) => record.udid === device.udid);
              const metaParts = [
                device.connection,
                device.batteryLevel != null && device.batteryLevel >= 0 ? `${device.batteryLevel}%` : null,
                device.freeBytes != null && device.freeBytes > 0 ? `${t("device_free")} ${formatBytes(device.freeBytes)}` : null,
              ].filter(Boolean);
              return <button type="button" key={device.udid} disabled={busy} aria-pressed={selected}
                onClick={() => props.onToggleDevice(device.udid)}
                className={`anim-pop flex items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-all cursor-pointer disabled:cursor-not-allowed ${selected ? "bg-indigo-500/24 ring-1 ring-inset ring-indigo-400/40 text-white shadow-sm shadow-indigo-500/15" : "bg-[#11141c] text-slate-200 hover:bg-[#222737]"}`}>
                {selected ? <CheckCircle2 aria-hidden className="check-pop size-4 shrink-0 text-indigo-300 mt-0.5" /> : <Smartphone aria-hidden className="size-4 shrink-0 text-slate-400 mt-0.5" />}
                <span className="min-w-0 flex-1"><span className="block truncate font-semibold">{deviceName(device.udid)}</span>
                  <span className={`block truncate text-[11px] ${device.paired ? "text-slate-400" : "text-amber-200"}`}>{device.paired ? metaParts.join(" · ") : t("device_wait_trust")}</span>
                </span>
              </button>;
            })}
            <PendingDevices devices={props.pendingDevices} />
          </div>
        )}
      </section>

      <section className={card} aria-labelledby="guide-install-heading">
        <h3 id="guide-install-heading" className="flex items-center gap-2 font-semibold text-slate-100">
          <span className="text-indigo-300">3.</span>{t("guide_install")}
          {!issues && !error && <LoaderCircle aria-label={t("readiness_title")} className="size-3.5 animate-spin text-indigo-300" />}
        </h3>
        {error && <p role="alert" className="text-rose-300">{t("readiness_failed")} {explainError(error, lang)}</p>}
        {!targetsReady && !exportOnly && <p className="text-slate-300">{t("guide_choose_device")}</p>}

        {visibleIssues && visibleIssues.length > 0 && (
          <ul className="space-y-1 break-words text-amber-200">
            {visibleIssues.map(({ code, detail }) => (
              <li key={`${code}-${detail ?? ""}`}>{t(`check_${code}`)} {detail && <span className="text-slate-300">{code === "profile_device" ? deviceName(detail) : detail}</span>}</li>
            ))}
          </ul>
        )}

        {showDirect && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg bg-emerald-500/10 p-2.5">
            <p className="min-w-48 flex-1 text-emerald-200">{t("guide_direct_hint")}</p>
            <button className={action} type="button" disabled={busy} onClick={() => { props.onPatchOptions({ signingMode: "normal_install" }); setImporting(false); }}>{t("guide_use_signed")}</button>
          </div>
        )}
        {mode === "normal_install" && (
          <div className="flex flex-wrap items-center gap-2">
            <p className="flex-1 text-slate-300">{t("guide_using_signed")}</p>
            <button type="button" className={action} disabled={busy}
              onClick={() => props.onPatchOptions({ signingMode: "certificate_sign" })}>{t("guide_sign_instead")}</button>
          </div>
        )}

        {requiresSigning && (props.hasAppleConfig || item.options.profileId) && (
          <p className="break-all text-slate-300">
            {props.signingIdentity} · {item.options.bundleIdMode === "custom" ? item.options.customBundleId : item.ipa.bundleId}
            {props.hasAppleConfig && item.manualSigning && <button type="button" className={action} disabled={busy}
              onClick={() => props.onPatchOptions({ certId: null, profileId: null, keychainIdentity: null })}>
              {lang === "vi" ? "Tự động với Apple" : "Use automatic Apple signing"}
            </button>}
          </p>
        )}
        {requiresSigning && (
          <div className={`rounded-lg px-2.5 py-2 ${push ? "bg-indigo-500/15" : "bg-[#11141c]"}`}>
            <label className={`flex items-start gap-2.5 ${props.freeTeam && !push ? "opacity-60" : "cursor-pointer"}`}>
              <input type="checkbox" className="mt-0.5 size-4 accent-indigo-500" checked={push} disabled={busy || (props.freeTeam && !push)}
                onChange={(event) => props.onKeepNotifications(event.currentTarget.checked)} />
              <span>
                <span className="block font-semibold text-slate-100">{t("push_title")}</span>
                <span className="block leading-relaxed text-slate-300">{t(props.freeTeam ? "push_needs_paid" : "push_desc")}</span>
              </span>
            </label>
            {push && notificationParts.length === 0 && <p className="mt-1.5 text-amber-200">{t("push_no_extension")}</p>}
            {push && notificationParts.some((part) => !plugins.includes(part)) && <p className="mt-1.5 text-amber-200">{t("push_extension_off")}</p>}
          </div>
        )}
        {requiresSigning && item.ipa.plugins.length > 0 && (
          <details className="rounded-lg bg-[#11141c] px-2.5 py-2 text-slate-300">
            <summary className="cursor-pointer font-medium">
              {t("install_accessories")} · {plugins.length}/{item.ipa.plugins.length} · {push ? "1" : `≤ ${1 + plugins.length}`} App ID
            </summary>
            {!push && <p className="mt-1.5 leading-relaxed text-amber-200">{t("install_extensions_hint")}</p>}
            <div className="mt-1.5 max-h-44 space-y-1 overflow-auto">
              {item.ipa.plugins.map((plugin) => (
                <label key={plugin.pathInApp} className="flex items-start gap-2 py-1">
                  <input type="checkbox" className="mt-0.5 accent-indigo-500" disabled={busy}
                    checked={plugins.includes(plugin)}
                    onChange={(event) => {
                      const names = plugins.filter((p) => p.name !== plugin.name).map((p) => p.name);
                      if (event.currentTarget.checked) names.push(plugin.name);
                      props.onPatchOptions({ keepAllPlugins: false, keepPlugins: names });
                    }} />
                  <span className="break-all">{plugin.name} · {plugin.extensionPoint || plugin.category}</span>
                </label>
              ))}
            </div>
          </details>
        )}

        {automatic && item.status !== "running" && (
          <p className="leading-relaxed text-slate-300">
            {guidance?.signingPair ? `${t("guide_auto_matching")} ${guidance.signingPair.profile}` : t(push ? "push_auto_hint" : "guide_auto_hint")}
            {!push && !guidance?.signingPair && item.options.bundleIdMode === "preserve_original" && ` ${t("guide_auto_bundle")}`}
          </p>
        )}

        {manualSigning && (
          <div className="flex flex-wrap gap-2">
            {guidance?.signingPair && <button type="button" className={action} disabled={busy} onClick={() => {
              const { certId, profileId } = guidance.signingPair!;
              props.onPatchOptions({ certId, profileId, keychainIdentity: null });
              setImporting(false);
            }}>{t("guide_use_matching")} · {guidance.signingPair.profile}</button>}
            {!props.hasAppleConfig && <button type="button" className={action} disabled={busy} aria-haspopup="dialog"
              onClick={props.onConnectApple}>{t("guide_setup_first")}</button>}
            <button type="button" className={action} disabled={busy} aria-expanded={importing} onClick={() => setImporting((open) => !open)}>{t("guide_use_existing")}</button>
          </div>
        )}

        {importing && manualSigning && (
          <GuidedSigningSetup disabled={busy} onRefresh={props.onRefreshVault}
            onCancel={() => setImporting(false)}
            onImported={(certId, profileId, finished) => {
              const patch: Partial<SigningOptions> = {};
              if (certId) { patch.certId = certId; patch.keychainIdentity = null; }
              if (profileId) patch.profileId = profileId;
              props.onPatchOptions(patch);
              if (finished) setImporting(false);
            }} />
        )}

        {props.canRun && issues && (automatic || (!signingIssues?.length && (exportOnly || targetsReady))
          || (targetsReady && eligible.some((d) => !issues.some((i) => i.code === "profile_device" && i.detail === d.udid))
            && signingIssues?.every((i) => i.code === "profile_device"))) && !error && (
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={primary} disabled={busy} onClick={() => void props.onRun()}>
              {exportOnly ? t("guide_export") : `${t("guide_install_on")} ${taskName}`}
            </button>
            {canClone && <button type="button" className={action} disabled={busy} title={t("install_clone_hint")}
              onClick={() => void props.onPrepareCopy(eligible[0].udid)}>{t("install_clone")}</button>}
          </div>
        )}

        {(item.status === "running" || (props.busy && result && Object.values(progress ?? {}).some((stage) => !["waiting", "done", "failed"].includes(stage.stage)))) && (
          <div className="anim-rise space-y-2 rounded-xl bg-[#11141c] p-3" aria-live="polite">
            <p className="flex items-center gap-2 font-semibold text-slate-100"><LoaderCircle className="size-3.5 animate-spin text-indigo-300" />
              {t(item.stage === "apple" ? "guide_apple" : item.stage === "sign" ? "guide_signing" : "guide_working")}
            </p>
            {Object.entries(progress ?? {}).map(([udid, update]) => (
              <div key={udid} className="space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-1 text-slate-300">
                  <span className="font-medium text-slate-200">{deviceName(udid)}</span>
                  <span>{t(`guide_stage_${update.stage}`)}{update.stage === "uploading" ? ` ${formatBytes(update.sentBytes)} / ${formatBytes(update.totalBytes)}`
                    : update.stage === "installing" && update.percent !== null ? ` · ${update.percent}%` : ""}</span>
                </div>
                {update.stage === "uploading" && <progress className="update-progress block h-1.5 w-full" aria-label={deviceName(udid)} value={update.sentBytes} max={Math.max(1, update.totalBytes)} />}
              </div>
            ))}
          </div>
        )}

        {item.status !== "running" && result && (result.error || result.devices.length > 0) && (
          <div className="anim-rise space-y-2 rounded-xl bg-[#11141c] p-3" aria-live="polite">
            <p className="font-semibold">{t("install_results")}</p>
            {result.error && <p className="break-words text-rose-300">{explainError(result.error, lang)}</p>}
            {result.error && knownError(result.error, lang) && <details className="break-words text-slate-400">
              <summary className="cursor-pointer">{t("install_details")}</summary><p className="whitespace-pre-wrap">{result.error}</p></details>}
            {result.devices.map((device) => {
              const expanded = expandedConflicts.includes(device.udid);
              return (
                <div key={device.udid} className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className={device.error ? "text-amber-200" : "text-emerald-300"}>{deviceName(device.udid)} · {t(device.verifyFirst ? "install_uncertain" : device.preflight ? "install_skipped" : device.error ? "install_failed" : "install_succeeded")}</p>
                    {device.error && device.conflict && <p className="text-slate-300">{t(push ? "push_conflict" : "guide_conflict")}</p>}
                    {device.error && device.stoppedAt?.stage === "uploading" && <p className="text-slate-300">{t("guide_upload_stopped")} {formatBytes(device.stoppedAt.sentBytes)} / {formatBytes(device.stoppedAt.totalBytes)}</p>}
                    {device.error && (device.stoppedAt?.stage === "uploading" || device.stoppedAt?.stage === "connecting") && (
                      <p className="text-slate-300">{t("guide_check_connection")}</p>
                    )}
                    {device.error && device.preflight && !result.error && <p className="break-words text-slate-300">{explainError(device.error, lang)}</p>}
                    {device.error && !device.preflight && !device.conflict && knownError(device.error, lang) &&
                      <p className="break-words text-slate-300">{knownError(device.error, lang)}</p>}
                    {device.error && !device.preflight && <details className="break-words text-slate-400"><summary className="cursor-pointer">{t("install_details")}</summary><p className="whitespace-pre-wrap">{device.error}</p></details>}
                    {device.error && device.conflict && expanded && <p className="mt-1 text-amber-200">{t("install_replace_confirm")}</p>}
                  </div>
                  {device.error && !push && (device.conflict || device.error === t("install_previous_team")) &&
                    <button type="button" className={primary} disabled={busy} onClick={() => void props.onPrepareCopy(device.udid)}>
                      {t("install_copy")}
                    </button>}
                  {device.error && !device.preflight && canRetry && (
                    <button type="button" className={action} disabled={busy} onClick={() => {
                      if (device.conflict && !expanded) setExpandedConflicts((previous) => [...previous, device.udid]);
                      else void props.onRetry([device.udid], device.conflict, device.verifyFirst);
                    }}>{t(device.conflict ? expanded ? "install_replace" : "guide_replace_options" : "install_retry")}{device.conflict && !expanded && <ChevronDown className="ml-1 inline size-3" />}</button>
                  )}
                </div>
              );
            })}
            {(push || props.signsWithAppleId) && requiresSigning && result.devices.some((device) => !device.error) && (
              <p className="leading-relaxed text-slate-300">{t(push ? "push_first_open" : "apple_id_first_open")}</p>
            )}
            {hasTweaks && (
              <div className="flex flex-wrap items-center gap-2 text-slate-300">
                <span className="min-w-48 flex-1">{t("install_tweak_hint")}</span>
                <button type="button" className={action} disabled={busy}
                  onClick={() => props.onPatchOptions({ tweaks: [], sideloadSpoofer: false })}>{t("install_without_tweaks")}</button>
              </div>
            )}
            {canRetry && <p className="text-slate-400">{t("install_reuse_hint")}</p>}
            {canRetry && retryable.length > 1 && (
              <button type="button" className={action} disabled={busy} onClick={() => void props.onRetry(retryable.map((device) => device.udid), false, retryable.some((device) => device.verifyFirst))}>{t("install_retry_failed")}</button>
            )}
          </div>
        )}

        {result?.outputIpa && !result.error && result.devices.length === 0 && item.status === "success" && (
          <p className="break-all text-emerald-300">{lang === "vi" ? "Đã xuất IPA" : "IPA exported"} · {result.outputIpa}</p>
        )}
      </section>
    </>
  );
}
