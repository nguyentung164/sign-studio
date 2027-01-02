//! Signs in with an Apple ID, the way Xcode does, to obtain a development certificate and profile.
//! The private developer services are handled by the `isideload` crate.

use crate::credentials;
use crate::devices;
use crate::models::{AppleIdConfig, AppleTeam, PrepareAppleSigningRequest, PreparedAppleSigning};
use crate::storage::Storage;
use crate::{preflight, signer};
use anyhow::{anyhow, ensure, Context, Result};
use isideload::anisette::remote_v3::{RemoteV3AnisetteProvider, DEFAULT_ANISETTE_V3_URL};
use isideload::auth::apple_account::{
    AppToken, AppleAccount, TwoFactorCallbackParams, TwoFactorCallbackResponse,
};
use isideload::dev::developer_session::{
    AppIdsApi, CertificatesApi, DeveloperDevice, DeveloperSession, DeveloperTeam,
    DevelopmentCertificate, DevicesApi, ListAppIdsResponse, TeamsApi,
};
use isideload::util::storage::SideloadingStorage;
use isideload::SideloadError;
use rootcause::{report, Report};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{oneshot, Notify};
use x509_certificate::signing::Sign;
use zeroize::Zeroizing;

const SESSION: &str = "apple-id:session";
const PASSWORD: &str = "apple-id:password";
const MACHINE: &str = "SignStudio";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const PROMPT_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// The UI opens the sign-in dialog when it receives this error.
pub const LOGIN_REQUIRED: &str = "APPLE_ID_LOGIN_REQUIRED";
const PUSH_NEEDS_PAID_TEAM: &str = "PUSH_NEEDS_PAID_TEAM: a free Apple ID cannot receive push notifications.";

