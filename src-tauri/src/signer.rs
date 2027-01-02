use crate::credentials;
use crate::models::{SigningMode, SigningOptions, VaultCertificate, VaultProfile};
use anyhow::{anyhow, Context, Result};
use apple_codesign::cryptography::{parse_pfx_data, InMemoryPrivateKey};
use apple_codesign::{SettingsScope, SigningSettings, UnifiedSigner};
use chrono::{DateTime, Utc};
use plist::{Dictionary, Value};
use rsa::pkcs8::EncodePrivateKey;
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use walkdir::WalkDir;
use x509_certificate::{signing::Sign, CapturedX509Certificate};
use zeroize::Zeroizing;

pub fn inspect_p12(path: &Path, password: &str, id: Option<String>) -> Result<VaultCertificate> {
    let bytes = fs::read(path).with_context(|| format!("Cannot read .p12 file: {:?}", path))?;
    let (cert, _key) = parse_pfx_data(&bytes, password)
        .map_err(|e| anyhow!("Invalid .p12 certificate or wrong password: {}", e))?;

    inspect_certificate(&cert, path, id, "p12")
}

pub fn p12_fingerprint(path: &Path, password: &str) -> Result<String> {
    let (cert, _) = parse_pfx_data(&fs::read(path)?, password)?;
    Ok(certificate_fingerprint(&cert))
}

pub fn read_unprotected_identity(path: &Path) -> Result<(CapturedX509Certificate, Zeroizing<Vec<u8>>)> {
    let (cert, key) = parse_pfx_data(&fs::read(path)?, "")?;
    let pkcs8 = key.to_pkcs8_der().map_err(|error| anyhow!("Cannot protect the imported signing key: {error}"))?;
    Ok((cert, Zeroizing::new(pkcs8.as_bytes().to_vec())))
}

pub fn certificate_fingerprint(cert: &CapturedX509Certificate) -> String {
    hex::encode_upper(Sha256::digest(cert.constructed_data()))
}

pub fn inspect_certificate(
    cert: &CapturedX509Certificate,
    path: &Path,
    id: Option<String>,
    source: &str,
) -> Result<VaultCertificate> {
    let common_name = cert
        .subject_common_name()
        .unwrap_or_else(|| "Unknown Certificate".to_string());

    let team_id = extract_team_id_from_subject(&common_name)
        .or_else(|| {
            cert.subject_name()
                .iter_attributes()
                .find(|a| a.typ.as_ref() == x509_certificate::rfc4519::OID_ORGANIZATIONAL_UNIT_NAME.as_ref())
                .and_then(|attr| attr.to_string().ok())
        })
        .unwrap_or_default();

    let cert_type = if common_name.contains("Distribution") {
        "Distribution".to_string()
    } else if common_name.contains("Development") || common_name.contains("Developer") {
        "Development".to_string()
    } else {
        "Other".to_string()
    };

    let not_after = cert.validity_not_after();
    let expires_at = not_after.to_rfc3339();
    let days_left = (not_after - Utc::now()).num_days();

    let fingerprint_sha256 = certificate_fingerprint(cert);
    let short_hash = fingerprint_sha256[..16].to_owned();

    let name = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| common_name.clone());

    Ok(VaultCertificate {
        id: id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
        name,
        common_name,
        team_id,
        cert_type,
        expires_at,
        days_left,
        p12_path: path.to_string_lossy().to_string(),
        legacy_password: None,
        key_credential: None,
        fingerprint_sha256,
        sha1: short_hash,
        source: source.to_owned(),
    })
}

fn extract_team_id_from_subject(cn: &str) -> Option<String> {
    let start = cn.rfind('(')?;
    let end = cn.rfind(')')?;
    if end > start + 1 {
        let candidate = cn[start + 1..end].trim();
        if candidate.len() == 10 && candidate.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Some(candidate.to_string());
        }
    }
    None
}

/// Pure-Rust `.mobileprovision` parser (extracts XML plist inside CMS SignedData — works on macOS & Windows).
pub fn parse_mobileprovision_plist(path: &Path) -> Result<Dictionary> {
    let raw = fs::read(path).with_context(|| format!("Cannot read mobileprovision: {:?}", path))?;
    parse_mobileprovision_bytes(&raw)
}

fn parse_mobileprovision_bytes(raw: &[u8]) -> Result<Dictionary> {
    let start_marker = b"<?xml";
    let end_marker = b"</plist>";

    let start = raw
        .windows(start_marker.len())
        .position(|w| w == start_marker)
        .or_else(|| raw.windows(b"<plist".len()).position(|w| w == b"<plist"))
        .ok_or_else(|| anyhow!("No XML plist payload found inside .mobileprovision"))?;

    let end_rel = raw[start..]
        .windows(end_marker.len())
        .position(|w| w == end_marker)
        .ok_or_else(|| anyhow!("Malformed plist inside .mobileprovision"))?;

    let xml_slice = &raw[start..start + end_rel + end_marker.len()];
    let val = Value::from_reader_xml(std::io::Cursor::new(xml_slice))
        .context("Failed parsing .mobileprovision XML plist")?;
    val.into_dictionary()
        .ok_or_else(|| anyhow!("Mobileprovision plist root is not a dictionary"))
}

pub fn inspect_mobileprovision(path: &Path, id: Option<String>) -> Result<VaultProfile> {
    let dict = parse_mobileprovision_plist(path)?;
    profile_from_plist(dict, path, id)
}

pub fn inspect_embedded_profile(bytes: &[u8]) -> Result<crate::models::EmbeddedInstallProfile> {
    let profile = profile_from_plist(parse_mobileprovision_bytes(bytes)?, Path::new("embedded.mobileprovision"), None)?;
    Ok(crate::models::EmbeddedInstallProfile {
        app_id: profile.app_id, aps_environment: profile.aps_environment,
        bundle_id_pattern: profile.bundle_id_pattern, profile_type: profile.profile_type,
        provisioned_devices: profile.provisioned_devices, expires_at: profile.expires_at,
    })
}

