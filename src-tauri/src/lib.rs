pub mod apple_api;
mod apple_id;
mod capabilities;
mod credentials;
pub mod devices;
pub mod github_builder;
pub mod injector;
mod installation;
mod history;
mod renewals;
pub mod ipa;
pub mod models;
mod preflight;
pub mod signer;
pub mod storage;
mod watch;
mod win32;

use chrono::Utc;
use installation::{DeviceProgress, DeviceProgressEvent, DeviceResult, JobResult, RetryInstall};
use models::*;
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use storage::Storage;
use tauri::{AppHandle, Emitter, Manager, State};

pub struct AppState {
    pub storage: Arc<Storage>,
    apple_setup: tokio::sync::Mutex<()>,
    install_operation: tokio::sync::Mutex<()>,
    install_retries: Arc<std::sync::Mutex<HashMap<String, RetryInstall>>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformInfo {
    pub os: String,
    pub arch: String,
    pub data_dir: String,
    pub builds_dir: String,
    pub cached_frameworks: Vec<String>,
    pub builds_size_bytes: u64,
    pub downloads_size_bytes: u64,
}

fn dir_size_bytes(dir: &Path) -> u64 {
    walkdir::WalkDir::new(dir)
        .into_iter()
        .flatten()
        .filter_map(|e| e.metadata().ok())
        .filter(|m| m.is_file())
        .map(|m| m.len())
        .sum()
}

fn emit_log(app: &AppHandle, level: &str, job_id: Option<&str>, stage: &str, message: &str) {
    let _ = app.emit(
        "signstudio:log",
        LogEvent {
            timestamp: Utc::now().format("%H:%M:%S").to_string(),
            level: level.to_string(),
            job_id: job_id.map(|s| s.to_string()),
            stage: stage.to_string(),
            message: message.to_string(),
        },
    );
}

fn emit_progress(
    app: &AppHandle,
    job_id: &str,
    status: &str,
    stage: &str,
    percent: u8,
    message: &str,
    output_ipa: Option<String>,
) {
    let _ = app.emit(
        "signstudio:job-progress",
        JobProgressEvent {
            job_id: job_id.to_string(),
            status: status.to_string(),
            stage: stage.to_string(),
            percent,
            message: message.to_string(),
            output_ipa,
        },
    );
}

#[tauri::command]
fn get_platform_info(state: State<'_, AppState>) -> PlatformInfo {
    let fw_dir = state.storage.frameworks_dir();
    let mut cached = Vec::new();
    if let Ok(entries) = fs::read_dir(&fw_dir) {
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if !name.starts_with('.') {
                cached.push(name);
            }
        }
    }
    cached.sort();

    PlatformInfo {
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        data_dir: state.storage.base_dir().to_string_lossy().to_string(),
        builds_dir: state.storage.builds_dir().to_string_lossy().to_string(),
        cached_frameworks: cached,
        builds_size_bytes: dir_size_bytes(&state.storage.builds_dir()),
        downloads_size_bytes: dir_size_bytes(&state.storage.downloads_dir()),
    }
}

#[tauri::command]
async fn get_database(state: State<'_, AppState>) -> Result<AppDatabase, String> {
    let storage = state.storage.clone();
    tokio::task::spawn_blocking(move || {
        let mut database = storage.snapshot();
        if database.credential_migration_pending {
            // A locked/unavailable credential store leaves the legacy data available for retry.
            let _ = storage.migrate_credentials();
            database = storage.snapshot();
        }
        database
    }).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn inspect_ipa_file(path: String) -> Result<IpaInfo, String> {
    tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
        let path = Path::new(&path);
        let mut ipa = ipa::inspect_ipa(path)?;
        ipa.source_hash = Some(history::hash_file(path)?);
        Ok(ipa)
    }).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
}

#[tauri::command]
fn list_keychain_certs() -> Vec<VaultCertificate> {
    signer::list_macos_keychain_identities()
}

#[tauri::command]
async fn import_certificate(
    path: String,
    password: String,
    state: State<'_, AppState>,
) -> Result<VaultCertificate, String> {
    let password = zeroize::Zeroizing::new(password);
    let storage = state.storage.clone();
    tokio::task::spawn_blocking(move || import_certificate_from_path(Path::new(&path), &password, &storage))
        .await.map_err(|e| e.to_string())?
}

fn import_certificate_from_path(path: &Path, password: &str, storage: &Storage) -> Result<VaultCertificate, String> {
    if password.is_empty() {
        return (|| -> anyhow::Result<_> {
            let (cert, key) = signer::read_unprotected_identity(path)?;
            let id = uuid::Uuid::new_v4().to_string();
            let credential = format!("imported-signing:{id}");
            let dest = storage.certs_dir().join(format!("{id}.cer"));
            let mut record = signer::inspect_certificate(&cert, &dest, Some(id), "imported_key")?;
            record.name = path.file_stem().and_then(|name| name.to_str()).unwrap_or(&record.common_name).to_owned();
            record.key_credential = Some(credential.clone());
            credentials::write(&credential, &key)?;
            let saved = fs::write(&dest, cert.constructed_data()).map_err(anyhow::Error::from)
                .and_then(|_| storage.add_certificate(record));
            if saved.is_err() {
                let _ = credentials::remove(&credential);
                storage.remove_managed_file(&dest, &storage.certs_dir());
            }
            saved
        })().map_err(|e| e.to_string());
    }
    (|| -> anyhow::Result<_> {
        let preview = signer::inspect_p12(path, password, None)?;
        let dest_path = storage.certs_dir().join(format!("{}.p12", preview.id));
        fs::copy(path, &dest_path)?;
        let result = (|| -> anyhow::Result<_> {
            let mut stored = signer::inspect_p12(&dest_path, password, Some(preview.id))?;
            stored.name = preview.name;
            let key = credentials::p12_id(&stored.id);
            if !password.is_empty() {
                credentials::write(&key, password.as_bytes())?;
                stored.key_credential = Some(key.clone());
            }
            let saved = storage.add_certificate(stored);
            if saved.is_err() && !password.is_empty() {
                let _ = credentials::remove(&key);
            }
            saved
        })();
        if result.is_err() {
            storage.remove_managed_file(&dest_path, &storage.certs_dir());
        }
        result
    })().map_err(|e| e.to_string())
}

#[tauri::command]
fn remove_certificate(id: String, state: State<'_, AppState>) -> Result<(), String> {
    state
        .storage
        .remove_certificate(&id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn import_profile(path: String, state: State<'_, AppState>) -> Result<VaultProfile, String> {
    let src = Path::new(&path);
    let preview = signer::inspect_mobileprovision(src, None).map_err(|e| e.to_string())?;
    let dest_name = format!("{}.mobileprovision", preview.id);
    let dest_path = state.storage.profiles_dir().join(dest_name);
    fs::copy(src, &dest_path).map_err(|e| e.to_string())?;
    let result = signer::inspect_mobileprovision(&dest_path, Some(preview.id))
        .and_then(|stored| state.storage.add_profile(stored));
    if result.is_err() {
        state.storage.remove_managed_file(&dest_path, &state.storage.profiles_dir());
    }
    result.map_err(|e| e.to_string())
}

#[tauri::command]
fn remove_profile(id: String, state: State<'_, AppState>) -> Result<(), String> {
    state.storage.remove_profile(&id).map_err(|e| e.to_string())
}

#[tauri::command]
fn save_preset(preset: AppPreset, state: State<'_, AppState>) -> Result<AppPreset, String> {
    state.storage.save_preset(preset).map_err(|e| e.to_string())
}

#[tauri::command]
fn remove_preset(id: String, state: State<'_, AppState>) -> Result<(), String> {
    state.storage.remove_preset(&id).map_err(|e| e.to_string())
}

#[tauri::command]
async fn import_hook_framework(path: String, state: State<'_, AppState>) -> Result<String, String> {
    let cache_dir = state.storage.frameworks_dir();
    tokio::task::spawn_blocking(move || import_hook_framework_from_path(Path::new(&path), &cache_dir))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn inspect_tweak_runtime(tweaks: Vec<TweakItem>) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || injector::inspect_tweak_runtime(&tweaks))
        .await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
}

fn import_hook_framework_from_path(src: &Path, cache_dir: &Path) -> Result<String, String> {
    if src.is_file() && src.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("zip")) {
        return injector::import_runtime_zip(src, cache_dir).map_err(|e| e.to_string());
    }
    let fname = src
        .file_name()
        .ok_or_else(|| "Invalid file path".to_string())?
        .to_string_lossy()
        .to_string();
    let dst = cache_dir.join(&fname);
    if dst.canonicalize().ok().is_some_and(|dst| src.canonicalize().is_ok_and(|src| src == dst)) {
        return Ok(fname);
    }
    if src.is_dir() {
        injector::copy_dir_recursive(src, &dst).map_err(|e| e.to_string())?;
    } else {
        fs::copy(src, &dst).map_err(|e| e.to_string())?;
    }
    Ok(fname)
}

#[tauri::command]
async fn list_connected_devices() -> Result<Vec<DeviceInfo>, String> {
    devices::list_devices().await.map_err(|e| e.to_string())
}

static SPLASH_CLOSED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Shows the main window. Safe to call more than once.
fn reveal_main(app: &AppHandle) {
    if SPLASH_CLOSED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
    if let Some(splash) = app.get_webview_window("splash") {
        let _ = splash.close();
    }
}

fn open_splash(app: &AppHandle) {
    let splash = tauri::WebviewWindowBuilder::new(app, "splash", tauri::WebviewUrl::App("splash.html".into()))
        .title("SignStudio")
        .inner_size(640.0, 400.0)
        .resizable(false).maximizable(false).minimizable(false)
        .decorations(false).shadow(true).always_on_top(true).skip_taskbar(true).center()
        .background_color(tauri::window::Color(11, 13, 18, 255))
        // An empty window would flash before the page is drawn.
        .visible(false)
        .on_page_load(|splash, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Finished {
                let _ = splash.show();
            }
        })
        .build();
    let Ok(splash) = splash else {
        reveal_main(app);
        return;
    };
    win32::apply_windows_borderless_dwm(&splash);
    // The main window must appear even if its page never reports that it is ready.
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(10)).await;
        reveal_main(&app);
    });
}

#[derive(serde::Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct SplashUpdate {
    message: String,
    percent: u8,
    checks: Vec<SplashCheck>,
}

#[derive(serde::Deserialize, Serialize)]
struct SplashCheck {
    state: String,
    label: String,
}

#[tauri::command]
fn update_splash(update: SplashUpdate, app: AppHandle) {
    let Some(splash) = app.get_webview_window("splash") else { return };
    if let Ok(payload) = serde_json::to_string(&update) {
        let _ = splash.eval(format!("window.updateSplash && window.updateSplash({payload}, {:?});", env!("CARGO_PKG_VERSION")));
    }
}

#[tauri::command]
fn finish_splash(app: AppHandle) {
    reveal_main(&app);
}

#[tauri::command]
async fn scan_install_devices() -> devices::DeviceScan {
    devices::scan_devices().await
}

