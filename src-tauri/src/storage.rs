use crate::models::{AppDatabase, AppPreset, AscConfig, AltStoreSource, VaultCertificate, VaultProfile};
use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use std::fs;
use std::path::PathBuf;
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
        let json = serde_json::to_string_pretty(db)?;
        fs::write(&db_path, json).with_context(|| format!("Failed writing {:?}", db_path))
    }

    pub fn snapshot(&self) -> AppDatabase {
        let mut db = self.db.lock().unwrap().clone();
        refresh_dynamic_expiries(&mut db);
        db
    }

    pub fn add_certificate(&self, cert: VaultCertificate) -> Result<VaultCertificate> {
        let mut db = self.db.lock().unwrap();
        db.certificates.retain(|c| c.id != cert.id && c.sha1 != cert.sha1);
        db.certificates.push(cert.clone());
        self.save_locked(&db)?;
        Ok(cert)
    }

    pub fn remove_certificate(&self, id: &str) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        if let Some(pos) = db.certificates.iter().position(|c| c.id == id) {
            let removed = db.certificates.remove(pos);
            if removed.source == "p12" {
                let _ = fs::remove_file(&removed.p12_path);
            }
        }
        self.save_locked(&db)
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

    pub fn add_profile(&self, profile: VaultProfile) -> Result<VaultProfile> {
        let mut db = self.db.lock().unwrap();
        db.profiles.retain(|p| p.uuid != profile.uuid && p.id != profile.id);
        db.profiles.push(profile.clone());
        self.save_locked(&db)?;
        Ok(profile)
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
        db.asc_config = config;
        self.save_locked(&db)
    }

    pub fn get_asc_config(&self) -> Option<AscConfig> {
        self.db.lock().unwrap().asc_config.clone()
    }

    pub fn add_altstore_source(&self, source: AltStoreSource) -> Result<AltStoreSource> {
        let mut db = self.db.lock().unwrap();
        db.altstore_sources.retain(|s| s.url != source.url && s.id != source.id);
        db.altstore_sources.push(source.clone());
        self.save_locked(&db)?;
        Ok(source)
    }

    pub fn remove_altstore_source(&self, id: &str) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        db.altstore_sources.retain(|s| s.id != id);
        self.save_locked(&db)
    }

    pub fn set_github_token(&self, token: Option<String>) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        db.github_token = token;
        self.save_locked(&db)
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