fn profile_from_plist(dict: Dictionary, path: &Path, id: Option<String>) -> Result<VaultProfile> {

    let name = get_str(&dict, "Name").unwrap_or_else(|| {
        path.file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "Provisioning Profile".into())
    });
    let uuid = get_str(&dict, "UUID").unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let team_name = get_str(&dict, "TeamName").unwrap_or_default();
    let team_id = dict
        .get("TeamIdentifier")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .and_then(|v| v.as_string())
        .map(|s| s.to_string())
        .unwrap_or_default();

    let ent = dict
        .get("Entitlements")
        .and_then(|v| v.as_dictionary())
        .ok_or_else(|| anyhow!("Entitlements missing in provisioning profile"))?;

    let app_id = get_str(ent, "application-identifier").unwrap_or_default();
    // Older teams can have an App ID prefix distinct from the team ID.
    let bundle_id_pattern = app_id.split_once('.').map_or(app_id.as_str(), |(_, identifier)| identifier).to_string();
    let is_wildcard = bundle_id_pattern.contains('*');

    let aps_environment = get_str(ent, "aps-environment");
    let get_task_allow = ent
        .get("get-task-allow")
        .and_then(|v| v.as_boolean())
        .unwrap_or(false);

    let app_groups = ent
        .get("com.apple.security.application-groups")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_string().map(|s| s.to_string()))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let communication_notifications = ent
        .get("com.apple.developer.usernotifications.communication")
        .and_then(|v| v.as_boolean())
        .unwrap_or(false);
    let time_sensitive_notifications = ent
        .get("com.apple.developer.usernotifications.time-sensitive")
        .and_then(|v| v.as_boolean())
        .unwrap_or(false);

    let provisioned_devices = dict
        .get("ProvisionedDevices")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_string().map(|s| s.to_string()))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let provisions_all = dict
        .get("ProvisionsAllDevices")
        .and_then(|v| v.as_boolean())
        .unwrap_or(false);

    let profile_type = if provisions_all {
        "Enterprise".to_string()
    } else if get_task_allow {
        "Development".to_string()
    } else if !provisioned_devices.is_empty() {
        "Ad Hoc".to_string()
    } else {
        "App Store".to_string()
    };

    let (expires_at, days_left) = if let Some(d) = dict.get("ExpirationDate").and_then(|v| v.as_date()) {
        let sys_time: std::time::SystemTime = d.into();
        let dt: DateTime<Utc> = sys_time.into();
        (dt.to_rfc3339(), (dt - Utc::now()).num_days())
    } else {
        (String::new(), 0)
    };

    Ok(VaultProfile {
        id: id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
        name,
        uuid,
        file_path: path.to_string_lossy().to_string(),
        team_id,
        team_name,
        app_id,
        bundle_id_pattern,
        is_wildcard,
        profile_type,
        aps_environment,
        app_groups,
        communication_notifications,
        time_sensitive_notifications,
        get_task_allow,
        provisioned_devices,
        certificate_fingerprints: profile_certificates(&dict),
        expires_at,
        days_left,
    })
}

/// Lists Apple signing identities from macOS Keychain (empty on Windows).
pub fn list_macos_keychain_identities() -> Vec<VaultCertificate> {
    #[cfg(target_os = "macos")]
    {
        use std::process::Command;
        let output = match Command::new("security")
            .args(["find-identity", "-v", "-p", "codesigning"])
            .output()
        {
            Ok(o) if o.status.success() => o,
            _ => return Vec::new(),
        };
        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut results = Vec::new();
        for line in stdout.lines() {
            let trimmed = line.trim();
            // Format: 1) <SHA1> "Apple Distribution: Name (TEAMID)"
            let parts: Vec<&str> = trimmed.splitn(3, ' ').collect();
            if parts.len() < 3 {
                continue;
            }
            let sha1 = parts[1].trim().to_string();
            let rest = parts[2].trim();
            if let (Some(q1), Some(q2)) = (rest.find('"'), rest.rfind('"')) {
                if q2 > q1 + 1 {
                    let cn = rest[q1 + 1..q2].to_string();
                    if !(cn.contains("Apple Distribution")
                        || cn.contains("Apple Development")
                        || cn.contains("iPhone Distribution")
                        || cn.contains("iPhone Developer"))
                    {
                        continue;
                    }
                    let team_id = extract_team_id_from_subject(&cn).unwrap_or_default();
                    let cert_type = if cn.contains("Distribution") {
                        "Distribution".to_string()
                    } else {
                        "Development".to_string()
                    };
                    results.push(VaultCertificate {
                        id: format!("keychain:{}", sha1),
                        name: format!("{} (macOS Keychain)", cn),
                        common_name: cn,
                        team_id,
                        cert_type,
                        expires_at: String::new(),
                        days_left: 365,
                        p12_path: String::new(),
                        legacy_password: None,
                        key_credential: None,
                        fingerprint_sha256: String::new(),
                        sha1,
                        source: "keychain".to_string(),
                    });
                }
            }
        }
        results
    }
    #[cfg(not(target_os = "macos"))]
    {
        Vec::new()
    }
}

fn original_entitlements(path: &Path) -> Result<Dictionary> {
    let info = Value::from_file(path.join("Info.plist"))?;
    let Some(name) = info.as_dictionary().and_then(|dict| get_str(dict, "CFBundleExecutable")) else {
        return Ok(Dictionary::new());
    };
    crate::ipa::validate_component(&name)?;
    let executable = path.join(name);
    let metadata = fs::symlink_metadata(&executable)?;
    anyhow::ensure!(metadata.is_file() && metadata.len() <= 1024 * 1024 * 1024,
        "Invalid executable: {}", executable.display());
    signed_entitlements(&fs::read(&executable)?)
}

/// Entitlements in the code signature of a Mach-O file. Empty when it has none.
pub fn signed_entitlements(bytes: &[u8]) -> Result<Dictionary> {
    let file = apple_codesign::MachFile::parse(bytes)?;
    for architecture in file.iter_macho() {
        let Some(signature) = architecture.code_signature()? else { continue };
        if let Some(xml) = signature.entitlements()? {
            return Ok(plist::from_bytes(xml.as_str().as_bytes())?);
        }
        if let Some(der) = signature.entitlements_der()? {
            return der.parse_der()?.into_dictionary().context("Expected an entitlement dictionary.");
        }
    }
    Ok(Dictionary::new())
}

/// A matching app/extension profile does not automatically grant every capability the source used.
fn apply_capabilities(
    bundle: &str,
    original: &Dictionary,
    grants: &Dictionary,
    output: &mut Dictionary,
    log: &dyn Fn(&str),
) -> Result<()> {
    let mut missing = Vec::new();
    for &key in crate::capabilities::RETAINED {
        let Some(requested) = original.get(key) else { continue };
        if output.get(key) == Some(requested) || requested.as_boolean() == Some(false) {
            continue;
        }
        if crate::capabilities::grants(grants.get(key), requested) {
            output.insert(key.into(), requested.clone());
        } else if let Some(capability) = crate::capabilities::required_name(key) {
            missing.push(capability);
        } else {
            log(&format!("Warning: {bundle} cannot retain {key}. Related features may be unavailable."));
        }
    }
    if !missing.is_empty() {
        return Err(crate::capabilities::missing_error(bundle, &missing));
    }
    Ok(())
}