#[tauri::command]
async fn list_device_apps(udid: String) -> Result<Vec<InstalledAppInfo>, String> {
    tokio::time::timeout(std::time::Duration::from_secs(15), devices::list_installed_apps(&udid))
        .await.map_err(|_| "Device did not return the installed apps.")?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn uninstall_device_app(udid: String, bundle_id: String, state: State<'_, AppState>) -> Result<(), String> {
    let _lock = state.install_operation.try_lock().map_err(|_| "Installation in progress.")?;
    devices::uninstall_app(&udid, &bundle_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn read_device_syslog(udid: String, max_lines: Option<usize>) -> Result<Vec<String>, String> {
    devices::capture_device_syslog(&udid, max_lines.unwrap_or(80))
        .await
        .map_err(|e| e.to_string())
}

fn signing_inputs(storage: &Storage, options: &SigningOptions) -> (Option<VaultCertificate>, Option<VaultProfile>) {
    let keychain_identity = options.keychain_identity.as_deref().filter(|id| !id.is_empty());
    let cert = keychain_identity.or(options.cert_id.as_deref()).and_then(|id| {
        let local = keychain_identity.is_none().then(|| storage.get_certificate(id)).flatten();
        local.or_else(|| signer::list_macos_keychain_identities().into_iter().find(|c| c.id == id || c.sha1 == id))
    });
    let profile = options.profile_id.as_deref().and_then(|id| storage.get_profile(id));
    (cert, profile)
}

#[tauri::command]
async fn preflight_job(
    ipa: IpaInfo,
    options: SigningOptions,
    device_udids: Vec<String>,
    state: State<'_, AppState>,
) -> Result<Vec<preflight::Issue>, String> {
    let storage = state.storage.clone();
    tokio::task::spawn_blocking(move || {
        let (cert, profile) = signing_inputs(&storage, &options);
        preflight::check(&ipa, &options, &device_udids, cert.as_ref(), profile.as_ref())
    }).await.map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InstallGuidance {
    direct_install: bool,
    signing_pair: Option<preflight::SigningPair>,
}

#[tauri::command]
async fn install_guidance(
    ipa: IpaInfo,
    options: SigningOptions,
    device_udids: Vec<String>,
    suggest_pair: bool,
    state: State<'_, AppState>,
) -> Result<InstallGuidance, String> {
    let storage = state.storage.clone();
    tokio::task::spawn_blocking(move || {
        let direct_install = preflight::can_install_directly(&ipa, &device_udids);
        let signing_pair = if suggest_pair {
            let mut vault = storage.snapshot();
            vault.certificates.extend(signer::list_macos_keychain_identities());
            preflight::suggest_pair(&ipa, &options, &device_udids, &vault.certificates, &vault.profiles)
        } else { None };
        InstallGuidance { direct_install, signing_pair }
    }).await.map_err(|error| error.to_string())
}

#[tauri::command]
fn invalidate_retry(job_id: String, state: State<'_, AppState>) {
    state.install_retries.lock().unwrap().remove(&job_id);
}

#[tauri::command]
async fn check_apple_batch(requests: Vec<PrepareAppleSigningRequest>, app: AppHandle, state: State<'_, AppState>) -> Result<Vec<String>,String> {
    let _operation = state.apple_setup.try_lock().map_err(|_| "Apple setup is already running.")?;
    if let Some(config) = state.storage.get_apple_id() {
        return apple_id::check_batch(&app,&config,&requests).await.map_err(|e| e.to_string());
    }
    Ok(requests.into_iter().map(|r| r.bundle_id).collect())
}

/// Read-only. Never asks the user to sign in.
#[tauri::command]
async fn apple_quota(app: AppHandle, state: State<'_, AppState>) -> Result<apple_id::Quota, String> {
    let _operation = state.apple_setup.try_lock().map_err(|_| "Apple setup is already running.")?;
    let config = state.storage.get_apple_id().ok_or("Sign in with your Apple ID first.")?;
    apple_id::quota(&app, &config).await.map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ValidatedInputs {
    fingerprint: String,
    capabilities: capabilities::SigningCapabilities,
    profile_missing_capabilities: bool,
}

#[tauri::command]
async fn validate_inputs(ipa: IpaInfo, options: SigningOptions, device_udids: Vec<String>, state: State<'_, AppState>) -> Result<ValidatedInputs,String> {
    let storage = state.storage.clone();
    tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
        let path = Path::new(&ipa.path);
        let current = ipa::inspect_ipa(path)?;
        anyhow::ensure!(current.bundle_id == ipa.bundle_id && current.version == ipa.version && current.build_number == ipa.build_number
            && current.file_size == ipa.file_size && current.plugins.iter().map(|p| &p.bundle_id).eq(ipa.plugins.iter().map(|p| &p.bundle_id)),
            "The selected IPA changed. Add it again.");
        preflight::validate_inputs(&current, &options, &device_udids, &storage)?;
        let capabilities = if matches!(options.signing_mode, SigningMode::CertificateSign | SigningMode::ExportIpa) {
            ipa::signing_capabilities(&current, &options)?
        } else { Default::default() };
        let profile_missing_capabilities = options.profile_id.as_deref()
            .and_then(|id| storage.get_profile(id)).is_some_and(|profile| {
                capabilities::check_profile(Path::new(&profile.file_path), &current.bundle_id,
                    &capabilities.main_profile(options.keep_notifications)).is_err()
            });
        let hash = history::hash_file(path)?;
        anyhow::ensure!(ipa.source_hash.as_ref().is_none_or(|old| old == &hash), "The IPA contents changed. Select it again.");
        Ok(ValidatedInputs { fingerprint: history::fingerprint_with_source(path,&options,&hash)?, capabilities, profile_missing_capabilities })
    }).await.map_err(|e| e.to_string())?.map_err(|e| format!("{e:#}"))
}

fn publish_job_result(app: &AppHandle, result: &JobResult) {
    let failures = result.devices.iter().filter(|target| target.error.is_some()).count();
    let (status, stage, message) = if let Some(error) = &result.error {
        ("error", "failed", error.clone())
    } else if failures > 0 {
        ("error", "install", format!("Installed on {}/{} devices.", result.devices.len() - failures, result.devices.len()))
    } else {
        ("success", "done", "Completed successfully.".to_string())
    };
    emit_progress(app, &result.job_id, status, stage, 100, &message, result.output_ipa.clone());
    emit_log(app, status, Some(&result.job_id), stage, &message);
}

#[tauri::command]
async fn run_batch_jobs(
    jobs: Vec<BatchJobRequest>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<JobResult>, String> {
    let _operation = state.install_operation.try_lock().map_err(|_| "An installation is already running.")?;
    let mut results = Vec::new();
    for job in jobs {
        state.install_retries.lock().unwrap().remove(&job.job_id);
        emit_progress(&app, &job.job_id, "running", "prepare", 5, "Starting job...", None);
        if job.options.signing_mode != SigningMode::ExportIpa {
            for udid in &job.device_udids {
                emit_device_progress(&app, &job.job_id, udid, DeviceProgress::Waiting);
            }
        }
        emit_log(&app, "info", Some(&job.job_id), "prepare", &format!("Starting job for {}", job.ipa_path));
        let result = match execute_single_job(&job, &state.storage, &app).await {
            Ok(mut install) => {
                install.expires_at = tokio::time::Instant::now() + std::time::Duration::from_secs(installation::RETRY_MINUTES * 60);
                let result = install.result(job.job_id.clone());
                if result.can_retry {
                    let leases = state.install_retries.clone();
                    let token = install.token;
                    let job_id = job.job_id.clone();
                    let expiration = install.expires_at;
                    leases.lock().unwrap().insert(job_id.clone(), install);
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep_until(expiration).await;
                        let mut leases = leases.lock().unwrap();
                        if leases.get(&job_id).is_some_and(|lease| lease.token == token) {
                            leases.remove(&job_id);
                        }
                    });
                }
                result
            }
            Err(e) => JobResult {
                job_id: job.job_id, output_ipa: None, error: Some(e.to_string()),
                devices: Vec::new(), can_retry: false, retry_until: None,
            },
        };
        publish_job_result(&app, &result);
        results.push(result);
    }
    Ok(results)
}

#[tauri::command]
async fn retry_installation(
    job_id: String,
    mut device_udids: Vec<String>,
    replace: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<JobResult, String> {
    let _operation = state.install_operation.try_lock().map_err(|_| "An installation is already running.")?;
    device_udids.sort_unstable();
    device_udids.dedup();
    let mut lease = {
        let mut leases = state.install_retries.lock().unwrap();
        let lease = leases.get(&job_id).ok_or("The signed IPA for retry has expired. Run Sign & Install again.")?;
        lease.check_targets(&device_udids, replace).map_err(|e| e.to_string())?;
        leases.remove(&job_id).unwrap()
    };
    let path = lease.path.clone();
    let receipt = lease.receipt.clone().ok_or("Missing retry data")?;
    let storage = state.storage.clone();
    let retry_path = path.clone();
    tokio::task::spawn_blocking(move || receipt.check_retry(&storage, &retry_path)).await
        .map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
    let inspected = tokio::task::spawn_blocking(move || ipa::inspect_ipa(&path)).await;
    let valid = matches!(inspected, Ok(Ok(ipa)) if ipa.bundle_id == lease.bundle_id && !ipa.is_encrypted);
    if !valid {
        return Err("The saved IPA is missing or its app identity changed. Run Sign & Install again.".into());
    }
    for udid in device_udids {
        emit_progress(&app, &job_id, "running", "install", 85, &format!("Retrying {udid}..."), None);
        let updated = attempt_device_install(&app, &state.storage, &job_id, &lease, None, &udid, replace).await;
        if let Some(target) = lease.targets.iter_mut().find(|target| target.udid == udid) {
            *target = updated;
        }
    }
    let mut result = lease.result(job_id.clone());
    let mut leases = state.install_retries.lock().unwrap();
    if result.can_retry && lease.expires_at > tokio::time::Instant::now() {
        leases.insert(job_id, lease);
    } else {
        result.can_retry = false;
        result.retry_until = None;
    }
    publish_job_result(&app, &result);
    Ok(result)
}

fn emit_device_progress(app: &AppHandle, job_id: &str, udid: &str, progress: DeviceProgress) {
    let _ = app.emit("signstudio:device-progress", DeviceProgressEvent { job_id, udid, progress });
}

async fn attempt_device_install(
    app: &AppHandle,
    storage: &Storage,
    job_id: &str,
    install: &RetryInstall,
    unpacked_app: Option<&Path>,
    udid: &str,
    replace: bool,
) -> DeviceResult {
    let cb = |message: &str| emit_log(app, "info", Some(job_id), "install", message);
    let latest = std::sync::Mutex::new(DeviceProgress::Connecting);
    let progress = |update| {
        *latest.lock().unwrap() = update;
        emit_device_progress(app, job_id, udid, update);
    };
    let mut receipt = install.receipt.clone().expect("install receipt");
    let apps = tokio::time::timeout(std::time::Duration::from_secs(8), devices::list_installed_apps(udid)).await;
    receipt.before = apps.ok().and_then(Result::ok).map(|apps| history::build_of(&apps, &receipt.bundle_id));
    let receipt = &receipt;
    if let Err(e) = history::record(storage, receipt, udid, "pending") {
        return DeviceResult { udid: udid.into(), conflict: false, verify_first: false, stopped_at: Some(DeviceProgress::Waiting),
            error: Some(format!("Cannot save installation progress: {e}")) };
    }
    let error = devices::install_to_device(
        udid, &install.path, unpacked_app, install.upload_chunk_mb, Some(&install.bundle_id), replace, &cb, &progress,
    ).await.err();
    let uncertain = error.as_ref().is_some_and(devices::installation_outcome_uncertain);
    let status = if uncertain { "uncertain" } else if error.is_some() { "failed" } else { "installed" };
    if let Err(e) = history::record(storage, receipt, udid, status) {
        emit_log(app, "warn", Some(job_id), "history", &format!("Could not save installation status: {e}"));
    }
    let message = error.as_ref().map(ToString::to_string);
    if let Some(message) = &message {
        emit_log(app, "error", Some(job_id), "install", &format!("{udid}: {message}"));
    }
    emit_device_progress(app, job_id, udid, if error.is_some() { DeviceProgress::Failed } else { DeviceProgress::Done });
    DeviceResult {
        udid: udid.to_owned(),
        conflict: message.as_ref().is_some_and(|message| message.contains("MismatchedApplicationIdentifierEntitlement")),
        stopped_at: error.as_ref().map(|_| *latest.lock().unwrap()),
        verify_first: error.as_ref().is_some_and(devices::installation_outcome_uncertain),
        error: message,
    }
}

async fn execute_single_job(
    job: &BatchJobRequest,
    storage: &Arc<Storage>,
    app: &AppHandle,
) -> anyhow::Result<RetryInstall> {
    let ipa_path = PathBuf::from(&job.ipa_path);
    let path = ipa_path.clone();
    let input = job.clone();
    let db = storage.clone();
    let inspected = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
        anyhow::ensure!(history::fingerprint(&path, &input.options)? == input.input_fingerprint, "The IPA or its assets changed. Scan again.");
        let ipa = ipa::inspect_ipa(&path)?;
        preflight::validate_inputs(&ipa,&input.options,&input.device_udids,&db)?;
        Ok(ipa)
    }).await??;
    let (cert, profile) = signing_inputs(storage, &job.options);
    let issues = preflight::check(&inspected, &job.options, &job.device_udids, cert.as_ref(), profile.as_ref());
    if !issues.is_empty() {
        anyhow::bail!("Preflight: {}", issues.iter().map(|issue| {
            issue.detail.as_ref().map_or_else(|| issue.code.to_owned(), |detail| format!("{}: {detail}", issue.code))
        }).collect::<Vec<_>>().join(", "));
    }
    let mut receipt = history::Receipt::new(storage, job, &inspected, cert.as_ref(), profile.as_ref());
    let mut install = RetryInstall {
        receipt: None,
        token: uuid::Uuid::new_v4(),
        path: ipa_path.clone(),
        bundle_id: inspected.bundle_id,
        upload_chunk_mb: job.options.upload_chunk_mb,
        targets: Vec::new(),
        expires_at: tokio::time::Instant::now(),
        temporary: None,
    };
    if job.options.signing_mode == SigningMode::NormalInstall {
        let (digest, expiry) = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
            Ok((history::hash_file(&ipa_path)?, ipa::earliest_expiry(&ipa_path)?))
        }).await??;
        receipt.signed_hash = digest;
        receipt.expires_at = expiry;
        install.receipt = Some(receipt);
        for udid in &job.device_udids {
            emit_progress(app, &job.job_id, "running", "install", 30, &format!("Installing on {udid}..."), None);
            let result = attempt_device_install(app, storage, &job.job_id, &install, None, udid, false).await;
            install.targets.push(result);
        }
        return Ok(install);
    }

    let installs = job.options.signing_mode != SigningMode::ExportIpa && !job.device_udids.is_empty();
    let custom_output = job.options.output_dir.as_deref().filter(|path| !path.trim().is_empty()).map(PathBuf::from);
    let output_dir = if installs && storage.auto_cleanup_after_install() && custom_output.is_none() {
        install.temporary = Some(tempfile::Builder::new().prefix("signstudio-install-").tempdir()?);
        install.temporary.as_ref().unwrap().path().to_path_buf()
    } else {
        custom_output.unwrap_or_else(|| storage.builds_dir())
    };

    // Run blocking unpack / patch / inject / sign / package work on Tokio blocking thread pool
    let work_dir = tempfile::tempdir()?;
    let work_path = work_dir.path().to_path_buf();
    let options = job.options.clone();
    let ipa_clone = ipa_path.clone();
    let cert_clone = cert.clone();
    let profile_clone = profile.clone();
    let fw_dir = storage.frameworks_dir();
    let app_clone = app.clone();
    let jid_clone = job.job_id.clone();
    let signing_profiles = storage.snapshot().profiles;
    let signing_devices = job.device_udids.clone();

    let (signed_ipa_path, unpacked_app_path, final_bundle_id) = tokio::task::spawn_blocking(move || -> anyhow::Result<(PathBuf, PathBuf, String)> {
        emit_progress(&app_clone, &jid_clone, "running", "unpack", 15, "Unpacking IPA...", None);
        emit_log(&app_clone, "info", Some(&jid_clone), "unpack", "Unpacking IPA archive...");
        let app_dir = ipa::unpack_ipa(&ipa_clone, &work_path)?;

        // Read original keychain-access-groups BEFORE patching/injecting modifies Mach-O or strips _CodeSignature
        let pre_read_keychain = if options.fix_keychain_groups {
            if let Some(ref prof) = profile_clone {
                signer::read_original_keychain_groups(&app_dir, &prof.team_id)
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };

        emit_progress(&app_clone, &jid_clone, "running", "patch", 30, "Patching Info.plist & PlugIns...", None);
        let patch_log = |m: &str| emit_log(&app_clone, "info", Some(&jid_clone), "patch", m);
        let (final_bid, final_name) = ipa::patch_app_bundle(&app_dir, &options, &patch_log)?;
        emit_log(
            &app_clone,
            "info",
            Some(&jid_clone),
            "patch",
            &format!("Bundle ID: {} | Display Name: {}", final_bid, final_name),
        );

        if !options.tweaks.is_empty() || options.sideload_spoofer {
            emit_progress(&app_clone, &jid_clone, "running", "inject", 45, "Injecting tweaks (.deb / .dylib)...", None);
            let inj_log = |m: &str| emit_log(&app_clone, "info", Some(&jid_clone), "inject", m);
            let injection = injector::inject_tweaks(
                &app_dir,
                &options.tweaks,
                &options.hook_framework,
                options.sideload_spoofer,
                &fw_dir,
                options.keep_all_plugins,
                &inj_log,
            )?;
            anyhow::ensure!(injection.missing_libraries.is_empty(), "Missing libraries: {}", injection.missing_libraries.join(", "));
        }

        emit_progress(&app_clone, &jid_clone, "running", "sign", 60, "Signing binaries & extensions...", None);
        let sign_log = |m: &str| emit_log(&app_clone, "info", Some(&jid_clone), "sign", m);
        signer::sign_app_bundle(
            &app_dir,
            &options,
            cert_clone.as_ref(),
            profile_clone.as_ref(),
            &signing_profiles, &signing_devices,
            &pre_read_keychain,
            &sign_log,
        )?;

        emit_progress(&app_clone, &jid_clone, "running", "package", 78, "Packaging signed IPA...", None);
        fs::create_dir_all(&output_dir)?;
        let raw_stem = ipa_clone.file_stem().and_then(|stem| stem.to_str()).unwrap_or("SignedApp");
        let stem = raw_stem.strip_suffix("_Signed").or_else(|| raw_stem.strip_suffix("_AdHoc")).unwrap_or(raw_stem);
        let suffix = if options.signing_mode == SigningMode::AdHocSign { "AdHoc" } else { "Signed" };
        // Write in the output directory and claim the name without overwriting any existing file.
        let staging = tempfile::NamedTempFile::new_in(&output_dir)?.into_temp_path();
        ipa::package_ipa(&work_path, &staging)?;
        if options.signing_mode != SigningMode::AdHocSign {
            ipa::verify_signed_ipa(&staging, &final_bid, &signing_devices)?;
        }
        let preferred = output_dir.join(format!("{stem}_{suffix}.ipa"));
        let out_ipa = match staging.persist_noclobber(&preferred) {
            Ok(_) => preferred,
            Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => {
                let unique = output_dir.join(format!("{stem}_{suffix}_{}.ipa", uuid::Uuid::new_v4()));
                e.path.persist_noclobber(&unique).map_err(|e| e.error)?;
                unique
            }
            Err(e) => return Err(e.error.into()),
        };
        emit_log(
            &app_clone,
            "success",
            Some(&jid_clone),
            "package",
            &format!("Packaged signed IPA -> {:?}", out_ipa),
        );

        Ok((out_ipa, app_dir, final_bid))
    })
    .await??;

    install.path = signed_ipa_path;
    install.bundle_id = final_bundle_id;
    if installs {
        let path = install.path.clone();
        let (signed, digest, expiry) = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
            Ok((ipa::inspect_ipa(&path)?, history::hash_file(&path)?, ipa::earliest_expiry(&path)?))
        }).await??;
        receipt.signed_hash = digest;
        receipt.expires_at = receipt.expires_at.into_iter().chain(expiry).min();
        receipt.name = signed.display_name;
        receipt.version = signed.version;
        receipt.build_number = signed.build_number;
        receipt.bundle_id = signed.bundle_id;
        install.receipt = Some(receipt);
        let total = job.device_udids.len();
        for (idx, udid) in job.device_udids.iter().enumerate() {
            emit_progress(app, &job.job_id, "running", "install", 80 + ((idx * 18) / total) as u8,
                &format!("Installing on device {}/{} ({udid})...", idx + 1, total), None);
            let replace = job.replace_udids.iter().any(|id| id == udid);
            let result = attempt_device_install(app, storage, &job.job_id, &install, Some(&unpacked_app_path), udid, replace).await;
            install.targets.push(result);
        }
    }
    Ok(install)
}

