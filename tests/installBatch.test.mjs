// node --experimental-strip-types --test tests/installBatch.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { APPLE_ID_LOGIN_REQUIRED, createDefaultSigningOptions, loadsInExtensions, profileRenewalDue } from "../src/types.ts";
import { defaultAssets } from "../src/lib/baseIpas.ts";
import { installBatch } from "../src/lib/installBatch.ts";
import { deviceIssues, notificationOptions, signingRequest, alternateId, ownCopies } from "../src/lib/installPlan.ts";

const device = (udid) => ({ udid, name: udid, model: "iPhone14,2", paired: true, iosVersion: "18.1" });
function job(id) {
  const ipa = { bundleId: "com.example." + id, path: id, displayName: id, minIosVersion: "16.0",
    version: "2.0", buildNumber: "35", supportedDevices: [], plugins: [], fileSize: 15, expandedSize: 30 };
  return { jobId: id, ipa, options: createDefaultSigningOptions(ipa) };
}

function setup(...jobs) {
  const calls = [];
  const db = { appleId: { email: "fixture@example.invalid", teamId: "TEAM", teams: [{ id: "TEAM", personal: true }] }, profiles: [] };
  const context = {
    db, jobs, devices: [device("A")], explicit: false, results: {}, t: (key) => key,
    listHistory: async () => [], cancelled: () => false, confirm: async () => true, chooseDestination: async () => "update",
    explain: String, reconnect: async () => true,
    invalidate: async () => {}, update: () => {}, publish: () => {},
    api: {
      getDatabase: async () => db,
      preflightJob: async (_, options) => options.certId ? [] : [{ code: "cert_missing" }],
      validateInputs: async (ipa) => {
        calls.push(["validate", ipa.path]);
        return { fingerprint: "fingerprint", capabilities: { main: {}, extensions: {} }, profileMissingCapabilities: false };
      },
      checkAppleBatch: async (requests) => {
        calls.push(["check", ...requests.map((r) => r.appName)]);
        return requests.map((r) => r.bundleId + (r.allowBundleChange ? ".TEAM" : ""));
      },
      listDeviceApps: async () => [],
      ascPrepareSigning: async (request) => {
        calls.push(["prepare", request.appName, ...request.deviceUdids]);
        return { certificate: { id: "cert" }, profile: { id: "profile", bundleIdPattern: request.bundleId } };
      },
      runBatchJobs: async ([request]) => {
        calls.push(["install", request.jobId, ...request.deviceUdids]);
        return [{ jobId: request.jobId, devices: request.deviceUdids.map((udid) => ({ udid, error: null })) }];
      },
    },
  };
  return { context, calls };
}

test("scan the entire batch first, isolate an invalid IPA and skip already successful pairs", async () => {
  const { context, calls } = setup(job("one"), job("two"), job("three"));
  context.devices.push(device("B"));
  context.results.one = { devices: [{ udid: "B", error: null }] };
  const validate = context.api.validateInputs;
  context.api.validateInputs = async (ipa) => {
    const hash = await validate(ipa);
    if (ipa.path === "two") throw new Error("bad tweak");
    return hash;
  };
  const results = await installBatch(context);
  assert.deepEqual(calls, [
    ["validate", "one"], ["validate", "two"], ["validate", "three"], ["check", "one", "three"],
    ["prepare", "one", "A"], ["install", "one", "A"],
    ["prepare", "three", "A", "B"], ["install", "three", "A", "B"],
  ]);
  assert.equal(results[0].devices.length, 2);
  assert.match(results[1].error, /bad tweak/);
});

test("only compatible devices reach Apple and the installer", async () => {
  const { context, calls } = setup(job("one"));
  context.devices.push({ ...device("B"), paired: false }, { ...device("C"), iosVersion: "14" });
  const [result] = await installBatch(context);
  assert.deepEqual(calls.at(-1), ["install", "one", "A"]);
  assert.equal(result.devices.filter((d) => d.preflight).length, 2);
});

test("explicit manual credentials never get silently replaced by Apple", async () => {
  const item = job("one");
  item.manualSigning = true;
  const { context, calls } = setup(item);
  const [result] = await installBatch(context);
  assert.match(result.devices[0].error, /cert_missing/);
  assert.deepEqual(calls, []);
  item.options.certId = "existing";
  await installBatch(context);
  assert.deepEqual(calls, [["validate", "one"], ["install", "one", "A"]]);
});

