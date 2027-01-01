import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, ChevronDown, LoaderCircle, RefreshCw, Smartphone } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { formatBytes } from "../lib/api";
import { useI18n } from "../lib/i18n";
import type { BatchJobResult, DeviceInfo, DeviceProgress, InstallGuidance, PreflightIssue, PrepareAppleSigningRequest, QueueItem, SigningOptions } from "../types";
import { TonalCheckbox } from "./FormControls";
import { GuidedSigningSetup } from "./GuidedSigningSetup";

const action = "rounded-lg bg-[#282e40] px-3 py-1.5 text-xs font-semibold text-slate-100 hover:bg-[#333c55] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer";
const primary = "rounded-xl bg-indigo-500 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-400 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer";
const card = "rounded-[14px] bg-[#181c27] p-3.5 text-xs space-y-2.5";

export interface SigningReadinessProps {
  issues: PreflightIssue[] | null;
  error: string | null;
  guidance: InstallGuidance | null;
  devices: DeviceInfo[];
  selectedDevices: DeviceInfo[];
  scanning: boolean;
  deviceService: boolean | null;
  os: string | undefined;
  hasAppleConfig: boolean;
  result: BatchJobResult | undefined;
  progress: Record<string, DeviceProgress> | undefined;
  busy: boolean;
  canRun: boolean;
  onToggleDevice: (udid: string) => void;
  onScan: () => Promise<void>;
  onRefreshVault: () => Promise<void>;
  onPatchOptions: (patch: Partial<SigningOptions>) => void;
  onRun: () => Promise<void>;
  onRetry: (udids: string[], replace: boolean, verifyFirst: boolean) => Promise<void>;
  onPrepare: (request: PrepareAppleSigningRequest) => Promise<void>;
  onError: (error: string) => void;
}

