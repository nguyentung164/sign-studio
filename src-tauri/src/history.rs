//! Durable install receipts. A failed update must not erase the last successful receipt.
use crate::{models::*, storage::Storage};
use anyhow::{ensure, Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs, io, path::{Path, PathBuf}};

pub fn hash_file(path: &Path) -> Result<String> {
    let mut hash = Sha256::new();
    io::copy(&mut fs::File::open(path).with_context(|| format!("Cannot read {}", path.display()))?, &mut hash)?;
    Ok(hex::encode(hash.finalize()))
}

pub fn fingerprint(path: &Path, options: &SigningOptions) -> Result<String> {
    fingerprint_with_source(path,options,&hash_file(path)?)
}

pub fn fingerprint_with_source(path: &Path, options: &SigningOptions, source_hash: &str) -> Result<String> {
    let mut hash = Sha256::new();
    hash.update(path.to_string_lossy().as_bytes());
    hash.update(source_hash.as_bytes());
    let files = options.tweaks.iter().map(|t| Path::new(&t.path))
        .chain(options.custom_icon_path.as_deref().filter(|s| !s.trim().is_empty()).map(Path::new));
    for source in files {
        for entry in walkdir::WalkDir::new(source).sort_by_file_name() {
            let entry = entry?;
            ensure!(!entry.file_type().is_symlink(), "Select the original file instead of a symbolic link.");
            if entry.file_type().is_dir() { continue; }
            ensure!(entry.file_type().is_file(), "Expected a regular file");
            let name = entry.path().to_string_lossy();
            hash.update((name.len() as u64).to_le_bytes());
            hash.update(name.as_bytes());
            hash.update(hash_file(entry.path())?);
        }
    }
    Ok(hex::encode(hash.finalize()))
}

pub fn account(storage: &Storage) -> String {
    let identity = if let Some(a) = storage.get_apple_id() {
        format!("apple:{}:{}", a.email.to_lowercase(), a.team_id)
    } else if let Some(a) = storage.get_asc_config() {
        format!("asc:{}:{}:{:?}", a.issuer_id, a.key_id, a.team_id)
    } else { "local".into() };
    hex::encode(Sha256::digest(identity))
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all="camelCase")]
pub struct Receipt {
    pub id: String,
    pub udid: String,
    pub name: String,
    pub source_bundle_id: String,
    pub bundle_id: String,
    pub version: String,
    pub build_number: String,
    pub team_id: String,
    pub expires_at: Option<DateTime<Utc>>,
    pub status: String,
    pub updated_at: DateTime<Utc>,
    pub source: String,
    pub automatic: bool,
    pub renewable: bool,
    pub account: String,
    pub job: BatchJobRequest,
    pub signed_hash: String,
    /// Version on the device just before this attempt: `None` when unreadable, empty when not installed.
    #[serde(default)]
    pub before: Option<String>,
    pub certificate_hash: Option<String>,
    pub profile_uuid: Option<String>,
}

impl Receipt {
    pub fn new(storage: &Storage, job: &BatchJobRequest, ipa: &IpaInfo, cert: Option<&VaultCertificate>, profile: Option<&VaultProfile>) -> Self {
        let signed = job.options.signing_mode == SigningMode::CertificateSign;
        let profile = profile.filter(|_| signed);
        let cert = cert.filter(|_| signed);
        let team_id = profile.map(|p| p.team_id.clone()).unwrap_or_default();
        let active = storage.get_apple_id();
        let renewable = active.as_ref().is_some_and(|a| a.team_id == team_id)
            && cert.is_some_and(|c| c.source == "apple_api" && c.cert_type == "Development") && profile.is_some_and(|p| p.profile_type == "Development");
        let expires_at = profile.map(|p| &p.expires_at).into_iter().chain(cert.map(|c| &c.expires_at))
            .chain(ipa.embedded_profile.as_ref().filter(|_| !signed).map(|p| &p.expires_at))
            .filter_map(|s| s.parse::<DateTime<Utc>>().ok()).min();
        Self {
            id: String::new(), udid: String::new(), name: ipa.display_name.clone(), source_bundle_id: ipa.bundle_id.clone(),
            bundle_id: ipa.bundle_id.clone(), version: ipa.version.clone(), build_number: ipa.build_number.clone(),
            team_id, expires_at, status: "pending".into(), updated_at: Utc::now(),
            source: if renewable { "Apple ID".into() } else { cert.map(|c| c.source.clone()).unwrap_or_else(|| if signed {"manual"} else {"direct"}.into()) },
            automatic: false, renewable, account: account(storage), job: job.clone(), signed_hash: String::new(), before: None,
            certificate_hash: cert.map(|c| c.fingerprint_sha256.clone()), profile_uuid: profile.map(|p| p.uuid.clone()),
        }
    }