test("automatic signing refreshes an otherwise valid profile that lacks a required capability", async () => {
  const item = job("one");
  item.options.certId = "current-cert";
  item.options.profileId = "current-profile";
  const { context, calls } = setup(item);
  const validate = context.api.validateInputs;
  const requirements = {
    main: { "com.apple.developer.networking.networkextension": ["packet-tunnel-provider"] }, extensions: {},
  };
  context.api.validateInputs = async (ipa) => ({ ...await validate(ipa), capabilities: requirements, profileMissingCapabilities: true });
  const prepare = context.api.ascPrepareSigning;
  context.api.ascPrepareSigning = async (request) => {
    assert.deepEqual(request.capabilities, requirements);
    return prepare(request);
  };
  await installBatch(context);
  assert.deepEqual(calls, [["validate", "one"], ["check", "one"], ["prepare", "one", "A"], ["install", "one", "A"]]);
});

test("a renewed session resumes once and only for the original team", async () => {
  for (const changed of [false, true]) {
    const { context, calls } = setup(job("one"));
    let attempts = 0;
    const check = context.api.checkAppleBatch;
    context.api.checkAppleBatch = async (requests) => {
      if (!attempts++) throw APPLE_ID_LOGIN_REQUIRED;
      return check(requests);
    };
    if (changed) context.api.getDatabase = async () => ({ appleId: { ...context.db.appleId, teamId: "OTHER" } });
    await installBatch(context);
    assert.equal(attempts, changed ? 1 : 2);
    assert.equal(calls.filter(([c]) => c === "prepare").length, changed ? 0 : 1);
  }
});

test("no provisioning for a full device, an unconfirmed downgrade or a team conflict", async () => {
  for (const reason of ["full", "older", "team"]) {
    const { context, calls } = setup(job("one"));
    context.confirm = async () => false;
    context.api.listDeviceApps = async () => reason === "full"
      ? ["one", "two", "three"].map((bundleId) => ({ bundleId, developerSigned: true, teamId: "TEAM" }))
      : [{ bundleId: "com.example.one.TEAM", version: "3.0", buildNumber: "90", teamId: reason === "team" ? "OTHER" : "TEAM" }];
    const [result] = await installBatch(context);
    assert.ok(result.devices[0].error);
    assert.ok(!calls.some(([c]) => c === "prepare"));
  }
});

test("approved device quota split isolates only the over-limit target", async () => {
  const { context, calls } = setup(job("one"));
  context.devices.push(device("B"));
  const check = context.api.checkAppleBatch;
  context.api.checkAppleBatch = async (requests) => {
    if (requests.some((r) => r.deviceUdids.includes("B"))) throw "APPLE_QUOTA: Personal Team device limit";
    return check(requests);
  };
  const [result] = await installBatch(context);
  assert.deepEqual(calls.at(-1), ["install", "one", "A"]);
  assert.equal(result.devices.find((d) => d.udid === "B").preflight, true);
});

test("duplicate destinations are blocked before either job can overwrite another", async () => {
  const jobs = [job("one"), job("two")];
  for (const item of jobs) Object.assign(item.options, { bundleIdMode: "custom", customBundleId: "com.example.same" });
  const { context, calls } = setup(...jobs);
  const results = await installBatch(context);
  assert.ok(results.every((r) => r.devices[0].error === "install_duplicate_id"));
  assert.ok(!calls.some(([c]) => c === "prepare"));
});

test("retained extension IDs, model restrictions and expanded size are checked", () => {
  const item = job("one");
  item.ipa.plugins = [{ name: "Widget", bundleId: item.ipa.bundleId + ".widget" }, { name: "Share", bundleId: item.ipa.bundleId + ".share" }];
  item.options.keepPlugins = ["Widget"];
  assert.deepEqual(signingRequest(item, ["A"]).extensionSuffixes, [".widget"]);
  item.options.keepAllPlugins = true;
  item.ipa.deviceFamilies = [2];
  assert.deepEqual(deviceIssues(item.ipa, item.options, { ...device("A"), freeBytes: 20 }).map((i) => i.code),
    ["target_model", "target_space"]);
  item.ipa.plugins[0].bundleId = "com.unrelated";
  assert.throws(() => signingRequest(item, ["A"]));
  assert.deepEqual(alternateId("com.app", "TEAM", new Set(["com.app.copy1.team"])), { id: "com.app.copy2.TEAM", number: 3 });
});

