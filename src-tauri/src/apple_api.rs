use crate::credentials;
use crate::models::{AscCertificate, AscConfig, AscDevice, CreatePushProfileRequest, VaultProfile};
use crate::signer::inspect_mobileprovision;
use anyhow::{anyhow, Context, Result};
use base64::Engine;
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use reqwest::Client;
use serde::Serialize;
use serde_json::{json, Value};
use apple_codesign::cryptography::InMemoryPrivateKey;
use rsa::pkcs8::EncodePrivateKey;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use x509_certificate::signing::Sign;
use x509_certificate::{CapturedX509Certificate, X509CertificateBuilder};
use zeroize::Zeroizing;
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

pub fn read_key_file(path: &Path) -> Result<Zeroizing<Vec<u8>>> {
    const LIMIT: u64 = 16 * 1024;
    let mut pem = Zeroizing::new(Vec::new());
    fs::File::open(path).context("Cannot open the selected .p8 file")?
        .take(LIMIT + 1).read_to_end(&mut pem)?;
    if pem.is_empty() || pem.len() as u64 > LIMIT {
        return Err(anyhow!("The selected .p8 file has an invalid size."));
    }
    Ok(pem)
}

async fn generate_jwt(config: &AscConfig) -> Result<String> {
    let config = config.clone();
    tokio::task::spawn_blocking(move || {
        let pem = if let Some(id) = &config.key_credential {
            credentials::read(id)?.context("Apple API key is missing from the system credential store. Reconnect Apple.")?
        } else {
            read_key_file(Path::new(&config.private_key_path))?
        };
        jwt_with_key(&config, &pem)
    }).await?
}

