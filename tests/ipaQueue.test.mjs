import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultSigningOptions } from "../src/types.ts";
import {
  applyDeviceSelectionToQueue,
  attachQueueVariant,
  extractEmbeddedTweaks,
  findQueueItemByPath,
  getDeviceAppStatus,
  getEnabledQueueItems,
  getQueueVariants,
  hasNotificationExtension,
  isQueueItemEnabled,
  isStatusNeedingInstall,
  loadDeviceDisabledBundles,
  normalizeIpaPath,
  removeQueueVariant,
  saveDeviceSelection,
  setAllQueueItemsEnabled,
  switchQueueVariant,
  toggleQueueItemEnabled,
} from "../src/lib/ipaQueue.ts";

function makeIpa(fileName, overrides = {}) {
  return {
    path: `C:\\IPAs\\${fileName}`,
    fileName,
    fileSize: 280_000_000,
    deviceFamilies: [1, 2],
    expandedSize: 500_000_000,
    appName: "Aweme",
    displayName: "抖音",
    bundleId: "com.ss.iphone.ugc.Aweme",
    version: "41.6.0",
    buildNumber: "41600",
    minIosVersion: "14.0",
    executableName: "Aweme",
    iconBase64: null,
    isEncrypted: false,
    hasWatchApp: false,
    fileSharingEnabled: false,
    supportedDevices: [],
    plugins: [{ name: "Notif.appex", pathInApp: "PlugIns/Notif.appex", bundleId: "com.ss.iphone.ugc.Aweme.notif", extensionPoint: "", category: "", isNotification: true }],
    dylibs: [],
    ...overrides,
  };
}

function makeItem(ipa) {
  return {
    jobId: "job-1",
    ipa,
    variants: [ipa],
    options: createDefaultSigningOptions(ipa),
    status: "success",
    stage: "done",
    percent: 100,
    message: "Installed",
    outputIpa: "C:\\out\\signed.ipa",
  };
}

test("duplicate IPAs attach under the same item and can be switched back and forth", () => {
  const original = makeIpa("抖音_41.6.0.ipa", { version: "41.6.0", buildNumber: "41600" });
  const mod = makeIpa("抖音_Mod.VH.ipa", { version: "41.5.0", buildNumber: "41500" });
  let item = makeItem(original);
  item.options.keepNotifications = true;

  item = attachQueueVariant(item, mod, "Sẵn sàng", false);
  assert.equal(item.ipa.fileName, "抖音_41.6.0.ipa");
  assert.deepEqual(getQueueVariants(item).map((v) => v.fileName), ["抖音_41.6.0.ipa", "抖音_Mod.VH.ipa"]);
  assert.equal(item.status, "success", "attaching a duplicate does not reset current build status");

  // Both active and inactive variants are found by path (case-insensitive)
  assert.equal(findQueueItemByPath([item], normalizeIpaPath("c:\\ipas\\抖音_mod.vh.ipa"))?.jobId, "job-1");

  // Switch forward to mod
  const toMod = switchQueueVariant(item, mod, "Sẵn sàng");
  assert.equal(toMod.changed, true);
  assert.equal(toMod.item.ipa.fileName, "抖音_Mod.VH.ipa");
  assert.equal(toMod.item.status, "queued");
  assert.equal(toMod.item.outputIpa, null);
  assert.equal(toMod.item.options.keepNotifications, true);
  assert.deepEqual(getQueueVariants(toMod.item).map((v) => v.fileName), ["抖音_41.6.0.ipa", "抖音_Mod.VH.ipa"]);

  // Clicking the already-active variant is a no-op
  assert.equal(switchQueueVariant(toMod.item, mod, "Sẵn sàng").changed, false);

  // Switch back to original
  const back = switchQueueVariant(toMod.item, original, "Sẵn sàng");
  assert.equal(back.changed, true);
  assert.equal(back.item.ipa.fileName, "抖音_41.6.0.ipa");
  assert.deepEqual(getQueueVariants(back.item).map((v) => v.fileName), ["抖音_41.6.0.ipa", "抖音_Mod.VH.ipa"]);
});