/// How a target relates to the App ID in its profile.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Target {
    /// Bundle ID and App ID are the same.
    OwnId,
    /// The app keeps its original Bundle ID and is signed with the App ID that has push rights.
    NotificationApp,
    NotificationExtension,
}

/// Each target gets the concrete application identifier and rights granted by its own profile.
fn build_entitlements_xml(
    app_dir: &Path,
    profile: &VaultProfile,
    fix_keychain_groups: bool,
    pre_read_keychain_groups: &[String],
    target: Target,
    log: &dyn Fn(&str),
) -> Result<String> {
    let bundle = bundle_identifier(app_dir)?;
    let (prefix, pattern) = profile.app_id.split_once('.').context("Invalid application identifier")?;
    let keep_notifications = target != Target::OwnId;
    anyhow::ensure!(keep_notifications || crate::preflight::matches_bundle(pattern, &bundle),
        "Bundle ID {bundle} is outside profile {}", profile.name);
    let concrete_app_id = if keep_notifications && !profile.is_wildcard { profile.app_id.clone() } else { format!("{prefix}.{bundle}") };
    let original = original_entitlements(app_dir).unwrap_or_else(|_| {
        log(&format!("Warning: unable to inspect original entitlements for {bundle}."));
        Dictionary::new()
    });
    let mut keychain_groups = vec![concrete_app_id.clone()];
    if fix_keychain_groups {
        let detected = if !pre_read_keychain_groups.is_empty() {
            pre_read_keychain_groups.to_vec()
        } else {
            original.get("keychain-access-groups").and_then(Value::as_array).into_iter().flatten()
                .filter_map(Value::as_string).filter_map(|group| group.split_once('.'))
                .filter(|(_, suffix)| *suffix != "*")
                .map(|(_, suffix)| format!("{prefix}.{suffix}")).collect()
        };
        for g in detected {
            if !keychain_groups.contains(&g) {
                keychain_groups.push(g);
            }
        }
        // Standard Meta / cross-app fallback groups if not already present
        for extra in [
            format!("{}.shared", profile.team_id),
            format!("{}.platformFamily", profile.team_id),
        ] {
            if !keychain_groups.contains(&extra) {
                keychain_groups.push(extra);
            }
        }
    }

    // Never invent shared groups that the selected provisioning profile does not grant.
    let plist = parse_mobileprovision_plist(Path::new(&profile.file_path))?;
    if let Some(groups) = plist.get("Entitlements").and_then(Value::as_dictionary)
        .and_then(|dict| dict.get("keychain-access-groups")).and_then(Value::as_array) {
        keychain_groups.retain(|group| groups.iter().filter_map(Value::as_string)
            .any(|pattern| crate::preflight::matches_bundle(pattern, group)));
    } else {
        keychain_groups.clear();
    }
    let mut main_dict = Dictionary::new();
    main_dict.insert("application-identifier".into(), Value::String(concrete_app_id));
    main_dict.insert(
        "com.apple.developer.team-identifier".into(),
        Value::String(profile.team_id.clone()),
    );
    main_dict.insert("get-task-allow".into(), Value::Boolean(profile.get_task_allow));
    if !keychain_groups.is_empty() {
        main_dict.insert("keychain-access-groups".into(),
            Value::Array(keychain_groups.into_iter().map(Value::String).collect()));
    }
    // Push rights belong to the app. Its extensions only need the shared group and keychain.
    let has_push_rights = target != Target::NotificationExtension;
    if let Some(aps) = profile.aps_environment.as_ref().filter(|_| has_push_rights) {
        main_dict.insert("aps-environment".into(), Value::String(aps.clone()));
    }
    if !profile.app_groups.is_empty() {
        main_dict.insert(
            "com.apple.security.application-groups".into(),
            Value::Array(profile.app_groups.iter().cloned().map(Value::String).collect()),
        );
    }
    if has_push_rights && profile.communication_notifications {
        main_dict.insert(
            "com.apple.developer.usernotifications.communication".into(),
            Value::Boolean(true),
        );
    }
    if has_push_rights && profile.time_sensitive_notifications {
        main_dict.insert(
            "com.apple.developer.usernotifications.time-sensitive".into(),
            Value::Boolean(true),
        );
    }

    let grants = plist.get("Entitlements").and_then(Value::as_dictionary)
        .context("Provisioning profile is missing entitlements")?;
    apply_capabilities(&bundle, &original, grants, &mut main_dict, log)?;
    let mut main_buf = Vec::new();
    Value::Dictionary(main_dict).to_writer_xml(&mut main_buf)?;
    Ok(String::from_utf8(main_buf)?)
}