// === Apple ID Commands ===

#[tauri::command]
async fn apple_id_login(
    email: String,
    password: String,
    remember: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<AppleIdConfig, String> {
    let password = zeroize::Zeroizing::new(password);
    let email = email.trim();
    if email.is_empty() || password.is_empty() {
        return Err("Enter your Apple ID and password.".into());
    }
    let _install = state.install_operation.try_lock().map_err(|_| "Installation in progress.")?;
    let _operation = state.apple_setup.try_lock().map_err(|_| "Apple setup is already running.")?;
    state.install_retries.lock().unwrap().clear();
    apple_id::login(&app, &state.storage, email, password, remember).await.map_err(|e| e.to_string())
}

#[tauri::command]
fn apple_id_answer(id: String, answer: apple_id::PromptAnswer, state: State<'_, apple_id::AppleIdState>) {
    state.answer(&id, answer);
}

#[tauri::command]
fn apple_id_cancel(state: State<'_, apple_id::AppleIdState>) {
    state.cancel();
}

#[tauri::command]
async fn apple_id_select_team(team_id: String, state: State<'_, AppState>) -> Result<(), String> {
    let _install = state.install_operation.try_lock().map_err(|_| "Installation in progress.")?;
    let _operation = state.apple_setup.try_lock().map_err(|_| "Apple setup is already running.")?;
    let mut config = state.storage.get_apple_id().ok_or("Sign in with your Apple ID first.")?;
    if !config.teams.iter().any(|team| team.id == team_id) {
        return Err("This Apple ID does not belong to the selected team.".into());
    }
    state.install_retries.lock().unwrap().clear();
    config.team_id = team_id;
    state.storage.set_apple_id(Some(config)).map_err(|e| e.to_string())
}

/// Disconnects Apple, whichever way it was connected.
#[tauri::command]
async fn apple_sign_out(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let _install = state.install_operation.try_lock().map_err(|_| "Installation in progress.")?;
    let _operation = state.apple_setup.try_lock().map_err(|_| "Apple setup is already running.")?;
    state.install_retries.lock().unwrap().clear();
    apple_id::logout(&app, &state.storage).await.map_err(|e| e.to_string())?;
    state.storage.set_asc_config(None).map_err(|e| e.to_string())
}

// === App Store Connect API (.p8) Commands ===

#[tauri::command]
async fn save_asc_config(
    issuer_id: String,
    key_id: String,
    private_key_path: String,
    team_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<AscConfig, String> {
    let issuer_id = issuer_id.trim();
    if uuid::Uuid::parse_str(issuer_id).is_err() {
        return Err("App Store Connect Issuer ID must be a UUID.".into());
    }
    let key_id = key_id.trim();
    if key_id.len() != 10 || !key_id.bytes().all(|c| c.is_ascii_alphanumeric()) {
        return Err("App Store Connect Key ID must contain 10 letters or digits.".into());
    }
    let _install = state.install_operation.try_lock().map_err(|_| "Installation in progress.")?;
    let _operation = state.apple_setup.try_lock().map_err(|_| "Apple setup is already running.")?;
    state.install_retries.lock().unwrap().clear();
    let pem = apple_api::read_key_file(Path::new(&private_key_path)).map_err(|e| e.to_string())?;
    let credential = format!("asc:{}", uuid::Uuid::new_v4());
    let cfg = AscConfig {
        issuer_id: issuer_id.to_string(),
        key_id: key_id.to_ascii_uppercase(),
        private_key_path: String::new(),
        team_id: team_id.filter(|s| !s.trim().is_empty()),
        key_credential: Some(credential.clone()),
    };
    apple_api::verify_credentials(&cfg, &pem).await.map_err(|e| e.to_string())?;
    let storage = state.storage.clone();
    tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
        credentials::write(&credential, &pem)?;
        if let Err(error) = storage.set_asc_config(Some(cfg.clone())) {
            let _ = credentials::remove(&credential);
            return Err(error);
        }
        Ok(cfg)
    }).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
}

