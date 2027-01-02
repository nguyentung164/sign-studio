use crate::{apple_id, devices, history::{self, Receipt}, ipa, models::*, preflight, AppState};
use anyhow::{ensure, Context, Result};
use serde::Serialize;
use chrono::{DateTime, Utc};
use std::{path::Path, time::Duration};
use tauri::{AppHandle, State};

#[tauri::command]
pub fn list_history(state: State<'_, AppState>) -> Result<Vec<Receipt>, String> {
    history::list(&state.storage).map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceSync {
    presence: Vec<history::Presence>,
    /// Development-signed apps of the connected team. Other free teams share the same limit but cannot be recognized.
    team_apps: usize,
}

/// Matches receipts with a connected device and settles installations whose result was unknown.
#[tauri::command]
pub async fn sync_history(udid: String, state: State<'_, AppState>) -> Result<DeviceSync, String> {
    let apps = tokio::time::timeout(Duration::from_secs(15), devices::list_installed_apps(&udid)).await
        .map_err(|_| "Device did not return the installed apps.")?.map_err(|e| e.to_string())?;
    // Receipts of a running installation are still in use.
    let _lock = state.install_operation.try_lock().map_err(|_| "Installation in progress.")?;
    let team = state.storage.get_apple_id().map(|config| config.team_id);
    Ok(DeviceSync {
        presence: history::reconcile(&state.storage, &udid, &apps, Utc::now()).map_err(|e| e.to_string())?,
        team_apps: apps.iter().filter(|app| app.developer_signed == Some(true) && team.is_some() && app.team_id == team).count(),
    })
}

#[tauri::command]
pub async fn restore_install(id: String, state: State<'_, AppState>) -> Result<BatchJobRequest, String> {
    let storage = state.storage.clone();
    tokio::task::spawn_blocking(move || -> Result<_> {
        let row = history::load(&storage, &id)?;
        ensure!(row.account == history::account(&storage), "Select the original account and team first.");
        let mut job = row.job;
        ensure!(job.input_fingerprint == history::fingerprint(Path::new(&job.ipa_path), &job.options)?,
            "The source files changed. Select the IPA again.");
        ensure!(job.device_udids == [row.udid], "Invalid recovery target");
        job.job_id = uuid::Uuid::new_v4().to_string();
        job.options.auto_replace_mismatched = false;
        // Consent to remove an app is given for one installation only.
        job.replace_udids.clear();
        Ok(job)
    }).await.map_err(|e| e.to_string())?.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn set_renewal(id: String, enabled: bool, state: State<'_, AppState>) -> Result<(), String> {
    let _lock = state.install_operation.try_lock().map_err(|_| "Installation in progress.")?;
    let mut row = history::load(&state.storage, &id).map_err(|e| e.to_string())?;
    if enabled && (!row.renewable || row.status != "installed" || row.account != history::account(&state.storage)) {
        return Err("Sign in with the original Apple ID and team.".into());
    }
    row.automatic = enabled;
    history::save(&state.storage, &row).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn forget_install(id: String, state: State<'_, AppState>) -> Result<(), String> {
    let _lock = state.install_operation.try_lock().map_err(|_| "Installation in progress.")?;
    history::forget(&state.storage, &id).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn renew_install(id: String, automatic: bool, app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let _lock = state.install_operation.try_lock().map_err(|_| "Installation in progress.")?;
    let _setup = state.apple_setup.try_lock().map_err(|_| "Apple setup in progress.")?;
    renew(&id, automatic, &app, &state).await.map_err(|e| format!("{e:#}"))
}

/// Reinstalling an app without gaining time would only repeat on the next check.
fn extends(current: Option<DateTime<Utc>>, renewed: &str) -> bool {
    let Ok(renewed) = renewed.parse::<DateTime<Utc>>() else { return false };
    current.is_none_or(|current| renewed > current + chrono::TimeDelta::hours(1))
}

#[cfg(test)]
#[test]
fn renewal_requires_a_later_expiry() {
    let current = "2027-01-02T00:00:00Z".parse().ok();
    assert!(extends(current, "2027-01-09T00:00:00Z"));
    assert!(extends(None, "2027-01-09T00:00:00Z"));
    for renewed in ["2027-01-02T00:00:00Z", "2027-01-02T00:30:00Z", "2026-12-30T00:00:00Z", ""] {
        assert!(!extends(current, renewed), "{renewed}");
    }
}

async fn renew(id: &str, automatic: bool, app: &AppHandle, state: &AppState) -> Result<()> {
    let storage = &state.storage;
    let row = history::load(storage,id)?;
    ensure!(row.status == "installed" && row.renewable && (!automatic || row.automatic), "Renewal is disabled.");
    let config = storage.get_apple_id().context(apple_id::LOGIN_REQUIRED)?;
    ensure!(row.account == history::account(storage) && row.team_id == config.team_id, "Select the original Apple ID and team.");
    let apps = tokio::time::timeout(Duration::from_secs(15), devices::list_installed_apps(&row.udid)).await??;
    let installed = apps.iter().find(|a| a.bundle_id == row.bundle_id).context("The app is no longer on this device. Renewal paused.")?;
    ensure!(row.matches(installed), "The installed build or team changed. Check the app before updating.");
    ensure!(!automatic || installed.team_id.as_ref() == Some(&row.team_id), "Cannot verify the installed team. Renew manually.");
    ensure!(!history::list(storage)?.iter().any(|other| other.udid == row.udid && other.bundle_id == row.bundle_id
        && matches!(other.status.as_str(),"pending"|"uncertain")), "Check the previous installation on the device first.");
    let mut job = row.job;
    ensure!(job.device_udids == [row.udid] && job.options.signing_mode == SigningMode::CertificateSign, "Invalid renewal target");
    let input = job.clone();
    let db = storage.clone();
    let (ipa, capabilities) = tokio::task::spawn_blocking(move || -> Result<_> {
        let path = Path::new(&input.ipa_path);
        ensure!(history::fingerprint(path,&input.options)? == input.input_fingerprint, "Source changed. Select the IPA again.");
        let ipa = ipa::inspect_ipa(path)?;
        preflight::validate_inputs(&ipa,&input.options,&input.device_udids,&db)?;
        let capabilities = ipa::signing_capabilities(&ipa, &input.options)?;
        Ok((ipa, capabilities))
    }).await??;
    ensure!(ipa.bundle_id == row.source_bundle_id, "The original IPA changed.");
    let kept: Vec<_> = ipa.plugins.iter().filter(|p| job.options.keep_all_plugins || job.options.keep_plugins.contains(&p.name)).collect();
    let request = PrepareAppleSigningRequest {
        capabilities,
        keep_notifications: false, notification_app_id: None,
        app_name: row.name, bundle_id: row.bundle_id.clone(), device_udids: job.device_udids.clone(),
        preferred_cert_id: job.options.cert_id.clone(), allow_bundle_change: false,
        // Only an unattended renewal is limited to what already exists at Apple. The user can answer questions.
        rich_notifications: kept.iter().any(|p| p.is_notification), renewal: automatic,
        extension_suffixes: kept.iter().map(|p| p.bundle_id.strip_prefix(&ipa.bundle_id)
            .map(str::to_owned).context("Invalid extension ID")).collect::<Result<_>>()?,
    };
    let prepared = apple_id::prepare_signing(app,storage,&config,&request).await?;
    ensure!(prepared.profile.bundle_id_pattern == row.bundle_id && prepared.profile.team_id == row.team_id
        && (!automatic || Some(prepared.certificate.fingerprint_sha256) == row.certificate_hash), "Renewal identity changed.");
    ensure!(extends(row.expires_at, &prepared.profile.expires_at), "Apple did not extend the signing period yet. Renew again later.");
    job.options.profile_id = Some(prepared.profile.id);
    job.options.cert_id = Some(prepared.certificate.id);
    job.options.bundle_id_mode = BundleIdMode::Custom;
    job.options.custom_bundle_id = Some(row.bundle_id);
    job.options.auto_replace_mismatched = false;
    job.replace_udids.clear();
    job.job_id = uuid::Uuid::new_v4().to_string();
    let install = crate::execute_single_job(&job,storage,app).await?;
    let result = install.targets.first().context("No installation result")?;
    if let Some(error) = &result.error { anyhow::bail!("{error}") }
    Ok(())
}
