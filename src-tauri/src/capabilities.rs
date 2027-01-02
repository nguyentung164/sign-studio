use anyhow::{anyhow, Context, Result};
use plist::{Dictionary, Value};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, path::Path};

pub(crate) const RETAINED: &[&str] = &[
    "aps-environment",
    "com.apple.security.application-groups",
    "com.apple.developer.icloud-container-identifiers",
    "com.apple.developer.icloud-services",
    "com.apple.developer.ubiquity-container-identifiers",
    "com.apple.developer.ubiquity-kvstore-identifier",
    "com.apple.developer.associated-domains",
    "com.apple.developer.applesignin",
    "com.apple.developer.networking.networkextension",
    "com.apple.developer.authentication-services.autofill-credential-provider",
    "com.apple.developer.networking.vpn.api",
    "com.apple.developer.healthkit",
    "com.apple.developer.in-app-payments",
    "com.apple.developer.usernotifications.communication",
    "com.apple.developer.usernotifications.time-sensitive",
];

struct Capability {
    entitlement: &'static str,
    apple_id: &'static str,
    required: bool,
}

// These capabilities can be enabled independently. Services that depend on a specific merchant,
// iCloud container, app group, or developer approval still need Apple's matching configuration.
const AUTOMATIC: &[Capability] = &[
    Capability {
        entitlement: "com.apple.developer.networking.networkextension",
        apple_id: "NETWORK_EXTENSIONS",
        required: true,
    },
    Capability {
        entitlement: "com.apple.developer.authentication-services.autofill-credential-provider",
        apple_id: "AUTOFILL_CREDENTIAL_PROVIDER",
        required: true,
    },
    Capability {
        entitlement: "com.apple.developer.networking.vpn.api",
        apple_id: "PERSONAL_VPN",
        required: false,
    },
    Capability {
        entitlement: "com.apple.developer.associated-domains",
        apple_id: "ASSOCIATED_DOMAINS",
        required: false,
    },
    Capability {
        entitlement: "com.apple.developer.healthkit",
        apple_id: "HEALTHKIT",
        required: false,
    },
];

#[derive(Debug, Default, Deserialize, Serialize)]
pub(crate) struct SigningCapabilities {
    pub main: Dictionary,
    /// The suffix stays the same if SignStudio changes the parent Bundle ID.
    pub extensions: BTreeMap<String, Dictionary>,
}

impl SigningCapabilities {
    pub fn main_profile(&self, shared_with_extensions: bool) -> Vec<&Dictionary> {
        let mut targets = vec![&self.main];
        if shared_with_extensions {
            targets.extend(self.extensions.values());
        }
        targets
    }

    pub fn extension_profile(&self, suffix: &str) -> Vec<&Dictionary> {
        self.extensions.get(suffix).into_iter().collect()
    }
}

pub(crate) fn retained_requests(entitlements: &Dictionary) -> Dictionary {
    RETAINED
        .iter()
        .filter_map(|&key| {
            let value = entitlements.get(key)?;
            (value.as_boolean() != Some(false)).then(|| (key.to_owned(), value.clone()))
        })
        .collect()
}

pub(crate) fn grants(granted: Option<&Value>, requested: &Value) -> bool {
    granted == Some(requested)
        || requested.as_array().is_some_and(|requested| {
            granted.and_then(Value::as_array).is_some_and(|allowed| {
                requested.iter().all(|item| {
                    allowed.contains(item)
                        || allowed.iter().any(|value| {
                            value.as_string() == Some("*") && item.as_string().is_some()
                        })
                })
            })
        })
}

fn requested_but_missing(key: &str, targets: &[&Dictionary], granted: Option<&Dictionary>) -> bool {
    targets.iter().any(|target| {
        target.get(key).is_some_and(|value| {
            value.as_boolean() != Some(false)
                && !grants(granted.and_then(|dict| dict.get(key)), value)
        })
    })
}

pub(crate) fn to_enable(
    targets: &[&Dictionary],
    granted: Option<&Dictionary>,
) -> Vec<(&'static str, bool)> {
    AUTOMATIC
        .iter()
        .filter(|cap| requested_but_missing(cap.entitlement, targets, granted))
        .map(|cap| (cap.apple_id, cap.required))
        .collect()
}

pub(crate) fn required_name(entitlement: &str) -> Option<&'static str> {
    AUTOMATIC
        .iter()
        .find(|cap| cap.required && cap.entitlement == entitlement)
        .map(|cap| cap.apple_id)
}

pub(crate) fn missing_error(bundle: &str, capabilities: &[&str]) -> anyhow::Error {
    anyhow!(
        "PROFILE_CAPABILITY_MISSING {bundle}: {}",
        capabilities.join(", ")
    )
}

pub(crate) fn read_profile(path: &Path) -> Result<Dictionary> {
    crate::signer::parse_mobileprovision_plist(path)?
        .remove("Entitlements")
        .and_then(Value::into_dictionary)
        .context("Provisioning profile is missing entitlements")
}

pub(crate) fn check_profile(path: &Path, bundle: &str, targets: &[&Dictionary]) -> Result<()> {
    if !to_enable(targets, None)
        .iter()
        .any(|(_, required)| *required)
    {
        return Ok(());
    }
    let profile = read_profile(path)?;
    let missing: Vec<_> = to_enable(targets, Some(&profile))
        .into_iter()
        .filter_map(|(capability, required)| required.then_some(capability))
        .collect();
    if missing.is_empty() {
        Ok(())
    } else {
        Err(missing_error(bundle, &missing))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_supported_switches_are_requested_and_shared_profiles_need_all_targets() {
        let requirements: SigningCapabilities = serde_json::from_value(serde_json::json!({
            "main": {"com.apple.developer.networking.networkextension": ["packet-tunnel-provider"]},
            "extensions": { ".login": {
                "com.apple.developer.authentication-services.autofill-credential-provider": true,
                "com.apple.developer.applesignin": ["Default"]
            } }
        }))
        .unwrap();
        assert_eq!(
            to_enable(&requirements.main_profile(false), None),
            [("NETWORK_EXTENSIONS", true)]
        );
        assert_eq!(
            to_enable(&requirements.extension_profile(".login"), None),
            [("AUTOFILL_CREDENTIAL_PROVIDER", true)]
        );
        let shared = requirements.main_profile(true);
        assert_eq!(
            to_enable(&shared, None),
            [
                ("NETWORK_EXTENSIONS", true),
                ("AUTOFILL_CREDENTIAL_PROVIDER", true)
            ]
        );

        let profile = tempfile::NamedTempFile::new().unwrap();
        let write_profile = |network_variant: &str| {
            let xml = format!(
                r#"<plist version="1.0"><dict><key>Entitlements</key><dict>
                <key>com.apple.developer.networking.networkextension</key><array><string>{network_variant}</string></array>
                <key>com.apple.developer.authentication-services.autofill-credential-provider</key><true/>
                </dict></dict></plist>"#
            );
            std::fs::write(profile.path(), xml).unwrap();
        };
        write_profile("dns-proxy");
        assert_eq!(
            check_profile(profile.path(), "com.example.app", &shared)
                .unwrap_err()
                .to_string(),
            "PROFILE_CAPABILITY_MISSING com.example.app: NETWORK_EXTENSIONS"
        );
        write_profile("packet-tunnel-provider");
        check_profile(profile.path(), "com.example.app", &shared).unwrap();
    }
}