    pub fn check_retry(&self, storage: &Storage, path: &Path) -> Result<()> {
        ensure!(self.account == account(storage), "Signing account changed. Run Sign & Install again.");
        ensure!(self.expires_at.is_none_or(|date| date > Utc::now()), "The signed app has expired.");
        if self.profile_uuid.is_some() {
            let (cert, profile) = crate::signing_inputs(storage, &self.job.options);
            ensure!(profile.as_ref().is_some_and(|p| Some(&p.uuid) == self.profile_uuid.as_ref() && p.team_id == self.team_id)
                && cert.as_ref().is_some_and(|c| Some(&c.fingerprint_sha256) == self.certificate_hash.as_ref()),
                "Signing identity changed. Run Sign & Install again.");
        }
        ensure!(self.job.input_fingerprint == fingerprint(Path::new(&self.job.ipa_path), &self.job.options)?, "Source files changed. Scan the IPA again.");
        ensure!(self.signed_hash == hash_file(path)?, "Signed file changed. Run Sign & Install again.");
        Ok(())
    }

    pub fn matches(&self, app: &InstalledAppInfo) -> bool {
        self.bundle_id == app.bundle_id && !self.build_number.is_empty() && self.build_number == app.build_number
            && self.version == app.version && app.team_id.as_ref().is_none_or(|t| t == &self.team_id)
    }
}

/// Identifies the installed build. Empty when the app is absent.
pub fn build_of(apps: &[InstalledAppInfo], bundle_id: &str) -> String {
    apps.iter().find(|app| app.bundle_id == bundle_id)
        .map(|app| format!("{} ({}) {}", app.version, app.build_number, app.team_id.as_deref().unwrap_or_default()))
        .unwrap_or_default()
}

/// iOS may still finish an installation shortly after the connection dropped.
const SETTLE_MINUTES: i64 = 10;

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all="camelCase")]
pub struct Presence { pub id: String, pub state: &'static str }

/// Compares receipts with the apps on the device. An interrupted installation is settled only on
/// evidence: the build changed to the submitted one, or nothing changed well after the attempt.
pub fn reconcile(storage: &Storage, udid: &str, apps: &[InstalledAppInfo], now: DateTime<Utc>) -> Result<Vec<Presence>> {
    let mut presence = Vec::new();
    for row in list(storage)?.into_iter().filter(|row| row.udid == udid) {
        let app = apps.iter().find(|app| app.bundle_id == row.bundle_id);
        let submitted = app.is_some_and(|app| row.matches(app));
        if matches!(row.status.as_str(), "pending" | "uncertain") {
            let settled = now - row.updated_at > chrono::TimeDelta::minutes(SETTLE_MINUTES);
            let changed = row.before.as_ref().is_some_and(|before| *before != build_of(apps, &row.bundle_id));
            if submitted && changed {
                record(storage, &row, udid, "installed")?;
            } else if !submitted && settled {
                record(storage, &row, udid, "failed")?;
            }
            continue;
        }
        if row.status == "installed" {
            presence.push(Presence { id: row.id, state: if submitted { "present" } else if app.is_some() { "changed" } else { "missing" } });
        }
    }
    Ok(presence)
}

fn folder(storage: &Storage) -> PathBuf { storage.base_dir().join("install-history") }
fn key(udid: &str, bundle: &str, success: bool) -> String {
    hex::encode(Sha256::digest(format!("{udid}\0{bundle}\0{success}")))
}

pub fn load(storage: &Storage, id: &str) -> Result<Receipt> {
    ensure!(id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()), "Invalid receipt ID");
    let row: Receipt = serde_json::from_slice(&fs::read(folder(storage).join(format!("{id}.json")))?)?;
    ensure!(row.id == id && row.id == key(&row.udid, &row.bundle_id, row.status == "installed"), "Invalid installation receipt");
    Ok(row)
}

