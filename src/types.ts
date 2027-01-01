export interface PluginInfo {
  name: string;
  pathInApp: string;
  bundleId: string;
  extensionPoint: string;
  category: string;
  isNotification: boolean;
}

export interface IpaInfo {
  path: string;
  fileName: string;
  fileSize: number;
  appName: string;
  displayName: string;
  bundleId: string;
  version: string;
  buildNumber: string;
  minIosVersion: string;
  executableName: string;
  iconBase64: string | null;
  isEncrypted: boolean;
  embeddedProfile?: { bundleIdPattern: string; profileType: string; provisionedDevices: string[]; expiresAt: string } | null;
  hasWatchApp: boolean;
  fileSharingEnabled: boolean;
  supportedDevices: string[];
  plugins: PluginInfo[];
  dylibs: string[];
}

export type SigningMode = "certificate_sign" | "normal_install" | "ad_hoc_sign" | "export_ipa";
export type BundleIdMode = "preserve_original" | "custom";
export type HookFramework = "none" | "auto" | "elle_kit" | "cydia_substrate" | "substitute";

export interface TweakItem {
  path: string;
  name: string;
  kind: string;
}

export interface SigningOptions {
  signingMode: SigningMode;
  certId: string | null;
  keychainIdentity: string | null;
  profileId: string | null;
  bundleIdMode: BundleIdMode;
  customBundleId: string | null;
  customDisplayName: string | null;
  customVersion: string | null;
  customMinIos: string | null;
  customIconPath: string | null;
  enableFileSharing: boolean;
  removeSupportedDevices: boolean;
  removeWatchApp: boolean;
  keepPlugins: string[];
  keepAllPlugins: boolean;
  fixKeychainGroups: boolean;
  ignorePreflightErrors: boolean;
  tweaks: TweakItem[];
  hookFramework: HookFramework;
  sideloadSpoofer: boolean;
  outputDir: string | null;
  uploadChunkMb: number;
  autoReplaceMismatched: boolean;
}

export interface BatchJobRequest {
  jobId: string;
  ipaPath: string;
  options: SigningOptions;
  deviceUdids: string[];
}

export interface DeviceInstallResult {
  udid: string;
  error: string | null;
  conflict: boolean;
  verifyFirst: boolean;
  stoppedAt?: DeviceProgress | null;
}

export type DeviceProgress =
  | { stage: "waiting" | "connecting" | "core_device" | "removing" | "done" | "failed" }
  | { stage: "uploading"; sentBytes: number; totalBytes: number }
  | { stage: "installing"; percent: number | null };

export interface DeviceProgressEvent {
  jobId: string;
  udid: string;
  progress: DeviceProgress;
}

export interface InstallGuidance {
  directInstall: boolean;
  signingPair: { certId: string; profileId: string; certificate: string; profile: string } | null;
}

export interface DeviceScan {
  devices: DeviceInfo[];
  usbServiceAvailable: boolean;
}

export interface BatchJobResult {
  jobId: string;
  outputIpa: string | null;
  error: string | null;
  devices: DeviceInstallResult[];
  canRetry: boolean;
  retryUntil: string | null;
}

export interface PreflightIssue {
  code: "target_missing" | "ipa_encrypted" | "bundle_invalid" | "cert_expired" | "cert_missing"
    | "profile_missing" | "profile_expired" | "profile_store" | "profile_bundle" | "profile_team"
    | "profile_type" | "profile_cert" | "profile_device" | "target_unpaired" | "target_os";
  detail: string | null;
}

/** True when the only thing missing is a signing pair that SignStudio can prepare with Apple. */
export function canSignAutomatically(
  mode: SigningMode, issues: PreflightIssue[] | null, appleConnected: boolean, deviceCount: number,
): boolean {
  return appleConnected && deviceCount > 0 && (mode === "certificate_sign" || mode === "export_ipa")
    && !!issues?.length && issues.every(({ code }) => code.startsWith("cert_") || code.startsWith("profile_"));
}

export interface QueueItem {
  jobId: string;
  ipa: IpaInfo;
  options: SigningOptions;
  status: "queued" | "running" | "success" | "error";
  stage: string;
  percent: number;
  message: string;
  outputIpa: string | null;
}

export interface VaultCertificate {
  id: string;
  name: string;
  commonName: string;
  teamId: string;
  certType: string;
  expiresAt: string;
  daysLeft: number;
  p12Path: string;
  fingerprintSha256: string;
  sha1: string;
  source: "p12" | "imported_key" | "keychain" | "apple_api";
}

export interface VaultProfile {
  id: string;
  name: string;
  uuid: string;
  filePath: string;
  teamId: string;
  teamName: string;
  appId: string;
  bundleIdPattern: string;
  isWildcard: boolean;
  profileType: string;
  apsEnvironment: string | null;
  appGroups: string[];
  communicationNotifications: boolean;
  timeSensitiveNotifications: boolean;
  getTaskAllow: boolean;
  provisionedDevices: string[];
  expiresAt: string;
  daysLeft: number;
}