test("the free limit ignores other teams and only warns, because iOS decides", async () => {
  const signed = (count, teamId) => Array.from({ length: count }, (_, i) => ({ bundleId: `app${i}`, developerSigned: true, teamId }));
  for (const [apps, asked] of [[signed(8, "OTHER"), false], [signed(2, "TEAM"), false], [signed(3, "TEAM"), true]]) {
    const { context, calls } = setup(job("one"));
    const questions = [];
    context.confirm = async (_, message) => { questions.push(message); return true; };
    context.api.listDeviceApps = async () => apps;
    await installBatch(context);
    assert.equal(questions.includes("install_limit"), asked);
    assert.deepEqual(calls.at(-1), ["install", "one", "A"]);
  }
});

test("an app signed elsewhere by the same team is updated only after confirmation", async () => {
  for (const accepted of [true, false]) {
    const { context, calls } = setup(job("one"));
    const prepared = [];
    const prepare = context.api.ascPrepareSigning;
    context.api.ascPrepareSigning = (request) => { prepared.push(request.bundleId); return prepare(request); };
    context.api.listDeviceApps = async () => [{ bundleId: "com.example.one.sideloadly", teamId: "TEAM", version: "1.0", buildNumber: "1" }];
    context.confirm = async (_, message) => message.startsWith("install_adopt") ? accepted : true;
    await installBatch(context);
    assert.deepEqual(prepared, [accepted ? "com.example.one.sideloadly" : "com.example.one.TEAM"]);
    assert.ok(calls.some(([step]) => step === "install"));
  }
  assert.deepEqual(ownCopies([{ bundleId: "com.a.copy1.TEAM", teamId: "TEAM" }, { bundleId: "com.ab", teamId: "TEAM" },
    { bundleId: "com.a.x", teamId: "OTHER" }, { bundleId: "com.a.x", teamId: "TEAM" }], "com.a", "TEAM"), ["com.a.x"]);
});

test("choose whether to update the installed app or install a separate copy", async () => {
  for (const choice of ["update", "separate", "cancel"]) {
    const item = job("one");
    const { context, calls } = setup(item);
    const bundle = item.ipa.bundleId;
    const submissions = [];
    const prompts = [];
    context.api.listDeviceApps = async () => [{ bundleId: bundle, teamId: "TEAM", applicationIdentifier: "TEAM." + bundle,
      version: "1.0", buildNumber: "1" }];
    const prepare = context.api.ascPrepareSigning;
    context.api.ascPrepareSigning = async (request) => {
      const result = await prepare(request);
      result.profile.appId = "TEAM." + request.bundleId;
      return result;
    };
    context.chooseDestination = async (_, installed, separate) => {
      assert.deepEqual([installed, separate], [bundle, bundle + ".TEAM"]);
      return choice;
    };
    context.confirm = async (_, message) => { prompts.push(message); return true; };
    const run = context.api.runBatchJobs;
    context.api.runBatchJobs = async (requests) => { submissions.push(...requests); return run(requests); };
    const [result] = await installBatch(context);
    if (choice === "cancel") {
      assert.deepEqual(calls, [["validate", "one"]]);
      assert.equal(result.devices[0].error, "install_paused");
      continue;
    }
    assert.equal(submissions.length, 1);
    assert.equal(submissions[0].options.bundleIdMode, choice === "update" ? "preserve_original" : "custom");
    if (choice === "separate") assert.equal(submissions[0].options.customBundleId, bundle + ".TEAM");
    assert.equal(submissions[0].replaceUdids, undefined);
    assert.deepEqual(prompts, []);
  }
});

test("a different signing team or App ID offers only a separate install", async () => {
  for (const [teamId, appId] of [["OTHER", "com.example.one"], ["TEAM", "com.example.one.TEAM"]]) {
    const { context, calls } = setup(job("one"));
    context.api.listDeviceApps = async () => [{ bundleId: "com.example.one", teamId,
      applicationIdentifier: `${teamId}.${appId}`, version: "1.0", buildNumber: "1" }];
    context.chooseDestination = async () => assert.fail("Incompatible signing identity offered for overwrite");
    context.confirm = async (_, message, label) => {
      assert.match(message, /install_overwrite_incompatible/);
      assert.equal(label, "install_copy");
      return false;
    };
    await installBatch(context);
    assert.ok(!calls.some(([step]) => step === "prepare" || step === "install"));
  }
});

