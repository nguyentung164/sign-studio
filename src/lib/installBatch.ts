import type { api as commands } from "./api";
import type { InstallRecord } from "./renewals";
import {
  FREE_APP_LIMIT, accountKey, alternateId, choicesAccepted, combineResults, compareVersions, deviceIssues, keptPlugins, localFailure,
  ownCopies, pendingTargets, signingRequest, wantsProfile,
} from "./installPlan.ts";
import type { TranslationKey } from "./i18n";
import {
  APPLE_ID_LOGIN_REQUIRED, canSignAutomatically, isPersonalTeam, profileRenewalDue,
  type AppDatabase, type BatchJobResult, type DeviceInfo, type DeviceInstallResult, type InstalledAppInfo,
  type PreflightIssue, type PrepareAppleSigningRequest, type QueueItem,
} from "../types.ts";

interface BatchContext {
  api: Pick<typeof commands, "getDatabase" | "preflightJob" | "validateInputs" | "checkAppleBatch" |
    "listDeviceApps" | "ascPrepareSigning" | "runBatchJobs">;
  listHistory: () => Promise<InstallRecord[]>;
  db: AppDatabase;
  jobs: QueueItem[];
  devices: DeviceInfo[];
  results: Record<string, BatchJobResult>;
  explicit: boolean;
  t: (key: TranslationKey) => string;
  confirm: (title: string, message: string, label?: TranslationKey) => Promise<boolean>;
  chooseDestination: (title: string, installedId: string, separateId: string) => Promise<"update" | "separate" | "cancel">;
  explain: (error: unknown) => string;
  cancelled: () => boolean;
  reconnect: () => Promise<boolean>;
  invalidate: (id: string) => Promise<void>;
  update: (id: string, patch: Partial<QueueItem>) => void;
  publish: (result: BatchJobResult) => void;
}

interface Plan {
  item: QueueItem;
  targets: string[];
  retained: DeviceInstallResult[];
  exportOnly: boolean;
  inputFingerprint: string;
  request?: PrepareAppleSigningRequest;
  bundleId: string;
  destinationChoice?: "update" | "separate";
  error?: string;
}

function canReuseInstalledBundle(app: InstalledAppInfo, teamId: string | null | undefined) {
  const signedBundle = app.applicationIdentifier?.split(".").slice(1).join(".");
  return (!teamId || !app.teamId || app.teamId === teamId) && (!signedBundle || signedBundle === app.bundleId);
}

