use crate::models::{
    BundleIdMode, IpaInfo, SigningMode, SigningOptions, VaultCertificate, VaultProfile,
};
use chrono::{DateTime, Utc};
use serde::Serialize;
use std::path::Path;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub code: &'static str,
    pub detail: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SigningPair {
    pub cert_id: String,
    pub profile_id: String,
    pub certificate: String,
    pub profile: String,
}

pub fn can_install_directly(ipa: &IpaInfo, targets: &[String]) -> bool {
    !ipa.is_encrypted
        && !targets.is_empty()
        && ipa.embedded_profile.as_ref().is_some_and(|profile| {
            matches!(
                profile.profile_type.as_str(),
                "Ad Hoc" | "Development" | "Enterprise"
            ) && matches_bundle(&profile.bundle_id_pattern, &ipa.bundle_id)
                && DateTime::parse_from_rfc3339(&profile.expires_at)
                    .is_ok_and(|date| date > Utc::now())
                && (profile.profile_type == "Enterprise"
                    || targets.iter().all(|target| {
                        profile
                            .provisioned_devices
                            .iter()
                            .any(|allowed| allowed.eq_ignore_ascii_case(target))
                    }))
        })
}

pub fn suggest_pair(
    ipa: &IpaInfo,
    options: &SigningOptions,
    targets: &[String],
    certs: &[VaultCertificate],
    profiles: &[VaultProfile],
) -> Option<SigningPair> {
    if !matches!(
        options.signing_mode,
        SigningMode::CertificateSign | SigningMode::ExportIpa
    ) {
        return None;
    }
    let mut candidates: Vec<_> = profiles
        .iter()
        .filter(|profile| {
            matches_bundle(
                &profile.bundle_id_pattern,
                bundle_id(&ipa.bundle_id, options),
            )
        })
        .collect();
    candidates.sort_by_key(|profile| (profile.is_wildcard, std::cmp::Reverse(profile.days_left)));
    for profile in candidates {
        for cert in certs
            .iter()
            .filter(|cert| cert.source == "keychain" || !cert.fingerprint_sha256.is_empty())
        {
            if check(ipa, options, targets, Some(cert), Some(profile)).is_empty() {
                return Some(SigningPair {
                    cert_id: cert.id.clone(),
                    profile_id: profile.id.clone(),
                    certificate: cert.common_name.clone(),
                    profile: profile.name.clone(),
                });
            }
        }
    }
    None
}

/// Whether an explicit Ad Hoc profile allows this certificate to sign this app for every target.
pub fn profile_covers(
    profile: &VaultProfile,
    cert: &VaultCertificate,
    bundle_id: &str,
    targets: &[String],
) -> bool {
    profile.profile_type == "Ad Hoc"
        && profile.bundle_id_pattern == bundle_id
        && !expired(&profile.expires_at, profile.days_left)
        && Path::new(&profile.file_path).is_file()
        && authorizes(profile, cert)
        && targets.iter().all(|target| {
            profile
                .provisioned_devices
                .iter()
                .any(|allowed| allowed.eq_ignore_ascii_case(target))
        })
}

pub fn authorizes(profile: &VaultProfile, cert: &VaultCertificate) -> bool {
    let fingerprint = if cert.source == "keychain" {
        &cert.sha1
    } else {
        &cert.fingerprint_sha256
    };
    !fingerprint.is_empty()
        && profile
            .certificate_fingerprints
            .iter()
            .any(|allowed| allowed.eq_ignore_ascii_case(fingerprint))
}

pub fn bundle_id<'a>(original: &'a str, options: &'a SigningOptions) -> &'a str {
    match options.bundle_id_mode {
        BundleIdMode::PreserveOriginal => original,
        BundleIdMode::Custom => options
            .custom_bundle_id
            .as_deref()
            .unwrap_or_default()
            .trim(),
    }
}

