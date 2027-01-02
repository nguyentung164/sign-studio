import type { InstallRecord } from "./renewals";
import type {
  AppDatabase, BatchJobResult, DeviceInfo, DeviceInstallResult, InstalledAppInfo, IpaInfo, PreflightIssue,
  PrepareAppleSigningRequest, QueueItem, SigningOptions,
} from "../types";

export function accountKey(db: AppDatabase) {
  if (db.appleId) return `apple:${db.appleId.email.toLowerCase()}:${db.appleId.teamId}`;
  if (db.ascConfig) return `asc:${db.ascConfig.issuerId}:${db.ascConfig.keyId}:${db.ascConfig.teamId ?? ""}`;
  return null;
}

export function compareVersions(left: string, right: string): number | undefined {
  if (![left, right].every((v) => /^\d+(?:\.\d+)*$/.test(v.trim()))) return;
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

export function deviceIssues(ipa: IpaInfo, options: SigningOptions, device: DeviceInfo): PreflightIssue[] {
  if (options.signingMode === "export_ipa") return [];
  if (!device.paired) return [{ code: "target_unpaired", detail: device.name }];
  const issues: PreflightIssue[] = [];
  const direct = options.signingMode === "normal_install";
  const minimum = !direct && options.customMinIos && compareVersions(options.customMinIos, ipa.minIosVersion) === 1
    ? options.customMinIos : ipa.minIosVersion;
  if (compareVersions(minimum, device.iosVersion) === 1) {
    issues.push({ code: "target_os", detail: `${device.name} · iOS ${device.iosVersion} → ${minimum}+` });
  }
  const incompatibleFamily = ipa.deviceFamilies?.length && !ipa.deviceFamilies.includes(1)
    && /^(iPhone|iPod)/.test(device.model);
  if (incompatibleFamily || ((direct || !options.removeSupportedDevices) && ipa.supportedDevices.length > 0
    && /^(iPhone|iPad|iPod)\d+,\d+$/.test(device.model) && !ipa.supportedDevices.includes(device.model))) {
    issues.push({ code: "target_model", detail: `${device.name} · ${device.model}` });
  }
  const droppingParts = !direct && ((ipa.hasWatchApp && options.removeWatchApp) ||
    (!options.keepAllPlugins && ipa.plugins.some((p) => !options.keepPlugins.includes(p.name))));
  const requiredBytes = droppingParts ? ipa.fileSize : Math.max(ipa.fileSize, ipa.expandedSize || 0);
  if (device.freeBytes != null && device.freeBytes < requiredBytes) {
    issues.push({ code: "target_space", detail: device.name });
  }
  return issues;
}

/** The usual ID for a team that does not own the original, for example com.example.app.TEAM123456. */
export function usesTeamId({ ipa, options }: Pick<QueueItem, "ipa" | "options">) {
  const id = options.bundleIdMode === "custom" ? options.customBundleId ?? "" : "";
  return id.startsWith(ipa.bundleId) && /^\.[A-Z0-9]{10}$/.test(id.slice(ipa.bundleId.length));
}

/** Options that turn notification support on or off. Signing files of one mode do not fit the other. */
export function notificationOptions({ ipa, options, manualSigning }: QueueItem, enabled: boolean): Partial<SigningOptions> {
  const notifications = ipa.plugins.filter((p) => p.isNotification).map((p) => p.name);
  return {
    keepNotifications: enabled, bundleIdMode: "preserve_original",
    ...(!manualSigning && { certId: null, profileId: null, keychainIdentity: null }),
    ...(enabled && { signingMode: options.signingMode === "export_ipa" ? "export_ipa" : "certificate_sign",
      keepPlugins: [...new Set([...options.keepPlugins, ...notifications])] }),
  };
}

export function keptPlugins({ ipa, options }: QueueItem) {
  return ipa.plugins.filter((p) => options.keepAllPlugins || options.keepPlugins.includes(p.name));
}

export function signingRequest(item: QueueItem, deviceUdids: string[]): PrepareAppleSigningRequest {
  const { ipa, options } = item;
  const custom = options.bundleIdMode === "custom";
  const plugins = keptPlugins(item);
  // Extensions share the App ID of the main app in this mode.
  if (options.keepNotifications) {
    return {
      appName: options.customDisplayName || ipa.displayName,
      bundleId: custom ? options.customBundleId?.trim() ?? "" : ipa.bundleId,
      deviceUdids, preferredCertId: options.certId, allowBundleChange: false, keepNotifications: true,
      richNotifications: true, extensionSuffixes: [],
    };
  }
  const extensionSuffixes = plugins.map((p) => {
    if (!p.bundleId.startsWith(ipa.bundleId + ".")) {
      throw new Error(`${p.name} · ${p.bundleId} → ${ipa.bundleId}.*`);
    }
    return p.bundleId.slice(ipa.bundleId.length);
  });
  return {
    appName: options.customDisplayName || ipa.displayName,
    bundleId: custom ? options.customBundleId?.trim() ?? "" : ipa.bundleId,
    deviceUdids,
    preferredCertId: options.certId,
    allowBundleChange: !custom,
    richNotifications: plugins.some((p) => p.isNotification),
    extensionSuffixes,
  };
}

/** A fresh execution invalidates the previous lease, even when some targets were skipped. */
export function combineResults(current: BatchJobResult, retained: DeviceInstallResult[]): BatchJobResult {
  const replaced = new Set(current.devices.map((d) => d.udid));
  return { ...current, devices: [...retained.filter((d) => !replaced.has(d.udid)), ...current.devices] };
}

export function localFailure(udid: string, error: string): DeviceInstallResult {
  return { udid, error, conflict: false, verifyFirst: false, preflight: true };
}

/** Free teams can keep this many apps on one device. */
export const FREE_APP_LIMIT = 3;

/** Apps signed by the connected team under an ID derived from the original, such as one made by Sideloadly. */
export function ownCopies(apps: InstalledAppInfo[] | undefined, source: string, teamId: string | undefined) {
  return (apps ?? []).filter((app) => !!teamId && app.teamId === teamId && !/\.copy\d+(\.|$)/.test(app.bundleId)
    && (app.bundleId === source || app.bundleId.startsWith(source + "."))).map((app) => app.bundleId);
}

/** True when this app was already installed with the same extensions, so the same notice is not repeated. */
export function choicesAccepted(history: InstallRecord[], item: QueueItem) {
  const choice = (options: SigningOptions) => JSON.stringify(
    [options.keepAllPlugins || [...options.keepPlugins].sort(), options.removeWatchApp]);
  return history.some((row) => row.status === "installed" && row.sourceBundleId === item.ipa.bundleId
    && !!row.job && choice(row.job.options) === choice(item.options));
}

export function pendingTargets(result: BatchJobResult | undefined, udids: string[], explicit: boolean) {
  if (explicit) return udids;
  const completed = new Set(result?.devices.filter((d) => !d.error).map((d) => d.udid));
  return udids.filter((id) => !completed.has(id));
}

export function wantsProfile(options: SigningOptions) {
  return options.signingMode === "certificate_sign" || options.signingMode === "export_ipa";
}

export function alternateId(source: string, teamId: string | undefined, used: Set<string>) {
  const suffix = teamId ? "." + teamId : "";
  for (let copy = 1; copy <= 100; copy++) {
    const id = `${source}.copy${copy}${suffix}`;
    if (!used.has(id.toLowerCase())) return { id, number: copy + 1 };
  }
  return null;
}
