import { compareVersions, ownCopies } from "./installPlan.ts";
import type { InstalledAppInfo, IpaInfo, QueueItem } from "../types";

export const normalizeIpaPath = (path: string) => path.trim().toLowerCase();

export const isQueueItemEnabled = (item: Pick<QueueItem, "enabled">) => item.enabled !== false;

export function getEnabledQueueItems(queue: QueueItem[]): QueueItem[] {
  return queue.filter(isQueueItemEnabled);
}

export function toggleQueueItemEnabled(queue: QueueItem[], jobId: string): QueueItem[] {
  return queue.map((item) =>
    item.jobId !== jobId ? item : { ...item, enabled: !isQueueItemEnabled(item) }
  );
}

export function setAllQueueItemsEnabled(queue: QueueItem[], enabled: boolean): QueueItem[] {
  return queue.map((item) =>
    isQueueItemEnabled(item) === enabled ? item : { ...item, enabled }
  );
}

export function getQueueVariants(item: QueueItem): IpaInfo[] {
  return item.variants?.length ? item.variants : [item.ipa];
}

export function findQueueItemByPath(queue: QueueItem[], normalizedPath: string): QueueItem | undefined {
  return queue.find((item) =>
    getQueueVariants(item).some((variant) => normalizeIpaPath(variant.path) === normalizedPath)
  );
}

const SYSTEM_DYLIB_RE = /^lib(swift|clang|objc|c\+\+|system|z(\.|std)|bz2|xml|iconv|sqlite|crypto|ssl|compression|curl)/i;
const RUNTIME_SHIM_RE = /^(cydiasubstrate|libsubstrate|ellekit|substitute|libhooker|orion)/i;

export function hasNotificationExtension(ipa: Pick<IpaInfo, "plugins">): boolean {
  return ipa.plugins.some((plugin) => plugin.isNotification);
}

/**
 * Extracts readable tweak names embedded in an IPA's `.dylib` list,
 * excluding standard Swift/system libraries and sorting actual tweaks before hook shims.
 */
export function extractEmbeddedTweaks(dylibs: string[]): string[] {
  const seen = new Set<string>();
  const tweaks: string[] = [];
  const shims: string[] = [];
  for (const raw of dylibs) {
    const base = raw.split(/[\\/]/).pop()?.trim() ?? "";
    if (!base || SYSTEM_DYLIB_RE.test(base)) continue;
    const clean = base.replace(/\.dylib$/i, "");
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (RUNTIME_SHIM_RE.test(clean)) shims.push(clean);
    else tweaks.push(clean);
  }
  return [...tweaks, ...shims];
}

export type DeviceAppStatus =
  | { kind: "not_installed" }
  | { kind: "same_version"; installedVersion: string }
  | { kind: "update"; installedVersion: string }
  | { kind: "downgrade"; installedVersion: string }
  | { kind: "different_signer"; installedVersion: string; appStore: boolean };

/**
 * Compares a queued IPA against the apps currently installed on a target device.
 */
export function getDeviceAppStatus(
  item: Pick<QueueItem, "ipa" | "options">,
  installedApps: InstalledAppInfo[] | undefined,
  teamId: string | undefined,
): DeviceAppStatus | null {
  if (!installedApps) return null;
  const { ipa, options } = item;
  const findExact = (bundleId: string) =>
    installedApps.find((app) => app.bundleId.toLowerCase() === bundleId.toLowerCase());

  const customTarget = options.bundleIdMode === "custom" ? options.customBundleId?.trim() : "";
  const directOriginal = !!customTarget || !!options.keepNotifications || options.signingMode === "normal_install" || !teamId;

  let matched: InstalledAppInfo | undefined;
  if (customTarget) {
    matched = findExact(customTarget);
  } else if (directOriginal) {
    matched = findExact(ipa.bundleId);
  } else {
    const teamTarget = `${ipa.bundleId}.${teamId}`;
    matched = findExact(teamTarget);
    if (!matched) {
      const adopted = ownCopies(installedApps, ipa.bundleId, teamId);
      if (adopted[0]) matched = findExact(adopted[0]);
    }
    if (!matched) {
      const exactOriginal = findExact(ipa.bundleId);
      if (exactOriginal && exactOriginal.teamId === teamId) matched = exactOriginal;
    }
  }

  if (!matched) return { kind: "not_installed" };

  const installedVersion = matched.version || "?";
  const sameOriginalTarget = matched.bundleId.toLowerCase() === ipa.bundleId.toLowerCase();
  if (
    sameOriginalTarget &&
    options.signingMode !== "normal_install" &&
    teamId &&
    matched.teamId !== teamId
  ) {
    const appStore = matched.developerSigned === false || (!matched.developerSigned && !matched.teamId);
    return { kind: "different_signer", installedVersion, appStore };
  }

  const verCmp = compareVersions(ipa.version, matched.version);
  if (verCmp === 1) return { kind: "update", installedVersion };
  if (verCmp === -1) return { kind: "downgrade", installedVersion };
  if (verCmp === 0 || ipa.version.trim() === matched.version.trim()) {
    if (ipa.buildNumber && matched.buildNumber) {
      const buildCmp = compareVersions(ipa.buildNumber, matched.buildNumber);
      if (buildCmp === 1) return { kind: "update", installedVersion };
      if (buildCmp === -1) return { kind: "downgrade", installedVersion };
    }
    return { kind: "same_version", installedVersion };
  }
  return { kind: "update", installedVersion };
}