test("removing a variant keeps remaining variants and switches active only if needed", () => {
  const v1 = makeIpa("a.ipa");
  const v2 = makeIpa("b.ipa", { version: "41.5.0" });
  const v3 = makeIpa("c.ipa", { version: "41.4.0" });
  let item = attachQueueVariant(attachQueueVariant(makeItem(v1), v2, "Ready"), v3, "Ready");

  const rmInactive = removeQueueVariant(item, v2.path, "Ready");
  assert.equal(rmInactive.removed, true);
  assert.equal(rmInactive.switched, false);
  assert.equal(rmInactive.item.status, "success");
  assert.deepEqual(getQueueVariants(rmInactive.item).map((v) => v.fileName), ["a.ipa", "c.ipa"]);

  const rmActive = removeQueueVariant(rmInactive.item, v1.path, "Ready");
  assert.equal(rmActive.removed, true);
  assert.equal(rmActive.switched, true);
  assert.equal(rmActive.item.ipa.fileName, "c.ipa");
  assert.equal(rmActive.item.status, "queued");
  assert.deepEqual(getQueueVariants(rmActive.item).map((v) => v.fileName), ["c.ipa"]);

  // Cannot remove the last remaining variant
  const rmLast = removeQueueVariant(rmActive.item, v3.path, "Ready");
  assert.equal(rmLast.removed, false);
});

test("built IPA activation keeps previous variants and updates notification plugins", () => {
  const noPlugins = makeIpa("base_no_plugins.ipa", { plugins: [] });
  const full = makeIpa("built_full.ipa");
  const item = makeItem(noPlugins);
  item.options.keepNotifications = true;
  item.options.keepPlugins = [];

  const next = attachQueueVariant(item, full, "Ready", true);
  assert.equal(next.ipa.fileName, "built_full.ipa");
  assert.deepEqual(getQueueVariants(next).map((v) => v.fileName), ["base_no_plugins.ipa", "built_full.ipa"]);
  assert.deepEqual(next.options.keepPlugins, ["Notif.appex"]);
});

test("queue selection toggles individual IPAs and select-all cleanly", () => {
  const first = makeItem(makeIpa("first.ipa", { bundleId: "com.example.one" }));
  const second = { ...makeItem(makeIpa("second.ipa", { bundleId: "com.example.two" })), jobId: "job-2" };
  let queue = [first, second];

  // Defaults to enabled when omitted
  assert.equal(isQueueItemEnabled(first), true);
  assert.deepEqual(getEnabledQueueItems(queue).map((item) => item.jobId), ["job-1", "job-2"]);

  // Uncheck one item
  queue = toggleQueueItemEnabled(queue, "job-1");
  assert.deepEqual(getEnabledQueueItems(queue).map((item) => item.jobId), ["job-2"]);

  // Select all re-enables all
  queue = setAllQueueItemsEnabled(queue, true);
  assert.deepEqual(getEnabledQueueItems(queue).map((item) => item.jobId), ["job-1", "job-2"]);

  // Deselect all empties enabled items
  queue = setAllQueueItemsEnabled(queue, false);
  assert.deepEqual(getEnabledQueueItems(queue), []);

  // Re-enabling one works
  queue = toggleQueueItemEnabled(queue, "job-2");
  assert.deepEqual(getEnabledQueueItems(queue).map((item) => item.jobId), ["job-2"]);
});

test("variant comparison extracts embedded tweaks and push capability cleanly", () => {
  assert.equal(hasNotificationExtension(makeIpa("with_push.ipa")), true);
  assert.equal(hasNotificationExtension(makeIpa("no_push.ipa", { plugins: [] })), false);

  const tweaks = extractEmbeddedTweaks([
    "libswiftCore.dylib",
    "libclang_rt.ios.dylib",
    "CydiaSubstrate.dylib",
    "RyukGram.dylib",
    "zxPluginsInject_v2.3.0.dylib",
    "ryukgram.dylib",
  ]);
  assert.deepEqual(tweaks, ["RyukGram", "zxPluginsInject_v2.3.0", "CydiaSubstrate"]);
});