export function SigningReadiness({ item, ...props }: SigningReadinessProps & { item: QueueItem }) {
  const { t, lang } = useI18n();
  const [setup, setSetup] = useState<"existing" | "apple" | "prepare" | null>(null);
  const [registerMissing, setRegisterMissing] = useState(false);
  const [createCertificate, setCreateCertificate] = useState(false);
  const [enablePush, setEnablePush] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [setupError, setSetupError] = useState<string | null>(null);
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
  const bundleId = item.options.bundleIdMode === "custom" ? item.options.customBundleId?.trim() ?? "" : item.ipa.bundleId;
  const targetsReady = selectedDevices.length > 0 && selectedDevices.every((device) => device.paired);
  const canPrepare = targetsReady && !issues?.some(({ code }) =>
    code === "bundle_invalid" || code === "ipa_encrypted" || code === "target_os");
  const hasChanges = item.options.bundleIdMode === "custom" || item.options.tweaks.length > 0 || item.options.sideloadSpoofer
    || item.options.customDisplayName || item.options.customVersion || item.options.customMinIos
    || item.options.customIconPath || item.options.outputDir || item.options.enableFileSharing;
  const showDirect = guidance?.directInstall && mode === "certificate_sign" && !hasChanges && targetsReady
    && !issues?.some(({ code }) => code === "target_os");
  const visibleIssues = issues?.filter(({ code }) => {
    if (code === "target_missing" || code === "target_unpaired") return false;
    const signingIssue = code.startsWith("cert_") || code.startsWith("profile_");
    return !signingIssue || ((!showDirect && targetsReady) || exportOnly);
  });
  const deviceName = (udid: string) => props.devices.find((device) => device.udid === udid)?.name ?? udid;
  const retryable = result?.devices.filter((device) => device.error && !device.conflict) ?? [];
  const busy = props.busy || preparing;
  const targetNames = selectedDevices.map((device) => device.name);
  const taskName = targetNames.length === 1 ? targetNames[0] : `${targetNames.length} ${t("btn_devices_unit")}`;

  const prepare = async () => {
    setPreparing(true);
    setSetupError(null);
    try {
      await props.onPrepare({
        appName: item.ipa.displayName,
        bundleId,
        deviceUdids: selectedDevices.map((device) => device.udid),
        preferredCertId: item.options.certId,
        registerMissing,
        createCertificate,
        enablePush,
      });
      setSetup(null);
    } catch (error) {
      setSetupError(String(error));
    } finally {
      setPreparing(false);
    }
  };

  const setupLink = (next: typeof setup) => {
    setSetupError(null);
    setSetup((current) => current === next ? null : next);
  };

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
        {props.devices.length === 0 && !exportOnly && (
          <div className="space-y-2">
            <p className="text-slate-300">{t(props.scanning ? "guide_scanning" : props.os === "windows" && props.deviceService === false ? "guide_windows_service" : "guide_connect_usb")}</p>
            {!props.scanning && props.os === "windows" && <button type="button" className={action}
              onClick={() => void openUrl("https://support.apple.com/108643").catch((error: unknown) => props.onError(String(error)))}>{t("readiness_windows_help")}</button>}
          </div>
        )}
        {props.devices.length > 0 && (
          <div className="grid max-h-48 grid-cols-[repeat(auto-fill,minmax(170px,1fr))] gap-2 overflow-y-auto">
            {props.devices.map((device) => {
              const selected = selectedDevices.some((record) => record.udid === device.udid);
              return <button type="button" key={device.udid} disabled={busy} aria-pressed={selected}
                onClick={() => props.onToggleDevice(device.udid)}
                className={`flex items-start gap-2 rounded-lg px-2.5 py-2 text-left cursor-pointer disabled:cursor-not-allowed ${selected ? "bg-indigo-500/25 text-white" : "bg-[#11141c] text-slate-200 hover:bg-[#222737]"}`}>
                {selected ? <CheckCircle2 aria-hidden className="size-4 shrink-0 text-indigo-300" /> : <Smartphone aria-hidden className="size-4 shrink-0 text-slate-400" />}
                <span className="min-w-0"><span className="block truncate font-semibold">{device.name}</span>
                  <span className={`block text-[11px] ${device.paired ? "text-slate-400" : "text-amber-200"}`}>{device.paired ? `${t("ready")} · ${device.connection}` : t("guide_trust")}</span>
                </span>
              </button>;
            })}
          </div>
        )}
      </section>

      <section className={card} aria-labelledby="guide-install-heading">
        <h3 id="guide-install-heading" className="flex items-center gap-2 font-semibold text-slate-100">
          <span className="text-indigo-300">3.</span>{t("guide_install")}
          {!issues && !error && <LoaderCircle aria-label={t("readiness_title")} className="size-3.5 animate-spin text-indigo-300" />}
        </h3>
        {error && <p role="alert" className="text-rose-300">{t("readiness_failed")} {error}</p>}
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
            <button className={action} type="button" disabled={busy} onClick={() => { props.onPatchOptions({ signingMode: "normal_install" }); setSetup(null); }}>{t("guide_use_signed")}</button>
          </div>
        )}
        {mode === "normal_install" && (
          <div className="flex flex-wrap items-center gap-2">
            <p className="flex-1 text-slate-300">{t("guide_using_signed")}</p>
            <button type="button" className={action} disabled={busy}
              onClick={() => props.onPatchOptions({ signingMode: "certificate_sign" })}>{t("guide_sign_instead")}</button>
          </div>
        )}

        {credentialsHelp && (
          <div className="flex flex-wrap gap-2">
            {guidance?.signingPair && <button type="button" className={action} disabled={busy} onClick={() => {
              const { certId, profileId } = guidance.signingPair!;
              props.onPatchOptions({ certId, profileId, keychainIdentity: null });
              setSetup(null);
            }}>{t("guide_use_matching")} · {guidance.signingPair.profile}</button>}
            <button type="button" className={action} disabled={busy} aria-expanded={setup === "existing"} onClick={() => setupLink("existing")}>{t("guide_use_existing")}</button>
            {canPrepare && <button type="button" className={action} disabled={busy} aria-expanded={setup === "apple" || setup === "prepare"}
              onClick={() => setupLink(props.hasAppleConfig ? "prepare" : "apple")}>{t(props.hasAppleConfig ? "readiness_create_profile" : "guide_setup_first")}</button>}
          </div>
        )}

        {requiresSigning && (setup === "existing" || setup === "apple") && (
          <GuidedSigningSetup key={setup} mode={setup} disabled={busy} onRefresh={props.onRefreshVault}
            onCancel={() => setSetup(null)} onConnected={() => setSetup("prepare")}
            onImported={(certId, profileId, finished) => {
              const patch: Partial<SigningOptions> = {};
              if (certId) { patch.certId = certId; patch.keychainIdentity = null; }
              if (profileId) patch.profileId = profileId;
              props.onPatchOptions(patch);
              if (finished) setSetup(null);
            }} />
        )}

        {setup === "prepare" && credentialsHelp && canPrepare && props.hasAppleConfig && (
          <div className="space-y-2 rounded-xl bg-[#11141c] p-3">
            <p className="break-words font-semibold text-slate-200">{bundleId} <span className="font-normal text-slate-400">· {targetNames.join(", ")}</span></p>
            <div className="grid gap-2">
              <TonalCheckbox checked={registerMissing} disabled={busy} onChange={setRegisterMissing} label={t("readiness_register_missing")} />
              <TonalCheckbox checked={createCertificate} disabled={busy} onChange={setCreateCertificate} label={t("readiness_allow_certificate")} />
              <TonalCheckbox checked={enablePush} disabled={busy} onChange={setEnablePush} label={t("readiness_enable_push")} />
            </div>
            {setupError && <p className="break-words text-rose-300" role="alert">{setupError}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" className={action} disabled={busy} onClick={() => setSetup(null)}>{t("cancel")}</button>
              <button type="button" className={primary} disabled={busy} onClick={() => void prepare()}>{t(preparing ? "readiness_creating" : "readiness_create_profile")}</button>
            </div>
          </div>
        )}

        {props.canRun && !issues?.length && issues && !error && (
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={primary} disabled={busy} onClick={() => void props.onRun()}>
              {exportOnly ? t("guide_export") : `${t("guide_install_on")} ${taskName}`}
            </button>
          </div>
        )}

        {(item.status === "running" || (props.busy && result && Object.values(progress ?? {}).some((stage) => !["waiting", "done", "failed"].includes(stage.stage)))) && (
          <div className="space-y-2 rounded-xl bg-[#11141c] p-3" aria-live="polite">
            <p className="flex items-center gap-2 font-semibold text-slate-100"><LoaderCircle className="size-3.5 animate-spin text-indigo-300" />
              {t(item.stage === "sign" ? "guide_signing" : "guide_working")}
            </p>
            {Object.entries(progress ?? {}).map(([udid, update]) => (
              <div key={udid} className="space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-1 text-slate-300">
                  <span className="font-medium text-slate-200">{deviceName(udid)}</span>
                  <span>{t(`guide_stage_${update.stage}`)}{update.stage === "uploading" ? ` ${formatBytes(update.sentBytes)} / ${formatBytes(update.totalBytes)}`
                    : update.stage === "installing" && update.percent !== null ? ` · ${update.percent}%` : ""}</span>
                </div>
                {update.stage === "uploading" && <progress className="block h-1.5 w-full accent-indigo-400" aria-label={deviceName(udid)} value={update.sentBytes} max={Math.max(1, update.totalBytes)} />}
              </div>
            ))}
          </div>
        )}

        {item.status !== "running" && result && (result.error || result.devices.length > 0) && (
          <div className="space-y-2 rounded-xl bg-[#11141c] p-3" aria-live="polite">
            <p className="font-semibold">{t("install_results")}</p>
            {result.error && <p className="break-words text-rose-300">{result.error}</p>}
            {result.devices.map((device) => {
              const expanded = expandedConflicts.includes(device.udid);
              return (
                <div key={device.udid} className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className={device.error ? "text-amber-200" : "text-emerald-300"}>{deviceName(device.udid)} · {t(device.error ? "install_failed" : "install_succeeded")}</p>
                    {device.error && device.conflict && <p className="text-slate-300">{t("guide_conflict")}</p>}
                    {device.error && device.stoppedAt?.stage === "uploading" && <p className="text-slate-300">{t("guide_upload_stopped")} {formatBytes(device.stoppedAt.sentBytes)} / {formatBytes(device.stoppedAt.totalBytes)}</p>}
                    {device.error && (device.stoppedAt?.stage === "uploading" || device.stoppedAt?.stage === "connecting") && (
                      <p className="text-slate-300">{t("guide_check_connection")}</p>
                    )}
                    {device.error && <details className="break-words text-slate-400"><summary className="cursor-pointer">{t("install_details")}</summary><p className="whitespace-pre-wrap">{device.error}</p></details>}
                    {device.error && device.conflict && expanded && <p className="mt-1 text-amber-200">{t("install_replace_confirm")}</p>}
                  </div>
                  {device.error && canRetry && (
                    <button type="button" className={action} disabled={busy} onClick={() => {
                      if (device.conflict && !expanded) setExpandedConflicts((previous) => [...previous, device.udid]);
                      else void props.onRetry([device.udid], device.conflict, device.verifyFirst);
                    }}>{t(device.conflict ? expanded ? "install_replace" : "guide_replace_options" : "install_retry")}{device.conflict && !expanded && <ChevronDown className="ml-1 inline size-3" />}</button>
                  )}
                </div>
              );
            })}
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