export function isStatusNeedingInstall(status: DeviceAppStatus | null | undefined): boolean {
  return !!status && status.kind !== "same_version";
}

const DEVICE_DISABLED_KEY = "signstudio.deviceDisabledBundles.v1";

type DisabledMap = Record<string, string[]>;

function readDisabledMap(): DisabledMap {
  try {
    const raw = localStorage.getItem(DEVICE_DISABLED_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as DisabledMap;
  } catch {
    return {};
  }
}

function writeDisabledMap(map: DisabledMap) {
  try {
    localStorage.setItem(DEVICE_DISABLED_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota / disabled storage errors.
  }
}

export function loadDeviceDisabledBundles(udid: string): Set<string> {
  const list = readDisabledMap()[udid];
  return new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : []);
}

export function saveDeviceSelection(udid: string, queue: Pick<QueueItem, "ipa" | "enabled">[]) {
  const map = readDisabledMap();
  const next = new Set(loadDeviceDisabledBundles(udid));
  for (const item of queue) {
    const key = item.ipa.bundleId.toLowerCase();
    if (isQueueItemEnabled(item)) next.delete(key);
    else next.add(key);
  }
  if (next.size === 0) delete map[udid];
  else map[udid] = [...next].slice(0, 100);
  writeDisabledMap(map);
}

export function applyDeviceSelectionToQueue(queue: QueueItem[], disabledBundles: Set<string>): QueueItem[] {
  return queue.map((item) => {
    const enabled = !disabledBundles.has(item.ipa.bundleId.toLowerCase());
    return isQueueItemEnabled(item) === enabled ? item : { ...item, enabled };
  });
}

/**
 * Keeps all distinct IPA files for the same Bundle ID on the queue item.
 * When `activate` is true, also switches the active IPA to `ipa` and resets job state.
 */
export function attachQueueVariant(
  item: QueueItem,
  ipa: IpaInfo,
  readyMessage: string,
  activate = false,
): QueueItem {
  const targetKey = normalizeIpaPath(ipa.path);
  const existing = getQueueVariants(item);
  const index = existing.findIndex((variant) => normalizeIpaPath(variant.path) === targetKey);
  const variants = index >= 0
    ? existing.map((variant, i) => (i === index ? ipa : variant))
    : [...existing, ipa];

  if (!activate) {
    return { ...item, variants };
  }

  const keepPlugins = item.options.keepNotifications
    ? [...new Set([...item.options.keepPlugins, ...ipa.plugins.filter((p) => p.isNotification).map((p) => p.name)])]
    : item.options.keepPlugins;

  return {
    ...item,
    ipa,
    variants,
    options: keepPlugins === item.options.keepPlugins ? item.options : { ...item.options, keepPlugins },
    status: "queued",
    stage: "ready",
    percent: 0,
    message: readyMessage,
    outputIpa: null,
  };
}

/**
 * Switches the active IPA of a queue item to another variant while preserving all variants
 * so the user can switch back and forth freely.
 */
export function switchQueueVariant(
  item: QueueItem,
  ipa: IpaInfo,
  readyMessage: string,
): { item: QueueItem; changed: boolean } {
  const targetKey = normalizeIpaPath(ipa.path);
  if (item.ipa.bundleId.toLowerCase() !== ipa.bundleId.toLowerCase()) {
    return { item, changed: false };
  }
  if (normalizeIpaPath(item.ipa.path) === targetKey) {
    return { item, changed: false };
  }
  return {
    item: attachQueueVariant(item, ipa, readyMessage, true),
    changed: true,
  };
}

/**
 * Removes a single variant from a queue item that has multiple variants.
 * If the active variant is removed, activates the next remaining variant.
 */
export function removeQueueVariant(
  item: QueueItem,
  path: string,
  readyMessage: string,
): { item: QueueItem; removed: boolean; switched: boolean } {
  const variants = getQueueVariants(item);
  if (variants.length <= 1) return { item, removed: false, switched: false };
  const targetKey = normalizeIpaPath(path);
  const nextVariants = variants.filter((variant) => normalizeIpaPath(variant.path) !== targetKey);
  if (nextVariants.length === variants.length) return { item, removed: false, switched: false };

  const removedActive = normalizeIpaPath(item.ipa.path) === targetKey;
  if (!removedActive) {
    return { item: { ...item, variants: nextVariants }, removed: true, switched: false };
  }

  const nextActive = nextVariants[0];
  return {
    item: {
      ...item,
      ipa: nextActive,
      variants: nextVariants,
      status: "queued",
      stage: "ready",
      percent: 0,
      message: readyMessage,
      outputIpa: null,
    },
    removed: true,
    switched: true,
  };
}
