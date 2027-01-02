use crate::credentials;
use crate::models::{AppDatabase, AppPreset, AppleIdConfig, AscConfig, VaultCertificate, VaultProfile};
use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

fn compute_days_left(expires_at: &str, fallback: i64) -> i64 {
    if expires_at.trim().is_empty() {
        return fallback;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(expires_at) {
        return (dt.with_timezone(&Utc) - Utc::now()).num_days();
    }
    fallback
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::RefCell;

    #[test]
    fn credential_migration_preserves_legacy_data_until_secure_write_succeeds() {
        let work = tempfile::tempdir().unwrap();
        let keys = work.path().join("keys");
        fs::create_dir(&keys).unwrap();
        let original = work.path().join("OriginalKey.p8");
        fs::write(&original, b"fixture-apple-key").unwrap();
        let copy = keys.join("AuthKey_TEST123456.p8");
        fs::copy(&original, &copy).unwrap();
        let certificate = serde_json::from_value(json!({
            "id":"old-id", "name":"Fixture", "commonName":"Fixture", "teamId":"TEST000001",
            "certType":"Distribution", "expiresAt":"", "daysLeft":5, "p12Path":"missing.p12",
            "password":"fixture-password", "sha1":"ABC", "source":"p12"
        })).unwrap();
        let config = serde_json::from_value(json!({
            "issuerId":"fixture-issuer", "keyId":"TEST123456", "privateKeyPath":copy, "teamId":null
        })).unwrap();
        let db = AppDatabase { certificates: vec![certificate], asc_config: Some(config), ..Default::default() };
        let storage = Storage { base_dir: work.path().to_path_buf(), db: Mutex::new(db) };
        storage.save_locked(&storage.db.lock().unwrap()).unwrap();
        storage.migrate_credentials_using(|_, _| anyhow::bail!("Locked" )).unwrap();
        let path = work.path().join("database.json");
        assert!(fs::read_to_string(&path).unwrap().contains("fixture-password"));
        assert!(copy.is_file());
        let snapshot = storage.snapshot();
        assert!(snapshot.credential_migration_pending);
        assert!(!serde_json::to_string(&snapshot).unwrap().contains("fixture-password"));

        let secure_writes = RefCell::new(Vec::new());
        storage.migrate_credentials_using(|id, value| {
            secure_writes.borrow_mut().push((id.to_owned(), value.to_vec()));
            Ok(())
        }).unwrap();
        let stored = fs::read_to_string(&path).unwrap();
        assert!(!stored.contains("fixture-password"));
        assert!(!stored.contains("privateKeyPath\": \"/"));
        assert_eq!(secure_writes.borrow().len(), 2);
        assert!(!storage.snapshot().credential_migration_pending);
        assert!(!copy.exists());
        assert_eq!(fs::read(original).unwrap(), b"fixture-apple-key");
    }
}

fn refresh_dynamic_expiries(db: &mut AppDatabase) {
    for cert in &mut db.certificates {
        cert.days_left = compute_days_left(&cert.expires_at, cert.days_left);
    }
    for prof in &mut db.profiles {
        prof.days_left = compute_days_left(&prof.expires_at, prof.days_left);
    }
}

pub struct Storage {
    base_dir: PathBuf,
    db: Mutex<AppDatabase>,
}

impl Storage {
    #[cfg(test)]
    pub(crate) fn for_test(base_dir: PathBuf) -> Self {
        Self { base_dir, db: Mutex::new(AppDatabase::default()) }
    }

    pub fn init() -> Result<Self> {
        let base_dir = dirs::data_local_dir()
            .or_else(dirs::home_dir)
            .unwrap_or_else(|| PathBuf::from("."))
            .join("SignStudio");

        for sub in ["certs", "profiles", "keys", "frameworks", "builds", "downloads"] {
            fs::create_dir_all(base_dir.join(sub))?;
        }

        let db_path = base_dir.join("database.json");
        let db: AppDatabase = if db_path.exists() {
            let raw = fs::read_to_string(&db_path).unwrap_or_default();
            serde_json::from_str(&raw).unwrap_or_default()
        } else {
            AppDatabase::default()
        };

        Ok(Self {
            base_dir,
            db: Mutex::new(db),
        })
    }

    pub fn base_dir(&self) -> PathBuf {
        self.base_dir.clone()
    }

    pub fn certs_dir(&self) -> PathBuf {
        self.base_dir.join("certs")
    }

    pub fn profiles_dir(&self) -> PathBuf {
        self.base_dir.join("profiles")
    }

    pub fn keys_dir(&self) -> PathBuf {
        self.base_dir.join("keys")
    }

    pub fn frameworks_dir(&self) -> PathBuf {
        self.base_dir.join("frameworks")
    }

    pub fn builds_dir(&self) -> PathBuf {
        self.base_dir.join("builds")
    }

    pub fn downloads_dir(&self) -> PathBuf {
        self.base_dir.join("downloads")
    }

    fn save_locked(&self, db: &AppDatabase) -> Result<()> {
        let db_path = self.base_dir.join("database.json");
        let mut temp = tempfile::NamedTempFile::new_in(&self.base_dir)?;
        serde_json::to_writer_pretty(&mut temp, db)?;
        temp.flush()?;
        temp.as_file().sync_all()?;
        temp.persist(&db_path)
            .map_err(|e| e.error)
            .with_context(|| format!("Failed writing {:?}", db_path))?;
        Ok(())
    }

    pub fn migrate_credentials(&self) -> Result<()> {
        self.migrate_credentials_using(credentials::write)
    }

    fn migrate_credentials_using(&self, store: impl Fn(&str, &[u8]) -> Result<()>) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        let mut next = db.clone();
        let mut changed = false;
        let mut old_p12_files = Vec::new();
        for cert in &mut next.certificates {
            if let Some(password) = cert.legacy_password.as_deref() {
                if password.is_empty() && cert.source == "p12" {
                    let id = format!("imported-signing:{}", cert.id);
                    let dest = self.certs_dir().join(format!("{}.cer", uuid::Uuid::new_v4()));
                    if let Ok((certificate, key)) = crate::signer::read_unprotected_identity(Path::new(&cert.p12_path)) {
                        if store(&id, &key).is_ok() && fs::write(&dest, certificate.constructed_data()).is_ok() {
                            old_p12_files.push(std::mem::replace(&mut cert.p12_path, dest.to_string_lossy().into_owned()));
                            cert.fingerprint_sha256 = crate::signer::certificate_fingerprint(&certificate);
                            cert.key_credential = Some(id);
                            cert.source = "imported_key".into();
                            cert.legacy_password = None;
                            changed = true;
                        }
                    }
                    continue;
                }
                let id = credentials::p12_id(&cert.id);
                if password.is_empty() || store(&id, password.as_bytes()).is_ok() {
                    cert.fingerprint_sha256 = crate::signer::p12_fingerprint(Path::new(&cert.p12_path), password)
                        .unwrap_or_default();
                    cert.key_credential = (!password.is_empty()).then_some(id);
                    cert.legacy_password = None;
                    changed = true;
                }
            }
        }
        let mut old_key = None;
        if let Some(config) = next.asc_config.as_mut().filter(|config| !config.private_key_path.is_empty()) {
            let id = format!("asc-legacy:{}:{}", config.issuer_id, config.key_id);
            if let Ok(bytes) = crate::apple_api::read_key_file(Path::new(&config.private_key_path)) {
                if store(&id, &bytes).is_ok() {
                    old_key = Some(std::mem::take(&mut config.private_key_path));
                    config.key_credential = Some(id);
                    changed = true;
                }
            }
        }
        if changed {
            self.save_locked(&next)?;
            *db = next;
            for path in old_p12_files {
                self.remove_managed_file(Path::new(&path), &self.certs_dir());
            }
            if let Some(path) = old_key {
                self.remove_managed_file(Path::new(&path), &self.keys_dir());
            }
        }
        Ok(())
    }

    pub fn remove_managed_file(&self, file: &Path, directory: &Path) {
        // Only remove an ordinary file directly inside a directory managed by SignStudio.
        if file.parent() == Some(directory)
            && fs::symlink_metadata(file).is_ok_and(|m| m.file_type().is_file())
        {
            let _ = fs::remove_file(file);
        }
    }

    pub fn snapshot(&self) -> AppDatabase {
        let mut db = self.db.lock().unwrap().clone();
        refresh_dynamic_expiries(&mut db);
        db.credential_migration_pending = db.certificates.iter().any(|c| c.legacy_password.is_some())
            || db.asc_config.as_ref().is_some_and(|c| !c.private_key_path.is_empty());
        for cert in &mut db.certificates {
            cert.legacy_password = None;
        }
        db
    }

    pub fn add_certificate(&self, mut cert: VaultCertificate) -> Result<VaultCertificate> {
        let mut db = self.db.lock().unwrap();
        let mut next = db.clone();
        let existing = next.certificates.iter().position(|c| c.id == cert.id || c.sha1 == cert.sha1);
        let old = existing.map(|pos| next.certificates.remove(pos));
        if let Some(previous) = &old {
            cert.id = previous.id.clone();
        }
        next.certificates.push(cert.clone());
        self.save_locked(&next)?;
        *db = next;
        if let Some(previous) = old {
            if previous.p12_path != cert.p12_path {
                self.remove_managed_file(Path::new(&previous.p12_path), &self.certs_dir());
            }
            if previous.key_credential != cert.key_credential && previous.source != "apple_api" {
                if let Some(key_id) = previous.key_credential {
                    let _ = credentials::remove(&key_id);
                }
            }
        }
        Ok(cert)
    }

    pub fn remove_certificate(&self, id: &str) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        let Some(pos) = db.certificates.iter().position(|c| c.id == id) else {
            return Ok(());
        };
        let mut next = db.clone();
        let removed = next.certificates.remove(pos);
        self.save_locked(&next)?;
        *db = next;
        self.remove_managed_file(Path::new(&removed.p12_path), &self.certs_dir());
        if let Some(key_id) = removed.key_credential {
            if !db.certificates.iter().any(|c| c.key_credential.as_deref() == Some(&key_id)) {
                credentials::remove(&key_id)?;
            }
        }
        Ok(())
    }

    pub fn get_certificate(&self, id: &str) -> Option<VaultCertificate> {
        self.db
            .lock()
            .unwrap()
            .certificates
            .iter()
            .find(|c| c.id == id)
            .cloned()
            .map(|mut c| {
                c.days_left = compute_days_left(&c.expires_at, c.days_left);
                c
            })
    }

    pub fn add_profile(&self, mut profile: VaultProfile) -> Result<VaultProfile> {
        let mut db = self.db.lock().unwrap();
        let mut next = db.clone();
        let previous = next.profiles.iter().position(|p| p.uuid == profile.uuid || p.id == profile.id)
            .map(|pos| next.profiles.remove(pos));
        if let Some(old) = &previous {
            profile.id = old.id.clone();
        }
        next.profiles.push(profile.clone());
        self.save_locked(&next)?;
        *db = next;
        if let Some(old) = previous.filter(|old| old.file_path != profile.file_path) {
            self.remove_managed_file(Path::new(&old.file_path), &self.profiles_dir());
        }
        Ok(profile)
    }

    /// Apple issues a new profile on every renewal. Drops expired ones that this profile replaces.
    pub fn remove_superseded_profiles(&self, current: &VaultProfile) -> Result<()> {
        let now = Utc::now();
        let old: Vec<_> = self.snapshot().profiles.into_iter().filter(|profile| {
            profile.id != current.id && profile.team_id == current.team_id && profile.profile_type == current.profile_type
                && profile.bundle_id_pattern == current.bundle_id_pattern
                && DateTime::parse_from_rfc3339(&profile.expires_at).is_ok_and(|expiry| expiry < now)
        }).collect();
        old.iter().try_for_each(|profile| self.remove_profile(&profile.id))
    }

    pub fn remove_profile(&self, id: &str) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        if let Some(pos) = db.profiles.iter().position(|p| p.id == id) {
            let removed = db.profiles.remove(pos);
            let _ = fs::remove_file(&removed.file_path);
        }
        self.save_locked(&db)
    }

    pub fn get_profile(&self, id: &str) -> Option<VaultProfile> {
        self.db
            .lock()
            .unwrap()
            .profiles
            .iter()
            .find(|p| p.id == id)
            .cloned()
            .map(|mut p| {
                p.days_left = compute_days_left(&p.expires_at, p.days_left);
                p
            })
    }

    pub fn save_preset(&self, preset: AppPreset) -> Result<AppPreset> {
        let mut db = self.db.lock().unwrap();
        db.presets.retain(|p| {
            p.id != preset.id
                && !(p.match_bundle_id.eq_ignore_ascii_case(&preset.match_bundle_id)
                    && p.name.eq_ignore_ascii_case(&preset.name))
        });
        db.presets.push(preset.clone());
        self.save_locked(&db)?;
        Ok(preset)
    }

    pub fn remove_preset(&self, id: &str) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        db.presets.retain(|p| p.id != id);
        self.save_locked(&db)
    }

    pub fn set_asc_config(&self, config: Option<AscConfig>) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        let mut next = db.clone();
        let previous = std::mem::replace(&mut next.asc_config, config);
        self.save_locked(&next)?;
        *db = next;
        if let Some(previous) = previous {
            let current_credential = db.asc_config.as_ref().and_then(|c| c.key_credential.as_ref());
            if let Some(old_id) = previous.key_credential.as_ref().filter(|id| Some(*id) != current_credential) {
                let _ = credentials::remove(old_id);
            }
            self.remove_managed_file(Path::new(&previous.private_key_path), &self.keys_dir());
        }
        Ok(())
    }

    pub fn get_asc_config(&self) -> Option<AscConfig> {
        self.db.lock().unwrap().asc_config.clone()
    }

    pub fn set_apple_id(&self, config: Option<AppleIdConfig>) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        let mut next = db.clone();
        next.apple_id = config;
        self.save_locked(&next)?;
        *db = next;
        Ok(())
    }

    pub fn get_apple_id(&self) -> Option<AppleIdConfig> {
        self.db.lock().unwrap().apple_id.clone()
    }

    pub fn set_auto_cleanup(&self, enabled: bool) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        db.auto_cleanup_after_install = enabled;
        self.save_locked(&db)
    }

    pub fn auto_cleanup_after_install(&self) -> bool {
        self.db.lock().unwrap().auto_cleanup_after_install
    }
}