#[tauri::command]
async fn asc_list_devices(state: State<'_, AppState>) -> Result<Vec<AscDevice>, String> {
    let cfg = state
        .storage
        .get_asc_config()
        .ok_or_else(|| "App Store Connect API key not configured".to_string())?;
    let api = apple_api::AppleApi::with_key(&cfg).await.map_err(|e| e.to_string())?;
    apple_api::list_asc_devices(&api)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn asc_register_device(
    name: String,
    udid: String,
    state: State<'_, AppState>,
) -> Result<AscDevice, String> {
    let cfg = state
        .storage
        .get_asc_config()
        .ok_or_else(|| "App Store Connect API key not configured".to_string())?;
    let api = apple_api::AppleApi::with_key(&cfg).await.map_err(|e| e.to_string())?;
    apple_api::register_asc_device(&api, &name, &udid)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn asc_prepare_signing(
    request: PrepareAppleSigningRequest,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<PreparedAppleSigning, String> {
    let _install = state.install_operation.try_lock().map_err(|_| "Installation in progress.")?;
    let _operation = state.apple_setup.try_lock().map_err(|_| "Apple setup is already running.")?;
    if let Some(config) = state.storage.get_apple_id() {
        return apple_id::prepare_signing(&app, &state.storage, &config, &request).await.map_err(|e| format!("{e:#}"));
    }
    let config = state.storage.get_asc_config().ok_or("Connect Apple first.")?;
    let api = apple_api::AppleApi::with_key(&config).await.map_err(|e| e.to_string())?;
    prepare_distribution(&request, &api, &format!("asc-signing:{}", config.issuer_id), &state.storage, &app)
        .await.map_err(|e| format!("{e:#}"))
}

/// Distribution certificate and Ad Hoc profile, with an API key or a signed-in Apple ID.
async fn prepare_distribution(
    request: &PrepareAppleSigningRequest,
    api: &apple_api::AppleApi,
    key_id: &str,
    storage: &Storage,
    app: &AppHandle,
) -> anyhow::Result<PreparedAppleSigning> {
    use anyhow::{ensure, Context};
    use sha1::{Digest, Sha1};
    ensure!(ipa::is_valid_bundle_id(&request.bundle_id), "Enter an explicit Bundle ID registered to your team.");
    ensure!(!request.device_udids.is_empty(), "Select at least one iPhone or iPad.");
    let (registered, remote_certs) = tokio::try_join!(
        apple_api::list_asc_devices(api),
        apple_api::list_asc_certificates(api),
    )?;
    let mut device_ids = Vec::new();
    let mut missing = Vec::new();
    for udid in &request.device_udids {
        if let Some(device) = registered.iter().find(|device| device.udid.eq_ignore_ascii_case(udid)) {
            ensure!(device.status != "PROCESSING", "Apple is still processing '{}'. Try again later.", device.name);
            ensure!(device.status == "ENABLED", "Enable '{}' in Apple Developer before generating a profile.", device.name);
            if !device_ids.contains(&device.id) {
                device_ids.push(device.id.clone());
            }
        } else if !missing.contains(&udid) {
            missing.push(udid);
        }
    }
    ensure!(!request.renewal || missing.is_empty(), "Reconnect and register the device before renewing.");
    let connected = if missing.is_empty() { Vec::new() } else { devices::list_devices().await? };
    let missing = missing.into_iter().map(|udid| {
        connected.iter().find(|device| device.udid.eq_ignore_ascii_case(udid))
            .with_context(|| format!("Reconnect the selected device {udid} before registering it."))
    }).collect::<anyhow::Result<Vec<_>>>()?;

    let storage_certificates = storage.snapshot().certificates;
    let native = tokio::task::spawn_blocking(signer::list_macos_keychain_identities).await?;
    let mut local: Vec<_> = storage_certificates.into_iter().chain(native).collect();
    local.sort_by_key(|c| request.preferred_cert_id.as_deref() != Some(c.id.as_str()));
    let existing = local.iter().find_map(|certificate| {
        if request.renewal && request.preferred_cert_id.as_ref() != Some(&certificate.id) { return None; }
        if certificate.days_left < 0 || certificate.cert_type != "Distribution" {
            return None;
        }
        if certificate.source != "keychain" && !Path::new(&certificate.p12_path).is_file() {
            return None;
        }
        let matched = remote_certs.iter().filter(|remote| apple_api::is_distribution(remote)).find(|remote| {
            if certificate.source == "keychain" {
                remote.certificate_content.as_ref().is_some_and(|der| certificate.sha1.eq_ignore_ascii_case(&hex::encode_upper(Sha1::digest(der))))
            } else {
                !certificate.fingerprint_sha256.is_empty() && certificate.fingerprint_sha256.eq_ignore_ascii_case(&remote.fingerprint_sha256)
            }
        })?;
        Some((certificate.clone(), matched.id.clone()))
    });
    let (certificate, certificate_id) = if let Some(existing) = existing {
        existing
    } else {
        ensure!(!request.renewal, "The original certificate is unavailable. Run Sign & Install.");
        emit_log(app, "info", None, "apple-api", "No matching certificate on this computer. Creating an Apple Distribution certificate...");
        let remote = apple_api::get_or_create_distribution_certificate(api, key_id, &remote_certs).await?;
        let bytes = remote.certificate_content.context("Apple response has no certificate data")?;
        let certificate = x509_certificate::CapturedX509Certificate::from_der(bytes.as_slice())?;
        let id = uuid::Uuid::new_v4().to_string();
        let path = storage.certs_dir().join(format!("{id}.cer"));
        let mut record = signer::inspect_certificate(&certificate, &path, Some(id), "apple_api")?;
        record.name = record.common_name.clone();
        record.key_credential = Some(key_id.to_owned());
        fs::write(&path, bytes)?;
        match storage.add_certificate(record) {
            Ok(stored) => (stored, remote.id),
            Err(e) => {
                storage.remove_managed_file(&path, &storage.certs_dir());
                return Err(e);
            }
        }
    };

    let log = |message: &str| emit_log(app, "info", None, "apple-api", message);
    let push = request.keep_notifications;
    let bundle_id = if push {
        apple_api::notification_app_id(api, &request.bundle_id, request.notification_app_id.as_deref(), &request.app_name, &certificate.team_id).await?
    } else if request.allow_bundle_change {
        apple_api::resolve_bundle_id(api, &request.bundle_id, &request.app_name, &certificate.team_id).await?
    } else {
        request.bundle_id.clone()
    };
    if push {
        log(&format!("Keeping {} and signing with the push rights of {bundle_id}", request.bundle_id));
    } else if bundle_id != request.bundle_id {
        log(&format!("{} belongs to another developer. Using {bundle_id}.", request.bundle_id));
    }
    let capability_targets = request.capabilities.main_profile(push);
    if let Some(profile) = storage.snapshot().profiles.into_iter().find(|profile| {
        preflight::profile_covers(profile, &certificate, &bundle_id, &request.device_udids)
            && (!push || (preflight::supports_push(profile, &bundle_id) && (!profile.app_groups.is_empty() || !api.uses_session())))
            && capabilities::check_profile(Path::new(&profile.file_path), &bundle_id, &capability_targets).is_ok()
    }) {
        log(&format!("Reusing profile {}", profile.name));
        apple_api::prepare_extensions(api, storage, request, &certificate, &profile, &certificate_id, &device_ids, &log).await?;
        return Ok(PreparedAppleSigning { certificate, profile });
    }

    for device in missing {
        log(&format!("Registering {} with Apple", device.name));
        let registered = apple_api::register_asc_device(api, &device.name, &device.udid).await?;
        ensure!(registered.status == "ENABLED",
            "'{}' is registered, but Apple is still processing it. Try again later.", device.name);
        device_ids.push(registered.id);
    }
    let profile_request = CreatePushProfileRequest {
        app_name: request.app_name.clone(), certificate_id: certificate_id.clone(), device_ids: device_ids.clone(),
        app_group_id: if push { format!("group.{bundle_id}") } else { String::new() }, bundle_id,
        enable_push: true, push_optional: !push,
        enable_communication: push || request.rich_notifications,
        enable_time_sensitive: push || request.rich_notifications,
    };
    let profile = apple_api::create_push_adhoc_profile(api, &profile_request, &storage.profiles_dir(), &capability_targets, &log).await?;
    ensure!(preflight::authorizes(&profile, &certificate), "Apple returned a profile for a different signing certificate.");
    let profile = storage.add_profile(profile)?;
    apple_api::prepare_extensions(api, storage, request, &certificate, &profile, &certificate_id, &device_ids, &log).await?;
    Ok(PreparedAppleSigning { certificate, profile })
}

// === GitHub IPA Builder & Cache Management ===

#[tauri::command]
fn set_auto_cleanup(enabled: bool, state: State<'_, AppState>) -> Result<(), String> {
    state
        .storage
        .set_auto_cleanup(enabled)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn clear_cache_dirs(state: State<'_, AppState>) -> Result<u64, String> {
    let _operation = state.install_operation.try_lock().map_err(|_| "An installation is already running.")?;
    let keep = history::renewal_sources(&state.storage).map_err(|e| e.to_string())?;
    Ok(clear_dir(&state.storage.builds_dir(), &keep) + clear_dir(&state.storage.downloads_dir(), &keep))
}

/// Deletes everything except files that installed apps still need for renewal. Returns the bytes freed.
fn clear_dir(dir: &Path, keep: &std::collections::HashSet<PathBuf>) -> u64 {
    let mut freed = 0;
    for entry in walkdir::WalkDir::new(dir).min_depth(1).contents_first(true).into_iter().flatten() {
        if entry.file_type().is_dir() {
            // Fails when a kept file is still inside.
            let _ = fs::remove_dir(entry.path());
        } else if !entry.path().canonicalize().is_ok_and(|path| keep.contains(&path)) {
            let size = entry.metadata().map(|meta| meta.len()).unwrap_or(0);
            if fs::remove_file(entry.path()).is_ok() {
                freed += size;
            }
        }
    }
    freed
}

#[tauri::command]
async fn github_fetch_release(repo_or_url: String) -> Result<GithubReleaseInfo, String> {
    github_builder::fetch_github_release(&repo_or_url, None)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn github_build_ipa_local(
    request: GithubLocalBuildRequest,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let log_cb = |m: &str| emit_log(&app, "info", None, "github-build", m);
    let out = github_builder::build_ipa_locally_from_github(
        &request,
        &state.storage.builds_dir(),
        &state.storage.frameworks_dir(),
        None,
        &log_cb,
    )
    .await
    .map_err(|e| {
        emit_log(&app, "error", None, "github-build", &e.to_string());
        e.to_string()
    })?;
    Ok(out.to_string_lossy().to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let storage = Arc::new(Storage::init().expect("Failed initializing SignStudio storage"));

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(apple_id::AppleIdState::default())
        .manage(AppState {
            storage,
            apple_setup: tokio::sync::Mutex::new(()),
            install_operation: tokio::sync::Mutex::new(()),
            install_retries: Arc::new(std::sync::Mutex::new(HashMap::new())),
        })
        .setup(|app| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_theme(Some(tauri::Theme::Dark));
                #[cfg(not(target_os = "linux"))]
                {
                    let (r, g, b) = win32::DARK_BG_RGB;
                    let _ = win.set_background_color(Some(tauri::window::Color(r, g, b, 255)));
                }
                win32::apply_windows_borderless_dwm(&win);
            }
            open_splash(app.handle());
            watch::start(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            update_splash,
            finish_splash,
            get_platform_info,
            get_database,
            inspect_ipa_file,
            list_keychain_certs,
            import_certificate,
            remove_certificate,
            import_profile,
            remove_profile,
            save_preset,
            remove_preset,
            import_hook_framework,
            inspect_tweak_runtime,
            list_connected_devices,
            scan_install_devices,
            list_device_apps,
            uninstall_device_app,
            read_device_syslog,
            validate_inputs,
            check_apple_batch,
            apple_quota,
            invalidate_retry,
            renewals::sync_history,
            renewals::list_history,
            renewals::restore_install,
            renewals::set_renewal,
            renewals::renew_install,
            renewals::forget_install,
            preflight_job,
            install_guidance,
            run_batch_jobs,
            retry_installation,
            apple_id_login,
            apple_id_answer,
            apple_id_cancel,
            apple_id_select_team,
            apple_sign_out,
            save_asc_config,
            asc_list_devices,
            asc_register_device,
            asc_prepare_signing,
            set_auto_cleanup,
            clear_cache_dirs,
            github_fetch_release,
            github_build_ipa_local,
        ])
        .run(tauri::generate_context!())
        .expect("Error while running SignStudio");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    /// The same steps as a real installation, up to the point where the IPA is sent to a device.
    #[test]
    #[ignore = "Stores a disposable signing key in the system credential store"]
    fn an_ipa_with_an_extension_is_renamed_signed_and_verified_for_one_device() -> anyhow::Result<()> {
        use apple_codesign::{macho_builder::MachOBuilder, MachoTarget, Platform};
        use base64::Engine;
        use rsa::pkcs8::EncodePrivateKey;
        use std::io::Write;
        let dir = tempfile::tempdir()?;
        let macho = || -> anyhow::Result<Vec<u8>> {
            Ok(MachOBuilder::new_aarch64(goblin::mach::header::MH_EXECUTE).macho_target(MachoTarget { platform: Platform::IOs,
                minimum_os_version: "15.0.0".parse()?, sdk_version: "16.0.0".parse()? }).write_macho()?)
        };
        let ipa_path = dir.path().join("Demo.ipa");
        let mut zip = zip::ZipWriter::new(fs::File::create(&ipa_path)?);
        for (folder, name, id) in [("Payload/Demo.app", "Demo", "com.example.demo"),
            ("Payload/Demo.app/PlugIns/Widget.appex", "Widget", "com.example.demo.widget"),
            ("Payload/Demo.app/PlugIns/Share.appex", "Share", "com.example.demo.share")] {
            zip.start_file(format!("{folder}/{name}"), zip::write::SimpleFileOptions::default())?;
            zip.write_all(&macho()?)?;
            zip.start_file(format!("{folder}/Info.plist"), zip::write::SimpleFileOptions::default())?;
            let kind = if name == "Demo" { "APPL" } else { "XPC!" };
            write!(zip, r#"<plist version="1.0"><dict><key>CFBundleExecutable</key><string>{name}</string>
                <key>CFBundleIdentifier</key><string>{id}</string><key>CFBundleName</key><string>{name}</string>
                <key>CFBundleShortVersionString</key><string>2.1</string><key>CFBundleVersion</key><string>21</string>
                <key>CFBundlePackageType</key><string>{kind}</string><key>MinimumOSVersion</key><string>15.0</string>
                <key>NSExtension</key><dict><key>NSExtensionPointIdentifier</key><string>com.apple.widgetkit-extension</string></dict></dict></plist>"#)?;
        }
        zip.finish()?;

        // A throwaway RSA key stands in for the one created with Apple.
        let rsa_key = rsa::RsaPrivateKey::new(&mut rand_core::OsRng, 2048)?;
        let key = x509_certificate::InMemorySigningKeyPair::from_pkcs8_der(rsa_key.to_pkcs8_der()?.as_bytes())?;
        let mut builder = x509_certificate::X509CertificateBuilder::default();
        builder.subject().append_common_name_utf8_string("Apple Development: Test").map_err(|_| anyhow::anyhow!("subject"))?;
        builder.validity_duration(chrono::Duration::days(30));
        let certificate = builder.create_with_key_pair(&key)?;
        let credential = format!("test-signing:{}", uuid::Uuid::new_v4());
        credentials::write(&credential, rsa_key.to_pkcs8_der()?.as_bytes())?;
        struct Cleanup(String);
        impl Drop for Cleanup { fn drop(&mut self) { let _ = credentials::remove(&self.0); } }
        let _cleanup = Cleanup(credential.clone());
        let cert_path = dir.path().join("test.cer");
        fs::write(&cert_path, certificate.encode_der()?)?;
        let certificate = x509_certificate::CapturedX509Certificate::from_der(certificate.encode_der()?)?;
        let mut cert = signer::inspect_certificate(&certificate, &cert_path, Some("cert".into()), "apple_api")?;
        cert.team_id = "TEAM123456".into();
        cert.cert_type = "Development".into();
        cert.key_credential = Some(credential);

        let der = base64::engine::general_purpose::STANDARD.encode(certificate.constructed_data());
        let profile = |id: &str| -> anyhow::Result<VaultProfile> {
            let path = dir.path().join(format!("{id}.mobileprovision"));
            fs::write(&path, format!(r#"<plist version="1.0"><dict><key>Name</key><string>{id}</string><key>UUID</key><string>{id}</string>
                <key>TeamIdentifier</key><array><string>TEAM123456</string></array><key>ProvisionedDevices</key><array><string>pad</string></array>
                <key>DeveloperCertificates</key><array><data>{der}</data></array><key>ExpirationDate</key><date>2099-01-01T00:00:00Z</date>
                <key>Entitlements</key><dict><key>application-identifier</key><string>TEAM123456.{id}</string>
                <key>keychain-access-groups</key><array><string>TEAM123456.*</string></array><key>get-task-allow</key><true/></dict></dict></plist>"#))?;
            signer::inspect_mobileprovision(&path, None)
        };
        let main_id = "com.example.demo.TEAM123456";
        let (main, widget) = (profile(main_id)?, profile(&format!("{main_id}.widget"))?);
        let mut options: SigningOptions = serde_json::from_value(serde_json::json!({
            "signingMode":"certificate_sign","bundleIdMode":"custom","customBundleId":main_id,"enableFileSharing":false,
            "removeSupportedDevices":true,"removeWatchApp":true,"keepPlugins":["Widget.appex"],"keepAllPlugins":false,
            "fixKeychainGroups":true,"ignorePreflightErrors":false,"tweaks":[],"hookFramework":"none","sideloadSpoofer":false,"uploadChunkMb":4
        }))?;
        let ipa = ipa::inspect_ipa(&ipa_path)?;
        assert_eq!(ipa.plugins.len(), 2);
        let targets = ["pad".to_owned()];
        assert!(preflight::check(&ipa, &options, &targets, Some(&cert), Some(&main)).is_empty());
        ipa::validate_payload(&ipa, &options, dir.path(), dir.path())?;

        let sign = |options: &SigningOptions, profiles: &[VaultProfile]| -> anyhow::Result<PathBuf> {
            let work = tempfile::tempdir()?;
            let app = ipa::unpack_ipa(&ipa_path, work.path())?;
            ipa::patch_app_bundle(&app, options, &|_| {})?;
            signer::sign_app_bundle(&app, options, Some(&cert), Some(&main), profiles, &targets, &[], &|_| {})?;
            let output = dir.path().join(format!("{}.ipa", uuid::Uuid::new_v4()));
            ipa::package_ipa(work.path(), &output)?;
            Ok(output)
        };
        let signed = sign(&options, &[main.clone(), widget.clone()])?;
        ipa::verify_signed_ipa(&signed, main_id, &targets)?;
        assert!(ipa::verify_signed_ipa(&signed, main_id, &["other".into()]).is_err(), "another device must be refused");
        let result = ipa::inspect_ipa(&signed)?;
        assert_eq!((result.bundle_id.as_str(), result.version.as_str(), result.build_number.as_str()), (main_id, "2.1", "21"));
        assert_eq!(result.plugins.iter().map(|p| p.bundle_id.clone()).collect::<Vec<_>>(), [format!("{main_id}.widget")]);

        // Without its own profile, the kept extension stops the job instead of borrowing the main one.
        let error = sign(&options, std::slice::from_ref(&main)).unwrap_err().to_string();
        assert!(error.contains("Missing a valid profile for extension com.example.demo.TEAM123456.widget"), "{error}");
        options.keep_plugins.clear();
        let signed = sign(&options, std::slice::from_ref(&main))?;
        ipa::verify_signed_ipa(&signed, main_id, &targets)?;
        assert!(ipa::inspect_ipa(&signed)?.plugins.is_empty());

        // Keeping notifications: the original IDs stay, and every target is signed as one App ID with push rights.
        let dylib = dir.path().join("zxPluginsInject_v9.dylib");
        fs::write(&dylib, MachOBuilder::new_aarch64(goblin::mach::header::MH_DYLIB).macho_target(MachoTarget { platform: Platform::IOs,
            minimum_os_version: "15.0.0".parse()?, sdk_version: "16.0.0".parse()? }).write_macho()?)?;
        let fix = TweakItem { path: dylib.to_string_lossy().into_owned(), name: "zxPluginsInject_v9.dylib".into(), kind: "dylib".into(), into_extensions: None };
        options.keep_plugins = vec!["Widget.appex".into()];
        options.bundle_id_mode = BundleIdMode::PreserveOriginal;
        options.keep_notifications = true;
        let xml = fs::read_to_string(&main.file_path)?;
        cert.cert_type = "Distribution".into();
        let push_profile = |aps: &str| -> anyhow::Result<VaultProfile> {
            let path = dir.path().join(format!("push-{aps}.mobileprovision"));
            fs::write(&path, xml.replace("<key>get-task-allow</key><true/>", &format!("<key>get-task-allow</key><false/><key>aps-environment</key><string>{aps}</string>
                <key>com.apple.security.application-groups</key><array><string>group.test</string></array>
                <key>com.apple.developer.usernotifications.communication</key><true/>"))
                .replace(main_id, "com.someone.else"))?;
            signer::inspect_mobileprovision(&path, None)
        };
        let push = push_profile("production")?;
        assert_eq!((push.profile_type.as_str(), push.bundle_id_pattern.as_str()), ("Ad Hoc", "com.someone.else"));
        let check = |cert: &VaultCertificate, profile: &VaultProfile, options: &SigningOptions| preflight::check(&ipa, options, &targets, Some(cert), Some(profile))
            .into_iter().map(|issue| issue.code).collect::<Vec<_>>();
        assert!(check(&cert, &push, &options).is_empty());
        assert_eq!(check(&cert, &push_profile("development")?, &options), ["profile_push"]);
        let normal = SigningOptions { keep_notifications: false, ..options.clone() };
        assert_eq!(check(&cert, &push, &normal), ["profile_bundle"], "other apps are still checked strictly");

        let work = tempfile::tempdir()?;
        let app = ipa::unpack_ipa(&ipa_path, work.path())?;
        ipa::patch_app_bundle(&app, &options, &|_| {})?;
        injector::inject_tweaks(&app, &[fix], &HookFramework::None, false, dir.path(), false, &|_| {})?;
        assert!(signer::sign_app_bundle(&app, &normal, Some(&cert), Some(&push), &[], &targets, &[], &|_| {}).is_err());
        let warnings = std::cell::RefCell::new(Vec::new());
        signer::sign_app_bundle(&app, &options, Some(&cert), Some(&push), &[], &targets, &[], &|line| warnings.borrow_mut().push(line.to_owned()))?;
        assert!(warnings.borrow().iter().any(|line| line.contains("no notification extension")));
        let widget = app.join("PlugIns/Widget.appex/Widget");
        let (main_rights, extension_rights) = (signer::signed_entitlements(&fs::read(app.join("Demo"))?)?, signer::signed_entitlements(&fs::read(&widget)?)?);
        for rights in [&main_rights, &extension_rights] {
            assert_eq!(rights["application-identifier"].as_string(), Some("TEAM123456.com.someone.else"));
            assert!(rights.contains_key("com.apple.security.application-groups"));
        }
        assert_eq!(main_rights["aps-environment"].as_string(), Some("production"));
        assert!(!extension_rights.contains_key("aps-environment"));
        for (binary, rpath) in [(app.join("Demo"), "@executable_path/Frameworks"), (widget, "@executable_path/../../Frameworks")] {
            let data = fs::read(binary)?;
            let macho = goblin::mach::MachO::parse(&data, 0)?;
            assert!(macho.libs.contains(&"@rpath/zxPluginsInject_v9.dylib") && macho.rpaths.contains(&rpath), "{:?} {:?}", macho.libs, macho.rpaths);
        }
        let output = dir.path().join("push.ipa");
        ipa::package_ipa(work.path(), &output)?;
        ipa::verify_signed_ipa(&output, "com.example.demo", &targets)?;
        let result = ipa::inspect_ipa(&output)?;
        assert_eq!((result.bundle_id.as_str(), result.plugins[0].bundle_id.as_str()), ("com.example.demo", "com.example.demo.widget"));
        assert!(preflight::can_install_directly(&result, &targets), "the exported IPA can be installed again without signing");
        Ok(())
    }

    /// Set SIGNSTUDIO_TEST_TWEAKS to a folder with the .deb and .dylib files of a release.
    #[test]
    #[ignore = "Needs downloaded release files"]
    fn a_published_tweak_loads_in_the_app_and_its_notification_extension() -> anyhow::Result<()> {
        use apple_codesign::{macho_builder::MachOBuilder, MachoTarget, Platform};
        let folder = std::env::var_os("SIGNSTUDIO_TEST_TWEAKS").map(PathBuf::from).expect("SIGNSTUDIO_TEST_TWEAKS");
        let dir = tempfile::tempdir()?;
        let app = dir.path().join("Demo.app");
        for (path, name) in [(app.clone(), "Demo"), (app.join("PlugIns/Notif.appex"), "Notif")] {
            fs::create_dir_all(&path)?;
            fs::write(path.join(name), MachOBuilder::new_aarch64(goblin::mach::header::MH_EXECUTE).macho_target(MachoTarget { platform: Platform::IOs,
                minimum_os_version: "15.0.0".parse()?, sdk_version: "16.0.0".parse()? }).write_macho()?)?;
            fs::write(path.join("Info.plist"), format!("<plist version=\"1.0\"><dict><key>CFBundleExecutable</key><string>{name}</string></dict></plist>"))?;
        }
        let mut tweaks: Vec<TweakItem> = fs::read_dir(folder)?.flatten().map(|entry| {
            let (path, name) = (entry.path(), entry.file_name().to_string_lossy().into_owned());
            TweakItem { kind: path.extension().unwrap().to_string_lossy().into_owned(), path: path.to_string_lossy().into_owned(), name, into_extensions: None }
        }).collect();
        tweaks.sort_by(|a, b| a.name.cmp(&b.name));
        let result = injector::inject_tweaks(&app, &tweaks, &HookFramework::Auto, false, dir.path(), false, &|line| println!("LOG {line}"))?;
        println!("LOG dylibs {:?} bundles {:?} missing {:?}", result.injected_dylibs, result.copied_bundles, result.missing_libraries);
        for binary in ["Demo", "PlugIns/Notif.appex/Notif"] {
            let data = fs::read(app.join(binary))?;
            let macho = goblin::mach::MachO::parse(&data, 0)?;
            println!("LOG {binary}: {:?} {:?}", macho.libs, macho.rpaths);
        }
        Ok(())
    }

    #[test]
    fn clearing_the_cache_keeps_sources_needed_for_renewal() {
        let dir = tempfile::tempdir().unwrap();
        let (kept, old, nested) = (dir.path().join("a/kept.ipa"), dir.path().join("old.ipa"), dir.path().join("b/c/x.deb"));
        for file in [&kept, &old, &nested] {
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, b"1234").unwrap();
        }
        let keep = [kept.canonicalize().unwrap()].into();
        assert_eq!(clear_dir(dir.path(), &keep), 8);
        assert!(kept.is_file() && !old.exists() && !dir.path().join("b").exists());
    }

    #[test]
    fn test_parse_github_urls() {
        let (repo, tag) = github_builder::parse_github_input(
            "https://github.com/mumuisdog/ThreadsPulse/releases/tag/v1.38.0",
        )
        .unwrap();
        assert_eq!(repo, "mumuisdog/ThreadsPulse");
        assert_eq!(tag.as_deref(), Some("v1.38.0"));

        let (repo2, tag2) = github_builder::parse_github_input("whoeevee/EeveeSpotifyReborn").unwrap();
        assert_eq!(repo2, "whoeevee/EeveeSpotifyReborn");
        assert_eq!(tag2, None);
    }

    #[test]
    fn test_macho_64_load_dylib_and_rpath_injection() {
        // Minimal valid 64-bit Mach-O header (32 bytes) + 1 LC_SEGMENT_64 (72 bytes) + 1 section (80 bytes) with file_off = 512
        let mut buf = vec![0u8; 600];
        buf[0..4].copy_from_slice(&0xfeed_facfu32.to_le_bytes()); // MH_MAGIC_64
        buf[16..20].copy_from_slice(&1u32.to_le_bytes()); // ncmds = 1
        buf[20..24].copy_from_slice(&152u32.to_le_bytes()); // sizeofcmds = 72 + 80

        // LC_SEGMENT_64 at offset 32
        buf[32..36].copy_from_slice(&0x19u32.to_le_bytes());
        buf[36..40].copy_from_slice(&152u32.to_le_bytes());
        buf[32 + 64..32 + 68].copy_from_slice(&1u32.to_le_bytes()); // nsects = 1
        // section_64.offset at 32 + 72 + 48
        buf[32 + 72 + 48..32 + 72 + 52].copy_from_slice(&512u32.to_le_bytes());

        let tmp = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(tmp.path(), &buf).unwrap();

        injector::ensure_macho_rpath(tmp.path(), "@executable_path/Frameworks").unwrap();
        injector::insert_macho_load_dylib(tmp.path(), "@rpath/ThreadsPulse.dylib").unwrap();
        // Idempotent second call should not duplicate
        injector::insert_macho_load_dylib(tmp.path(), "@rpath/ThreadsPulse.dylib").unwrap();

        let patched = std::fs::read(tmp.path()).unwrap();
        let ncmds = u32::from_le_bytes(patched[16..20].try_into().unwrap());
        assert_eq!(ncmds, 3); // LC_SEGMENT_64 + LC_RPATH + LC_LOAD_DYLIB
        assert!(patched
            .windows(b"@rpath/ThreadsPulse.dylib".len())
            .any(|w| w == b"@rpath/ThreadsPulse.dylib"));
    }

    #[test]
    fn test_real_mobileprovision_parsing_if_present() {
        if let Some(path) = std::env::var_os("SIGNSTUDIO_TEST_PROFILE") {
            let prof = signer::inspect_mobileprovision(Path::new(&path), None).unwrap();
            assert_eq!(prof.profile_type, "Ad Hoc");
            assert_eq!(prof.aps_environment.as_deref(), Some("production"));
            assert!(prof.communication_notifications);
            assert!(!prof.app_groups.is_empty());
            assert!(!prof.provisioned_devices.is_empty());
        }
    }

    #[test]
    fn test_real_ipa_inspection_if_present() {
        if let Some(path) = std::env::var_os("SIGNSTUDIO_TEST_IPA") {
            let info = ipa::inspect_ipa(Path::new(&path)).unwrap();
            assert_eq!(info.bundle_id, "com.burbn.instagram");
            assert!(!info.is_encrypted);
            assert!(info.plugins.iter().any(|pl| pl.is_notification));
            assert!(info.icon_base64.is_some());
        }
    }

    #[test]
    fn test_macho_64_rewrite_longer_substrate_path() {
        // Test expanding LC_LOAD_DYLIB in-place when new_path is longer than /usr/lib/libsubstrate.dylib
        let mut buf = vec![0u8; 700];
        buf[0..4].copy_from_slice(&0xfeed_facfu32.to_le_bytes());
        buf[16..20].copy_from_slice(&1u32.to_le_bytes());
        buf[20..24].copy_from_slice(&152u32.to_le_bytes());
        buf[32..36].copy_from_slice(&0x19u32.to_le_bytes());
        buf[36..40].copy_from_slice(&152u32.to_le_bytes());
        buf[32 + 64..32 + 68].copy_from_slice(&1u32.to_le_bytes());
        buf[32 + 72 + 48..32 + 72 + 52].copy_from_slice(&600u32.to_le_bytes());

        let tmp = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(tmp.path(), &buf).unwrap();

        injector::insert_macho_load_dylib(tmp.path(), "/usr/lib/libsubstrate.dylib").unwrap();
        injector::insert_macho_load_dylib(tmp.path(), "@rpath/SecondTweak.dylib").unwrap();

        let rewritten = injector::rewrite_macho_dylib_paths(
            tmp.path(),
            &["/usr/lib/libsubstrate.dylib"],
            "@rpath/CydiaSubstrate.framework/CydiaSubstrate",
        )
        .unwrap();
        assert_eq!(rewritten, 1);

        let patched = std::fs::read(tmp.path()).unwrap();
        assert!(patched
            .windows(b"@rpath/CydiaSubstrate.framework/CydiaSubstrate".len())
            .any(|w| w == b"@rpath/CydiaSubstrate.framework/CydiaSubstrate"));
        // Trailing load command must remain intact after shifting
        assert!(patched
            .windows(b"@rpath/SecondTweak.dylib".len())
            .any(|w| w == b"@rpath/SecondTweak.dylib"));
    }

    #[test]
    fn test_signing_preflight_validation_edge_cases() {
        let scratch = tempfile::tempdir().unwrap();
        let cert_path = scratch.path().join("fixture.p12");
        let profile_path = scratch.path().join("fixture.mobileprovision");
        fs::write(&cert_path, b"certificate fixture").unwrap();
        fs::write(&profile_path, b"profile fixture").unwrap();
        let valid_cert = VaultCertificate {
            id: "c1".into(),
            name: "Dist".into(),
            common_name: "Apple Distribution: Test (TEAM123456)".into(),
            team_id: "TEAM123456".into(),
            cert_type: "Distribution".into(),
            expires_at: "2030-01-01T00:00:00Z".into(),
            days_left: 300,
            p12_path: cert_path.to_string_lossy().into_owned(),
            legacy_password: None,
            key_credential: None,
            fingerprint_sha256: "ABC".into(),
            sha1: "ABC".into(),
            source: "p12".into(),
        };
        let valid_prof = VaultProfile {
            id: "p1".into(),
            name: "AdHoc".into(),
            uuid: "u1".into(),
            file_path: profile_path.to_string_lossy().into_owned(),
            team_id: "TEAM123456".into(),
            team_name: "Test".into(),
            app_id: "TEAM123456.com.test.app".into(),
            bundle_id_pattern: "com.test.app".into(),
            is_wildcard: false,
            profile_type: "Ad Hoc".into(),
            aps_environment: Some("production".into()),
            app_groups: vec![],
            communication_notifications: true,
            time_sensitive_notifications: true,
            get_task_allow: false,
            provisioned_devices: vec!["UDID1".into()],
            certificate_fingerprints: vec!["ABC".into()],
            expires_at: "2030-01-01T00:00:00Z".into(),
            days_left: 300,
        };

        assert!(signer::validate_signing_pair(Some(&valid_cert), &valid_prof).is_ok());

        let ipa: IpaInfo = serde_json::from_value(serde_json::json!({
            "path":"fixture.ipa", "fileName":"fixture.ipa", "fileSize":1, "appName":"Fixture", "displayName":"Fixture",
            "bundleId":"com.test.app", "version":"1", "buildNumber":"1", "minIosVersion":"16.0",
            "executableName":"Fixture", "iconBase64":null, "isEncrypted":false, "hasWatchApp":false,
            "fileSharingEnabled":false, "supportedDevices":[], "plugins":[], "dylibs":[]
        })).unwrap();
        let mut options: SigningOptions = serde_json::from_value(serde_json::json!({
            "signingMode":"certificate_sign", "bundleIdMode":"preserve_original", "enableFileSharing":false,
            "removeSupportedDevices":false, "removeWatchApp":false, "keepPlugins":[], "keepAllPlugins":false,
            "fixKeychainGroups":false, "ignorePreflightErrors":true, "tweaks":[], "hookFramework":"none",
            "sideloadSpoofer":false, "uploadChunkMb":4
        })).unwrap();
        assert!(preflight::check(&ipa, &options, &["udid1".into()], Some(&valid_cert), Some(&valid_prof)).is_empty());
        let mut wildcard_profile = valid_prof.clone();
        wildcard_profile.id = "wildcard".into();
        wildcard_profile.bundle_id_pattern = "com.test.*".into();
        wildcard_profile.is_wildcard = true;
        let pair = preflight::suggest_pair(
            &ipa, &options, &["udid1".into()], std::slice::from_ref(&valid_cert),
            &[wildcard_profile, valid_prof.clone()],
        ).unwrap();
        assert_eq!((pair.cert_id.as_str(), pair.profile_id.as_str()), ("c1", "p1"));
        assert!(preflight::suggest_pair(
            &ipa, &options, &["other".into()], std::slice::from_ref(&valid_cert),
            std::slice::from_ref(&valid_prof),
        ).is_none());
        let covers = |profile: &VaultProfile, bundle: &str, target: &str| {
            preflight::profile_covers(profile, &valid_cert, bundle, &[target.into()])
        };
        assert!(covers(&valid_prof, "com.test.app", "udid1"));
        assert!(!covers(&valid_prof, "com.test.app", "other"));
        assert!(!covers(&valid_prof, "com.test.app.TEAM123456", "udid1"));
        let mut unusable = valid_prof.clone();
        unusable.certificate_fingerprints = vec!["different".into()];
        assert!(!covers(&unusable, "com.test.app", "udid1"));
        unusable = valid_prof.clone();
        unusable.expires_at = "2001-01-01T00:00:00Z".into();
        assert!(!covers(&unusable, "com.test.app", "udid1"));
        let mut wrong_profile = valid_prof.clone();
        wrong_profile.certificate_fingerprints = vec!["different".into()];
        wrong_profile.bundle_id_pattern = "com.example.*".into();
        let codes: Vec<_> = preflight::check(&ipa, &options, &["missing".into()], Some(&valid_cert), Some(&wrong_profile))
            .into_iter().map(|issue| issue.code).collect();
        assert_eq!(codes, ["profile_bundle", "profile_cert", "profile_device"]);
        options.signing_mode = SigningMode::ExportIpa;
        assert!(preflight::check(&ipa, &options, &["missing".into()], Some(&valid_cert), Some(&valid_prof)).is_empty());
        assert!(preflight::matches_bundle("com.test.*", "com.test.app"));
        assert!(!preflight::matches_bundle("com.test.*", "com.test2.app"));
        assert!(!preflight::matches_bundle("com.test.*", "com.test"));
        options.signing_mode = SigningMode::NormalInstall;
        assert!(preflight::check(&ipa, &options, &["other".into()], None, None).is_empty());

        let target = ["udid1".into()];
        let mut signed_ipa = ipa.clone();
        assert!(!preflight::can_install_directly(&signed_ipa, &target));
        signed_ipa.embedded_profile = Some(EmbeddedInstallProfile { app_id: valid_prof.app_id.clone(), aps_environment: None,
            bundle_id_pattern: valid_prof.bundle_id_pattern.clone(),
            profile_type: valid_prof.profile_type.clone(),
            provisioned_devices: valid_prof.provisioned_devices.clone(),
            expires_at: valid_prof.expires_at.clone(),
        });
        assert!(preflight::can_install_directly(&signed_ipa, &target));
        assert!(!preflight::can_install_directly(&signed_ipa, &[]));
        assert!(!preflight::can_install_directly(&signed_ipa, &["UDID1".into(), "other".into()]));
        let mut embedded = signed_ipa.embedded_profile.clone().unwrap();
        embedded.profile_type = "App Store".into();
        signed_ipa.embedded_profile = Some(embedded.clone());
        assert!(!preflight::can_install_directly(&signed_ipa, &target));
        embedded.profile_type = "Enterprise".into();
        embedded.provisioned_devices.clear();
        signed_ipa.embedded_profile = Some(embedded.clone());
        assert!(preflight::can_install_directly(&signed_ipa, &target));
        signed_ipa.is_encrypted = true;
        assert!(!preflight::can_install_directly(&signed_ipa, &target));
        signed_ipa.is_encrypted = false;
        embedded.bundle_id_pattern = "com.other.*".into();
        signed_ipa.embedded_profile = Some(embedded.clone());
        assert!(!preflight::can_install_directly(&signed_ipa, &target));
        embedded.bundle_id_pattern = "com.test.*".into();
        embedded.expires_at = "2001-01-01T00:00:00Z".into();
        signed_ipa.embedded_profile = Some(embedded);
        assert!(!preflight::can_install_directly(&signed_ipa, &target));

        // Expired profile
        let mut expired_prof = valid_prof.clone();
        expired_prof.days_left = -2;
        assert!(signer::validate_signing_pair(Some(&valid_cert), &expired_prof).is_err());

        // App Store profile cannot sideload
        let mut store_prof = valid_prof.clone();
        store_prof.profile_type = "App Store".into();
        assert!(signer::validate_signing_pair(Some(&valid_cert), &store_prof).is_err());

        // Team ID mismatch
        let mut wrong_team_cert = valid_cert.clone();
        wrong_team_cert.team_id = "OTHER99999".into();
        assert!(signer::validate_signing_pair(Some(&wrong_team_cert), &valid_prof).is_err());

        // Dev cert + Ad Hoc profile mismatch
        let mut dev_cert = valid_cert.clone();
        dev_cert.cert_type = "Development".into();
        assert!(signer::validate_signing_pair(Some(&dev_cert), &valid_prof).is_err());
    }

    #[test]
    fn test_bundle_id_and_url_filename_edge_cases() {
        assert!(ipa::is_valid_bundle_id("com.burbn.instagram"));
        assert!(ipa::is_valid_bundle_id("com.my-team.app_2"));
        assert!(!ipa::is_valid_bundle_id("invalid"));
        assert!(!ipa::is_valid_bundle_id("com.bad space.app"));
        assert!(!ipa::is_valid_bundle_id("com..empty"));
        assert!(!ipa::is_valid_bundle_id("com.-leading.app"));

        assert_eq!(
            github_builder::normalize_download_url("https://www.dropbox.com/s/abc/app.ipa?dl=0"),
            "https://www.dropbox.com/s/abc/app.ipa?dl=1"
        );
        assert_eq!(
            github_builder::sanitize_filename("../../evil:name?.ipa", "fallback.ipa"),
            "evil_name_.ipa"
        );
    }

    #[test]
    fn test_runtime_zip_installs_nested_framework_and_preserves_existing_cache() {
        use std::io::Write;
        use zip::{write::SimpleFileOptions, ZipWriter};

        let tmp = tempfile::tempdir().unwrap();
        let cache = tmp.path().join("frameworks");
        fs::create_dir(&cache).unwrap();
        let archive_path = tmp.path().join("Runtime.zip");
        let mut binary = [0u8; 32];
        binary[..4].copy_from_slice(&0xfeed_facfu32.to_le_bytes());
        binary[4..8].copy_from_slice(&goblin::mach::constants::cputype::CPU_TYPE_ARM64.to_le_bytes());
        binary[12..16].copy_from_slice(&goblin::mach::header::MH_DYLIB.to_le_bytes());
        let mut zip = ZipWriter::new(fs::File::create(&archive_path).unwrap());
        zip.start_file("Runtime/ElleKit.framework/ElleKit", SimpleFileOptions::default())
            .unwrap();
        zip.write_all(&binary).unwrap();
        zip.finish().unwrap();

        assert_eq!(injector::import_runtime_zip(&archive_path, &cache).unwrap(), "ElleKit.framework");
        assert!(injector::import_runtime_zip(&archive_path, &cache).is_err());
        assert_eq!(fs::read(cache.join("ElleKit.framework/ElleKit")).unwrap(), binary);
        assert_eq!(fs::read_dir(&cache).unwrap().count(), 1);
    }

    #[test]
    fn test_e2e_deb_extraction_and_tweak_injection() {
        use flate2::write::GzEncoder;
        use flate2::Compression;

        let tmp = tempfile::tempdir().unwrap();
        let app_dir = tmp.path().join("Demo.app");
        let cache_dir = tmp.path().join("fw_cache");
        fs::create_dir_all(&app_dir).unwrap();
        fs::create_dir_all(&cache_dir).unwrap();

        // Create Info.plist + minimal valid 64-bit Mach-O main executable
        let mut info = plist::Dictionary::new();
        info.insert("CFBundleExecutable".into(), plist::Value::String("DemoApp".into()));
        info.insert("CFBundleIdentifier".into(), plist::Value::String("com.demo.app".into()));
        plist::Value::Dictionary(info)
            .to_file_binary(app_dir.join("Info.plist"))
            .unwrap();

        let make_macho64 = || {
            let mut buf = vec![0u8; 700];
            buf[0..4].copy_from_slice(&0xfeed_facfu32.to_le_bytes());
            buf[16..20].copy_from_slice(&1u32.to_le_bytes());
            buf[20..24].copy_from_slice(&152u32.to_le_bytes());
            buf[32..36].copy_from_slice(&0x19u32.to_le_bytes());
            buf[36..40].copy_from_slice(&152u32.to_le_bytes());
            buf[32 + 64..32 + 68].copy_from_slice(&1u32.to_le_bytes());
            buf[32 + 72 + 48..32 + 72 + 52].copy_from_slice(&600u32.to_le_bytes());
            buf
        };
        fs::write(app_dir.join("DemoApp"), make_macho64()).unwrap();

        // Create a synthetic tweak .dylib linking /usr/lib/libsubstrate.dylib
        let tweak_dylib = tmp.path().join("SampleTweak.dylib");
        fs::write(&tweak_dylib, make_macho64()).unwrap();
        injector::insert_macho_load_dylib(&tweak_dylib, "/usr/lib/libsubstrate.dylib").unwrap();

        // Build a real tar.gz containing the .dylib + a .bundle resource folder
        let tar_gz_path = tmp.path().join("data.tar.gz");
        {
            let f = fs::File::create(&tar_gz_path).unwrap();
            let enc = GzEncoder::new(f, Compression::default());
            let mut tar = tar::Builder::new(enc);
            tar.append_path_with_name(
                &tweak_dylib,
                "Library/MobileSubstrate/DynamicLibraries/SampleTweak.dylib",
            )
            .unwrap();
            let bundle_file = tmp.path().join("en.txt");
            fs::write(&bundle_file, b"hello").unwrap();
            tar.append_path_with_name(
                &bundle_file,
                "Library/Application Support/SampleTweak.bundle/en.txt",
            )
            .unwrap();
            tar.finish().unwrap();
        }

        // Wrap data.tar.gz inside a real `ar` .deb archive (standard Debian format: uid=0, gid=0, mode=0644)
        let deb_path = tmp.path().join("SampleTweak.deb");
        {
            let tar_bytes = fs::read(&tar_gz_path).unwrap();
            let f = fs::File::create(&deb_path).unwrap();
            let mut ar_builder = ar::Builder::new(f);
            let mut header = ar::Header::new(b"data.tar.gz".to_vec(), tar_bytes.len() as u64);
            header.set_mode(0o100644);
            header.set_uid(0);
            header.set_gid(0);
            ar_builder.append(&header, &tar_bytes[..]).unwrap();
        }

        let tweak_item = TweakItem { into_extensions: None,
            path: deb_path.to_string_lossy().to_string(),
            name: "SampleTweak.deb".into(),
            kind: "deb".into(),
        };
        assert!(injector::inspect_tweak_runtime(std::slice::from_ref(&tweak_item)).unwrap());

        let independent_path = tmp.path().join("Independent.dylib");
        let mut independent = make_macho64();
        independent[610..637].copy_from_slice(b"/usr/lib/libsubstrate.dylib");
        fs::write(&independent_path, independent).unwrap();
        assert!(!injector::inspect_tweak_runtime(&[TweakItem { into_extensions: None,
            path: independent_path.to_string_lossy().into_owned(),
            name: "Independent.dylib".into(), kind: "dylib".into(),
        }]).unwrap());

        let res = injector::inject_tweaks(
            &app_dir,
            &[tweak_item],
            &HookFramework::Auto,
            false,
            &cache_dir,
            false,
            &|_| {},
        )
        .unwrap();

        // The hook runtime was not available, so the result reports it.
        assert_eq!(res.missing_libraries, ["CydiaSubstrate.framework"]);
        let inject = |tweak: &Path| {
            let item = TweakItem { into_extensions: None, path: tweak.to_string_lossy().into_owned(), name: "x".into(), kind: "dylib".into() };
            injector::inject_tweaks(&app_dir, &[item], &HookFramework::None, false, &cache_dir, false, &|_| {})
                .unwrap().missing_libraries
        };
        let dependent = tmp.path().join("Dependent.dylib");
        fs::write(&dependent, make_macho64()).unwrap();
        injector::insert_macho_load_dylib(&dependent, "@rpath/Orion.framework/Orion").unwrap();
        injector::insert_macho_load_dylib(&dependent, "/usr/lib/libobjc.A.dylib").unwrap();
        assert_eq!(inject(&dependent), ["Orion.framework"]);
        fs::create_dir_all(app_dir.join("Frameworks/Orion.framework")).unwrap();
        fs::write(app_dir.join("Frameworks/Orion.framework/Orion"), make_macho64()).unwrap();
        assert!(inject(&dependent).is_empty());
        let rootful = tmp.path().join("Rootful.dylib");
        fs::write(&rootful, make_macho64()).unwrap();
        injector::insert_macho_load_dylib(&rootful, "/Library/Frameworks/A.framework/A").unwrap();
        assert_eq!(inject(&rootful), ["A.framework"]);

        assert!(res.injected_dylibs.contains(&"SampleTweak.dylib".to_string()));
        assert!(res.copied_bundles.contains(&"SampleTweak.bundle".to_string()));
        assert!(app_dir.join("Frameworks/SampleTweak.dylib").exists());
        assert!(app_dir.join("SampleTweak.bundle/en.txt").exists());

        // Verify main executable now loads @rpath/SampleTweak.dylib & injected dylib rewrote substrate
        let main_bytes = fs::read(app_dir.join("DemoApp")).unwrap();
        assert!(main_bytes
            .windows(b"@rpath/SampleTweak.dylib".len())
            .any(|w| w == b"@rpath/SampleTweak.dylib"));
        let dylib_bytes = fs::read(app_dir.join("Frameworks/SampleTweak.dylib")).unwrap();
        assert!(dylib_bytes
            .windows(b"@rpath/CydiaSubstrate.framework/CydiaSubstrate".len())
            .any(|w| w == b"@rpath/CydiaSubstrate.framework/CydiaSubstrate"));
    }

    #[tokio::test]
    #[ignore]
    async fn test_live_e2e_devices_github_and_real_ipa_signing() {
        // 1. Live Device Discovery
        let devs = devices::list_devices().await.unwrap();
        println!("Live devices detected: {}", devs.len());
        for d in &devs {
            println!("  - {} | iOS {} | {} | {}", d.name, d.ios_version, d.connection, d.udid);
        }

        // 2. Live GitHub Release Fetch (ThreadsPulse v1.38.0)
        let rel = github_builder::fetch_github_release(
            "https://github.com/mumuisdog/ThreadsPulse/releases/tag/v1.38.0",
            None,
        )
        .await
        .unwrap();
        println!(
            "Live GitHub Release: {} {} ({} assets)",
            rel.repo,
            rel.tag_name,
            rel.assets.len()
        );
        assert_eq!(rel.tag_name, "v1.38.0");
        assert!(!rel.assets.is_empty());

        // 3. Full E2E Real IPA Sign + Repackage + Re-inspect (on macOS with real Keychain & Profile)
        let (Some(ipa_path), Some(profile_path)) = (
            std::env::var_os("SIGNSTUDIO_TEST_IPA"),
            std::env::var_os("SIGNSTUDIO_TEST_PROFILE"),
        ) else {
            return;
        };
        let real_ipa = Path::new(&ipa_path);
        let real_prof = Path::new(&profile_path);
        let kc_certs = signer::list_macos_keychain_identities();
        if real_ipa.exists() && real_prof.exists() {
            if let Some(dist_cert) = kc_certs.iter().find(|c| c.cert_type == "Distribution") {
                let prof = signer::inspect_mobileprovision(real_prof, None).unwrap();
                let ipa_info = ipa::inspect_ipa(real_ipa).unwrap();
                let notif_plugins: Vec<String> = ipa_info
                    .plugins
                    .iter()
                    .filter(|p| p.is_notification)
                    .map(|p| p.name.clone())
                    .collect();

                let tmp = tempfile::tempdir().unwrap();
                let work = tmp.path().join("work");
                fs::create_dir_all(&work).unwrap();
                let app_dir = ipa::unpack_ipa(real_ipa, &work).unwrap();
                let pre_kc = signer::read_original_keychain_groups(&app_dir, &prof.team_id);

                let opts = SigningOptions { keep_notifications: false,
                    signing_mode: SigningMode::ExportIpa,
                    cert_id: Some(dist_cert.id.clone()),
                    keychain_identity: None,
                    profile_id: Some(prof.id.clone()),
                    bundle_id_mode: BundleIdMode::PreserveOriginal,
                    custom_bundle_id: None,
                    custom_display_name: Some("RyukGramE2E".into()),
                    custom_version: None,
                    custom_min_ios: None,
                    custom_icon_path: None,
                    enable_file_sharing: true,
                    remove_supported_devices: true,
                    remove_watch_app: true,
                    keep_plugins: notif_plugins,
                    keep_all_plugins: false,
                    fix_keychain_groups: true,
                    ignore_preflight_errors: false,
                    tweaks: vec![],
                    hook_framework: HookFramework::Auto,
                    sideload_spoofer: false,
                    output_dir: None,
                    upload_chunk_mb: 4,
                    auto_replace_mismatched: false,
                };

                let (bid, dname) = ipa::patch_app_bundle(&app_dir, &opts, &|_| {}).unwrap();
                assert_eq!(bid, "com.burbn.instagram");
                assert_eq!(dname, "RyukGramE2E");

                signer::sign_app_bundle(
                    &app_dir,
                    &opts,
                    Some(dist_cert),
                    Some(&prof),
                    &[], &[],
                    &pre_kc,
                    &|m| println!("  [sign] {}", m),
                )
                .unwrap();

                let out_ipa = tmp.path().join("RyukGram_E2E_Signed.ipa");
                ipa::package_ipa(&work, &out_ipa).unwrap();

                let verified = ipa::inspect_ipa(&out_ipa).unwrap();
                assert_eq!(verified.bundle_id, "com.burbn.instagram");
                assert_eq!(verified.display_name, "RyukGramE2E");
                assert!(verified.file_sharing_enabled);
                assert!(verified.plugins.iter().any(|p| p.is_notification));
                println!(
                    "E2E Signed IPA verified OK: {} ({} bytes, {} plugins)",
                    verified.display_name,
                    verified.file_size,
                    verified.plugins.len()
                );
            }
        }
    }
}