test("a chosen install stops if the App ID differs or the device's app listing changes", async () => {
  for (const scenario of ["different_app_id", "newer_build", "separate_taken"]) {
    const { context, calls } = setup(job("one"));
    const installed = { bundleId: "com.example.one", teamId: "TEAM",
      applicationIdentifier: "TEAM.com.example.one", version: "1.0", buildNumber: "1" };
    let scans = 0;
    context.chooseDestination = async () => scenario === "separate_taken" ? "separate" : "update";
    context.api.listDeviceApps = async () => {
      if (++scans === 1) return [installed];
      if (scenario === "separate_taken") return [installed, { ...installed, bundleId: "com.example.one.TEAM" }];
      return [scenario === "newer_build" ? { ...installed, buildNumber: "2" } : installed];
    };
    const prepare = context.api.ascPrepareSigning;
    context.api.ascPrepareSigning = async (request) => {
      const result = await prepare(request);
      result.profile.appId = `${scenario === "different_app_id" ? "OTHERPREFIX" : "TEAM"}.${request.bundleId}`;
      return result;
    };
    const [result] = await installBatch(context);
    assert.equal(result.error, `Error: ${scenario === "different_app_id" ? "install_overwrite_incompatible" : "install_destination_changed"}`);
    assert.ok(!calls.some(([step]) => step === "install"));
  }
});

test("App ID shortage offers to drop extensions, last item first, before registering anything", async () => {
  const withWidget = (id) => {
    const item = job(id);
    item.ipa.plugins = [{ name: "Widget.appex", bundleId: item.ipa.bundleId + ".widget" }];
    item.options.keepAllPlugins = true;
    return item;
  };
  for (const accepted of [true, false]) {
    const { context, calls } = setup(withWidget("one"), withWidget("two"));
    const installed = [];
    context.confirm = async (_, message) => message.includes("install_drop_extensions") ? accepted : !message.includes("install_priority");
    context.api.checkAppleBatch = async (requests) => {
      const needed = requests.reduce((sum, r) => sum + 1 + r.extensionSuffixes.length, 0);
      if (needed > 3) throw `APPLE_QUOTA: App ID limit: ${needed} new IDs required, 3 available.`;
      return requests.map((r) => r.bundleId + ".TEAM");
    };
    const run = context.api.runBatchJobs;
    context.api.runBatchJobs = async (requests) => { installed.push([requests[0].jobId, requests[0].options.keepAllPlugins]); return run(requests); };
    const results = await installBatch(context);
    assert.deepEqual(installed, accepted ? [["one", true], ["two", false]] : []);
    if (!accepted) assert.ok(results.every((r) => r.error) && !calls.some(([step]) => step === "prepare"));
  }
});

test("accepted notices are not repeated until the chosen extensions change", async () => {
  const item = job("one");
  item.ipa.plugins = [{ name: "Widget.appex", bundleId: item.ipa.bundleId + ".widget" }];
  const { context } = setup(item);
  const questions = [];
  context.confirm = async (_, message) => { questions.push(message); return true; };
  await installBatch(context);
  assert.ok(questions.some((q) => q.includes("install_omit")));
  const options = { ...item.options };
  context.listHistory = async () => [{ status: "installed", sourceBundleId: item.ipa.bundleId, udid: "A", bundleId: "com.example.one.TEAM",
    teamId: "TEAM", job: { options } }];
  questions.length = 0;
  await installBatch(context);
  assert.deepEqual(questions, []);
  item.options.keepAllPlugins = true;
  await installBatch(context);
  assert.ok(questions.some((q) => q.includes("install_rights")));
});

