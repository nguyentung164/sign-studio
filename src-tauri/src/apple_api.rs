use crate::models::{AscCertificate, AscConfig, AscDevice, CreatePushProfileRequest, VaultProfile};
use crate::signer::inspect_mobileprovision;
use anyhow::{anyhow, Context, Result};
use base64::Engine;
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use reqwest::Client;
use serde::Serialize;
use serde_json::{json, Value};
use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

const ASC_BASE: &str = "https://api.appstoreconnect.apple.com/v1";

#[derive(Serialize)]
struct AscClaims<'a> {
    iss: &'a str,
    iat: u64,
    exp: u64,
    aud: &'a str,
}

fn generate_jwt(config: &AscConfig) -> Result<String> {
    let pem = fs::read(&config.private_key_path)
        .with_context(|| format!("Cannot read .p8 private key: {}", config.private_key_path))?;
    let key = EncodingKey::from_ec_pem(&pem)
        .map_err(|e| anyhow!("Invalid ES256 .p8 private key: {}", e))?;

    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
    let claims = AscClaims {
        iss: &config.issuer_id,
        iat: now,
        exp: now + 900, // 15 minutes
        aud: "appstoreconnect-v1",
    };

    let mut header = Header::new(Algorithm::ES256);
    header.kid = Some(config.key_id.clone());
    header.typ = Some("JWT".to_string());

    encode(&header, &claims, &key).map_err(|e| anyhow!("Failed signing ASC JWT: {}", e))
}

fn build_client() -> Result<Client> {
    Client::builder()
        .user_agent("SignStudio/1.0")
        .connect_timeout(std::time::Duration::from_secs(15))
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(Into::into)
}

async fn asc_request(
    client: &Client,
    token: &str,
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
) -> Result<Value> {
    let url = format!("{}{}", ASC_BASE, path);
    let mut req = client.request(method, &url).bearer_auth(token);
    if let Some(b) = body {
        req = req.json(&b);
    }
    let resp = req.send().await?;
    let status = resp.status();
    let text = resp.text().await?;
    if !status.is_success() {
        return Err(anyhow!("App Store Connect API ({}): {}", status, text));
    }
    if text.is_empty() {
        return Ok(Value::Null);
    }
    Ok(serde_json::from_str(&text)?)
}

pub async fn list_asc_devices(config: &AscConfig) -> Result<Vec<AscDevice>> {
    let token = generate_jwt(config)?;
    let client = build_client()?;
    let json = asc_request(&client, &token, reqwest::Method::GET, "/devices?limit=200", None).await?;
    let mut out = Vec::new();
    if let Some(arr) = json.get("data").and_then(|v| v.as_array()) {
        for item in arr {
            let id = item.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string();
            let attrs = item.get("attributes").unwrap_or(&Value::Null);
            out.push(AscDevice {
                id,
                name: attrs.get("name").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                udid: attrs.get("udid").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                platform: attrs.get("platform").and_then(|v| v.as_str()).unwrap_or("IOS").to_string(),
                status: attrs.get("status").and_then(|v| v.as_str()).unwrap_or("ENABLED").to_string(),
                model: attrs.get("model").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
            });
        }
    }
    Ok(out)
}

pub async fn register_asc_device(config: &AscConfig, name: &str, udid: &str) -> Result<AscDevice> {
    let token = generate_jwt(config)?;
    let client = build_client()?;
    let body = json!({
        "data": {
            "type": "devices",
            "attributes": {
                "name": name,
                "platform": "IOS",
                "udid": udid
            }
        }
    });
    let json = asc_request(&client, &token, reqwest::Method::POST, "/devices", Some(body)).await?;
    let item = json.get("data").ok_or_else(|| anyhow!("Missing device data"))?;
    let attrs = item.get("attributes").unwrap_or(&Value::Null);
    Ok(AscDevice {
        id: item.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        name: attrs.get("name").and_then(|v| v.as_str()).unwrap_or(name).to_string(),
        udid: attrs.get("udid").and_then(|v| v.as_str()).unwrap_or(udid).to_string(),
        platform: attrs.get("platform").and_then(|v| v.as_str()).unwrap_or("IOS").to_string(),
        status: attrs.get("status").and_then(|v| v.as_str()).unwrap_or("ENABLED").to_string(),
        model: attrs.get("model").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
    })
}

pub async fn list_asc_certificates(config: &AscConfig) -> Result<Vec<AscCertificate>> {
    let token = generate_jwt(config)?;
    let client = build_client()?;
    let json = asc_request(
        &client,
        &token,
        reqwest::Method::GET,
        "/certificates?limit=100",
        None,
    )
    .await?;
    let mut out = Vec::new();
    if let Some(arr) = json.get("data").and_then(|v| v.as_array()) {
        for item in arr {
            let id = item.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string();
            let attrs = item.get("attributes").unwrap_or(&Value::Null);
            let ctype = attrs
                .get("certificateType")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            if !(ctype.contains("DISTRIBUTION") || ctype.contains("DEVELOPMENT")) {
                continue;
            }
            out.push(AscCertificate {
                id,
                name: attrs.get("name").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                display_name: attrs
                    .get("displayName")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                certificate_type: ctype,
                expiration_date: attrs
                    .get("expirationDate")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
            });
        }
    }
    Ok(out)
}

