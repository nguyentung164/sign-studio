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
  deviceFamilies: number[];
  expandedSize: number;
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
  /** Load this library in app extensions too. Unset means decide by name. */
  intoExtensions?: boolean | null;
}

/** Sideload fixes such as zxPluginsInject must also run inside the notification extension. */
export const loadsInExtensions = (tweak: TweakItem) =>
  tweak.kind === "dylib" && (tweak.intoExtensions ?? /pluginsinject/i.test(tweak.name));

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
  /** Keep the original Bundle ID and sign with an App ID that has push rights, so notifications arrive. */
  keepNotifications?: boolean;
}

export interface BatchJobRequest {
  /** Devices where the user agreed to remove the app that iOS cannot update. */
  replaceUdids?: string[];
  jobId: string;
  ipaPath: string;
  inputFingerprint: string;
  options: SigningOptions;
  deviceUdids: string[];
}

export interface DeviceInstallResult {
  udid: string;
  /** Local validation failures do not belong to the signed-file retry lease. */
  preflight?: boolean;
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

/** What Apple reports for the connected team. Limits are null when Apple does not state one. */
export interface AppleQuota {
  personal: boolean;
  maxAppIds: number | null;
  availableAppIds: number | null;
  registeredDevices: number;
  appIds: { identifier: string; name: string; expiresAt: string | null }[];
}

export interface DeviceSync {
  presence: { id: string; state: "present" | "changed" | "missing" }[];
  teamApps: number;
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
  code: "target_missing" | "ipa_encrypted" | "ipa_invalid" | "bundle_invalid" | "cert_expired" | "cert_missing"
    | "target_model" | "target_space"
    | "profile_missing" | "profile_expired" | "profile_store" | "profile_bundle" | "profile_team"
    | "profile_type" | "profile_cert" | "profile_device" | "profile_push" | "target_unpaired" | "target_os";
  detail: string | null;
}

/**
 * True when SignStudio can prepare the signing pair with Apple: nothing else is missing, and the
 * pair is either missing or due for renewal.
 */
export function canSignAutomatically(
  mode: SigningMode, issues: PreflightIssue[] | null, appleConnected: boolean, deviceCount: number, renewalDue: boolean,
): boolean {
  return appleConnected && deviceCount > 0 && (mode === "certificate_sign" || mode === "export_ipa")
    && !!issues && (issues.length > 0 || renewalDue)
    && issues.every(({ code }) => code.startsWith("cert_") || code.startsWith("profile_"));
}

const DAY = 24 * 60 * 60 * 1000;

/**
 * Use the actual expiry. Team profile names vary by account and locale.
 * Apple issues a fresh 7-day profile to free teams on request, so reinstalling should start a new period.
 */
export function profileRenewalDue(profile: VaultProfile | undefined, personal = false): boolean {
  return !!profile && profile.profileType === "Development"
    && Date.parse(profile.expiresAt) <= Date.now() + (personal ? 6 : 2) * DAY;
}

export function isPersonalTeam(appleId: AppleIdConfig | null): boolean {
  const team = appleId?.teams.find(({ id }) => id === appleId.teamId);
  return team?.personal ?? !!team?.name?.includes("(Personal Team)");
}

export interface QueueItem {
  manualSigning?: boolean;
  /** Whether this IPA is selected to run in the queue batch. Defaults to true. */
  enabled?: boolean;
  jobId: string;
  ipa: IpaInfo;
  /** All distinct IPA files queued under this Bundle ID, including the active `ipa`. */
  variants?: IpaInfo[];
  options: SigningOptions;
  status: "queued" | "running" | "success" | "error";
  stage: string;
  percent: number;
  message: string;
  outputIpa: string | null;
}

export type IpaImportDuplicate =
  | { jobId: string; kind: "same_path"; path: string }
  | { jobId: string; kind: "same_bundle"; ipa: IpaInfo };

export interface IpaImportReport {
  id: number;
  added: number;
  duplicates: IpaImportDuplicate[];
  failures: { path: string; error: string }[];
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
  freeBytes?: number | null;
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
  developerSigned?: boolean | null;
  buildNumber: string;
  teamId: string | null;
  applicationIdentifier: string | null;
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

export interface AppleIdConfig {
  email: string;
  teamId: string;
  teams: { id: string; name: string; personal?: boolean | null }[];
}

export type AppleIdPromptEvent = { id: string } & (
  | {
      kind: "two_factor";
      sms: boolean;
      chooseMethod: boolean;
      numbers: { id: number; lastDigits: string }[];
      selectedNumber: number | null;
      lastError: string | null;
    }
  | { kind: "certificate_limit"; certificates: { serial: string; name: string; machineName: string }[] }
);

export type AppleIdAnswer =
  | { type: "code"; code: string }
  | { type: "sms"; numberId: number }
  | { type: "devices" | "resend" | "cancel" }
  | { type: "revoke"; serials: string[] };

/** Returned instead of a message when the Apple ID session ended and no password is saved. */
export const APPLE_ID_LOGIN_REQUIRED = "APPLE_ID_LOGIN_REQUIRED";

export interface AscDevice {
  id: string;
  name: string;
  udid: string;
  platform: string;
  status: string;
  model: string;
}

export interface SigningCapabilities {
  main: Record<string, unknown>;
  extensions: Record<string, Record<string, unknown>>;
}

export interface ValidatedInputs {
  fingerprint: string;
  capabilities: SigningCapabilities;
  profileMissingCapabilities: boolean;
}

export interface PrepareAppleSigningRequest {
  capabilities?: SigningCapabilities;
  renewal?: boolean;
  /** App ID of the installed copy, so an update keeps its data. */
  notificationAppId?: string;
  keepNotifications?: boolean;
  extensionSuffixes: string[];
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
  appleId: AppleIdConfig | null;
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