test("reinstalling the same build asks first, unless the installed copy is about to expire", async () => {
  for (const [hours, asked] of [[100, true], [20, false], [-5, false]]) {
    const item = job("one");
    const { context } = setup(item);
    const questions = [];
    context.confirm = async (_, message) => { questions.push(message); return true; };
    context.api.listDeviceApps = async () => [{ bundleId: "com.example.one.TEAM", teamId: "TEAM", version: "2.0", buildNumber: "35" }];
    context.listHistory = async () => [{ status: "installed", sourceBundleId: item.ipa.bundleId, udid: "A", bundleId: "com.example.one.TEAM",
      teamId: "TEAM", expiresAt: new Date(Date.now() + hours * 3_600_000).toISOString() }];
    await installBatch(context);
    assert.equal(questions.some((q) => q.includes("install_again")), asked, `${hours} h`);
  }
});

test("keeping notifications works for any app: original ID, one App ID, no adopting or renaming", async () => {
  for (const bundleId of ["com.facebook.Facebook", "com.zhiliaoapp.musically", "com.burbn.barcelona"]) {
    const item = job("one");
    item.ipa.bundleId = bundleId;
    item.ipa.plugins = [{ name: "Notif.appex", bundleId: bundleId + ".notif", isNotification: true }, { name: "Share.appex", bundleId: "other.prefix.share" }];
    item.options = { ...item.options, ...notificationOptions(item, true) };
    const { context, calls } = setup(item);
    const requests = [], jobs = [], questions = [];
    context.confirm = async (_, message) => { questions.push(message); return true; };
    context.api.checkAppleBatch = async (r) => r.map((x) => x.bundleId);
    context.api.ascPrepareSigning = async (request) => { requests.push(request);
      return { certificate: { id: "dist" }, profile: { id: "push", bundleIdPattern: bundleId + ".TEAM", appId: `TEAM.${bundleId}.TEAM` } }; };
    context.api.runBatchJobs = async ([request]) => { jobs.push(request); return [{ jobId: "one", devices: [{ udid: "A", error: null }] }]; };
    const [result] = await installBatch(context);
    assert.equal(result.devices[0].error, null);
    assert.equal(requests[0].bundleId, bundleId);
    assert.deepEqual([requests[0].keepNotifications, requests[0].extensionSuffixes, requests[0].allowBundleChange], [true, [], false]);
    assert.deepEqual([jobs[0].options.bundleIdMode, jobs[0].options.profileId, jobs[0].options.keepPlugins, jobs[0].replaceUdids],
      ["preserve_original", "push", ["Notif.appex"], undefined]);
    assert.ok(!questions.some((q) => q.includes("install_rights")));
    assert.ok(calls.length);
  }
});

test("an app signed with another App ID is removed only on devices where the user agreed", async () => {
  const item = job("one");
  item.options = { ...item.options, ...notificationOptions(item, true) };
  const { context } = setup(item);
  context.devices.push(device("B"), device("C"));
  const installed = (applicationIdentifier) => [{ bundleId: "com.example.one", name: "One", version: "1.0", buildNumber: "1", teamId: "OTHER", applicationIdentifier }];
  context.api.listDeviceApps = async (udid) => installed(udid === "C" ? "TEAM.com.example.one.TEAM" : "META.com.example.one");
  context.api.checkAppleBatch = async (r) => r.map((x) => x.bundleId);
  context.api.ascPrepareSigning = async () => ({ certificate: { id: "dist" }, profile: { id: "push", bundleIdPattern: "com.example.one.TEAM", appId: "TEAM.com.example.one.TEAM" } });
  const asked = [], jobs = [];
  context.confirm = async (title, message) => { if (!message.includes("push_replace")) return true; asked.push(title); return title.endsWith("A"); };
  context.api.runBatchJobs = async ([request]) => { jobs.push(request); return [{ jobId: "one", devices: request.deviceUdids.map((udid) => ({ udid, error: null })) }]; };
  const [result] = await installBatch(context);
  assert.deepEqual(asked, ["one · A", "one · B"]);
  assert.deepEqual([jobs[0].deviceUdids, jobs[0].replaceUdids], [["A", "C"], ["A"]]);
  assert.equal(result.devices.find((d) => d.udid === "B").error, "push_replace_declined");
});