fn jwt_with_key(config: &AscConfig, pem: &[u8]) -> Result<String> {
    let key = EncodingKey::from_ec_pem(pem)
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

pub async fn verify_credentials(config: &AscConfig, pem: &[u8]) -> Result<()> {
    let token = jwt_with_key(config, pem)?;
    let client = build_client()?;
    tokio::try_join!(
        asc_request(&client, &token, reqwest::Method::GET, "/devices?limit=1", None),
        asc_request(&client, &token, reqwest::Method::GET, "/certificates?limit=1", None),
    )?;
    Ok(())
}

async fn list_resources(client: &Client, token: &str, first: &str) -> Result<Vec<Value>> {
    let mut path = first.to_owned();
    let mut result = Vec::new();
    for _ in 0..25 {
        let response = asc_request(client, token, reqwest::Method::GET, &path, None).await?;
        let page = response["data"].as_array().context("Apple did not return a resource list")?;
        result.extend(page.iter().cloned());
        let Some(next) = response["links"]["next"].as_str() else { return Ok(result); };
        let next = next.strip_prefix(ASC_BASE).filter(|p| p.starts_with('/'))
            .context("Apple returned an unexpected pagination URL")?;
        path = next.to_owned();
    }
    Err(anyhow!("Apple returned too many pages. Narrow the account’s resources and retry."))
}

pub async fn list_asc_devices(config: &AscConfig) -> Result<Vec<AscDevice>> {
    let token = generate_jwt(config).await?;
    let client = build_client()?;
    let records = list_resources(&client, &token, "/devices?limit=200").await?;
    let mut out = Vec::new();
    for item in records {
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
    Ok(out)
}

pub async fn register_asc_device(config: &AscConfig, name: &str, udid: &str) -> Result<AscDevice> {
    let token = generate_jwt(config).await?;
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
    let token = generate_jwt(config).await?;
    let client = build_client()?;
    let records = list_resources(
        &client, &token, "/certificates?limit=100&fields[certificates]=name,displayName,certificateType,expirationDate,certificateContent,activated",
    ).await?;
    Ok(records.iter().filter_map(|record| {
        let cert = parse_certificate(record)?;
        matches!(cert.certificate_type.as_str(), "DISTRIBUTION" | "IOS_DISTRIBUTION" | "DEVELOPMENT" | "IOS_DEVELOPMENT")
            .then_some(cert)
    }).collect())
}

fn parse_certificate(record: &Value) -> Option<AscCertificate> {
    let attrs = &record["attributes"];
    if attrs["activated"].as_bool() == Some(false) {
        return None;
    }
    let certificate_content = attrs["certificateContent"].as_str()
        .and_then(|content| base64::engine::general_purpose::STANDARD.decode(content).ok());
    let fingerprint_sha256 = certificate_content.as_ref()
        .map(|der| hex::encode_upper(Sha256::digest(der)))
        .unwrap_or_default();
    Some(AscCertificate {
        id: record["id"].as_str()?.to_owned(),
        name: attrs["name"].as_str().unwrap_or_default().to_owned(),
        display_name: attrs["displayName"].as_str().unwrap_or_default().to_owned(),
        certificate_type: attrs["certificateType"].as_str()?.to_owned(),
        expiration_date: attrs["expirationDate"].as_str().unwrap_or_default().to_owned(),
        fingerprint_sha256,
        certificate_content,
    })
}

pub fn is_distribution(cert: &AscCertificate) -> bool {
    matches!(cert.certificate_type.as_str(), "DISTRIBUTION" | "IOS_DISTRIBUTION")
        && chrono::DateTime::parse_from_rfc3339(&cert.expiration_date)
            .is_ok_and(|expiry| expiry > chrono::Utc::now())
}

pub async fn get_or_create_distribution_certificate(
    config: &AscConfig,
    records: &[AscCertificate],
) -> Result<(AscCertificate, String)> {
    let id = format!("asc-signing:{}", config.issuer_id);
    let key_id = id.clone();
    let key = tokio::task::spawn_blocking(move || -> Result<InMemoryPrivateKey> {
        if let Some(key) = credentials::read(&key_id)? {
            return Ok(InMemoryPrivateKey::from_pkcs8_der(key.as_slice())?);
        }
        let rsa = rsa::RsaPrivateKey::new(&mut rand_core::OsRng, 2048)?;
        let der = rsa.to_pkcs8_der()?;
        credentials::write(&key_id, der.as_bytes())?;
        Ok(InMemoryPrivateKey::from_pkcs8_der(der.as_bytes())?)
    }).await??;
    let public_key = key.public_key_data();
    let matches_key = |certificate: &AscCertificate| {
        certificate.certificate_content.as_ref()
            .and_then(|der| CapturedX509Certificate::from_der(der.as_slice()).ok())
            .is_some_and(|certificate| certificate.public_key_data() == public_key)
    };
    if let Some(existing) = records.iter().find(|cert| is_distribution(cert) && matches_key(cert)) {
        return Ok((existing.clone(), id));
    }

    let csr = distribution_csr(&key)?.encode_pem()?;
    let token = generate_jwt(config).await?;
    let client = build_client()?;
    let body = json!({"data": {"type": "certificates", "attributes": {
        "certificateType": "DISTRIBUTION",
        "csrContent": csr,
    }}});
    let response = asc_request(&client, &token, reqwest::Method::POST, "/certificates", Some(body)).await?;
    let issued = parse_certificate(&response["data"]).filter(matches_key)
        .context("Apple did not return a certificate matching the generated signing key. Sync and retry.")?;
    Ok((issued, id))
}

fn distribution_csr(key: &InMemoryPrivateKey) -> Result<x509_certificate::rfc2986::CertificationRequest> {
    let mut builder = X509CertificateBuilder::default();
    builder.subject().append_common_name_utf8_string("SignStudio Apple Distribution")
        .map_err(|_| anyhow!("Invalid certificate subject"))?;
    Ok(builder.create_certificate_signing_request(key)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distribution_csr_uses_the_locally_generated_key() {
        let generated = rsa::RsaPrivateKey::new(&mut rand_core::OsRng, 2048).unwrap();
        let encoded = generated.to_pkcs8_der().unwrap();
        let key = InMemoryPrivateKey::from_pkcs8_der(encoded.as_bytes()).unwrap();
        let request = distribution_csr(&key).unwrap();
        let pem = request.encode_pem().unwrap();
        assert!(pem.starts_with("-----BEGIN CERTIFICATE REQUEST-----"));
        assert_eq!(request.certificate_request_info.subject_public_key_info.subject_public_key.octet_bytes(), &key.public_key_data()[..]);
        assert!(request.signature.octet_bytes().len() >= 256);
    }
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
    if !crate::ipa::is_valid_bundle_id(&req.bundle_id) || req.device_ids.is_empty() || req.certificate_id.is_empty() {
        return Err(anyhow!("An explicit Bundle ID, distribution certificate, and at least one registered device are required."));
    }
    let token = generate_jwt(config).await?;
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
        &uuid::Uuid::new_v4().to_string()[..8]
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

    let mut temp = tempfile::NamedTempFile::new_in(profiles_dir)?;
    temp.write_all(&raw_bytes)?;
    temp.flush()?;
    let mut parsed = inspect_mobileprovision(temp.path(), None)?;
    if req.enable_push && parsed.aps_environment.is_none() {
        return Err(anyhow!("Apple returned a profile without Push Notifications. Check the capability for this Bundle ID in Apple Developer."));
    }
    let path = profiles_dir.join(format!("{}.mobileprovision", parsed.id));
    temp.persist_noclobber(&path).map_err(|e| e.error)?;
    parsed.file_path = path.to_string_lossy().into_owned();
    log(&format!("Saved new profile to {:?}", path));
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
    let existing = asc_request(client, token, reqwest::Method::GET, &query, None).await?;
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