test("device app status classifies not_installed, update, downgrade, same_version, and App Store conflict", () => {
  const ig = makeItem(makeIpa("IG_460.ipa", { bundleId: "com.burbn.instagram", version: "460.0.0", buildNumber: "46000" }));
  ig.options.keepNotifications = true;

  assert.deepEqual(getDeviceAppStatus(ig, undefined, "TEAM"), null);
  assert.deepEqual(getDeviceAppStatus(ig, [], "TEAM"), { kind: "not_installed" });

  // App Store copy conflicts when keepNotifications targets original ID
  const appStoreIg = [{ bundleId: "com.burbn.instagram", version: "460.0.0", buildNumber: "46000", teamId: null, developerSigned: false }];
  assert.deepEqual(getDeviceAppStatus(ig, appStoreIg, "TEAM"), { kind: "different_signer", installedVersion: "460.0.0", appStore: true });

  // Same team older version -> update
  const olderTeamIg = [{ bundleId: "com.burbn.instagram", version: "459.0.0", buildNumber: "45900", teamId: "TEAM", developerSigned: true }];
  assert.deepEqual(getDeviceAppStatus(ig, olderTeamIg, "TEAM"), { kind: "update", installedVersion: "459.0.0" });
  assert.equal(isStatusNeedingInstall({ kind: "update", installedVersion: "459.0.0" }), true);

  // Same team exact same version + build -> same_version
  const sameTeamIg = [{ bundleId: "com.burbn.instagram", version: "460.0.0", buildNumber: "46000", teamId: "TEAM", developerSigned: true }];
  assert.deepEqual(getDeviceAppStatus(ig, sameTeamIg, "TEAM"), { kind: "same_version", installedVersion: "460.0.0" });
  assert.equal(isStatusNeedingInstall({ kind: "same_version", installedVersion: "460.0.0" }), false);

  // Newer version on device -> downgrade
  const newerTeamIg = [{ bundleId: "com.burbn.instagram", version: "461.0.0", buildNumber: "46100", teamId: "TEAM", developerSigned: true }];
  assert.deepEqual(getDeviceAppStatus(ig, newerTeamIg, "TEAM"), { kind: "downgrade", installedVersion: "461.0.0" });

  // Without keepNotifications, automatic team-ID copy ignores App Store original
  const separate = makeItem(makeIpa("IG_460.ipa", { bundleId: "com.burbn.instagram", version: "460.0.0", buildNumber: "46000" }));
  separate.options.keepNotifications = false;
  assert.deepEqual(getDeviceAppStatus(separate, appStoreIg, "TEAM"), { kind: "not_installed" });
});

test("per-device IPA selection persists independently for each device", () => {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
  };
  const ig = { ...makeItem(makeIpa("ig.ipa", { bundleId: "com.burbn.instagram" })), jobId: "ig", enabled: true };
  const tt = { ...makeItem(makeIpa("tt.ipa", { bundleId: "com.zhiliaoapp.musically" })), jobId: "tt", enabled: false };

  saveDeviceSelection("ipad-udid", [ig, tt]);
  saveDeviceSelection("iphone-udid", [{ ...ig, enabled: false }, { ...tt, enabled: true }]);

  const forIpad = applyDeviceSelectionToQueue([ig, tt], loadDeviceDisabledBundles("ipad-udid"));
  assert.deepEqual(forIpad.map((i) => [i.jobId, i.enabled]), [["ig", true], ["tt", false]]);

  const forIphone = applyDeviceSelectionToQueue([ig, tt], loadDeviceDisabledBundles("iphone-udid"));
  assert.deepEqual(forIphone.map((i) => [i.jobId, i.enabled]), [["ig", false], ["tt", true]]);
});
