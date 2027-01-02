import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type {
  AppDatabase,
  AppleIdAnswer,
  AppleIdConfig,
  AppleQuota,
  DeviceSync,
  AppPreset,
  AscConfig,
  AscDevice,
  BatchJobRequest,
  BatchJobResult,
  DeviceInfo,
  DeviceScan,
  GithubLocalBuildRequest,
  GithubReleaseInfo,
  InstalledAppInfo,
  InstallGuidance,
  IpaInfo,
  PlatformInfo,
  PreflightIssue,
  PrepareAppleSigningRequest,
  ValidatedInputs,
  SigningOptions,
  TweakItem,
  VaultCertificate,
  VaultProfile,
} from "../types";

export const api = {
  getPlatformInfo: () => invoke<PlatformInfo>("get_platform_info"),
  getDatabase: () => invoke<AppDatabase>("get_database"),
  inspectIpa: (path: string) => invoke<IpaInfo>("inspect_ipa_file", { path }),
  listKeychainCerts: () => invoke<VaultCertificate[]>("list_keychain_certs"),
  importCertificate: (path: string, password: string) =>
    invoke<VaultCertificate>("import_certificate", { path, password }),
  removeCertificate: (id: string) => invoke<void>("remove_certificate", { id }),
  importProfile: (path: string) => invoke<VaultProfile>("import_profile", { path }),
  removeProfile: (id: string) => invoke<void>("remove_profile", { id }),
  savePreset: (preset: AppPreset) => invoke<AppPreset>("save_preset", { preset }),
  removePreset: (id: string) => invoke<void>("remove_preset", { id }),
  importHookFramework: (path: string) => invoke<string>("import_hook_framework", { path }),
  inspectTweakRuntime: (tweaks: TweakItem[]) => invoke<boolean>("inspect_tweak_runtime", { tweaks }),

  listDevices: () => invoke<DeviceInfo[]>("list_connected_devices"),
  scanInstallDevices: () => invoke<DeviceScan>("scan_install_devices"),
  listDeviceApps: (udid: string) => invoke<InstalledAppInfo[]>("list_device_apps", { udid }),
  uninstallDeviceApp: (udid: string, bundleId: string) =>
    invoke<void>("uninstall_device_app", { udid, bundleId }),
  readDeviceSyslog: (udid: string, maxLines = 100) =>
    invoke<string[]>("read_device_syslog", { udid, maxLines }),

  preflightJob: (ipa: IpaInfo, options: SigningOptions, deviceUdids: string[]) =>
    invoke<PreflightIssue[]>("preflight_job", { ipa, options, deviceUdids }),
  validateInputs: (ipa: IpaInfo, options: SigningOptions, deviceUdids: string[]) =>
    invoke<ValidatedInputs>("validate_inputs", { ipa, options, deviceUdids }),
  checkAppleBatch: (requests: PrepareAppleSigningRequest[]) =>
    invoke<string[]>("check_apple_batch", { requests }),
  appleQuota: () => invoke<AppleQuota>("apple_quota"),
  syncHistory: (udid: string) => invoke<DeviceSync>("sync_history", { udid }),
  invalidateRetry: (jobId: string) => invoke<void>("invalidate_retry", { jobId }),
  installGuidance: (ipa: IpaInfo, options: SigningOptions, deviceUdids: string[], suggestPair: boolean) =>
    invoke<InstallGuidance>("install_guidance", { ipa, options, deviceUdids, suggestPair }),
  runBatchJobs: (jobs: BatchJobRequest[]) => invoke<BatchJobResult[]>("run_batch_jobs", { jobs }),
  retryInstallation: (jobId: string, deviceUdids: string[], replace: boolean) =>
    invoke<BatchJobResult>("retry_installation", { jobId, deviceUdids, replace }),

  appleIdLogin: (email: string, password: string, remember: boolean) =>
    invoke<AppleIdConfig>("apple_id_login", { email, password, remember }),
  appleIdAnswer: (id: string, answer: AppleIdAnswer) => invoke<void>("apple_id_answer", { id, answer }),
  appleIdCancel: () => invoke<void>("apple_id_cancel"),
  appleIdSelectTeam: (teamId: string) => invoke<void>("apple_id_select_team", { teamId }),
  appleSignOut: () => invoke<void>("apple_sign_out"),
  saveAscConfig: (issuerId: string, keyId: string, privateKeyPath: string, teamId?: string) =>
    invoke<AscConfig>("save_asc_config", {
      issuerId,
      keyId,
      privateKeyPath,
      teamId: teamId ?? null,
    }),
  ascListDevices: () => invoke<AscDevice[]>("asc_list_devices"),
  ascRegisterDevice: (name: string, udid: string) =>
    invoke<AscDevice>("asc_register_device", { name, udid }),
  ascPrepareSigning: (request: PrepareAppleSigningRequest) =>
    invoke<{ certificate: VaultCertificate; profile: VaultProfile }>("asc_prepare_signing", { request }),

  setAutoCleanup: (enabled: boolean) => invoke<void>("set_auto_cleanup", { enabled }),
  clearCacheDirs: () => invoke<number>("clear_cache_dirs"),
  githubFetchRelease: (repoOrUrl: string) =>
    invoke<GithubReleaseInfo>("github_fetch_release", { repoOrUrl }),
  githubBuildIpaLocal: (request: GithubLocalBuildRequest) =>
    invoke<string>("github_build_ipa_local", { request }),
};

export async function pickFiles(options: {
  title: string;
  multiple?: boolean;
  directory?: boolean;
  filters?: { name: string; extensions: string[] }[];
}): Promise<string[]> {
  const result = await open({
    title: options.title,
    multiple: options.multiple ?? false,
    directory: options.directory ?? false,
    filters: options.filters,
  });
  if (!result) return [];
  return Array.isArray(result) ? result : [result];
}

export function ipaFileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}