/** Check every local input before making any changes to a developer account. */
export async function installBatch(context: BatchContext) {
  const { db, jobs, devices, results, explicit, t, confirm, cancelled, update, api, listHistory } = context;
  const teamId = db.appleId?.teamId ?? db.ascConfig?.teamId;
  const personal = isPersonalTeam(db.appleId);
  const plans: Plan[] = [];
  const completed: BatchJobResult[] = [];
  const issueMessage = (issue: PreflightIssue) => [t(`check_${issue.code}`), issue.detail].filter(Boolean).join(" ");
  const history = await listHistory();
  const apps = new Map<string, InstalledAppInfo[] | undefined>();
  // iOS can refuse inventory access. The first installation never removes anything, so continue without it.
  const readApps = async (udid: string) => {
    if (!apps.has(udid)) apps.set(udid, await api.listDeviceApps(udid).catch(() => undefined));
    return apps.get(udid);
  };
  const selected = [...new Set(devices.map((d) => d.udid))];
  let loginCancelled = false;
  async function withSession<T>(command: () => Promise<T>): Promise<T> {
    if (loginCancelled || cancelled()) throw new Error(t("install_paused"));
    try { return await command(); }
    catch (error) {
      if (String(error) !== APPLE_ID_LOGIN_REQUIRED) throw error;
      if (!await context.reconnect() || accountKey(await api.getDatabase()) !== accountKey(db)) {
        loginCancelled = true;
        throw new Error(t("install_paused"));
      }
      return command();
    }
  }

  const seen = new Set<string>();
  for (const job of jobs) {
    if (cancelled()) break;
    const { jobId, ipa, options } = job;
    if (seen.has(jobId)) continue;
    seen.add(jobId);
    const exportOnly = options.signingMode === "export_ipa" || (options.signingMode === "ad_hoc_sign" && !selected.length);
    const targets = exportOnly ? [...selected] : pendingTargets(results[jobId], selected, explicit);
    if (!explicit && (exportOnly ? job.status === "success" : selected.length && !targets.length)) continue;
    const retained = exportOnly ? [] : (results[jobId]?.devices ?? [])
      .filter((device) => !targets.includes(device.udid) && !device.error);
    const plan: Plan = {
      item: job, targets, retained, exportOnly, inputFingerprint: "",
      bundleId: options.signingMode !== "normal_install" && options.bundleIdMode === "custom"
        ? options.customBundleId?.trim() ?? "" : ipa.bundleId,
    };
    plans.push(plan);
    try {
      const due = profileRenewalDue(db.profiles.find((p) => p.id === options.profileId), personal);
      const plugins = keptPlugins(job);
      // A distribution profile lasts a year and is reused until something is missing.
      const refresh = !options.keepNotifications && ((!!db.appleId && due) || plugins.length > 0);
      const isApple = !!(db.appleId || db.ascConfig) && !job.manualSigning;
      let prepare = false;
      const valid: string[] = [];
      for (const udid of exportOnly || !targets.length ? [""] : targets) {
        const device = devices.find((d) => d.udid === udid);
        const ids = device ? [udid] : targets;
        const issues = [...(device ? deviceIssues(ipa, options, device) : []),
          ...await api.preflightJob(ipa, options, ids)];
        if (device && options.signingMode === "normal_install" && ipa.embeddedProfile
          && ipa.embeddedProfile.profileType !== "Enterprise"
          && !ipa.embeddedProfile.provisionedDevices.some((id) => id.toLowerCase() === udid.toLowerCase())) {
          issues.push({ code: "profile_device", detail: device.name });
        }
        const auto = canSignAutomatically(options.signingMode, issues, isApple, ids.length, refresh);
        if (issues.length && !auto) {
          const message = issues.map(issueMessage).join("\n");
          if (!device) throw new Error(message);
          plan.retained.push(localFailure(udid, message));
          continue;
        }
        prepare ||= auto;
        if (device) valid.push(udid);
      }
      if (!exportOnly) plan.targets = valid;
      if (!exportOnly && !plan.targets.length) continue;
      const input = await api.validateInputs(ipa, options, plan.targets);
      plan.inputFingerprint = input.fingerprint;
      prepare ||= canSignAutomatically(options.signingMode, [], isApple, plan.targets.length, input.profileMissingCapabilities);
      if (options.signingMode === "normal_install") {
        if ((options.bundleIdMode === "custom" || options.tweaks.length || options.customDisplayName ||
          options.customIconPath || options.customVersion || options.customMinIos || options.enableFileSharing ||
          options.sideloadSpoofer || options.outputDir) && !await confirm(ipa.displayName, t("install_direct_changes"))) {
          throw new Error(t("install_paused"));
        }
      } else {
        const omitted = ipa.plugins.filter((p) => !plugins.includes(p)).map((p) => p.name);
        if (ipa.hasWatchApp && options.removeWatchApp) omitted.push("Apple Watch");
        const warnings = [];
        if (omitted.length) warnings.push(t("install_omit") + "\n" + omitted.join(", "));
        if (wantsProfile(options) && !options.keepNotifications && (plugins.length || (options.bundleIdMode === "custom" && plan.bundleId !== ipa.bundleId))) {
          warnings.push(t("install_rights"));
        }
        if (warnings.length && !choicesAccepted(history, job) && !await confirm(ipa.displayName, warnings.join("\n\n"))) {
          throw new Error(t("install_paused"));
        }
      }
      if (prepare) {
        const request = signingRequest(job, plan.targets);
        request.capabilities = input.capabilities;
        if (request.allowBundleChange && teamId && !exportOnly && plan.targets.length === 1) {
          const device = devices.find(({ udid }) => udid === plan.targets[0])!;
          const installed = await readApps(device.udid);
          const original = installed?.find((app) => app.bundleId === ipa.bundleId);
          if (installed && original && canReuseInstalledBundle(original, teamId)) {
            const used = new Set(installed.map((app) => app.bundleId.toLowerCase()));
            const teamBundle = `${ipa.bundleId}.${teamId}`;
            const separateId = used.has(teamBundle.toLowerCase()) ? alternateId(ipa.bundleId, teamId, used)?.id : teamBundle;
            if (separateId) {
              const title = [ipa.displayName, device.name, device.udid.slice(-6)].join(" · ");
              const choice = await context.chooseDestination(title, original.bundleId, separateId);
              if (choice === "cancel" || cancelled()) {
                plan.targets = [];
                plan.retained.push(localFailure(device.udid, t("install_paused")));
                continue;
              }
              plan.destinationChoice = choice;
              request.bundleId = choice === "update" ? original.bundleId : separateId;
              request.allowBundleChange = false;
            }
          }
        }
        if (request.allowBundleChange && teamId) {
          // Do not pick an arbitrary clone or overwrite an explicit destination.
          const known = new Set(history.filter((r) => r.status === "installed" && r.teamId === teamId
            && r.sourceBundleId === ipa.bundleId && plan.targets.includes(r.udid)
            && [ipa.bundleId, ipa.bundleId + "." + teamId].includes(r.bundleId)).map((r) => r.bundleId));
          if (known.size > 1) throw new Error(t("install_duplicate_id"));
          if (!known.size) {
            // Reuse an app this team already signed elsewhere, instead of leaving a second copy next to it.
            const found = new Set<string>();
            for (const udid of plan.targets) for (const id of ownCopies(await readApps(udid), ipa.bundleId, teamId)) found.add(id);
            const [id] = found;
            // The backend already keeps the original ID when the team owns it.
            if (found.size === 1 && id !== ipa.bundleId && (id === ipa.bundleId + "." + teamId
              || await confirm(ipa.displayName, t("install_adopt") + "\n" + id))) known.add(id);
          }
          if (known.size === 1) {
            request.bundleId = [...known][0];
            request.allowBundleChange = false;
          }
        }
        plan.request = request;
        plan.bundleId = request.bundleId;
      }
    } catch (error) {
      plan.error = String(error);
    }
  }

  // A read-only check covers the union of App IDs and devices, including shared IDs.
  const applePlans = plans.filter((p) => db.appleId && p.request && !p.error);
  if (applePlans.length && !cancelled()) {
    const check = async (batch: Plan[]) => {
      const ids = await withSession(() => api.checkAppleBatch(batch.map((plan) => plan.request!)));
      if (ids.length !== batch.length || ids.some((id) => !id)) throw new Error(t("readiness_failed"));
      if (batch.some((plan, i) => plan.destinationChoice && ids[i] !== plan.request!.bundleId)) throw new Error(t("check_profile_bundle"));
      batch.forEach((plan, i) => { plan.bundleId = ids[i]; });
    };
    try {
      try { await check(applePlans); }
      catch (error) {
        const extended = applePlans.filter((plan) => plan.request!.extensionSuffixes.length);
        if (!String(error).includes("APPLE_QUOTA: App ID limit") || !extended.length) throw error;
        const names = extended.map((plan) => `${plan.item.ipa.displayName}: ${keptPlugins(plan.item).map((p) => p.name).join(", ")}`);
        if (!await confirm(t("guide_run_queue"), `${context.explain(error)}\n\n${t("install_drop_extensions")}\n${names.join("\n")}`)) throw error;
        // Later items in the queue give up their extensions first.
        let failure: unknown = error;
        for (const plan of extended.reverse()) {
          const options = { ...plan.item.options, keepAllPlugins: false, keepPlugins: [] };
          plan.item = { ...plan.item, options };
          const { capabilities } = plan.request!;
          plan.request = { ...plan.request!, extensionSuffixes: [], richNotifications: false,
            capabilities: capabilities && { main: capabilities.main, extensions: {} } };
          update(plan.item.jobId, { options });
          try { await check(applePlans); failure = null; break; }
          catch (next) { failure = next; if (!String(next).includes("APPLE_QUOTA: App ID limit")) break; }
        }
        if (failure) throw failure;
      }
    } catch (error) {
      const deviceError = /APPLE_QUOTA: Personal Team device|on Apple Developer\. Check its registration/.test(String(error));
      const canSplit = applePlans.length > 1 || (deviceError && applePlans[0].targets.length > 1);
      if (canSplit && (deviceError || String(error).includes("APPLE_QUOTA:"))
        && await confirm(t("guide_run_queue"), context.explain(error) + "\n\n" + t("install_priority"))) {
        const accepted: Plan[] = [];
        for (const plan of applePlans) {
          if (deviceError && plan.targets.length > 1 && !plan.exportOnly) {
            const eligible: string[] = [];
            for (const udid of plan.targets) {
              plan.request!.deviceUdids = [...eligible, udid];
              try { await check([...accepted, plan]); eligible.push(udid); }
              catch (failure) { plan.retained.push(localFailure(udid, String(failure))); }
            }
            plan.request!.deviceUdids = plan.targets = eligible;
            if (eligible.length) accepted.push(plan);
          } else {
            try { await check([...accepted, plan]); accepted.push(plan); }
            catch (failure) { plan.error = String(failure); }
          }
        }
      } else {
        for (const plan of applePlans) plan.error = String(error);
      }
    }
  }

  for (const udid of new Set(plans.flatMap((p) => p.error || p.exportOnly ? [] : p.targets))) {
    if (cancelled()) break;
    await readApps(udid);
  }
  const destinations = new Map<string, number>();
  for (const plan of plans) {
    if (plan.error || plan.exportOnly) continue;
    for (const id of plan.targets) {
      const key = id + ":" + plan.bundleId.toLowerCase();
      destinations.set(key, (destinations.get(key) ?? 0) + 1);
    }
  }
  const slots = new Map<string, number>();
  for (const plan of plans) {
    if (plan.error || plan.exportOnly || cancelled()) continue;
    const { item, bundleId } = plan;
    const { ipa, options } = item;
    const version = (options.signingMode !== "normal_install" && options.customVersion) || ipa.version;
    for (const udid of [...plan.targets]) {
      const device = devices.find((d) => d.udid === udid)!;
      const title = [ipa.displayName, device.name, udid.slice(-6)].join(" · ");
      const installed = apps.get(udid);
      const current = installed?.find((a) => a.bundleId === bundleId);
      const identity = udid + ":" + bundleId.toLowerCase();
      const block = (message: string) => {
        plan.targets = plan.targets.filter((id) => id !== udid);
        plan.retained.push(localFailure(udid, message));
      };
      if ((destinations.get(identity) ?? 0) > 1) {
        block(t("install_duplicate_id"));
        continue;
      }
      const previous = results[item.jobId]?.devices.find((d) => d.udid === udid);
      if ((previous?.verifyFirst || history.some((r) => r.udid === udid && r.bundleId === bundleId
        && (r.status === "pending" || r.status === "uncertain"))) && !await confirm(title, t("install_verify_confirm"))) {
        block(t("install_uncertain"));
        continue;
      }
      const signingTeam = !wantsProfile(options) ? null : item.manualSigning || !teamId
        ? db.profiles.find((profile) => profile.id === options.profileId)?.teamId : teamId;
      if (!options.keepNotifications && current?.teamId && signingTeam && current.teamId !== signingTeam) {
        block(t("install_previous_team"));
        continue;
      }
      const olderIds = history.filter((r) => r.udid === udid && r.status === "installed" && r.sourceBundleId === ipa.bundleId)
        .map((r) => r.bundleId);
      const original = installed?.find((a) => a.bundleId === ipa.bundleId || olderIds.includes(a.bundleId));
      if (!current && original && bundleId !== original.bundleId && options.bundleIdMode !== "custom" && !plan.destinationChoice) {
        const cannotUpdate = !options.keepNotifications && !canReuseInstalledBundle(original, signingTeam);
        const message = [cannotUpdate && t("install_overwrite_incompatible"), t("install_separate"), bundleId].filter(Boolean).join("\n");
        if (!await confirm(title, message, "install_copy")) {
          block(t("install_paused"));
          continue;
        }
      }
      if (current) {
        const delta = compareVersions(version, current.version);
        const build = compareVersions(ipa.buildNumber, current.buildNumber || "");
        const downgrade = delta === -1 || (delta === 0 && build === -1);
        // Reinstalling the same build is how an app about to expire is renewed.
        const expiring = history.some((r) => r.udid === udid && r.bundleId === bundleId && r.status === "installed"
          && !!r.expiresAt && Date.parse(r.expiresAt) <= Date.now() + 2 * 86_400_000);
        if ((downgrade || (delta === 0 && build === 0 && !expiring))
          && !await confirm(title, `${current.version} (${current.buildNumber}) → ${version} (${ipa.buildNumber})\n${t(downgrade ? "install_downgrade" : "install_again")}`)) {
          block(t("install_paused"));
          continue;
        }
      } else if (installed && personal && !item.manualSigning && wantsProfile(options)) {
        // iOS decides. Apps of other free teams count as well but cannot be told apart from paid ones.
        const used = slots.get(udid) ?? installed.filter((app) => app.developerSigned && app.teamId === teamId).length;
        if (used >= FREE_APP_LIMIT && !await confirm(title, t("install_limit"))) { block(t("install_paused")); continue; }
        slots.set(udid, used + 1);
      }
    }
  }

  for (const plan of plans) {
    const { item, retained, exportOnly, inputFingerprint } = plan;
    let { targets } = plan;
    const { ipa, jobId } = item;
    let options = item.options;
    let result: BatchJobResult = { jobId, error: null, devices: [], canRetry: false, retryUntil: null, outputIpa: null };
    if (cancelled()) break;
    try {
      await context.invalidate(jobId);
      if (plan.error) throw new Error(plan.error);
      if (targets.length || exportOnly) {
        let profile = db.profiles.find(({ id }) => id === options.profileId);
        if (plan.request) {
          update(jobId, { status: "running", stage: "apple", percent: 5, message: t("guide_apple") });
          const request = { ...plan.request, deviceUdids: targets };
          if (request.keepNotifications) {
            const own = new Set(targets.flatMap((udid) => (apps.get(udid) ?? [])
              .filter((app) => app.bundleId === plan.bundleId && !!teamId && app.teamId === teamId && !!app.applicationIdentifier)
              .map((app) => app.applicationIdentifier!.split(".").slice(1).join("."))));
            if (own.size === 1) request.notificationAppId = [...own][0];
          }
          if (db.appleId) {
            request.bundleId = plan.bundleId;
            request.allowBundleChange = false;
          }
          const prepared = await withSession(() => api.ascPrepareSigning(request));
          const { certificate } = prepared;
          profile = prepared.profile;
          if (teamId && (certificate.teamId && teamId !== certificate.teamId || profile.teamId && teamId !== profile.teamId)) {
            throw new Error(t("install_previous_team"));
          }
          const keepsId = options.keepNotifications;
          if ((db.appleId || plan.destinationChoice) && !keepsId && profile.bundleIdPattern !== plan.bundleId) throw new Error(t("check_profile_bundle"));
          options = { ...options, keychainIdentity: null, certId: certificate.id, profileId: profile.id };
          if (!keepsId && profile.bundleIdPattern !== ipa.bundleId) {
            options.bundleIdMode = "custom";
            options.customBundleId = profile.bundleIdPattern;
          }
          update(jobId, { options });
          const issues = await api.preflightJob(ipa, options, targets);
          if (issues.length) throw new Error(issues.map(issueMessage).join("\n"));
        }
        if (plan.destinationChoice) {
          const [udid] = targets;
          const liveApps = await api.listDeviceApps(udid).catch(() => undefined);
          if (!liveApps) throw new Error(t("install_destination_changed"));
          const current = liveApps.find((app) => app.bundleId === plan.bundleId);
          if (plan.destinationChoice === "separate") {
            if (current) throw new Error(t("install_destination_changed"));
          } else {
            const previous = apps.get(udid)?.find((app) => app.bundleId === plan.bundleId);
            if (!current || !previous || current.version !== previous.version || current.buildNumber !== previous.buildNumber) {
              throw new Error(t("install_destination_changed"));
            }
            if ((current.teamId && current.teamId !== (profile?.teamId || teamId))
              || (current.applicationIdentifier && current.applicationIdentifier !== profile?.appId)) {
              throw new Error(t("install_overwrite_incompatible"));
            }
          }
        }
        // iOS only updates an app signed with the same App ID. The first switch has to replace it.
        const replaceUdids: string[] = [];
        if (options.keepNotifications && !exportOnly && profile && !profile.isWildcard) {
          for (const udid of targets) {
            const current = apps.get(udid)?.find((app) => app.bundleId === plan.bundleId);
            if (!current?.applicationIdentifier || current.applicationIdentifier === profile.appId) continue;
            const title = [ipa.displayName, devices.find((d) => d.udid === udid)?.name].filter(Boolean).join(" · ");
            if (await confirm(title, `${current.name} ${current.version} · ${current.bundleId}\n\n${t("push_replace")}`)) replaceUdids.push(udid);
            else retained.push(localFailure(udid, t("push_replace_declined")));
          }
          const declined = new Set(retained.map((device) => device.udid));
          targets = targets.filter((udid) => !declined.has(udid));
        }
        if (cancelled()) throw new Error(t("install_paused"));
        if (targets.length || exportOnly) {
          const [outcome] = await api.runBatchJobs([{ jobId, ipaPath: ipa.path, options, deviceUdids: targets, inputFingerprint,
            ...(replaceUdids.length && { replaceUdids }) }]);
          if (!outcome) throw new Error(t("install_uncertain"));
          result = outcome;
        }
      }
    } catch (error) {
      result.error = String(error);
    }
    if (result.error && !exportOnly) {
      for (const id of targets) {
        if (!result.devices.some((d) => d.udid === id) && !retained.some((d) => d.udid === id)) {
          result.devices.push(localFailure(id, result.error));
        }
      }
    }
    const combined = combineResults(result, retained);
    context.publish(combined);
    completed.push(combined);
  }
  return completed;
}