export interface DeviceInfo {
  udid: string;
  name: string;
  model: string;
  iosVersion: string;
  connection: string;
  transport: string;
  batteryLevel: number | null;
  paired: boolean;
}

export interface InstalledAppInfo {
  bundleId: string;
  name: string;
  version: string;
  appType: string;
}

export interface AppPreset {
  id: string;
  name: string;
  matchBundleId: string;
  options: SigningOptions;
  createdAt: string;
}

export interface AscConfig {
  issuerId: string;
  keyId: string;
  privateKeyPath: string;
  teamId: string | null;
}

export interface AscDevice {
  id: string;
  name: string;
  udid: string;
  platform: string;
  status: string;
  model: string;
}

export interface AscCertificate {
  id: string;
  name: string;
  displayName: string;
  certificateType: string;
  expirationDate: string;
}

export interface CreatePushProfileRequest {
  appName: string;
  bundleId: string;
  appGroupId: string;
  certificateId: string;
  deviceIds: string[];
  enablePush: boolean;
  enableCommunication: boolean;
  enableTimeSensitive: boolean;
}

export interface PrepareAppleSigningRequest {
  appName: string;
  bundleId: string;
  deviceUdids: string[];
  preferredCertId: string | null;
  allowBundleChange: boolean;
  richNotifications: boolean;
}

export interface GithubAssetInfo {
  name: string;
  size: number;
  downloadUrl: string;
  kind: string;
}

export interface GithubReleaseInfo {
  repo: string;
  tagName: string;
  name: string;
  publishedAt: string;
  htmlUrl: string;
  body: string;
  assets: GithubAssetInfo[];
}

export interface GithubLocalBuildRequest {
  baseIpaPath: string | null;
  baseIpaUrl: string | null;
  assetUrls: string[];
  outputName: string | null;
  includeSafariExtension: boolean;
  hookFramework: HookFramework;
}

export interface GithubWorkflowTriggerRequest {
  repo: string;
  workflowFile: string;
  gitRef: string;
  githubToken: string;
  inputs: Record<string, string>;
}

export interface GithubWorkflowRunInfo {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  htmlUrl: string;
  createdAt: string;
}

export interface AltStoreSource {
  id: string;
  name: string;
  url: string;
  appCount: number;
}

export interface AltStoreApp {
  name: string;
  bundleIdentifier: string;
  developerName: string;
  version: string;
  versionDate: string;
  subtitle: string;
  iconUrl: string;
  downloadUrl: string;
  size: number;
  sourceName: string;
}

export interface LogEvent {
  timestamp: string;
  level: "info" | "success" | "warn" | "error" | "debug";
  jobId: string | null;
  stage: string;
  message: string;
}

export interface JobProgressEvent {
  jobId: string;
  status: "queued" | "running" | "success" | "error";
  stage: string;
  percent: number;
  message: string;
  outputIpa: string | null;
}

export interface PlatformInfo {
  os: string;
  arch: string;
  dataDir: string;
  buildsDir: string;
  cachedFrameworks: string[];
  buildsSizeBytes: number;
  downloadsSizeBytes: number;
}

export interface AppDatabase {
  certificates: VaultCertificate[];
  profiles: VaultProfile[];
  presets: AppPreset[];
  ascConfig: AscConfig | null;
  altstoreSources: AltStoreSource[];
  githubToken: string | null;
  autoCleanupAfterInstall: boolean;
  credentialMigrationPending: boolean;
}

export function createDefaultSigningOptions(
  ipa?: IpaInfo,
  defaultCertId?: string | null,
  defaultProfileId?: string | null
): SigningOptions {
  const notifPlugins = ipa
    ? ipa.plugins.filter((p) => p.isNotification).map((p) => p.name)
    : [];
  return {
    signingMode: "certificate_sign",
    certId: defaultCertId ?? null,
    keychainIdentity: null,
    profileId: defaultProfileId ?? null,
    bundleIdMode: "preserve_original",
    customBundleId: ipa ? `${ipa.bundleId}.custom` : null,
    customDisplayName: null,
    customVersion: null,
    customMinIos: null,
    customIconPath: null,
    enableFileSharing: false,
    removeSupportedDevices: true,
    removeWatchApp: true,
    keepPlugins: notifPlugins,
    keepAllPlugins: false,
    fixKeychainGroups: true,
    ignorePreflightErrors: false,
    tweaks: [],
    hookFramework: "auto",
    sideloadSpoofer: false,
    outputDir: null,
    uploadChunkMb: 4,
    autoReplaceMismatched: false,
  };
}
