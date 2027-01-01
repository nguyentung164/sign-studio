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

#[cfg(not(test))]
fn asc_base() -> &'static str {
    "https://api.appstoreconnect.apple.com/v1"
}

#[cfg(test)]
static TEST_BASE: std::sync::OnceLock<String> = std::sync::OnceLock::new();

#[cfg(test)]
fn asc_base() -> &'static str {
    TEST_BASE.get().expect("Apple API tests must use a local server")
}

#[derive(Debug)]
struct AscError {
    status: reqwest::StatusCode,
    detail: String,
}

impl std::fmt::Display for AscError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Apple ({}): {}", self.status, self.detail)
    }
}

impl std::error::Error for AscError {}

fn asc_error(status: reqwest::StatusCode, body: &str) -> AscError {
    let details = serde_json::from_str::<Value>(body).ok()
        .and_then(|json| json["errors"].as_array().map(|errors| {
            errors.iter().filter_map(|e| e["detail"].as_str().or(e["title"].as_str()))
                .collect::<Vec<_>>().join(" ")
        }))
        .filter(|details| !details.is_empty());
    AscError { status, detail: details.unwrap_or_else(|| body.to_owned()) }
}

fn is_conflict(error: &anyhow::Error) -> bool {
    error.downcast_ref::<AscError>().is_some_and(|e| e.status == reqwest::StatusCode::CONFLICT)
}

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
    let url = format!("{}{}", asc_base(), path);
    let mut req = client.request(method, &url).bearer_auth(token);
    if let Some(b) = body {
        req = req.json(&b);
    }
    let resp = req.send().await?;
    let status = resp.status();
    let text = resp.text().await?;
    if !status.is_success() {
        return Err(asc_error(status, &text).into());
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
        let next = next.strip_prefix(asc_base()).filter(|p| p.starts_with('/'))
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

    /// Serves `/bundleIds` like Apple: IDs containing "taken" belong to another team.
    fn serve_bundle_ids(listener: std::net::TcpListener, requests: std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        let mut owned: Vec<String> = vec!["com.mine.app.extra".into()];
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let mut received = Vec::new();
            let (head, body) = loop {
                let mut chunk = [0; 4096];
                let count = stream.read(&mut chunk).unwrap();
                received.extend_from_slice(&chunk[..count]);
                let text = String::from_utf8_lossy(&received).into_owned();
                let Some((head, body)) = text.split_once("\r\n\r\n") else { continue };
                let length = head.lines().find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length: ")
                    .and_then(|value| value.parse::<usize>().ok())).unwrap_or(0);
                if body.len() >= length { break (head.to_owned(), body.to_owned()); }
            };
            let record = |id: &str| json!({"id": format!("res-{id}"), "attributes": {"identifier": id}});
            let (status, response) = if head.starts_with("GET") {
                let wanted = head.split("filter[identifier]=").nth(1).unwrap().split(' ').next().unwrap();
                requests.lock().unwrap().push(format!("GET {wanted}"));
                let found: Vec<_> = owned.iter().filter(|id| id.starts_with(wanted)).map(|id| record(id)).collect();
                ("200 OK", json!({"data": found}))
            } else {
                let json: Value = serde_json::from_str(&body).unwrap();
                let id = json["data"]["attributes"]["identifier"].as_str().unwrap().to_owned();
                requests.lock().unwrap().push(format!("POST {id}"));
                assert_eq!(json["data"]["attributes"]["name"], "My App 2");
                if id.ends_with("taken") {
                    ("409 Conflict", json!({"errors": [{"title": "Invalid", "detail": format!("An App ID with Identifier '{id}' is not available.")}]}))
                } else if id.ends_with("denied") {
                    ("403 Forbidden", json!({"errors": [{"detail": "The key has no access."}]}))
                } else {
                    owned.push(id.clone());
                    ("201 Created", json!({"data": record(&id)}))
                }
            };
            let response = response.to_string();
            write!(stream, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).unwrap();
        }
    }

    #[tokio::test]
    async fn bundle_id_falls_back_to_a_stable_team_specific_id() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        TEST_BASE.set(format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let requests = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = requests.clone();
        std::thread::spawn(move || serve_bundle_ids(listener, log));
        let client = Client::builder().no_proxy().build().unwrap();
        let choose = |id: &'static str, team: &'static str| choose_bundle_id(&client, "token", id, "My App™ 2", team);

        // An available ID is registered unchanged, and a longer existing ID is not mistaken for it.
        assert_eq!(choose("com.mine.app", "TEAM1").await.unwrap(), "com.mine.app");
        assert_eq!(choose("com.mine.app", "TEAM1").await.unwrap(), "com.mine.app");
        assert_eq!(requests.lock().unwrap().iter().filter(|r| r.starts_with("POST")).count(), 1);

        // Another team's ID gets a suffix, and the next install reuses it without creating anything.
        assert_eq!(choose("com.other.taken", "TEAM1").await.unwrap(), "com.other.taken.TEAM1");
        requests.lock().unwrap().clear();
        assert_eq!(choose("com.other.taken", "TEAM1").await.unwrap(), "com.other.taken.TEAM1");
        assert!(requests.lock().unwrap().iter().all(|r| r.starts_with("GET")));

        // Without a team ID, or for other failures, Apple's explanation is reported.
        let error = choose("com.third.taken", "").await.unwrap_err().to_string();
        assert_eq!(error, "Apple (409 Conflict): An App ID with Identifier 'com.third.taken' is not available.");
        requests.lock().unwrap().clear();
        let error = choose("com.denied", "TEAM1").await.unwrap_err().to_string();
        assert_eq!(error, "Apple (403 Forbidden): The key has no access.");
        assert_eq!(requests.lock().unwrap().iter().filter(|r| r.starts_with("POST")).count(), 1);
    }

    #[test]
    fn apple_names_contain_only_accepted_characters() {
        assert_eq!(apple_name("  RyukGram+ (Beta) "), "RyukGram Beta");
        assert_eq!(apple_name("微信"), "App");
        assert_eq!(apple_name(&"a".repeat(80)).len(), 40);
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
            if !is_conflict(&e) {
                log(&format!("Note enabling {}: {}", cap, e));
            }
        }
    }

    // 3. Create Ad Hoc Profile (unique timestamped name avoids 409 Conflict on regeneration)
    let profile_name = format!(
        "SignStudio {} AdHoc {}",
        apple_name(&req.app_name),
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
        if req.push_optional {
            log("Note: Apple returned a profile without Push Notifications.");
        } else {
            return Err(anyhow!("Apple returned a profile without Push Notifications. Check the capability for this Bundle ID in Apple Developer."));
        }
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

/// Apple only accepts ASCII letters, digits and spaces in App ID names.
fn apple_name(name: &str) -> String {
    let cleaned: String = name.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { ' ' }).collect();
    let cleaned = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if cleaned.is_empty() { "App".into() } else { cleaned.chars().take(40).collect() }
}