pub fn read_original_keychain_groups(app_dir: &Path, new_team_id: &str) -> Vec<String> {
    #[cfg(target_os = "macos")]
    let mut out = Vec::new();
    #[cfg(not(target_os = "macos"))]
    let out = Vec::new();
    #[cfg(target_os = "macos")]
    {
        if let Ok(output) = std::process::Command::new("codesign")
            .args(["-d", "--entitlements", "-", "--xml"])
            .arg(app_dir)
            .output()
        {
            if let Ok(val) = Value::from_reader_xml(std::io::Cursor::new(&output.stdout)) {
                if let Some(arr) = val
                    .as_dictionary()
                    .and_then(|d| d.get("keychain-access-groups"))
                    .and_then(|v| v.as_array())
                {
                    for item in arr {
                        if let Some(s) = item.as_string() {
                            if let Some((_, suffix)) = s.split_once('.') {
                                if suffix != "*" {
                                    out.push(format!("{}.{}", new_team_id, suffix));
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app_dir, new_team_id);
    }
    out
}

pub fn profile_certificates(profile: &Dictionary) -> Vec<String> {
    profile.get("DeveloperCertificates")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_data)
        .flat_map(|der| [
            hex::encode_upper(Sha256::digest(der)),
            hex::encode_upper(sha1::Sha1::digest(der)),
        ])
        .collect()
}

pub fn load_local_signing_identity(
    cert: &VaultCertificate,
) -> Result<(CapturedX509Certificate, InMemoryPrivateKey)> {
    let bytes = fs::read(&cert.p12_path).with_context(|| format!("Signing certificate file is missing: {}", cert.p12_path))?;
    let secret = cert.key_credential.as_deref()
        .map(credentials::read)
        .transpose()?
        .flatten();
    if cert.key_credential.is_some() && secret.is_none() {
        return Err(anyhow!("The signing credential is missing from the system store. Re-import the signing identity."));
    }
    if matches!(cert.source.as_str(), "apple_api" | "imported_key") {
        let key = secret.as_ref().context("Missing Apple signing key")?;
        return Ok((CapturedX509Certificate::from_der(bytes)?, InMemoryPrivateKey::from_pkcs8_der(key.as_slice())?));
    }
    let password = if let Some(secret) = secret.as_ref() {
        std::str::from_utf8(secret).context("Invalid saved .p12 password")?
    } else {
        cert.legacy_password.as_deref().unwrap_or_default()
    };
    parse_pfx_data(&bytes, password).map_err(|e| anyhow!("Failed unlocking .p12 certificate: {}", e))
}

/// Validates compatibility between selected certificate & provisioning profile before signing.
pub fn validate_signing_pair(cert: Option<&VaultCertificate>, profile: &VaultProfile) -> Result<()> {
    if profile.days_left < 0 || DateTime::parse_from_rfc3339(&profile.expires_at)
        .is_ok_and(|expiry| expiry <= Utc::now()) {
        return Err(anyhow!(
            "Provisioning profile '{}' expired {} day(s) ago. Renew or import a fresh profile.",
            profile.name,
            -profile.days_left
        ));
    }
    if profile.profile_type == "App Store" {
        return Err(anyhow!(
            "Profile '{}' is an App Store Distribution profile — iOS blocks sideloading with App Store profiles. Use an Ad Hoc or Development profile instead.",
            profile.name
        ));
    }
    if let Some(c) = cert {
        if c.days_left < 0 || DateTime::parse_from_rfc3339(&c.expires_at)
            .is_ok_and(|expiry| expiry <= Utc::now()) {
            return Err(anyhow!(
                "Signing certificate '{}' expired {} day(s) ago.",
                c.common_name,
                -c.days_left
            ));
        }
        if !c.team_id.is_empty() && !profile.team_id.is_empty() && c.team_id != profile.team_id {
            return Err(anyhow!(
                "Team ID mismatch: Certificate '{}' belongs to team {}, but Profile '{}' belongs to team {}.",
                c.common_name,
                c.team_id,
                profile.name,
                profile.team_id
            ));
        }
        if profile.profile_type == "Development" && c.cert_type == "Distribution" {
            return Err(anyhow!(
                "Certificate/Profile mismatch: Development profile '{}' requires an Apple Development certificate (selected: Distribution).",
                profile.name
            ));
        }
        if (profile.profile_type == "Ad Hoc" || profile.profile_type == "Enterprise")
            && c.cert_type == "Development"
        {
            return Err(anyhow!(
                "Certificate/Profile mismatch: {} profile '{}' requires an Apple Distribution certificate (selected: Development).",
                profile.profile_type,
                profile.name
            ));
        }
    }
    Ok(())
}

fn bundle_identifier(path: &Path) -> Result<String> {
    let info = Value::from_file(path.join("Info.plist"))?;
    info.as_dictionary().and_then(|dict| get_str(dict, "CFBundleIdentifier"))
        .filter(|id| crate::ipa::is_valid_bundle_id(id))
        .with_context(|| format!("Invalid CFBundleIdentifier in {}", path.display()))
}

fn is_notification_extension(path: &Path) -> bool {
    Value::from_file(path.join("Info.plist")).ok()
        .and_then(|info| get_str(info.as_dictionary()?.get("NSExtension")?.as_dictionary()?, "NSExtensionPointIdentifier"))
        .is_some_and(|point| point == "com.apple.usernotifications.service")
}

fn compatible_profile(
    candidate: &VaultProfile,
    main: &VaultProfile,
    cert: &VaultCertificate,
    bundle: &str,
    targets: &[String],
    keep_notifications: bool,
) -> bool {
    candidate.team_id == main.team_id
        && candidate.profile_type == main.profile_type
        && candidate.app_id.split_once('.').map(|(prefix, _)| prefix)
            == main.app_id.split_once('.').map(|(prefix, _)| prefix)
        && if keep_notifications { crate::preflight::supports_push(candidate, bundle) }
            else { crate::preflight::matches_bundle(&candidate.bundle_id_pattern, bundle) }
        && validate_signing_pair(Some(cert), candidate).is_ok()
        && crate::preflight::authorizes(candidate, cert)
        && (candidate.profile_type == "Enterprise" || targets.iter().all(|target| {
            candidate.provisioned_devices.iter().any(|id| id.eq_ignore_ascii_case(target))
        }))
}

/// Validate the actual profile bytes again. The file may have been replaced since preflight.
fn checked_profile(
    candidate: &VaultProfile,
    main: &VaultProfile,
    cert: &VaultCertificate,
    bundle: &str,
    targets: &[String],
    keep_notifications: bool,
) -> Result<VaultProfile> {
    let actual = inspect_mobileprovision(Path::new(&candidate.file_path), Some(candidate.id.clone()))?;
    anyhow::ensure!(actual.uuid == candidate.uuid && compatible_profile(&actual, main, cert, bundle, targets, keep_notifications),
        "Profile '{}' does not authorize {bundle} for this certificate and device.", candidate.name);
    Ok(actual)
}

fn extension_profile(
    profiles: &[VaultProfile],
    main: &VaultProfile,
    cert: &VaultCertificate,
    bundle: &str,
    targets: &[String],
    entitlements: &Dictionary,
) -> Result<VaultProfile> {
    let mut candidates: Vec<_> = profiles.iter().chain(std::iter::once(main))
        .filter(|candidate| compatible_profile(candidate, main, cert, bundle, targets, false))
        .collect();
    candidates.sort_by_key(|profile| (profile.is_wildcard, std::cmp::Reverse(profile.expires_at.as_str())));
    let mut missing_capabilities = None;
    for candidate in candidates {
        let Ok(profile) = checked_profile(candidate, main, cert, bundle, targets, false) else { continue };
        match crate::capabilities::check_profile(Path::new(&profile.file_path), bundle, &[entitlements]) {
            Ok(()) => return Ok(profile),
            Err(error) => missing_capabilities = Some(error),
        }
    }
    Err(missing_capabilities.unwrap_or_else(|| anyhow!("Missing a valid profile for extension {bundle}. Prepare signing again, import the matching profile, or deselect this extension.")))
}

/// Signs an unpacked `.app` bundle (deepest-first: dylibs -> frameworks -> plugins -> main app).
#[allow(clippy::too_many_arguments)]
pub fn sign_app_bundle(
    app_dir: &Path,
    options: &SigningOptions,
    cert: Option<&VaultCertificate>,
    profile: Option<&VaultProfile>,
    signing_profiles: &[VaultProfile],
    signing_devices: &[String],
    pre_read_keychain_groups: &[String],
    log: &dyn Fn(&str),
) -> Result<()> {
    if options.signing_mode == SigningMode::NormalInstall {
        log("Normal Install mode — preserving existing code signature.");
        return Ok(());
    }

    // Collect nested binaries & plugins
    let mut nested_targets: Vec<PathBuf> = Vec::new();
    let mut plugins: Vec<PathBuf> = Vec::new();

    for entry in WalkDir::new(app_dir) {
        let entry = entry?;
        let p = entry.path();
        if p == app_dir {
            continue;
        }
        let ext = p.extension().and_then(|s| s.to_str()).unwrap_or("");
        if p.is_file() && ext == "dylib" {
            nested_targets.push(p.to_path_buf());
        } else if p.is_dir() && ext == "framework" {
            nested_targets.push(p.to_path_buf());
        } else if p.is_dir() && ext == "app" && options.signing_mode != SigningMode::AdHocSign {
            return Err(anyhow!("Unsupported nested app {}. Remove the Watch app or App Clip before signing.", p.display()));
        } else if p.is_dir() && ext == "appex" {
            plugins.push(p.to_path_buf());
        }
    }
    nested_targets.extend(loose_binaries(app_dir)?);
    // Deepest first
    nested_targets.sort_by(|a, b| b.components().count().cmp(&a.components().count()));
    plugins.sort();

    if options.signing_mode == SigningMode::AdHocSign {
        log(&format!(
            "Ad-hoc signing {} nested items, {} plugins, and main app...",
            nested_targets.len(),
            plugins.len()
        ));
        let signer = UnifiedSigner::new(SigningSettings::default());
        for t in &nested_targets {
            if let Err(e) = signer.sign_path_in_place(t) {
                if !options.ignore_preflight_errors {
                    return Err(anyhow!("Ad-hoc sign failed on {:?}: {}", t, e));
                }
                log(&format!("Warning (ignored): {:?}", e));
            }
        }
        for pl in &plugins {
            signer
                .sign_path_in_place(pl)
                .map_err(|e| anyhow!("Ad-hoc sign failed on plugin {:?}: {}", pl, e))?;
        }
        signer
            .sign_path_in_place(app_dir)
            .map_err(|e| anyhow!("Ad-hoc sign failed on main app: {}", e))?;
        log("Ad-hoc signing completed.");
        return Ok(());
    }

    // Certificate Sign / Export IPA mode
    let profile = profile.ok_or_else(|| anyhow!("Provisioning profile is required for Certificate signing"))?;
    let cert = cert.context("Signing certificate (.p12 or Keychain identity) is required")?;
    // Older databases can contain a certificate without a persisted fingerprint.
    let identity = (cert.source != "keychain").then(|| load_local_signing_identity(cert)).transpose()?;
    let mut verified = cert.clone();
    if let Some((x509_cert, private_key)) = &identity {
        let fingerprint = certificate_fingerprint(x509_cert);
        anyhow::ensure!(x509_cert.public_key_data() == private_key.public_key_data()
            && (cert.fingerprint_sha256.is_empty() || cert.fingerprint_sha256.eq_ignore_ascii_case(&fingerprint)),
            "The local certificate or signing key has changed. Prepare signing again.");
        verified.fingerprint_sha256 = fingerprint;
    }
    let cert = &verified;
    let bundle = bundle_identifier(app_dir)?;
    let keep_notifications = options.keep_notifications;
    let main = checked_profile(profile, profile, cert, &bundle, signing_devices, keep_notifications)?;
    if keep_notifications {
        log(&format!("Keeping {bundle} and signing as {} to receive notifications", main.app_id));
        if !plugins.iter().any(|plugin| is_notification_extension(plugin)) {
            log("Warning: this app has no notification extension. Notifications may be missing or have no preview.");
        }
        if main.app_groups.is_empty() {
            log("Warning: the profile has no app group. Notifications may arrive without a preview.");
        }
    }
    fs::copy(&main.file_path, app_dir.join("embedded.mobileprovision"))?;
    let (main_target, ext_target) = if keep_notifications { (Target::NotificationApp, Target::NotificationExtension) }
        else { (Target::OwnId, Target::OwnId) };
    let main_ent_xml = build_entitlements_xml(app_dir, &main, options.fix_keychain_groups, pre_read_keychain_groups, main_target, log)?;
    let mut ext_ent_xml = Vec::with_capacity(plugins.len());
    let mut seen = std::collections::HashSet::new();
    for pl in &plugins {
        let id = bundle_identifier(pl)?;
        anyhow::ensure!(id.starts_with(&format!("{bundle}.")) && seen.insert(id.clone()),
            "Invalid or duplicate extension ID {id} for {bundle}.");
        let target = if keep_notifications { main.clone() } else {
            extension_profile(signing_profiles, &main, cert, &id, signing_devices, &original_entitlements(pl).unwrap_or_default())?
        };
        let cs = pl.join("_CodeSignature");
        if cs.exists() {
            fs::remove_dir_all(&cs)?;
        }
        fs::copy(&target.file_path, pl.join("embedded.mobileprovision"))?;
        ext_ent_xml.push(build_entitlements_xml(pl, &target, options.fix_keychain_groups, &[], ext_target, log)?);
        log(&format!("Provisioned {id} until {}", target.expires_at));
    }

    // Check if user selected a macOS Keychain identity
    if let Some(kc_id) = options.keychain_identity.as_ref().filter(|s| !s.is_empty()) {
        return sign_with_macos_codesign(
            app_dir,
            kc_id,
            &nested_targets,
            &plugins,
            &main_ent_xml,
            &ext_ent_xml,
            options.ignore_preflight_errors,
            log,
        );
    }

    if cert.source == "keychain" {
        return sign_with_macos_codesign(
            app_dir,
            &cert.sha1,
            &nested_targets,
            &plugins,
            &main_ent_xml,
            &ext_ent_xml,
            options.ignore_preflight_errors,
            log,
        );
    }

    // Pure-Rust cross-platform signing with `apple-codesign` (works on BOTH macOS & Windows!)
    log(&format!(
        "Signing with pure-Rust apple-codesign using {} ({} nested, {} plugins)...",
        cert.common_name,
        nested_targets.len(),
        plugins.len()
    ));

    let (x509_cert, private_key) = identity.context("Missing local signing identity")?;
    sign_bundle_tree(app_dir, &nested_targets, &plugins, &main_ent_xml, &ext_ent_xml,
        &x509_cert, &private_key, options.ignore_preflight_errors, log)
}

/// Mach-O files that are neither a library, a framework nor the main executable of a target.
/// Signing the enclosing bundle only seals them, and iOS rejects code with a foreign signature.
fn loose_binaries(app_dir: &Path) -> Result<Vec<PathBuf>> {
    let mut found = Vec::new();
    let walker = WalkDir::new(app_dir).into_iter()
        .filter_entry(|entry| entry.path().extension().is_none_or(|ext| ext != "framework"));
    for entry in walker {
        let entry = entry?;
        let path = entry.path();
        if !entry.file_type().is_file() || path.extension().is_some_and(|ext| ext == "dylib") {
            continue;
        }
        let mut magic = [0; 4];
        let is_code = std::io::Read::read_exact(&mut fs::File::open(path)?, &mut magic).is_ok()
            && matches!(u32::from_be_bytes(magic), 0xcffa_edfe | 0xcafe_babe) && apple_codesign::MachFile::parse(&fs::read(path)?).is_ok();
        if !is_code {
            continue;
        }
        let owner = path.parent().unwrap_or(app_dir);
        let signs_with_owner = (owner == app_dir || owner.extension().is_some_and(|ext| ext == "appex"))
            && Value::from_file(owner.join("Info.plist")).ok()
                .and_then(|info| get_str(info.as_dictionary()?, "CFBundleExecutable"))
                .is_some_and(|name| path.file_name().is_some_and(|file| file == name.as_str()));
        if !signs_with_owner {
            found.push(path.to_path_buf());
        }
    }
    Ok(found)
}

#[allow(clippy::too_many_arguments)]
fn sign_bundle_tree(
    app_dir: &Path,
    nested_targets: &[PathBuf],
    plugins: &[PathBuf],
    main_ent_xml: &str,
    ext_ent_xml: &[String],
    x509_cert: &CapturedX509Certificate,
    private_key: &dyn x509_certificate::KeyInfoSigner,
    ignore_errors: bool,
    log: &dyn Fn(&str),
) -> Result<()> {
    // Sign nested frameworks & dylibs
    let mut base_settings = SigningSettings::default();
    base_settings.set_signing_key(private_key, x509_cert.clone());
    base_settings.chain_apple_certificates();
    let nested_signer = UnifiedSigner::new(base_settings);

    for t in nested_targets {
        if let Err(e) = nested_signer.sign_path_in_place(t) {
            if !ignore_errors {
                return Err(anyhow!("Signing failed on {:?}: {}", t.file_name().unwrap_or_default(), e));
            }
            log(&format!("Warning (ignored pre-flight error on {:?}): {}", t.file_name().unwrap_or_default(), e));
        }
    }

    // Sign kept .appex plugins with extension entitlements
    for (pl, xml) in plugins.iter().zip(ext_ent_xml) {
        let mut ext_settings = SigningSettings::default();
        ext_settings.set_signing_key(private_key, x509_cert.clone());
        ext_settings.chain_apple_certificates();
        ext_settings.set_shallow(true);
        ext_settings.set_entitlements_xml(SettingsScope::Main, xml)
            .map_err(|e| anyhow!("Invalid extension entitlements XML: {}", e))?;
        log(&format!("Signing plugin: {:?}", pl.file_name().unwrap_or_default()));
        UnifiedSigner::new(ext_settings).sign_path_in_place(pl)
            .map_err(|e| anyhow!("Signing failed on plugin {:?}: {}", pl, e))?;
    }

    // Sign main .app bundle with full profile entitlements (Push, App Groups, Communication, Keychain)
    log("Signing main app bundle with profile entitlements...");
    let mut main_settings = SigningSettings::default();
    main_settings.set_signing_key(private_key, x509_cert.clone());
    main_settings.chain_apple_certificates();
    // Do not recursively re-sign extensions and replace their target-specific entitlements.
    main_settings.set_shallow(true);
    main_settings
        .set_entitlements_xml(SettingsScope::Main, main_ent_xml)
        .map_err(|e| anyhow!("Invalid main entitlements XML: {}", e))?;
    let main_signer = UnifiedSigner::new(main_settings);
    main_signer
        .sign_path_in_place(app_dir)
        .map_err(|e| anyhow!("Main app signing failed: {}", e))?;

    log("Code signature applied successfully!");
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn sign_with_macos_codesign(
    app_dir: &Path,
    identity: &str,
    nested_targets: &[PathBuf],
    plugins: &[PathBuf],
    main_ent_xml: &str,
    ext_ent_xml: &[String],
    ignore_errors: bool,
    log: &dyn Fn(&str),
) -> Result<()> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app_dir, identity, nested_targets, plugins, main_ent_xml, ext_ent_xml, ignore_errors, log);
        Err(anyhow!("macOS Keychain signing is only available on macOS — please select a .p12 certificate on Windows."))
    }
    #[cfg(target_os = "macos")]
    {
        use std::process::Command;
        let tmp = tempfile::tempdir()?;
        let main_ent_path = tmp.path().join("ent_main.plist");
        let ext_ent_path = tmp.path().join("ent_ext.plist");
        fs::write(&main_ent_path, main_ent_xml)?;

        log(&format!(
            "Signing via macOS Keychain ({}) — {} nested, {} plugins...",
            identity,
            nested_targets.len(),
            plugins.len()
        ));

        for t in nested_targets {
            let out = Command::new("codesign")
                .args(["-f", "-s", identity, "--generate-entitlement-der"])
                .arg(t)
                .output()?;
            if !out.status.success() {
                let err = String::from_utf8_lossy(&out.stderr);
                if !ignore_errors {
                    return Err(anyhow!("codesign failed on {:?}: {}", t.file_name().unwrap_or_default(), err));
                }
                log(&format!("Warning (ignored): {}", err.trim()));
            }
        }

        for (pl, xml) in plugins.iter().zip(ext_ent_xml) {
            fs::write(&ext_ent_path, xml)?;
            log(&format!("Signing plugin: {:?}", pl.file_name().unwrap_or_default()));
            let out = Command::new("codesign")
                .args(["-f", "-s", identity, "--entitlements"])
                .arg(&ext_ent_path)
                .arg("--generate-entitlement-der")
                .arg(pl)
                .output()?;
            if !out.status.success() {
                return Err(anyhow!(
                    "codesign failed on plugin {:?}: {}",
                    pl.file_name().unwrap_or_default(),
                    String::from_utf8_lossy(&out.stderr)
                ));
            }
        }

        log("Signing main app bundle & verifying signature...");
        let out = Command::new("codesign")
            .args(["-f", "-s", identity, "--entitlements"])
            .arg(&main_ent_path)
            .arg("--generate-entitlement-der")
            .arg(app_dir)
            .output()?;
        if !out.status.success() {
            return Err(anyhow!(
                "codesign failed on main app: {}",
                String::from_utf8_lossy(&out.stderr)
            ));
        }

        let verify = Command::new("codesign")
            .args(["--verify", "--deep", "--strict"])
            .arg(app_dir)
            .output()?;
        if !verify.status.success() && !ignore_errors {
            return Err(anyhow!(
                "codesign verify failed: {}",
                String::from_utf8_lossy(&verify.stderr)
            ));
        }
        log("macOS codesign verification passed!");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile(dir: &Path, bundle: &str) -> VaultProfile {
        let file = dir.join(format!("{bundle}.mobileprovision"));
        let xml = format!(r#"<plist version="1.0"><dict>
            <key>UUID</key><string>{bundle}</string>
            <key>TeamIdentifier</key><array><string>TEAM</string></array>
            <key>ProvisionedDevices</key><array><string>phone</string></array>
            <key>DeveloperCertificates</key><array><data>YWJj</data></array>
            <key>ExpirationDate</key><date>2099-01-01T00:00:00Z</date>
            <key>Entitlements</key><dict>
            <key>application-identifier</key><string>PREFIX.{bundle}</string>
            <key>keychain-access-groups</key><array><string>PREFIX.*</string></array>
            <key>get-task-allow</key><true/>
            </dict></dict></plist>"#);
        fs::write(&file, xml).unwrap();
        inspect_mobileprovision(&file, None).unwrap()
    }

    /// Signs a complete bundle on disk and compares every sealed hash with the final files.
    #[test]
    fn every_target_keeps_its_own_rights_and_the_final_seal_matches() -> Result<()> {
        use apple_codesign::{create_self_signed_code_signing_certificate, macho_builder::MachOBuilder,
            CertificateProfile, MachoTarget, Platform};
        use x509_certificate::{EcdsaCurve, KeyAlgorithm};
        let (cert, key) = create_self_signed_code_signing_certificate(KeyAlgorithm::Ecdsa(EcdsaCurve::Secp256r1),
            CertificateProfile::AppleDevelopment, "TEST000001", "Test", "US", chrono::Duration::hours(1))?;
        let dir = tempfile::tempdir()?;
        let app = dir.path().join("Payload/Main.app");
        let macho = |kind| -> Result<Vec<u8>> {
            Ok(MachOBuilder::new_aarch64(kind).macho_target(MachoTarget { platform: Platform::IOs,
                minimum_os_version: "15.0.0".parse()?, sdk_version: "16.0.0".parse()? }).write_macho()?)
        };
        let bundle = |path: &Path, name: &str, id: &str, kind: &str, file| -> Result<()> {
            fs::create_dir_all(path)?;
            fs::write(path.join(name), macho(file)?)?;
            fs::write(path.join("Info.plist"), format!(r#"<plist version="1.0"><dict><key>CFBundleExecutable</key><string>{name}</string>
                <key>CFBundleIdentifier</key><string>{id}</string><key>CFBundlePackageType</key><string>{kind}</string></dict></plist>"#))?;
            Ok(())
        };
        use goblin::mach::header::{MH_BUNDLE, MH_DYLIB, MH_EXECUTE};
        bundle(&app, "Main", "com.test", "APPL", MH_EXECUTE)?;
        bundle(&app.join("PlugIns/Widget.appex"), "Widget", "com.test.widget", "XPC!", MH_EXECUTE)?;
        bundle(&app.join("PlugIns/Share.appex"), "Share", "com.test.share", "XPC!", MH_EXECUTE)?;
        bundle(&app.join("Frameworks/Kit.framework"), "Kit", "com.test.kit", "FMWK", MH_DYLIB)?;
        bundle(&app.join("Tweak.bundle"), "Plugin", "com.test.tweak", "BNDL", MH_BUNDLE)?;
        fs::write(app.join("Frameworks/hook.dylib"), macho(MH_DYLIB)?)?;
        fs::write(app.join("Assets.car"), b"resource")?;
        fs::write(app.join("PlugIns/Widget.appex/data.json"), b"{}")?;

        let loose = loose_binaries(&app)?;
        assert_eq!(loose, [app.join("Tweak.bundle").join("Plugin")]);
        let mut nested = vec![app.join("Frameworks/Kit.framework"), app.join("Frameworks/hook.dylib")];
        nested.extend(loose);
        let plugins = [app.join("PlugIns/Share.appex"), app.join("PlugIns/Widget.appex")];
        let rights = |id: &str| {
            let capability = match id {
                "com.test" => "<key>com.apple.developer.networking.networkextension</key><array><string>packet-tunnel-provider</string></array>",
                "com.test.share" => "<key>com.apple.developer.authentication-services.autofill-credential-provider</key><true/>",
                _ => "<key>com.apple.developer.healthkit</key><true/>",
            };
            format!(r#"<plist version="1.0"><dict><key>application-identifier</key><string>TEAM.{id}</string>{capability}</dict></plist>"#)
        };
        sign_bundle_tree(&app, &nested, &plugins, &rights("com.test"),
            &[rights("com.test.share"), rights("com.test.widget")], &cert, &key, false, &|_| {})?;

        for (path, id) in [(&app, "com.test"), (&plugins[0], "com.test.share"), (&plugins[1], "com.test.widget")] {
            let granted = original_entitlements(path)?;
            assert_eq!(get_str(&granted, "application-identifier").unwrap(), format!("TEAM.{id}"));
        }
        let mut signed_files = 0;
        for entry in WalkDir::new(&app) {
            let entry = entry?;
            let data = if entry.file_type().is_file() { fs::read(entry.path())? } else { continue };
            if data.starts_with(&0xfeed_facf_u32.to_le_bytes()) {
                assert!(apple_codesign::verify_macho_data(&data).is_empty(), "{}", entry.path().display());
                signed_files += 1;
            }
        }
        assert_eq!(signed_files, 6);
        for root in [&app, &plugins[0], &plugins[1], &nested[0]] {
            let seal = Value::from_file(root.join("_CodeSignature/CodeResources"))?;
            let files = seal.as_dictionary().unwrap()["files2"].as_dictionary().unwrap();
            assert!(!files.is_empty() || root == &nested[0] || root == &plugins[0]);
            for (name, sealed) in files {
                let Some(hash) = sealed.as_dictionary().and_then(|item| item.get("hash2")).and_then(Value::as_data) else { continue };
                assert_eq!(hash, Sha256::digest(fs::read(root.join(name))?).as_slice(), "{name}");
            }
        }
        let seal = Value::from_file(app.join("_CodeSignature/CodeResources"))?;
        let files = seal.as_dictionary().unwrap()["files2"].as_dictionary().unwrap();
        for name in ["Assets.car", "Tweak.bundle/Plugin"] {
            assert!(files.contains_key(name), "{name} is not sealed: {:?}", files.keys().collect::<Vec<_>>());
        }
        let ipa = dir.path().join("fixture.ipa");
        crate::ipa::package_ipa(dir.path(), &ipa)?;
        let ipa = crate::ipa::inspect_ipa(&ipa)?;
        let options = serde_json::from_value(serde_json::json!({
            "signingMode":"certificate_sign", "bundleIdMode":"preserve_original", "enableFileSharing":false,
            "removeSupportedDevices":false, "removeWatchApp":false, "keepPlugins":["Share.appex"], "keepAllPlugins":false,
            "fixKeychainGroups":false, "ignorePreflightErrors":false, "tweaks":[], "hookFramework":"none",
            "sideloadSpoofer":false, "uploadChunkMb":4
        }))?;
        let capabilities = crate::ipa::signing_capabilities(&ipa, &options)?;
        assert_eq!(crate::capabilities::to_enable(&capabilities.main_profile(false), None), [("NETWORK_EXTENSIONS", true)]);
        assert_eq!(crate::capabilities::to_enable(&capabilities.extension_profile(".share"), None), [("AUTOFILL_CREDENTIAL_PROVIDER", true)]);
        assert!(capabilities.extension_profile(".widget").is_empty());
        Ok(())
    }

    #[test]
    fn capabilities_are_limited_to_profile_grants() {
        let mut requested = Dictionary::new();
        let mut grants = Dictionary::new();
        let mut output = Dictionary::new();
        let domains = "com.apple.developer.associated-domains";
        requested.insert(domains.into(), Value::Array(vec![Value::String("applinks:example.com".into())]));
        requested.insert("aps-environment".into(), Value::String("production".into()));
        grants.insert(domains.into(), Value::Array(vec![Value::String("*".into())]));
        let warnings = std::cell::RefCell::new(Vec::new());
        apply_capabilities("com.example", &requested, &grants, &mut output, &|line| warnings.borrow_mut().push(line.to_owned())).unwrap();
        assert_eq!(output.get(domains), requested.get(domains));
        assert!(!output.contains_key("aps-environment"));
        assert!(warnings.borrow()[0].contains("aps-environment"));
        let network = "com.apple.developer.networking.networkextension";
        requested.insert(network.into(),
            Value::Array(vec![Value::String("packet-tunnel-provider".into())]));
        assert!(apply_capabilities("com.example", &requested, &grants, &mut output, &|_| {}).is_err());
        grants.insert(network.into(), requested[network].clone());
        apply_capabilities("com.example", &requested, &grants, &mut output, &|_| {}).unwrap();
        assert_eq!(output.get(network), requested.get(network));
    }

    #[test]
    fn extension_profiles_are_scoped_to_bundle_key_and_device() {
        let dir = tempfile::tempdir().unwrap();
        let main = profile(dir.path(), "com.example");
        let widget = profile(dir.path(), "com.example.widget");
        let share = profile(dir.path(), "com.example.share");
        let mut certificate: VaultCertificate = serde_json::from_value(serde_json::json!({
            "id": "1", "name": "cert", "commonName": "test", "teamId": "TEAM",
            "certType": "Development", "expiresAt": "2099-01-01T00:00:00Z", "daysLeft": 999,
            "p12Path": "", "fingerprintSha256": hex::encode_upper(Sha256::digest(b"abc")),
            "sha1": "", "source": "apple_api"
        })).unwrap();
        let profiles = [main.clone(), widget, share];
        let target = &["phone".into()];
        for bundle in ["com.example.widget", "com.example.share"] {
            let matched = extension_profile(&profiles, &main, &certificate, bundle, target, &Dictionary::new()).unwrap();
            assert_eq!(matched.bundle_id_pattern, bundle);
            let info = format!(r#"<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>{bundle}</string></dict></plist>"#);
            fs::write(dir.path().join("Info.plist"), info).unwrap();
            let xml = build_entitlements_xml(dir.path(), &matched, true, &["OTHER.group".into()], Target::OwnId, &|_| {}).unwrap();
            let entitlements: Dictionary = plist::from_bytes(xml.as_bytes()).unwrap();
            assert_eq!(get_str(&entitlements, "application-identifier").unwrap(), format!("PREFIX.{bundle}"));
            assert!(!xml.contains("OTHER.group"));
            assert!(!xml.contains("TEAM.shared"));
            assert!(build_entitlements_xml(dir.path(), &main, false, &[], Target::OwnId, &|_| {}).is_err());
        }
        assert!(extension_profile(&profiles, &main, &certificate, "com.example.other", target, &Dictionary::new()).is_err());
        assert!(extension_profile(&profiles, &main, &certificate, "com.example.widget", &["pad".into()], &Dictionary::new()).is_err());
        certificate.fingerprint_sha256 = "different".into();
        assert!(extension_profile(&profiles, &main, &certificate, "com.example.widget", target, &Dictionary::new()).is_err());
    }
}

fn get_str(dict: &Dictionary, key: &str) -> Option<String> {
    dict.get(key).and_then(|v| v.as_string()).map(|s| s.to_string())
}