/// 1-Click Automated Apple Developer Push Profile Builder:
/// Creates/reuses Explicit Bundle ID, enables Push + App Groups + Communication + Time-Sensitive,
/// generates an IOS_APP_ADHOC profile, saves `.mobileprovision`, and returns parsed `VaultProfile`.
pub async fn create_push_adhoc_profile(
    config: &AscConfig,
    req: &CreatePushProfileRequest,
    profiles_dir: &Path,
    log: &(dyn Fn(&str) + Send + Sync),
) -> Result<VaultProfile> {
    let token = generate_jwt(config)?;
    let client = build_client()?;

    // 1. Find or create Explicit Bundle ID
    log(&format!("Checking/registering Explicit Bundle ID: {}", req.bundle_id));
    let bundle_resource_id = find_or_create_bundle_id(&client, &token, &req.bundle_id, &req.app_name).await?;

    // 2. Enable capabilities
    let mut caps = Vec::new();
    if req.enable_push {
        caps.push("PUSH_NOTIFICATIONS");
    }
    if !req.app_group_id.trim().is_empty() {
        caps.push("APP_GROUPS");
    }
    if req.enable_communication {
        caps.push("USERNOTIFICATIONS_COMMUNICATION");
    }
    if req.enable_time_sensitive {
        caps.push("USERNOTIFICATIONS_TIMESENSITIVE");
    }

    for cap in caps {
        log(&format!("Enabling capability: {}", cap));
        let cap_body = json!({
            "data": {
                "type": "bundleIdCapabilities",
                "attributes": {
                    "capabilityType": cap
                },
                "relationships": {
                    "bundleId": {
                        "data": {
                            "type": "bundleIds",
                            "id": bundle_resource_id
                        }
                    }
                }
            }
        });
        // Ignore 409 Conflict if capability is already enabled
        if let Err(e) = asc_request(&client, &token, reqwest::Method::POST, "/bundleIdCapabilities", Some(cap_body)).await {
            let msg = e.to_string();
            if !msg.contains("409") && !msg.contains("already") {
                log(&format!("Note enabling {}: {}", cap, msg));
            }
        }
    }

    // 3. Create Ad Hoc Profile (unique timestamped name avoids 409 Conflict on regeneration)
    let profile_name = format!(
        "SignStudio {} AdHoc {}",
        req.app_name,
        chrono::Utc::now().format("%Y%m%d_%H%M")
    );
    log(&format!("Generating IOS_APP_ADHOC profile: {}", profile_name));
    let device_refs: Vec<Value> = req
        .device_ids
        .iter()
        .map(|id| json!({ "type": "devices", "id": id }))
        .collect();

    let profile_body = json!({
        "data": {
            "type": "profiles",
            "attributes": {
                "name": profile_name,
                "profileType": "IOS_APP_ADHOC"
            },
            "relationships": {
                "bundleId": {
                    "data": { "type": "bundleIds", "id": bundle_resource_id }
                },
                "certificates": {
                    "data": [{ "type": "certificates", "id": req.certificate_id }]
                },
                "devices": {
                    "data": device_refs
                }
            }
        }
    });

    let created = asc_request(&client, &token, reqwest::Method::POST, "/profiles", Some(profile_body)).await?;
    let content_b64 = created
        .get("data")
        .and_then(|d| d.get("attributes"))
        .and_then(|a| a.get("profileContent"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow!("profileContent missing in Apple response"))?;

    let raw_bytes = base64::engine::general_purpose::STANDARD
        .decode(content_b64)
        .context("Failed decoding profileContent base64")?;

    let safe_file = format!(
        "{}_AdHoc.mobileprovision",
        req.bundle_id.replace('.', "_")
    );
    let save_path = profiles_dir.join(safe_file);
    fs::write(&save_path, raw_bytes)?;
    log(&format!("Saved new profile to {:?}", save_path));

    let parsed = inspect_mobileprovision(&save_path, None)?;
    if !req.app_group_id.trim().is_empty() && parsed.app_groups.is_empty() {
        log("Note: Apple's App Store Connect API enabled App Groups capability, but linking a specific group.* container requires assigning it once in Apple Developer Portal -> Identifiers.");
    }
    Ok(parsed)
}

async fn find_or_create_bundle_id(
    client: &Client,
    token: &str,
    identifier: &str,
    name: &str,
) -> Result<String> {
    let query = format!("/bundleIds?filter[identifier]={}", identifier);
    if let Ok(existing) = asc_request(client, token, reqwest::Method::GET, &query, None).await {
        if let Some(arr) = existing.get("data").and_then(|v| v.as_array()) {
            for item in arr {
                let id_str = item
                    .get("attributes")
                    .and_then(|a| a.get("identifier"))
                    .and_then(|v| v.as_str())
                    .unwrap_or_default();
                if id_str == identifier {
                    if let Some(rid) = item.get("id").and_then(|v| v.as_str()) {
                        return Ok(rid.to_string());
                    }
                }
            }
        }
    }

    let body = json!({
        "data": {
            "type": "bundleIds",
            "attributes": {
                "identifier": identifier,
                "name": name,
                "platform": "IOS"
            }
        }
    });
    let created = asc_request(client, token, reqwest::Method::POST, "/bundleIds", Some(body)).await?;
    created
        .get("data")
        .and_then(|d| d.get("id"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| anyhow!("Missing bundleId id in Apple response"))
}
