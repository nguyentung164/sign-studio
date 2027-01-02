use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInfo {
    pub name: String,
    pub path_in_app: String,
    pub bundle_id: String,
    pub extension_point: String,
    pub category: String, // "notification_service" | "notification_content" | "safari" | "share" | "widget" | "other"
    pub is_notification: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IpaInfo {
    #[serde(default)]
    pub source_hash: Option<String>,
    #[serde(default)]
    pub device_families: Vec<u64>,
    #[serde(default)]
    pub expanded_size: u64,
    pub path: String,
    pub file_name: String,
    pub file_size: u64,
    pub app_name: String,
    pub display_name: String,
    pub bundle_id: String,
    pub version: String,
    pub build_number: String,
    pub min_ios_version: String,
    pub executable_name: String,
    pub icon_base64: Option<String>,
    pub is_encrypted: bool,
    #[serde(default)]
    pub embedded_profile: Option<EmbeddedInstallProfile>,
    pub has_watch_app: bool,
    pub file_sharing_enabled: bool,
    pub supported_devices: Vec<String>,
    pub plugins: Vec<PluginInfo>,
    pub dylibs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedInstallProfile {
    /// Application identifier including its prefix, as granted to the signed app.
    #[serde(default)]
    pub app_id: String,
    #[serde(default)]
    pub aps_environment: Option<String>,
    pub bundle_id_pattern: String,
    pub profile_type: String,
    pub provisioned_devices: Vec<String>,
    pub expires_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SigningMode {
    CertificateSign,
    NormalInstall,
    AdHocSign,
    ExportIpa,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BundleIdMode {
    PreserveOriginal,
    Custom,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HookFramework {
    None,
    Auto,
    ElleKit,
    CydiaSubstrate,
    Substitute,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TweakItem {
    pub path: String,
    pub name: String,
    pub kind: String, // "deb" | "dylib" | "framework" | "zip"
    /// Load this library in app extensions too. Sideload fixes need it to keep notification previews working.
    #[serde(default)]
    pub into_extensions: Option<bool>,
}

impl TweakItem {
    pub fn loads_in_extensions(&self) -> bool {
        self.into_extensions.unwrap_or_else(|| self.name.to_ascii_lowercase().contains("pluginsinject"))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SigningOptions {
    pub signing_mode: SigningMode,
    pub cert_id: Option<String>,
    pub keychain_identity: Option<String>,
    pub profile_id: Option<String>,
    pub bundle_id_mode: BundleIdMode,
    pub custom_bundle_id: Option<String>,
    pub custom_display_name: Option<String>,
    pub custom_version: Option<String>,
    pub custom_min_ios: Option<String>,
    pub custom_icon_path: Option<String>,
    pub enable_file_sharing: bool,
    pub remove_supported_devices: bool,
    pub remove_watch_app: bool,
    pub keep_plugins: Vec<String>, // list of plugin folder names to keep
    pub keep_all_plugins: bool,
    pub fix_keychain_groups: bool,
    pub ignore_preflight_errors: bool,
    pub tweaks: Vec<TweakItem>,
    pub hook_framework: HookFramework,
    pub sideload_spoofer: bool,
    pub output_dir: Option<String>,
    pub upload_chunk_mb: u32,
    #[serde(default)]
    pub auto_replace_mismatched: bool,
    /// Keep the original Bundle ID and sign with a distribution profile of another App ID that has push rights.
    #[serde(default)]
    pub keep_notifications: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchJobRequest {
    /// Devices where the user agreed to remove an app that iOS cannot update.
    #[serde(default)]
    pub replace_udids: Vec<String>,
    pub input_fingerprint: String,
    pub job_id: String,
    pub ipa_path: String,
    pub options: SigningOptions,
    pub device_udids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultCertificate {
    pub id: String,
    pub name: String,
    pub common_name: String,
    pub team_id: String,
    pub cert_type: String, // "Distribution" | "Development" | "Other"
    pub expires_at: String,
    pub days_left: i64,
    pub p12_path: String,
    #[serde(default, rename = "password", skip_serializing_if = "Option::is_none")]
    pub(crate) legacy_password: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) key_credential: Option<String>,
    #[serde(default)]
    pub fingerprint_sha256: String,
    pub sha1: String,
    pub source: String, // "p12" | "keychain"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultProfile {
    pub id: String,
    pub name: String,
    pub uuid: String,
    pub file_path: String,
    pub team_id: String,
    pub team_name: String,
    pub app_id: String,
    pub bundle_id_pattern: String,
    pub is_wildcard: bool,
    pub profile_type: String, // "Ad Hoc" | "Development" | "Enterprise" | "App Store"
    pub aps_environment: Option<String>,
    pub app_groups: Vec<String>,
    pub communication_notifications: bool,
    pub time_sensitive_notifications: bool,
    pub get_task_allow: bool,
    pub provisioned_devices: Vec<String>,
    #[serde(default)]
    pub certificate_fingerprints: Vec<String>,
    pub expires_at: String,
    pub days_left: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub free_bytes: Option<u64>,
    pub udid: String,
    pub name: String,
    pub model: String,
    pub ios_version: String,
    pub connection: String, // "USB" | "Wi-Fi" | "USB + Wi-Fi"
    pub transport: String,  // "usbmuxd" | "devicectl"
    pub battery_level: Option<i32>,
    pub paired: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledAppInfo {
    pub build_number: String,
    pub team_id: Option<String>,
    pub application_identifier: Option<String>,
    pub developer_signed: Option<bool>,
    pub bundle_id: String,
    pub name: String,
    pub version: String,
    pub app_type: String, // "User" | "System"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppPreset {
    pub id: String,
    pub name: String,
    pub match_bundle_id: String,
    pub options: SigningOptions,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AscConfig {
    pub issuer_id: String,
    pub key_id: String,
    pub private_key_path: String,
    pub team_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) key_credential: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppleTeam {
    #[serde(default)]
    pub personal: Option<bool>,
    pub id: String,
    pub name: String,
}

/// The signed-in Apple ID. Its session and password are kept in the system credential store.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppleIdConfig {
    pub email: String,
    pub team_id: String,
    pub teams: Vec<AppleTeam>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AscDevice {
    pub id: String,
    pub name: String,
    pub udid: String,
    pub platform: String,
    pub status: String,
    pub model: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AscCertificate {
    pub id: String,
    pub name: String,
    pub display_name: String,
    pub certificate_type: String,
    pub expiration_date: String,
    pub fingerprint_sha256: String,
    #[serde(skip)]
    pub(crate) certificate_content: Option<Vec<u8>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePushProfileRequest {
    pub app_name: String,
    pub bundle_id: String,
    pub app_group_id: String,
    pub certificate_id: String,
    pub device_ids: Vec<String>,
    pub enable_push: bool,
    pub enable_communication: bool,
    pub enable_time_sensitive: bool,
    #[serde(default)]
    pub push_optional: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareAppleSigningRequest {
    #[serde(default)]
    pub(crate) capabilities: crate::capabilities::SigningCapabilities,
    /// App ID of the copy on the device. Signing with it again updates that copy and keeps its data.
    #[serde(default)]
    pub notification_app_id: Option<String>,
    #[serde(default)]
    pub keep_notifications: bool,
    #[serde(default)]
    pub extension_suffixes: Vec<String>,
    #[serde(default)]
    pub renewal: bool,
    pub app_name: String,
    pub bundle_id: String,
    pub device_udids: Vec<String>,
    pub preferred_cert_id: Option<String>,
    /// Sign with a team-specific Bundle ID when Apple refuses the original one.
    pub allow_bundle_change: bool,
    pub rich_notifications: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedAppleSigning {
    pub certificate: VaultCertificate,
    pub profile: VaultProfile,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubAssetInfo {
    pub name: String,
    pub size: u64,
    pub download_url: String,
    pub kind: String, // "deb" | "zip" | "ipa" | "dylib" | "other"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubReleaseInfo {
    pub repo: String,
    pub tag_name: String,
    pub name: String,
    pub published_at: String,
    pub html_url: String,
    pub body: String,
    pub assets: Vec<GithubAssetInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubLocalBuildRequest {
    pub base_ipa_path: Option<String>,
    pub base_ipa_url: Option<String>,
    pub asset_urls: Vec<String>,
    pub output_name: Option<String>,
    pub include_safari_extension: bool,
    pub hook_framework: HookFramework,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEvent {
    pub timestamp: String,
    pub level: String, // "info" | "success" | "warn" | "error" | "debug"
    pub job_id: Option<String>,
    pub stage: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobProgressEvent {
    pub job_id: String,
    pub status: String, // "queued" | "running" | "success" | "error"
    pub stage: String,
    pub percent: u8,
    pub message: String,
    pub output_ipa: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppDatabase {
    pub certificates: Vec<VaultCertificate>,
    pub profiles: Vec<VaultProfile>,
    pub presets: Vec<AppPreset>,
    pub asc_config: Option<AscConfig>,
    #[serde(default)]
    pub apple_id: Option<AppleIdConfig>,
    #[serde(default = "default_true")]
    pub auto_cleanup_after_install: bool,
    #[serde(default, skip_deserializing)]
    pub credential_migration_pending: bool,
}

impl Default for AppDatabase {
    fn default() -> Self {
        Self {
            certificates: Vec::new(),
            profiles: Vec::new(),
            presets: Vec::new(),
            asc_config: None,
            apple_id: None,
            auto_cleanup_after_install: true,
            credential_migration_pending: false,
        }
    }
}