pub fn list(storage: &Storage) -> Result<Vec<Receipt>> {
    let dir = folder(storage);
    if !dir.exists() { return Ok(Vec::new()); }
    let mut rows = vec![];
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        if path.extension().is_some_and(|ext| ext == "json") {
            if let Ok(row) = load(storage, &path.file_stem().unwrap_or_default().to_string_lossy()) { rows.push(row); }
        }
    }
    rows.sort_by_key(|r| std::cmp::Reverse(r.updated_at));
    Ok(rows)
}

/// IPA, tweak and icon files of installed apps that can be renewed.
pub fn renewal_sources(storage: &Storage) -> Result<std::collections::HashSet<PathBuf>> {
    let mut files = std::collections::HashSet::new();
    for row in list(storage)?.into_iter().filter(|row| row.renewable && row.status == "installed") {
        let sources = [row.job.ipa_path].into_iter().chain(row.job.options.tweaks.into_iter().map(|tweak| tweak.path))
            .chain(row.job.options.custom_icon_path);
        for source in sources {
            files.extend(walkdir::WalkDir::new(source).into_iter().flatten()
                .filter(|entry| entry.file_type().is_file()).filter_map(|entry| entry.path().canonicalize().ok()));
        }
    }
    Ok(files)
}

pub fn save(storage: &Storage, row: &Receipt) -> Result<()> {
    let dir = folder(storage);
    fs::create_dir_all(&dir)?;
    let mut file = tempfile::NamedTempFile::new_in(&dir)?;
    serde_json::to_writer(&mut file, row)?;
    file.as_file().sync_all()?;
    file.persist(dir.join(format!("{}.json",row.id)))?;
    Ok(())
}

pub fn forget(storage: &Storage, id: &str) -> Result<()> {
    let row = load(storage,id)?;
    fs::remove_file(folder(storage).join(format!("{}.json",row.id)))?;
    Ok(())
}