#[derive(Default)]
pub struct AppleIdState {
    session: tokio::sync::Mutex<Option<DeveloperSession>>,
    prompt: std::sync::Mutex<Option<(String, oneshot::Sender<PromptAnswer>)>>,
    cancel: Notify,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PhoneNumber {
    id: u32,
    last_digits: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RevocableCertificate {
    serial: String,
    name: String,
    machine_name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
enum Prompt {
    TwoFactor {
        sms: bool,
        /// Apple rejected the previous method, so a new one must be chosen before entering a code.
        choose_method: bool,
        numbers: Vec<PhoneNumber>,
        selected_number: Option<u32>,
        last_error: Option<String>,
    },
    CertificateLimit {
        certificates: Vec<RevocableCertificate>,
    },
}

#[derive(Debug, Clone, Serialize)]
struct PromptEvent {
    id: String,
    #[serde(flatten)]
    prompt: Prompt,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum PromptAnswer {
    Code { code: String },
    Sms { number_id: u32 },
    Devices,
    Resend,
    Revoke { serials: Vec<String> },
    Cancel,
}

impl AppleIdState {
    pub fn answer(&self, id: &str, answer: PromptAnswer) {
        let mut prompt = self.prompt.lock().unwrap();
        if prompt.as_ref().is_some_and(|(current, _)| current == id) {
            if let Some((_, sender)) = prompt.take() {
                let _ = sender.send(answer);
            }
        }
    }

    /// Stops the sign-in that is currently running.
    pub fn cancel(&self) {
        self.prompt.lock().unwrap().take();
        self.cancel.notify_waiters();
    }
}

async fn ask(app: &AppHandle, prompt: Prompt) -> PromptAnswer {
    let id = uuid::Uuid::new_v4().to_string();
    let (sender, receiver) = oneshot::channel();
    *app.state::<AppleIdState>().prompt.lock().unwrap() = Some((id.clone(), sender));
    let _ = app.emit("apple-id-prompt", Some(PromptEvent { id, prompt }));
    let answer = tokio::time::timeout(PROMPT_TIMEOUT, receiver).await;
    let _ = app.emit("apple-id-prompt", None::<PromptEvent>);
    answer.ok().and_then(|answer| answer.ok()).unwrap_or(PromptAnswer::Cancel)
}

/// Keeps the library's device identity and signing key in the system credential store.
struct SystemStorage;

fn credential_id(key: &str) -> String {
    format!("apple-id:{key}")
}

impl SideloadingStorage for SystemStorage {
    fn store(&self, key: &str, value: &str) -> Result<(), Report> {
        self.store_data(key, value.as_bytes())
    }

    fn retrieve(&self, key: &str) -> Result<Option<String>, Report> {
        Ok(self.retrieve_data(key)?.map(String::from_utf8).transpose()?)
    }

    fn delete(&self, key: &str) -> Result<bool, Report> {
        let id = credential_id(key);
        let existed = credentials::read(&id).map_err(into_report)?.is_some();
        credentials::remove(&id).map_err(into_report)?;
        Ok(existed)
    }

    // Raw bytes: base64 would exceed the 2560-byte limit of one Windows credential.
    fn store_data(&self, key: &str, value: &[u8]) -> Result<(), Report> {
        credentials::write(&credential_id(key), value).map_err(into_report)
    }

    fn retrieve_data(&self, key: &str) -> Result<Option<Vec<u8>>, Report> {
        Ok(credentials::read(&credential_id(key)).map_err(into_report)?.map(|value| value.to_vec()))
    }
}

fn into_report(error: anyhow::Error) -> Report {
    report!("{error:#}").into()
}

/// Keep the previous isideload credential name so existing accounts retain their signing key.
fn signing_key_id(email: &str) -> String {
    credential_id(&format!("{}/key", hex::encode(Sha256::digest(email.as_bytes()))))
}

fn service_error(report: &Report) -> Option<(i64, String)> {
    report.iter_reports().find_map(|node| match node.downcast_current_context::<SideloadError>()? {
        SideloadError::AuthWithMessage(code, message) | SideloadError::DeveloperError(code, message) => {
            Some((*code, message.clone()))
        }
        _ => None,
    })
}

pub(crate) fn explain(report: Report) -> anyhow::Error {
    if let Some((code, message)) = service_error(&report) {
        return anyhow!("Apple ({code}): {message}");
    }
    let text = report.iter_reports()
        .map(|node| node.format_current_context().to_string().trim().replace('\n', " "))
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join(": ");
    anyhow!("{text}")
}

fn session_expired(report: &Report) -> bool {
    service_error(report).is_some_and(|(code, _)| code == 1100)
        || report.iter_reports().any(|node| node.format_current_context().to_string().contains("401 Unauthorized"))
}

async fn request<T>(future: impl Future<Output = Result<T, Report>>) -> Result<T, Report> {
    tokio::time::timeout(REQUEST_TIMEOUT, future).await
        .map_err(|_| report!("Apple did not respond within {} seconds", REQUEST_TIMEOUT.as_secs()))?
}

/// Apple never received or never processed these requests, or asked to slow down.
fn is_transient(report: &Report) -> bool {
    if service_error(report).is_some() {
        return false;
    }
    report.iter_reports().any(|node| {
        let text = node.format_current_context().to_string();
        ["did not respond within", "error sending request", "429 Too Many", "500 Internal", "502 Bad", "503 Service", "504 Gateway"]
            .iter().any(|term| text.contains(term))
    })
}

/// Repeats a read-only request after a temporary failure. Requests that change the account are sent once.
macro_rules! read {
    ($call:expr) => {{
        let mut attempt = 0;
        loop {
            match request($call).await {
                Err(error) if attempt < 2 && is_transient(&error) => {
                    attempt += 1;
                    tokio::time::sleep(Duration::from_secs(attempt * 2)).await;
                }
                result => break result.map_err(provisioning_error),
            }
        }
    }};
}

#[derive(Serialize, Deserialize)]
struct SavedSession {
    #[serde(default)]
    owner: Option<String>,
    token: AppToken,
    adsid: String,
}

fn token_is_current(token: &AppToken, now: SystemTime) -> bool {
    // Apple reports the expiry in milliseconds.
    let now = now.duration_since(UNIX_EPOCH).unwrap_or_default() + Duration::from_secs(300);
    u128::from(token.expiry) > now.as_millis()
}

async fn open_account(email: &str) -> Result<AppleAccount, Report> {
    // The library leaves the choice of TLS provider to the app.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let anisette = RemoteV3AnisetteProvider::new(DEFAULT_ANISETTE_V3_URL, Box::new(SystemStorage), "0".into())?;
    request(AppleAccount::builder(email).anisette_provider(anisette).err_429_retries(Some(2)).build()).await
}

async fn authenticate(app: &AppHandle, email: &str, password: &str) -> Result<DeveloperSession> {
    let login = async {
        let mut account = open_account(email).await?;
        account.login(password, |params: TwoFactorCallbackParams| {
            let app = app.clone();
            async move {
                let answer = ask(&app, Prompt::TwoFactor {
                    sms: params.sms,
                    choose_method: params.unknown,
                    numbers: params.numbers.into_iter()
                        .map(|number| PhoneNumber { id: number.id, last_digits: number.last_two_digits })
                        .collect(),
                    selected_number: params.selected_number_id,
                    last_error: params.last_error,
                }).await;
                Ok::<_, Report>(match answer {
                    PromptAnswer::Code { code } => TwoFactorCallbackResponse::SubmitCode(code),
                    PromptAnswer::Sms { number_id } => TwoFactorCallbackResponse::SendSms(number_id),
                    PromptAnswer::Devices => TwoFactorCallbackResponse::SendToDevices,
                    PromptAnswer::Resend => TwoFactorCallbackResponse::ResendCode,
                    PromptAnswer::Revoke { .. } | PromptAnswer::Cancel => TwoFactorCallbackResponse::Abort,
                })
            }
        }).await?;
        request(DeveloperSession::from_account(&mut account)).await
    };
    let state = app.state::<AppleIdState>();
    let session = tokio::select! {
        session = login => session.map_err(explain)?,
        _ = state.cancel.notified() => return Err(anyhow!("Apple ID sign-in was cancelled.")),
    };
    Ok(session)
}

fn save_session(app: &AppHandle, email: &str, session: &DeveloperSession) -> Result<()> {
    let saved = Zeroizing::new(serde_json::to_vec(&SavedSession {
        owner: Some(signing_key_id(email)), token: session.token.clone(), adsid: session.adsid.clone(),
    })?);
    // Without a saved session the user only has to sign in again after restarting the app.
    if let Err(error) = credentials::write(SESSION, &saved) {
        let _ = credentials::remove(SESSION);
        crate::emit_log(app, "warn", None, "apple-id", &format!("The Apple ID session was not saved: {error:#}"));
    }
    Ok(())
}

async fn restore(app: &AppHandle, email: &str, interactive: bool) -> Result<DeveloperSession> {
    let saved = credentials::read(SESSION)?
        .and_then(|bytes| serde_json::from_slice::<SavedSession>(&bytes).ok())
        .filter(|saved| saved.owner.as_ref().is_none_or(|id| *id == signing_key_id(email)))
        .filter(|saved| token_is_current(&saved.token, SystemTime::now()));
    if let Some(saved) = saved {
        let account = open_account(email).await.map_err(explain)?;
        return Ok(DeveloperSession::new(
            saved.token, saved.adsid, account.grandslam_client.clone(), account.anisette_generator.clone(),
        ));
    }
    ensure!(interactive, LOGIN_REQUIRED);
    let password = credentials::read(PASSWORD)?.ok_or_else(|| anyhow!(LOGIN_REQUIRED))?;
    crate::emit_log(app, "info", None, "apple-id", "The Apple ID session expired. Signing in again...");
    let session = authenticate(app, email, std::str::from_utf8(&password)?).await?;
    save_session(app, email, &session)?;
    Ok(session)
}

pub async fn login(
    app: &AppHandle,
    storage: &Storage,
    email: &str,
    password: Zeroizing<String>,
    remember: bool,
) -> Result<AppleIdConfig> {
    let mut session = authenticate(app, email, &password).await?;
    let teams: Vec<AppleTeam> = request(session.list_teams()).await.map_err(explain)?
        .into_iter()
        .map(|team| AppleTeam { personal: is_personal(&team), name: team.name.unwrap_or_else(|| team.team_id.clone()), id: team.team_id })
        .collect();
    let team_id = storage.get_apple_id()
        .filter(|old| old.email.eq_ignore_ascii_case(email) && teams.iter().any(|team| team.id == old.team_id))
        .map(|old| old.team_id)
        .or_else(|| default_team(&teams))
        .context("This Apple ID has no developer team. Open developer.apple.com once with this account and accept the agreement.")?;
    if remember {
        credentials::write(PASSWORD, password.as_bytes())?;
    } else {
        credentials::remove(PASSWORD)?;
    }
    let config = AppleIdConfig { email: email.to_owned(), team_id, teams };
    storage.set_apple_id(Some(config.clone()))?;
    save_session(app, email, &session)?;
    *app.state::<AppleIdState>().session.lock().await = Some(session);
    Ok(config)
}

/// A paid membership outlives the 7-day limit of a free Personal Team.
fn default_team(teams: &[AppleTeam]) -> Option<String> {
    teams.iter().find(|team| team.personal != Some(true) && !team.name.contains("(Personal Team)")).or(teams.first())
        .map(|team| team.id.clone())
}

/// Forgets the session and password. The signing key and device identity stay, so that signing in
/// again neither uses up another certificate nor counts as a new computer.
pub async fn logout(app: &AppHandle, storage: &Storage) -> Result<()> {
    credentials::remove(SESSION)?;
    credentials::remove(PASSWORD)?;
    *app.state::<AppleIdState>().session.lock().await = None;
    storage.set_apple_id(None)
}

fn provisioning_error(error: Report) -> anyhow::Error {
    if session_expired(&error) {
        return anyhow!(LOGIN_REQUIRED);
    }
    explain(error)
}

fn is_personal(team: &DeveloperTeam) -> Option<bool> {
    if team.name.as_deref().is_some_and(|name| name.contains("(Personal Team)")) {
        return Some(true);
    }
    match team.r#type.as_deref()?.to_ascii_lowercase().as_str() {
        "personal" | "free" => Some(true),
        "company" | "organization" | "enterprise" => Some(false),
        _ => None,
    }
}

pub(crate) fn extension_ids(main: &str, suffixes: &[String]) -> Result<Vec<String>> {
    ensure!(crate::ipa::is_valid_bundle_id(main) && main.len() <= 255, "Invalid Bundle ID: {main}");
    let mut ids = Vec::with_capacity(suffixes.len());
    for suffix in suffixes {
        let id = format!("{main}{suffix}");
        ensure!(suffix.starts_with('.') && crate::ipa::is_valid_bundle_id(&id) && id.len() <= 255,
            "Invalid extension Bundle ID: {id}. Check the app prefix and extension settings.");
        ensure!(!ids.contains(&id), "Duplicate extension Bundle ID: {id}");
        ids.push(id);
    }
    Ok(ids)
}

/// Whether the team is free, its App ID limit and the IDs left. `None` when Apple reports no limit.
fn capacity(team: &DeveloperTeam, ids: &ListAppIdsResponse) -> (bool, Option<usize>, Option<usize>) {
    let personal = is_personal(team) == Some(true) || ids.max_quantity == Some(10);
    let max = ids.max_quantity.filter(|n| *n > 0).or(personal.then_some(10)).map(|n| n as usize);
    let available = ids.available_quantity.and_then(|n| usize::try_from(n).ok())
        .or_else(|| Some(max?.saturating_sub(ids.app_ids.len())));
    (personal, max, available)
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Quota {
    personal: bool,
    max_app_ids: Option<usize>,
    available_app_ids: Option<usize>,
    registered_devices: usize,
    app_ids: Vec<QuotaId>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct QuotaId {
    identifier: String,
    name: String,
    expires_at: Option<String>,
}

pub async fn quota(app: &AppHandle, config: &AppleIdConfig) -> Result<Quota> {
    let state = app.state::<AppleIdState>();
    let mut current = state.session.lock().await;
    let account = read_account(app, config, &mut current, false).await?;
    let (personal, max_app_ids, available_app_ids) = capacity(&account.team, &account.ids);
    Ok(Quota {
        personal, max_app_ids, available_app_ids,
        registered_devices: account.devices.len(),
        app_ids: account.ids.app_ids.into_iter().map(|id| QuotaId {
            identifier: id.identifier, name: id.name,
            expires_at: id.expiration_date.map(|date| date.to_xml_format()),
        }).collect(),
    })
}

struct Account {
    team: DeveloperTeam,
    devices: Vec<DeveloperDevice>,
    ids: ListAppIdsResponse,
}

struct SigningPlan {
    team: DeveloperTeam,
    ids: ListAppIdsResponse,
    bundles: Vec<String>,
    missing_devices: Vec<String>,
}

fn plan(
    team: DeveloperTeam,
    ids: ListAppIdsResponse,
    devices: &[DeveloperDevice],
    requests: &[PrepareAppleSigningRequest],
) -> Result<SigningPlan> {
    let known = ids.app_ids.iter().map(|id| id.identifier.as_str()).collect::<Vec<_>>();
    let mut bundles = Vec::new();
    let mut new_ids = std::collections::BTreeSet::new();
    let mut missing_devices = Vec::<String>::new();
    for signing in requests {
        ensure!(crate::ipa::is_valid_bundle_id(&signing.bundle_id), "Enter a valid Bundle ID.");
        ensure!(!signing.device_udids.is_empty(), "Select at least one iPhone or iPad.");
        if signing.keep_notifications {
            ensure!(is_personal(&team) != Some(true), PUSH_NEEDS_PAID_TEAM);
        }
        // With notifications, the app keeps its own ID. Extensions share the App ID of the main app.
        let bundle = if signing.keep_notifications { signing.bundle_id.clone() } else {
            choose_bundle_id(&known, &signing.bundle_id, &team.team_id, signing.allow_bundle_change)
        };
        if signing.keep_notifications && !known.contains(&bundle.as_str()) {
            let own = format!("{bundle}.{}", team.team_id);
            if !known.contains(&own.as_str()) {
                new_ids.insert(own);
            }
        }
        let extensions = extension_ids(&bundle, &signing.extension_suffixes)?;
        for id in std::iter::once(&bundle).chain(&extensions) {
            if !signing.keep_notifications && !known.contains(&id.as_str()) {
                new_ids.insert(id.clone());
            }
        }
        bundles.push(bundle);
        for udid in &signing.device_udids {
            if let Some(device) = devices.iter().find(|device| device.device_number.eq_ignore_ascii_case(udid)) {
                let status = device.status.as_deref().unwrap_or_default().to_ascii_lowercase();
                ensure!(!matches!(status.as_str(), "disabled" | "inactive" | "processing" | "pending"),
                    "Device '{}' is {status} on Apple Developer. Check its registration before signing.",
                    device.name.as_deref().unwrap_or("iOS"));
            } else {
                ensure!(!signing.renewal, "Device registration is required. Renew manually.");
                if !missing_devices.iter().any(|id| id.eq_ignore_ascii_case(udid)) {
                    missing_devices.push(udid.clone());
                }
            }
        }
    }

    let (personal, _, available) = capacity(&team, &ids);
    if let Some(available) = available {
        ensure!(new_ids.len() <= available,
            "APPLE_QUOTA: App ID limit: {} new IDs required, {} available. Remove optional extensions, select fewer apps or wait for IDs to expire. Needed: {}",
            new_ids.len(), available, new_ids.into_iter().collect::<Vec<_>>().join(", "));
    }
    if personal && !missing_devices.is_empty() {
        let registered = devices.iter().map(|device| device.device_number.to_ascii_lowercase())
            .collect::<std::collections::HashSet<_>>().len();
        ensure!(registered + missing_devices.len() <= 3,
            "APPLE_QUOTA: Personal Team device limit: {registered} registered, {} new, 3 allowed for iOS. Select a registered device or wait.", missing_devices.len());
    }
    Ok(SigningPlan { team, ids, bundles, missing_devices })
}

async fn discover(
    app: &AppHandle,
    config: &AppleIdConfig,
    current: &mut Option<DeveloperSession>,
    requests: &[PrepareAppleSigningRequest],
) -> Result<SigningPlan> {
    let interactive = requests.iter().all(|request| !request.renewal);
    let account = read_account(app, config, current, interactive).await?;
    plan(account.team, account.ids, &account.devices, requests)
}

/// Read-only discovery can be repeated after session expiration. A failed write is never replayed.
async fn read_account(
    app: &AppHandle,
    config: &AppleIdConfig,
    current: &mut Option<DeveloperSession>,
    interactive: bool,
) -> Result<Account> {
    for retry in [false, true] {
        if current.is_none() {
            *current = Some(restore(app, &config.email, interactive).await?);
        }
        let session = current.as_mut().context(LOGIN_REQUIRED)?;
        let result = async {
            let teams = read!(session.list_teams())?;
            let team = teams.into_iter().find(|team| team.team_id == config.team_id)
                .context("Your selected Apple team is unavailable. Sign in and select your original team.")?;
            let devices = read!(session.list_devices(&team, None))?;
            let ids = read!(session.list_app_ids(&team, None))?;
            Ok(Account { team, devices, ids })
        }.await;
        if result.as_ref().is_err_and(|error: &anyhow::Error| error.to_string() == LOGIN_REQUIRED) {
            *current = None;
            credentials::remove(SESSION)?;
            if !retry && interactive {
                continue;
            }
        }
        return result;
    }
    Err(anyhow!(LOGIN_REQUIRED))
}

pub async fn check_batch(
    app: &AppHandle,
    config: &AppleIdConfig,
    requests: &[PrepareAppleSigningRequest],
) -> Result<Vec<String>> {
    if requests.is_empty() {
        return Ok(Vec::new());
    }
    let state = app.state::<AppleIdState>();
    let mut current = state.session.lock().await;
    Ok(discover(app, config, &mut current, requests).await?.bundles)
}

pub async fn prepare_signing(
    app: &AppHandle,
    storage: &Arc<Storage>,
    config: &AppleIdConfig,
    signing: &PrepareAppleSigningRequest,
) -> Result<PreparedAppleSigning> {
    let state = app.state::<AppleIdState>();
    let mut current = state.session.lock().await;
    if signing.keep_notifications {
        // The library only issues development certificates, which Apple limits to its test push service.
        let account = read_account(app, config, &mut current, true).await?;
        ensure!(is_personal(&account.team) != Some(true), PUSH_NEEDS_PAID_TEAM);
        let api = crate::apple_api::AppleApi::with_session(current.clone().context(LOGIN_REQUIRED)?, account.team)?;
        let key_id = format!("{}/distribution", signing_key_id(&config.email));
        let result = crate::prepare_distribution(signing, &api, &key_id, storage, app).await;
        if result.as_ref().is_err_and(|error| error.to_string() == LOGIN_REQUIRED) {
            *current = None;
            credentials::remove(SESSION)?;
        }
        return result;
    }
    let plan = discover(app, config, &mut current, std::slice::from_ref(signing)).await?;
    let session = current.as_mut().context(LOGIN_REQUIRED)?;
    let result = prepare_with(app, storage, config, signing, session, plan).await;
    if result.as_ref().is_err_and(|error| error.to_string() == LOGIN_REQUIRED) {
        *current = None;
        credentials::remove(SESSION)?;
    }
    result
}

fn matching_certificate<'a>(
    certs: &'a [DevelopmentCertificate],
    key: &apple_codesign::cryptography::InMemoryPrivateKey,
    preferred: Option<&str>,
) -> Result<Option<&'a [u8]>> {
    let public = key.public_key_data();
    let mut candidate = None;
    for cert in certs {
        if cert.status.as_deref().is_some_and(|s| matches!(s.to_ascii_lowercase().as_str(), "revoked" | "expired" | "inactive")) {
            continue;
        }
        let Some(der) = cert.cert_content.as_ref().map(|content| content.as_ref()) else {
            ensure!(cert.machine_name.as_deref() != Some(MACHINE), "Apple omitted the existing signing certificate. Retry after syncing.");
            continue;
        };
        let parsed = x509_certificate::CapturedX509Certificate::from_der(der)?;
        if parsed.validity_not_after() > chrono::Utc::now() && parsed.public_key_data() == public {
            if preferred.is_some_and(|fingerprint| fingerprint == signer::certificate_fingerprint(&parsed)) {
                return Ok(Some(der));
            }
            candidate = Some(der);
        }
    }
    Ok(candidate)
}

async fn development_certificate(
    app: &AppHandle,
    storage: &Storage,
    config: &AppleIdConfig,
    signing: &PrepareAppleSigningRequest,
    session: &mut DeveloperSession,
    team: &DeveloperTeam,
) -> Result<crate::models::VaultCertificate> {
    let records = read!(session.list_ios_certs(team))?;
    let key_id = signing_key_id(&config.email);
    let key = crate::apple_api::signing_key(&key_id, !signing.renewal).await?;
    let preferred = storage.snapshot().certificates.into_iter().find(|c| {
        Some(&c.id) == signing.preferred_cert_id.as_ref() && c.team_id == team.team_id
            && c.key_credential.as_deref() == Some(key_id.as_str())
    });
    let fingerprint = preferred.as_ref().map(|cert| cert.fingerprint_sha256.as_str());
    if let Some(der) = matching_certificate(&records, &key, fingerprint)? {
        ensure!(!signing.renewal || preferred.as_ref().is_some_and(|cert| {
            cert.fingerprint_sha256.eq_ignore_ascii_case(&hex::encode_upper(Sha256::digest(der)))
        }), "The original certificate is unavailable. Renew manually.");
        return store_certificate(storage, config, der);
    }
    ensure!(!signing.renewal, "The original certificate is unavailable. Renew manually.");
    let mut builder = x509_certificate::X509CertificateBuilder::default();
    builder.subject().append_common_name_utf8_string(MACHINE)
        .map_err(|_| anyhow!("Cannot set the development certificate subject."))?;
    let csr = builder.create_certificate_signing_request(&key)?.encode_pem()?;
    let issued = match request(session.submit_development_csr(team, csr.clone(), MACHINE.into(), None)).await {
        Ok(issued) => issued,
        Err(error) if service_error(&error).is_some_and(|(code, _)| code == 7460) => {
            let certificates: Vec<_> = records.iter().filter_map(|cert| Some(RevocableCertificate {
                serial: cert.serial_number.clone()?,
                name: cert.name.clone().unwrap_or_default(),
                machine_name: cert.machine_name.clone().unwrap_or_default(),
            })).collect();
            ensure!(!certificates.is_empty(), "Certificate limit reached. No revocable certificates were returned by Apple.");
            let allowed: Vec<_> = certificates.iter().map(|cert| cert.serial.clone()).collect();
            let PromptAnswer::Revoke { serials } = ask(app, Prompt::CertificateLimit { certificates }).await else {
                return Err(anyhow!("Certificate replacement cancelled."));
            };
            ensure!(!serials.is_empty() && serials.iter().all(|serial| allowed.contains(serial)),
                "No valid certificate selected for revocation.");
            for serial in serials.into_iter().collect::<std::collections::BTreeSet<_>>() {
                request(session.revoke_development_cert(team, &serial, None)).await.map_err(provisioning_error)?;
            }
            request(session.submit_development_csr(team, csr, MACHINE.into(), None)).await.map_err(provisioning_error)?
        }
        Err(error) => return Err(provisioning_error(error)),
    };
    let records = read!(session.list_ios_certs(team))?;
    let issued = records.into_iter().filter(|record| record.certificate_id.as_ref() == Some(&issued.cert_request_id))
        .collect::<Vec<_>>();
    let der = matching_certificate(&issued, &key, None)?
        .context("Apple has not returned the newly issued certificate yet. Sync and retry.")?;
    store_certificate(storage, config, der)
}

async fn prepare_with(
    app: &AppHandle,
    storage: &Storage,
    config: &AppleIdConfig,
    signing: &PrepareAppleSigningRequest,
    session: &mut DeveloperSession,
    plan: SigningPlan,
) -> Result<PreparedAppleSigning> {
    let log = |message: &str| crate::emit_log(app, "info", None, "apple-id", message);
    let team = &plan.team;
    let main_id = &plan.bundles[0];
    let extensions = extension_ids(main_id, &signing.extension_suffixes)?;
    if !plan.missing_devices.is_empty() {
        let connected = devices::list_devices().await?;
        let targets = plan.missing_devices.iter().map(|udid| {
            connected.iter().find(|device| device.udid.eq_ignore_ascii_case(udid) && device.paired)
                .with_context(|| format!("Reconnect and trust device {udid} before registering it."))
        }).collect::<Result<Vec<_>>>()?;
        for device in targets {
            log(&format!("Registering {} with Apple", device.name));
            request(session.ensure_device_registered(team, &device.name, &device.udid, None))
                .await.map_err(provisioning_error)?;
        }
    }
    log("Checking the development certificate...");
    let certificate = development_certificate(app, storage, config, signing, session, team).await?;
    let mut main_profile = None;
    for id in std::iter::once(main_id).chain(&extensions) {
        let app_id = match plan.ids.app_ids.iter().find(|app_id| app_id.identifier == *id) {
            Some(app_id) => app_id.clone(),
            None => {
                log(&format!("Registering {id} with Apple"));
                let name = format!("{} {}", signing.app_name, id[main_id.len()..].trim_start_matches('.'));
                request(session.add_app_id(team, name.trim(), id, None)).await.map_err(provisioning_error)?
            }
        };
        let capability_targets = if id == main_id { signing.capabilities.main_profile(false) }
            else { signing.capabilities.extension_profile(&id[main_id.len()..]) };
        let downloaded = read!(session.download_team_provisioning_profile(team, &app_id, None))?;
        let mut file = tempfile::NamedTempFile::new_in(storage.profiles_dir())?;
        std::io::Write::write_all(&mut file, downloaded.encoded_profile.as_ref())?;
        if !signing.renewal && !crate::capabilities::to_enable(&capability_targets, None).is_empty() {
            let grants = crate::capabilities::read_profile(file.path())?;
            let missing = crate::capabilities::to_enable(&capability_targets, Some(&grants));
            if !missing.is_empty() && crate::apple_api::enable_development_capabilities(session, team, id, &missing, &log).await? {
                let refreshed = read!(session.download_team_provisioning_profile(team, &app_id, None))?;
                std::fs::write(file.path(), refreshed.encoded_profile.as_ref())?;
            }
        }
        crate::capabilities::check_profile(file.path(), id, &capability_targets)?;
        let mut profile = signer::inspect_mobileprovision(file.path(), None)?;
        ensure!(profile.team_id == team.team_id && profile.bundle_id_pattern == *id
            && profile.profile_type == "Development" && preflight::authorizes(&profile, &certificate),
            "Apple returned a profile for a different certificate, team or Bundle ID ({id}).");
        ensure!(signing.device_udids.iter().all(|udid| {
            profile.provisioned_devices.iter().any(|allowed| allowed.eq_ignore_ascii_case(udid))
        }), "Apple has not added the selected device to the profile for {id}. Try again in a few minutes.");
        signer::validate_signing_pair(Some(&certificate), &profile)?;
        let path = storage.profiles_dir().join(format!("{}.mobileprovision", profile.id));
        file.persist_noclobber(&path).map_err(|error| error.error)?;
        profile.file_path = path.to_string_lossy().into_owned();
        let profile = storage.add_profile(profile).inspect_err(|_| {
            storage.remove_managed_file(&path, &storage.profiles_dir());
        })?;
        storage.remove_superseded_profiles(&profile)?;
        log(&format!("Profile for {id} ready until {}", profile.expires_at));
        if id == main_id {
            main_profile = Some(profile);
        }
    }
    Ok(PreparedAppleSigning { certificate, profile: main_profile.context("Missing main app profile.")? })
}

fn store_certificate(
    storage: &Storage,
    config: &AppleIdConfig,
    der: &[u8],
) -> Result<crate::models::VaultCertificate> {
    let parsed = x509_certificate::CapturedX509Certificate::from_der(der)?;
    let key = signing_key_id(&config.email);
    let fingerprint = signer::certificate_fingerprint(&parsed);
    let saved = storage.snapshot().certificates;
    let current = saved.iter().find(|certificate| {
        certificate.team_id == config.team_id && certificate.fingerprint_sha256 == fingerprint
            && certificate.key_credential.as_deref() == Some(&key)
            && std::path::Path::new(&certificate.p12_path).is_file()
    });
    let certificate = if let Some(current) = current {
        current.clone()
    } else {
        let id = uuid::Uuid::new_v4().to_string();
        let path = storage.certs_dir().join(format!("{id}.cer"));
        let mut record = signer::inspect_certificate(&parsed, &path, Some(id), "apple_api")?;
        record.name = record.common_name.clone();
        // The common name of a development certificate carries the member's ID, not the team's.
        record.team_id = config.team_id.clone();
        record.key_credential = Some(key.clone());
        std::fs::write(&path, der)?;
        storage.add_certificate(record).inspect_err(|_| {
            storage.remove_managed_file(&path, &storage.certs_dir());
        })?
    };
    // Other valid identities may still be referenced by a queued job.
    Ok(certificate)
}

/// Free accounts can claim any unused identifier, so third-party apps get a team-specific one.
fn choose_bundle_id(registered: &[&str], original: &str, team_id: &str, allow_change: bool) -> String {
    if !allow_change || registered.contains(&original) {
        original.to_owned()
    } else {
        format!("{original}.{team_id}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundle_id_is_team_specific_unless_registered_or_chosen() {
        assert_eq!(choose_bundle_id(&[], "com.burbn.instagram", "TEAM123456", true), "com.burbn.instagram.TEAM123456");
        assert_eq!(choose_bundle_id(&["com.me.app"], "com.me.app", "TEAM123456", true), "com.me.app");
        assert_eq!(choose_bundle_id(&[], "com.me.custom", "TEAM123456", false), "com.me.custom");
    }

    fn test_team() -> DeveloperTeam {
        DeveloperTeam { name: None, team_id: "TEAM".into(), r#type: Some("Personal".into()), status: None }
    }

    fn test_request() -> PrepareAppleSigningRequest {
        PrepareAppleSigningRequest {
            capabilities: Default::default(),
            app_name: "Example".into(), bundle_id: "com.example.app".into(),
            device_udids: vec!["device".into()], preferred_cert_id: None,
            allow_bundle_change: true, rich_notifications: false,
            extension_suffixes: vec![".widget".into(), ".share".into()], renewal: false, keep_notifications: false, notification_app_id: None,
        }
    }

    fn test_ids(available: i64) -> ListAppIdsResponse {
        ListAppIdsResponse {
            app_ids: vec![isideload::dev::developer_session::AppId {
                app_id_id: "1".into(), identifier: "com.example.app.TEAM".into(),
                name: "Example".into(), features: Default::default(), expiration_date: None,
            }],
            available_quantity: Some(available), max_quantity: Some(10),
        }
    }

    #[test]
    fn batch_quota_counts_only_new_distinct_ids() {
        let requests = [test_request(), test_request()];
        let result = plan(test_team(), test_ids(2), &[], &requests).unwrap();
        assert_eq!(result.bundles, ["com.example.app.TEAM", "com.example.app.TEAM"]);
        assert_eq!(result.missing_devices, ["device"]);
        let error = plan(test_team(), test_ids(1), &[], &requests).err().unwrap().to_string();
        assert!(error.starts_with("APPLE_QUOTA:"));
        assert!(error.contains("2 new IDs required, 1 available"));
        assert!(error.contains("com.example.app.TEAM.widget"));
        assert!(error.contains("com.example.app.TEAM.share"));
    }

    #[test]
    fn keeping_notifications_needs_a_paid_team_and_one_app_id() {
        let request = PrepareAppleSigningRequest { keep_notifications: true, extension_suffixes: vec![], ..test_request() };
        let error = plan(test_team(), test_ids(4), &[], std::slice::from_ref(&request)).err().unwrap().to_string();
        assert!(error.starts_with("PUSH_NEEDS_PAID_TEAM"));
        let paid = || DeveloperTeam { r#type: Some("Individual".into()), ..test_team() };
        let other = PrepareAppleSigningRequest { bundle_id: "com.any.mod".into(), keep_notifications: true, extension_suffixes: vec![], ..test_request() };
        let limited = || ListAppIdsResponse { max_quantity: Some(200), ..test_ids(1) };
        let result = plan(paid(), limited(), &[], &[request, other]).unwrap();
        assert_eq!(result.bundles, ["com.example.app", "com.any.mod"], "the installed IDs stay original");
    }

    #[test]
    fn remaining_app_ids_follow_apple_and_fall_back_to_the_free_limit() {
        assert_eq!(capacity(&test_team(), &test_ids(4)), (true, Some(10), Some(4)));
        let unknown = ListAppIdsResponse { available_quantity: None, max_quantity: None, ..test_ids(0) };
        assert_eq!(capacity(&test_team(), &unknown), (true, Some(10), Some(9)));
        let paid = DeveloperTeam { r#type: Some("Company".into()), ..test_team() };
        assert_eq!(capacity(&paid, &unknown), (false, None, None));
    }

    #[test]
    fn only_temporary_failures_are_repeated() {
        let network: Report = report!("error sending request for url (https://example.invalid)").into();
        assert!(is_transient(&network));
        let busy: Report = report!("HTTP status server error (503 Service Unavailable)").into();
        assert!(is_transient(&busy));
        let refused: Report = report!(SideloadError::DeveloperError(9401, "503 Service names are not allowed".into())).into();
        assert!(!is_transient(&refused));
        let unknown: Report = report!("unexpected response").into();
        assert!(!is_transient(&unknown));
    }

    #[test]
    fn device_quota_allows_registered_device_and_blocks_silent_registration() {
        let mut devices: Vec<_> = ["device", "second", "third"].into_iter().map(|id| DeveloperDevice {
            device_number: id.into(), name: None, device_id: None, status: Some("Enabled".into()),
        }).collect();
        let mut requests = [test_request()];
        requests[0].renewal = true;
        assert!(plan(test_team(), test_ids(2), &devices, &requests).is_ok());
        assert!(plan(test_team(), test_ids(2), &[], &requests).is_err());
        devices[0].status = Some("Disabled".into());
        assert!(plan(test_team(), test_ids(2), &devices, &requests).is_err());
        requests[0].renewal = false;
        requests[0].device_udids = vec!["fourth".into()];
        let error = plan(test_team(), test_ids(2), &devices, &requests).err().unwrap();
        assert!(error.to_string().starts_with("APPLE_QUOTA:"));
    }

    #[test]
    fn invalid_extension_ids_fail_before_provisioning() {
        for suffix in ["", ".", "widget", ".widget..invalid", ".bad/target"] {
            assert!(extension_ids("com.example", &[suffix.into()]).is_err());
        }
        assert!(extension_ids("com.example", &[".share".into(), ".share".into()]).is_err());
    }

    #[test]
    fn paid_team_is_preferred_over_a_personal_team() {
        let team = |id: &str, name: &str| AppleTeam { personal: None, id: id.into(), name: name.into() };
        let personal = team("FREE", "A (Personal Team)");
        assert_eq!(default_team(&[personal.clone(), team("PAID", "A")]).as_deref(), Some("PAID"));
        assert_eq!(default_team(&[personal]).as_deref(), Some("FREE"));
        assert_eq!(default_team(&[]), None);
    }

    #[test]
    fn expired_tokens_are_not_reused() {
        let token = |expiry| AppToken { token: String::new(), duration: 0, expiry };
        let now = UNIX_EPOCH + Duration::from_secs(1_000_000);
        assert!(token_is_current(&token(1_000_000_000 + 600_000), now));
        assert!(!token_is_current(&token(1_000_000_000 + 60_000), now));
    }

    #[test]
    fn prompts_and_answers_use_the_frontend_schema() {
        let event = serde_json::to_value(PromptEvent { id: "1".into(), prompt: Prompt::TwoFactor {
            sms: true, choose_method: false, numbers: vec![PhoneNumber { id: 2, last_digits: "34".into() }],
            selected_number: Some(2), last_error: None,
        }}).unwrap();
        assert_eq!(event, serde_json::json!({"id": "1", "kind": "two_factor", "sms": true, "chooseMethod": false,
            "numbers": [{"id": 2, "lastDigits": "34"}], "selectedNumber": 2, "lastError": null}));
        let answer = serde_json::from_str(r#"{"type":"sms","numberId":2}"#).unwrap();
        assert!(matches!(answer, PromptAnswer::Sms { number_id: 2 }));
    }

    #[test]
    fn apple_errors_keep_their_code_and_message() {
        let error: Report = report!(SideloadError::DeveloperError(1100, "Your session has expired.".into()))
            .context("Failed to list developer devices").into();
        assert!(session_expired(&error));
        assert_eq!(explain(error).to_string(), "Apple (1100): Your session has expired.");
    }

    #[tokio::test]
    #[ignore = "Contacts Apple and the anisette server without an account"]
    async fn apple_accepts_this_computer_as_a_device() {
        let mut account = open_account("nobody@example.invalid").await.map_err(explain).unwrap();
        let client = account.grandslam_client.clone();
        let data = account.anisette_generator.get_anisette_data(client).await.map_err(explain).unwrap();
        assert!(data.get_headers().values().all(|value| !value.is_empty()));
    }
}
