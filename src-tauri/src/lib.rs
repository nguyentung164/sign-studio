pub mod apple_api;
pub mod devices;
pub mod github_builder;
pub mod injector;
pub mod ipa;
pub mod models;
pub mod signer;
pub mod storage;

use chrono::Utc;
use models::*;
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use storage::Storage;
use tauri::{AppHandle, Emitter, State};

pub struct AppState {
    pub storage: Arc<Storage>,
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
            cached.push(e.file_name().to_string_lossy().to_string());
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
fn get_database(state: State<'_, AppState>) -> AppDatabase {
    state.storage.snapshot()
}

#[tauri::command]
fn inspect_ipa_file(path: String) -> Result<IpaInfo, String> {
    ipa::inspect_ipa(Path::new(&path)).map_err(|e| e.to_string())
}

#[tauri::command]
fn list_keychain_certs() -> Vec<VaultCertificate> {
    signer::list_macos_keychain_identities()
}

#[tauri::command]
fn import_certificate(
    path: String,
    password: String,
    state: State<'_, AppState>,
) -> Result<VaultCertificate, String> {
    let src = Path::new(&path);
    // Validate first before copying into vault
    let preview = signer::inspect_p12(src, &password, None).map_err(|e| e.to_string())?;
    let dest_name = format!("{}.p12", preview.id);
    let dest_path = state.storage.certs_dir().join(dest_name);
    fs::copy(src, &dest_path).map_err(|e| e.to_string())?;

    let mut stored = signer::inspect_p12(&dest_path, &password, Some(preview.id))
        .map_err(|e| e.to_string())?;
    stored.name = preview.name;
    state
        .storage
        .add_certificate(stored)
        .map_err(|e| e.to_string())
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
    let dest_name = format!("{}.mobileprovision", preview.uuid);
    let dest_path = state.storage.profiles_dir().join(dest_name);
    fs::copy(src, &dest_path).map_err(|e| e.to_string())?;

    let stored =
        signer::inspect_mobileprovision(&dest_path, Some(preview.id)).map_err(|e| e.to_string())?;
    state
        .storage
        .add_profile(stored)
        .map_err(|e| e.to_string())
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
fn import_hook_framework(path: String, state: State<'_, AppState>) -> Result<String, String> {
    let src = Path::new(&path);
    let fname = src
        .file_name()
        .ok_or_else(|| "Invalid file path".to_string())?
        .to_string_lossy()
        .to_string();
    let dst = state.storage.frameworks_dir().join(&fname);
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

#[tauri::command]
async fn list_device_apps(udid: String) -> Result<Vec<InstalledAppInfo>, String> {
    devices::list_installed_apps(&udid)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn uninstall_device_app(udid: String, bundle_id: String) -> Result<(), String> {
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

/// Runs a batch of IPA jobs sequentially, signing each IPA once and installing to all selected devices in order.
#[tauri::command]
async fn run_batch_jobs(
    jobs: Vec<BatchJobRequest>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let storage = state.storage.clone();
    let mut outputs = Vec::new();

    for job in jobs {
        let job_id = job.job_id.clone();
        emit_progress(
            &app,
            &job_id,
            "running",
            "prepare",
            5,
            "Starting job...",
            None,
        );
        emit_log(
            &app,
            "info",
            Some(&job_id),
            "prepare",
            &format!("Starting job for {}", job.ipa_path),
        );

        match execute_single_job(&job, &storage, &app).await {
            Ok(out_path) => {
                emit_progress(
                    &app,
                    &job_id,
                    "success",
                    "done",
                    100,
                    "Completed successfully",
                    Some(out_path.clone()),
                );
                emit_log(
                    &app,
                    "success",
                    Some(&job_id),
                    "done",
                    &format!("Job completed -> {}", out_path),
                );
                outputs.push(out_path);
            }
            Err(e) => {
                let err_msg = e.to_string();
                emit_progress(&app, &job_id, "error", "failed", 100, &err_msg, None);
                emit_log(&app, "error", Some(&job_id), "failed", &err_msg);
            }
        }
    }

    Ok(outputs)
}

async fn execute_single_job(
    job: &BatchJobRequest,
    storage: &Storage,
    app: &AppHandle,
) -> anyhow::Result<String> {
    let ipa_path = PathBuf::from(&job.ipa_path);
    if !ipa_path.exists() {
        return Err(anyhow::anyhow!("IPA file not found: {}", job.ipa_path));
    }

    let jid = job.job_id.clone();
    let app_for_log = app.clone();
    let log_cb = move |stage: &str, msg: &str| {
        emit_log(&app_for_log, "info", Some(&jid), stage, msg);
    };

    // Fast path for Normal Install (already signed IPA, no modifications)
    if job.options.signing_mode == SigningMode::NormalInstall {
        emit_progress(
            app,
            &job.job_id,
            "running",
            "install",
            30,
            "Installing pre-signed IPA...",
            None,
        );
        if job.device_udids.is_empty() {
            return Err(anyhow::anyhow!(
                "Select at least one target device for Normal Install mode."
            ));
        }
        let inspected_bid = ipa::inspect_ipa(&ipa_path)
            .ok()
            .map(|i| i.bundle_id);
        let total = job.device_udids.len();
        let mut failures: Vec<String> = Vec::new();
        for (idx, udid) in job.device_udids.iter().enumerate() {
            let pct = 30 + (((idx + 1) * 65) / total) as u8;
            emit_progress(
                app,
                &job.job_id,
                "running",
                "install",
                pct,
                &format!("Installing on device {}/{} ({})", idx + 1, total, udid),
                None,
            );
            let cb = |m: &str| log_cb("install", m);
            if let Err(e) = devices::install_to_device(
                udid,
                &ipa_path,
                None,
                job.options.upload_chunk_mb,
                inspected_bid.as_deref(),
                job.options.auto_replace_mismatched,
                &cb,
            )
            .await
            {
                let msg = format!("{}: {}", udid, e);
                emit_log(app, "error", Some(&job.job_id), "install", &msg);
                failures.push(msg);
            }
        }
        if !failures.is_empty() {
            return Err(anyhow::anyhow!(
                "Installed {}/{} devices. Failures: {}",
                total - failures.len(),
                total,
                failures.join(" | ")
            ));
        }
        return Ok(job.ipa_path.clone());
    }

    // Resolve certificate & profile
    let profile = job
        .options
        .profile_id
        .as_deref()
        .and_then(|id| storage.get_profile(id));

    let cert = if let Some(cid) = job.options.cert_id.as_deref() {
        storage.get_certificate(cid).or_else(|| {
            signer::list_macos_keychain_identities()
                .into_iter()
                .find(|c| c.id == cid || c.sha1 == cid)
        })
    } else {
        None
    };

    // Pre-check UDID inclusion if installing with an Ad Hoc / Development profile
    if let Some(ref prof) = profile {
        if !prof.provisioned_devices.is_empty() && job.options.signing_mode != SigningMode::ExportIpa {
            for udid in &job.device_udids {
                if !prof.provisioned_devices.iter().any(|d| d.eq_ignore_ascii_case(udid)) {
                    emit_log(
                        app,
                        "warn",
                        Some(&job.job_id),
                        "preflight",
                        &format!(
                            "Warning: Device UDID {} is not listed in profile '{}' — iOS may reject installation unless added.",
                            udid, prof.name
                        ),
                    );
                }
            }
        }
    }

    // Run blocking unpack / patch / inject / sign / package work on Tokio blocking thread pool
    let work_dir = tempfile::tempdir()?;
    let work_path = work_dir.path().to_path_buf();
    let options = job.options.clone();
    let ipa_clone = ipa_path.clone();
    let cert_clone = cert.clone();
    let profile_clone = profile.clone();
    let fw_dir = storage.frameworks_dir();
    let builds_dir = storage.builds_dir();
    let app_clone = app.clone();
    let jid_clone = job.job_id.clone();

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
            injector::inject_tweaks(
                &app_dir,
                &options.tweaks,
                &options.hook_framework,
                options.sideload_spoofer,
                &fw_dir,
                options.keep_all_plugins,
                &inj_log,
            )?;
        }

        emit_progress(&app_clone, &jid_clone, "running", "sign", 60, "Signing binaries & extensions...", None);
        let sign_log = |m: &str| emit_log(&app_clone, "info", Some(&jid_clone), "sign", m);
        signer::sign_app_bundle(
            &app_dir,
            &options,
            cert_clone.as_ref(),
            profile_clone.as_ref(),
            &pre_read_keychain,
            &sign_log,
        )?;

        emit_progress(&app_clone, &jid_clone, "running", "package", 78, "Packaging signed IPA...", None);
        let out_dir = options
            .output_dir
            .as_ref()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or(builds_dir);
        fs::create_dir_all(&out_dir)?;

        let raw_stem = ipa_clone
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "SignedApp".into());
        let stem = raw_stem
            .strip_suffix("_Signed")
            .or_else(|| raw_stem.strip_suffix("_AdHoc"))
            .unwrap_or(&raw_stem);
        let suffix = match options.signing_mode {
            SigningMode::AdHocSign => "AdHoc",
            _ => "Signed",
        };
        let mut out_ipa = out_dir.join(format!("{}_{}.ipa", stem, suffix));
        if out_ipa == ipa_clone {
            out_ipa = out_dir.join(format!("{}_{}_{}.ipa", stem, suffix, Utc::now().format("%H%M%S")));
        }
        ipa::package_ipa(&work_path, &out_ipa)?;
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

    // Install sequentially across all selected target devices (unless ExportIpa mode)
    let mut install_error: Option<anyhow::Error> = None;
    if job.options.signing_mode != SigningMode::ExportIpa && !job.device_udids.is_empty() {
        let total = job.device_udids.len();
        let mut failures: Vec<String> = Vec::new();
        for (idx, udid) in job.device_udids.iter().enumerate() {
            let pct = 80 + (((idx + 1) * 18) / total) as u8;
            emit_progress(
                app,
                &job.job_id,
                "running",
                "install",
                pct,
                &format!("Installing to device {}/{} ({})...", idx + 1, total, udid),
                Some(signed_ipa_path.to_string_lossy().to_string()),
            );
            let cb = |m: &str| log_cb("install", m);
            if let Err(e) = devices::install_to_device(
                udid,
                &signed_ipa_path,
                Some(&unpacked_app_path),
                job.options.upload_chunk_mb,
                Some(&final_bundle_id),
                job.options.auto_replace_mismatched,
                &cb,
            )
            .await
            {
                let msg = format!("{}: {}", udid, e);
                emit_log(app, "error", Some(&job.job_id), "install", &msg);
                failures.push(msg);
            }
        }
        if !failures.is_empty() {
            install_error = Some(anyhow::anyhow!(
                "Installed {}/{} devices. Failures: {}",
                total - failures.len(),
                total,
                failures.join(" | ")
            ));
        }
    }

    // Auto-cleanup temporary signed IPA after install when enabled (never deletes ExportIpa or custom outputDir files)
    let has_custom_out_dir = job
        .options
        .output_dir
        .as_ref()
        .is_some_and(|s| !s.trim().is_empty());
    let should_auto_clean = storage.auto_cleanup_after_install()
        && job.options.signing_mode != SigningMode::ExportIpa
        && !job.device_udids.is_empty()
        && !has_custom_out_dir;

    if should_auto_clean && signed_ipa_path.exists() {
        if fs::remove_file(&signed_ipa_path).is_ok() {
            emit_log(
                app,
                "info",
                Some(&job.job_id),
                "cleanup",
                "Cleaned up temporary signed IPA from builds cache.",
            );
        }
    }

    if let Some(err) = install_error {
        return Err(err);
    }

    Ok(signed_ipa_path.to_string_lossy().to_string())
}

// === App Store Connect API (.p8) Commands ===

#[tauri::command]
fn save_asc_config(
    issuer_id: String,
    key_id: String,
    private_key_path: String,
    team_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<AscConfig, String> {
    let src = Path::new(&private_key_path);
    if !src.exists() {
        return Err(format!(".p8 key file not found: {}", private_key_path));
    }
    let dst = state.storage.keys_dir().join(format!("AuthKey_{}.p8", key_id.trim()));
    if src != dst {
        fs::copy(src, &dst).map_err(|e| e.to_string())?;
    }
    let cfg = AscConfig {
        issuer_id: issuer_id.trim().to_string(),
        key_id: key_id.trim().to_string(),
        private_key_path: dst.to_string_lossy().to_string(),
        team_id: team_id.filter(|s| !s.trim().is_empty()),
    };
    state
        .storage
        .set_asc_config(Some(cfg.clone()))
        .map_err(|e| e.to_string())?;
    Ok(cfg)
}

#[tauri::command]
async fn asc_list_devices(state: State<'_, AppState>) -> Result<Vec<AscDevice>, String> {
    let cfg = state
        .storage
        .get_asc_config()
        .ok_or_else(|| "App Store Connect API key not configured".to_string())?;
    apple_api::list_asc_devices(&cfg)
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
    apple_api::register_asc_device(&cfg, &name, &udid)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn asc_list_certificates(state: State<'_, AppState>) -> Result<Vec<AscCertificate>, String> {
    let cfg = state
        .storage
        .get_asc_config()
        .ok_or_else(|| "App Store Connect API key not configured".to_string())?;
    apple_api::list_asc_certificates(&cfg)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn asc_create_push_profile(
    request: CreatePushProfileRequest,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<VaultProfile, String> {
    let cfg = state
        .storage
        .get_asc_config()
        .ok_or_else(|| "App Store Connect API key not configured".to_string())?;
    let log_cb = |m: &str| emit_log(&app, "info", None, "apple-api", m);
    let profile = apple_api::create_push_adhoc_profile(
        &cfg,
        &request,
        &state.storage.profiles_dir(),
        &log_cb,
    )
    .await
    .map_err(|e| e.to_string())?;
    state
        .storage
        .add_profile(profile)
        .map_err(|e| e.to_string())
}

// === GitHub IPA Builder & AltStore Sources ===

#[tauri::command]
fn save_github_token(token: Option<String>, state: State<'_, AppState>) -> Result<(), String> {
    state
        .storage
        .set_github_token(token.filter(|s| !s.trim().is_empty()))
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn set_auto_cleanup(enabled: bool, state: State<'_, AppState>) -> Result<(), String> {
    state
        .storage
        .set_auto_cleanup(enabled)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn clear_cache_dirs(state: State<'_, AppState>) -> Result<u64, String> {
    let dirs = [state.storage.builds_dir(), state.storage.downloads_dir()];
    let mut freed = 0u64;
    for dir in dirs {
        freed += dir_size_bytes(&dir);
        if let Ok(entries) = fs::read_dir(&dir) {
            for e in entries.flatten() {
                let p = e.path();
                if p.is_dir() {
                    let _ = fs::remove_dir_all(&p);
                } else {
                    let _ = fs::remove_file(&p);
                }
            }
        }
    }
    Ok(freed)
}

#[tauri::command]
async fn github_fetch_release(
    repo_or_url: String,
    state: State<'_, AppState>,
) -> Result<GithubReleaseInfo, String> {
    let token = state.storage.snapshot().github_token;
    github_builder::fetch_github_release(&repo_or_url, token.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn github_build_ipa_local(
    request: GithubLocalBuildRequest,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let token = state.storage.snapshot().github_token;
    let log_cb = |m: &str| emit_log(&app, "info", None, "github-build", m);
    let out = github_builder::build_ipa_locally_from_github(
        &request,
        &state.storage.builds_dir(),
        &state.storage.frameworks_dir(),
        token.as_deref(),
        &log_cb,
    )
    .await
    .map_err(|e| {
        emit_log(&app, "error", None, "github-build", &e.to_string());
        e.to_string()
    })?;
    Ok(out.to_string_lossy().to_string())
}

#[tauri::command]
async fn github_trigger_workflow(request: GithubWorkflowTriggerRequest) -> Result<(), String> {
    github_builder::trigger_github_workflow(&request)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn github_list_workflow_runs(
    repo_or_url: String,
    github_token: String,
) -> Result<Vec<GithubWorkflowRunInfo>, String> {
    github_builder::list_github_workflow_runs(&repo_or_url, &github_token)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn github_download_workflow_ipa(
    repo_or_url: String,
    run_id: u64,
    github_token: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let log_cb = |m: &str| emit_log(&app, "info", None, "github-actions", m);
    let out = github_builder::download_workflow_ipa_artifact(
        &repo_or_url,
        run_id,
        &github_token,
        &state.storage.builds_dir(),
        &log_cb,
    )
    .await
    .map_err(|e| e.to_string())?;
    Ok(out.to_string_lossy().to_string())
}

#[tauri::command]
async fn add_altstore_source(
    url: String,
    state: State<'_, AppState>,
) -> Result<(AltStoreSource, Vec<AltStoreApp>), String> {
    let (source, apps) = github_builder::fetch_altstore_source(&url)
        .await
        .map_err(|e| e.to_string())?;
    let saved = state
        .storage
        .add_altstore_source(source)
        .map_err(|e| e.to_string())?;
    Ok((saved, apps))
}

#[tauri::command]
async fn fetch_altstore_apps(url: String) -> Result<Vec<AltStoreApp>, String> {
    let (_, apps) = github_builder::fetch_altstore_source(&url)
        .await
        .map_err(|e| e.to_string())?;
    Ok(apps)
}

#[tauri::command]
fn remove_altstore_source(id: String, state: State<'_, AppState>) -> Result<(), String> {
    state
        .storage
        .remove_altstore_source(&id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn download_remote_ipa(
    url: String,
    file_name: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let log_cb = |m: &str| emit_log(&app, "info", None, "download", m);
    let out = github_builder::download_file(
        &url,
        &state.storage.downloads_dir(),
        file_name.as_deref(),
        None,
        &log_cb,
    )
    .await
    .map_err(|e| e.to_string())?;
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
        .manage(AppState { storage })
        .invoke_handler(tauri::generate_handler![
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
            list_connected_devices,
            list_device_apps,
            uninstall_device_app,
            read_device_syslog,
            run_batch_jobs,
            save_asc_config,
            asc_list_devices,
            asc_register_device,
            asc_list_certificates,
            asc_create_push_profile,
            save_github_token,
            set_auto_cleanup,
            clear_cache_dirs,
            github_fetch_release,
            github_build_ipa_local,
            github_trigger_workflow,
            github_list_workflow_runs,
            github_download_workflow_ipa,
            add_altstore_source,
            fetch_altstore_apps,
            remove_altstore_source,
            download_remote_ipa,
        ])
        .run(tauri::generate_context!())
        .expect("Error while running SignStudio");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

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
        let valid_cert = VaultCertificate {
            id: "c1".into(),
            name: "Dist".into(),
            common_name: "Apple Distribution: Test (TEAM123456)".into(),
            team_id: "TEAM123456".into(),
            cert_type: "Distribution".into(),
            expires_at: "2030-01-01T00:00:00Z".into(),
            days_left: 300,
            p12_path: String::new(),
            password: String::new(),
            sha1: "ABC".into(),
            source: "p12".into(),
        };
        let valid_prof = VaultProfile {
            id: "p1".into(),
            name: "AdHoc".into(),
            uuid: "u1".into(),
            file_path: String::new(),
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
            expires_at: "2030-01-01T00:00:00Z".into(),
            days_left: 300,
        };

        assert!(signer::validate_signing_pair(Some(&valid_cert), &valid_prof).is_ok());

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

        let tweak_item = TweakItem {
            path: deb_path.to_string_lossy().to_string(),
            name: "SampleTweak.deb".into(),
            kind: "deb".into(),
        };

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

                let opts = SigningOptions {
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