test("a working copy of the same team is updated in place with its own App ID", async () => {
  const item = job("one");
  item.options = { ...item.options, ...notificationOptions(item, true) };
  const { context } = setup(item);
  const asked = [], requests = [], jobs = [];
  context.confirm = async (_, message) => { asked.push(message); return true; };
  context.api.listDeviceApps = async () => [{ bundleId: "com.example.one", name: "One", version: "1.0", buildNumber: "1", teamId: "TEAM", applicationIdentifier: "TEAM.com.me.earlier" }];
  context.api.checkAppleBatch = async (r) => r.map((x) => x.bundleId);
  context.api.ascPrepareSigning = async (request) => { requests.push(request); return { certificate: { id: "dist" }, profile: { id: "push", appId: "TEAM." + request.notificationAppId } }; };
  context.api.runBatchJobs = async ([request]) => { jobs.push(request); return [{ jobId: "one", devices: [{ udid: "A", error: null }] }]; };
  await installBatch(context);
  assert.equal(requests[0].notificationAppId, "com.me.earlier");
  assert.equal(jobs[0].replaceUdids, undefined);
  assert.ok(!asked.some((q) => q.includes("push_replace")));
});

test("release defaults add the fix for extensions and never the no-plugins patch", () => {
  const asset = (name) => ({ name, downloadUrl: name, kind: name.split(".").pop() });
  assert.deepEqual(defaultAssets(["NoPluginsPatch_v2.3.0.dylib", "RyukGram_2.3.0_IG460.0.0_rootful.deb", "RyukGram_2.3.0_IG460.0.0_rootless.deb",
    "RyukGram_trollfools_2.3.0_IG460.0.0.zip", "zxPluginsInject_v2.3.0.dylib"].map(asset)),
    ["RyukGram_2.3.0_IG460.0.0_rootless.deb", "zxPluginsInject_v2.3.0.dylib"]);
  assert.equal(loadsInExtensions({ name: "zxPluginsInject_v2.3.0.dylib", kind: "dylib", path: "" }), true);
  assert.equal(loadsInExtensions({ name: "Tweak.dylib", kind: "dylib", path: "" }), false);
  assert.equal(loadsInExtensions({ name: "Tweak.dylib", kind: "dylib", path: "", intoExtensions: true }), true);
});

test("free profiles are refreshed on reinstall, paid ones only near their expiry", () => {
  const profile = (days) => ({ profileType: "Development", expiresAt: new Date(Date.now() + days * 86_400_000).toISOString() });
  assert.equal(profileRenewalDue(profile(5), true), true);
  assert.equal(profileRenewalDue(profile(6.9), true), false);
  assert.equal(profileRenewalDue(profile(5)), false);
  assert.equal(profileRenewalDue(profile(1)), true);
  assert.equal(profileRenewalDue(undefined, true), false);
});

test("the same action and target repeated twice generate one request", async () => {
  const item = job("one");
  const { context, calls } = setup(item, item);
  context.devices.push(device("A"));
  await installBatch(context);
  assert.deepEqual(calls.filter(([step]) => step === "install"), [["install", "one", "A"]]);
});

test("direct install checks device coverage and never creates a signing identity", async () => {
  const item = job("one");
  item.options.signingMode = "normal_install";
  item.ipa.embeddedProfile = { profileType: "Development", provisionedDevices: ["A"] };
  const { context, calls } = setup(item);
  context.devices.push(device("B"));
  context.api.preflightJob = async () => [];
  const [result] = await installBatch(context);
  assert.deepEqual(calls, [["validate", "one"], ["install", "one", "A"]]);
  assert.match(result.devices.find((d) => d.udid === "B").error, /profile_device/);
});

test("cancelling when input changes or the previous result is uncertain never submits an install", async () => {
  const { context, calls } = setup(job("one"));
  context.listHistory = async () => [{ status: "uncertain", udid: "A", bundleId: "com.example.one.TEAM" }];
  context.confirm = async () => false;
  const [result] = await installBatch(context);
  assert.match(result.devices[0].error, /install_uncertain/);
  assert.ok(!calls.some(([step]) => step === "prepare"));
});

test("a mismatched profile from the Apple response cannot reach the signer", async () => {
  const { context, calls } = setup(job("one"));
  context.api.ascPrepareSigning = async () => ({ certificate: { id: "c" }, profile: { bundleIdPattern: "com.wrong.id" } });
  const [result] = await installBatch(context);
  assert.match(result.error, /check_profile_bundle/);
  assert.ok(!calls.some(([step]) => step === "install"));
});