pub fn record(storage: &Storage, template: &Receipt, udid: &str, status: &str) -> Result<()> {
    let mut row = template.clone();
    row.udid = udid.to_owned();
    row.job.device_udids = vec![udid.to_owned()];
    row.job.replace_udids.clear();
    row.updated_at = Utc::now();
    row.status = status.to_owned();
    let success = status == "installed";
    row.id = key(udid, &row.bundle_id, success);
    if success {
        row.automatic = row.renewable && load(storage,&row.id).is_ok_and(|last| last.automatic && last.account == row.account
            && last.team_id == row.team_id && last.source_bundle_id == row.source_bundle_id);
    }
    save(storage,&row)?;
    if success {
        let pending = key(udid, &row.bundle_id, false);
        let _ = forget(storage,&pending);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retry_detects_equal_length_file_change() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("app.ipa");
        fs::write(&file,b"before").unwrap();
        let before = hash_file(&file).unwrap();
        fs::write(&file,b"after!").unwrap();
        assert_ne!(hash_file(&file).unwrap(),before);
    }
    fn sample(storage: &Storage, path: &Path) -> Result<Receipt> {
        Ok(serde_json::from_value(serde_json::json!({
            "id":"","udid":"","name":"Test","sourceBundleId":"com.test","bundleId":"com.test.team",
            "version":"1","buildNumber":"23","teamId":"TEAM","expiresAt":null,"status":"pending","updatedAt":Utc::now(),
            "source":"Apple ID","automatic":false,"renewable":true,"account":account(storage),
            "signedHash":hash_file(path)?, "job":{"inputFingerprint":"","jobId":"job","ipaPath":path,"deviceUdids":["a","b"],
            "options":{"signingMode":"certificate_sign","bundleIdMode":"custom","customBundleId":"com.test.team",
            "enableFileSharing":false,"removeSupportedDevices":false,"removeWatchApp":false,"keepPlugins":[],"keepAllPlugins":false,
            "fixKeychainGroups":false,"ignorePreflightErrors":false,"tweaks":[],"hookFramework":"none","sideloadSpoofer":false,"uploadChunkMb":4}}
        }))?)
    }
    #[test]
    fn interrupted_installs_are_settled_only_by_evidence_from_the_device() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let storage = Storage::for_test(dir.path().to_owned());
        let path = dir.path().join("test.ipa");
        fs::write(&path, b"test")?;
        let app = |build: &str| InstalledAppInfo {
            build_number: build.into(), team_id: Some("TEAM".into()), application_identifier: None, developer_signed: Some(true),
            bundle_id: "com.test.team".into(), name: "Test".into(), version: "1".into(), app_type: "User".into(),
        };
        let status = |storage: &Storage| list(storage).map(|rows| rows.into_iter().map(|row| row.status).collect::<Vec<_>>());
        let soon = Utc::now();
        let later = soon + chrono::TimeDelta::minutes(SETTLE_MINUTES + 1);
        let mut row = sample(&storage, &path)?;

        // The old build is still there. iOS may not have finished yet, so wait before calling it a failure.
        row.before = Some(build_of(&[app("22")], "com.test.team"));
        record(&storage, &row, "a", "uncertain")?;
        reconcile(&storage, "a", &[app("22")], soon)?;
        assert_eq!(status(&storage)?, ["uncertain"]);
        reconcile(&storage, "b", &[], later)?;
        assert_eq!(status(&storage)?, ["uncertain"], "another device proves nothing");
        reconcile(&storage, "a", &[app("23")], soon)?;
        assert_eq!(status(&storage)?, ["installed"]);

        // A reinstall of the same build, or an unreadable earlier state, cannot be told apart.
        for before in [Some(build_of(&[app("23")], "com.test.team")), None] {
            row.before = before;
            record(&storage, &row, "a", "pending")?;
            reconcile(&storage, "a", &[app("23")], later)?;
            assert!(status(&storage)?.contains(&"pending".to_owned()));
        }
        reconcile(&storage, "a", &[], later)?;
        assert!(status(&storage)?.contains(&"failed".to_owned()));

        let state = |apps: &[InstalledAppInfo]| reconcile(&storage, "a", apps, later).map(|rows| rows[0].state);
        assert_eq!(state(&[app("23")])?, "present");
        assert_eq!(state(&[app("99")])?, "changed");
        assert_eq!(state(&[])?, "missing");
        Ok(())
    }
    #[test]
    fn durable_receipts_recover_interrupted_install_and_preserve_success() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let storage = Storage::for_test(dir.path().to_owned());
        let path = dir.path().join("test.ipa");
        fs::write(&path, b"test")?;
        let mut row = sample(&storage, &path)?;
        row.job.input_fingerprint = fingerprint(&path, &row.job.options)?;
        row.check_retry(&storage,&path)?;
        record(&storage,&row,"a","installed")?;
        let mut success = load(&storage,&key("a",&row.bundle_id,true))?;
        assert_eq!(success.job.device_udids, ["a"]);
        success.automatic = true;
        save(&storage,&success)?;
        row.build_number = "24".into();
        record(&storage,&row,"a","pending")?;
        record(&storage,&row,"b","failed")?;
        let reopened = Storage::for_test(dir.path().to_owned());
        assert_eq!(list(&reopened)?.len(),3);
        assert_eq!(load(&reopened,&success.id)?.build_number,"23");
        record(&reopened,&row,"a","installed")?;
        assert_eq!(list(&reopened)?.len(),2);
        assert!(load(&reopened,&success.id)?.automatic);
        fs::write(&path,b"EDIT")?;
        assert!(row.check_retry(&reopened,&path).is_err());
        assert!(load(&reopened,"../bad").is_err());
        Ok(())
    }
    #[test]
    fn updates_and_failures_preserve_other_devices_and_last_success() {
        assert_ne!(key("a","id",true),key("a","id",false));
        assert_ne!(key("a","id",true),key("b","id",true));
        assert_ne!(key("a","id",true),key("a","clone",true));
    }
}