pub fn matches_bundle(pattern: &str, bundle_id: &str) -> bool {
    if pattern == "*" {
        return !bundle_id.is_empty();
    }
    pattern
        .strip_suffix(".*")
        .map_or(pattern == bundle_id, |prefix| {
            bundle_id
                .strip_prefix(prefix)
                .is_some_and(|suffix| suffix.starts_with('.') && suffix.len() > 1)
        })
}

fn expired(value: &str, days_left: i64) -> bool {
    DateTime::parse_from_rfc3339(value).map_or(days_left < 0, |expiry| expiry <= Utc::now())
}

pub fn check(
    ipa: &IpaInfo,
    options: &SigningOptions,
    targets: &[String],
    cert: Option<&VaultCertificate>,
    profile: Option<&VaultProfile>,
) -> Vec<Issue> {
    let mut issues = Vec::new();
    let mut add = |code, detail| issues.push(Issue { code, detail });
    let mode = &options.signing_mode;
    if matches!(
        mode,
        SigningMode::CertificateSign | SigningMode::NormalInstall
    ) && targets.is_empty()
    {
        add("target_missing", None);
    }
    if ipa.is_encrypted {
        add("ipa_encrypted", None);
    }
    if *mode == SigningMode::NormalInstall {
        return issues;
    }
    let bundle = bundle_id(&ipa.bundle_id, options);
    if !crate::ipa::is_valid_bundle_id(bundle) {
        add("bundle_invalid", None);
    }
    if !matches!(mode, SigningMode::CertificateSign | SigningMode::ExportIpa) {
        return issues;
    }
    if let Some(cert) = cert {
        if expired(&cert.expires_at, cert.days_left) {
            add("cert_expired", Some(cert.common_name.clone()));
        } else if cert.source != "keychain" && !Path::new(&cert.p12_path).is_file() {
            add("cert_missing", None);
        }
    } else {
        add("cert_missing", None);
    }
    let Some(profile) = profile.filter(|profile| Path::new(&profile.file_path).is_file()) else {
        add("profile_missing", None);
        return issues;
    };
    if expired(&profile.expires_at, profile.days_left) {
        add("profile_expired", Some(profile.name.clone()));
    }
    if profile.profile_type == "App Store" {
        add("profile_store", None);
    }
    if !matches_bundle(&profile.bundle_id_pattern, bundle) {
        add("profile_bundle", Some(profile.bundle_id_pattern.clone()));
    }
    if let Some(cert) = cert {
        if !cert.team_id.is_empty()
            && !profile.team_id.is_empty()
            && cert.team_id != profile.team_id
        {
            add("profile_team", None);
        }
        if (profile.profile_type == "Development" && cert.cert_type != "Development")
            || (matches!(profile.profile_type.as_str(), "Ad Hoc" | "Enterprise")
                && cert.cert_type != "Distribution")
        {
            add("profile_type", None);
        }
        let profile_hashes = if profile.certificate_fingerprints.is_empty() {
            crate::signer::parse_mobileprovision_plist(Path::new(&profile.file_path))
                .map(|plist| crate::signer::profile_certificates(&plist))
                .unwrap_or_default()
        } else {
            profile.certificate_fingerprints.clone()
        };
        let fingerprint = if cert.source == "keychain" {
            Some(cert.sha1.clone())
        } else if cert.fingerprint_sha256.is_empty() {
            crate::signer::load_local_signing_identity(cert)
                .ok()
                .map(|(identity, _)| crate::signer::certificate_fingerprint(&identity))
        } else {
            Some(cert.fingerprint_sha256.clone())
        };
        if fingerprint.is_none_or(|hash| {
            !profile_hashes
                .iter()
                .any(|allowed| allowed.eq_ignore_ascii_case(&hash))
        }) {
            add("profile_cert", None);
        }
    }
    if *mode != SigningMode::ExportIpa
        && matches!(profile.profile_type.as_str(), "Ad Hoc" | "Development")
    {
        for target in targets.iter().filter(|udid| {
            !profile
                .provisioned_devices
                .iter()
                .any(|allowed| allowed.eq_ignore_ascii_case(udid))
        }) {
            add("profile_device", Some(target.clone()));
        }
    }
    issues
}