/// Returns the Bundle ID to sign with. App IDs are unique across all Apple teams, so an ID owned by
/// another developer is replaced with the same ID plus this team's ID.
pub async fn resolve_bundle_id(config: &AscConfig, identifier: &str, name: &str, team_id: &str) -> Result<String> {
    let token = generate_jwt(config).await?;
    choose_bundle_id(&build_client()?, &token, identifier, name, team_id).await
}

async fn choose_bundle_id(client: &Client, token: &str, identifier: &str, name: &str, team_id: &str) -> Result<String> {
    if find_bundle_id(client, token, identifier).await?.is_some() {
        return Ok(identifier.to_owned());
    }
    let alternate = (!team_id.is_empty()).then(|| format!("{identifier}.{team_id}"));
    // Checked first so that repeat installs keep updating the same app.
    if let Some(alternate) = &alternate {
        if find_bundle_id(client, token, alternate).await?.is_some() {
            return Ok(alternate.clone());
        }
    }
    match (create_bundle_id(client, token, identifier, name).await, alternate) {
        (Ok(_), _) => Ok(identifier.to_owned()),
        (Err(error), Some(alternate)) if is_conflict(&error) => {
            create_bundle_id(client, token, &alternate, name).await?;
            Ok(alternate)
        }
        (Err(error), _) => Err(error),
    }
}

async fn find_bundle_id(client: &Client, token: &str, identifier: &str) -> Result<Option<String>> {
    // The filter also returns longer identifiers, so compare the exact value.
    let query = format!("/bundleIds?limit=200&filter[identifier]={identifier}");
    Ok(list_resources(client, token, &query).await?.iter()
        .find(|item| item["attributes"]["identifier"].as_str() == Some(identifier))
        .and_then(|item| item["id"].as_str())
        .map(str::to_owned))
}

async fn create_bundle_id(client: &Client, token: &str, identifier: &str, name: &str) -> Result<String> {
    let body = json!({
        "data": {
            "type": "bundleIds",
            "attributes": {
                "identifier": identifier,
                "name": apple_name(name),
                "platform": "IOS"
            }
        }
    });
    let created = asc_request(client, token, reqwest::Method::POST, "/bundleIds", Some(body)).await?;
    created["data"]["id"].as_str().map(str::to_owned)
        .ok_or_else(|| anyhow!("Missing bundleId id in Apple response"))
}

async fn find_or_create_bundle_id(client: &Client, token: &str, identifier: &str, name: &str) -> Result<String> {
    match find_bundle_id(client, token, identifier).await? {
        Some(id) => Ok(id),
        None => create_bundle_id(client, token, identifier, name).await,
    }
}
