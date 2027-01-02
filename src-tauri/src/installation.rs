use serde::Serialize;
use std::path::PathBuf;
use tempfile::TempDir;

pub const RETRY_MINUTES: u64 = 30;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(
    tag = "stage",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum DeviceProgress {
    Waiting,
    Connecting,
    Uploading { sent_bytes: u64, total_bytes: u64 },
    Installing { percent: Option<u64> },
    CoreDevice,
    Removing,
    Done,
    Failed,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceProgressEvent<'a> {
    pub job_id: &'a str,
    pub udid: &'a str,
    pub progress: DeviceProgress,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceResult {
    pub udid: String,
    pub error: Option<String>,
    pub conflict: bool,
    pub verify_first: bool,
    pub stopped_at: Option<DeviceProgress>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn device_stage_uses_the_frontend_event_schema() {
        let progress = DeviceProgress::Uploading {
            sent_bytes: 240,
            total_bytes: 642,
        };
        let event = DeviceProgressEvent {
            job_id: "job",
            udid: "phone",
            progress,
        };
        assert_eq!(
            serde_json::to_value(event).unwrap(),
            serde_json::json!({
                "jobId": "job", "udid": "phone",
                "progress": { "stage": "uploading", "sentBytes": 240, "totalBytes": 642 }
            })
        );
        assert_eq!(
            serde_json::to_value(DeviceProgress::CoreDevice).unwrap(),
            serde_json::json!({ "stage": "core_device" })
        );
        assert_eq!(
            serde_json::to_value(DeviceProgress::Installing { percent: None }).unwrap(),
            serde_json::json!({ "stage": "installing", "percent": null })
        );
    }

    #[test]
    fn retry_is_limited_to_the_requested_failed_device_and_requires_explicit_removal() {
        let now = tokio::time::Instant::now();
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("temporary.ipa");
        std::fs::write(&path, b"signed fixture").unwrap();
        let mut lease = RetryInstall {
            receipt: None,
            token: uuid::Uuid::new_v4(),
            path: path.clone(),
            bundle_id: "com.example.test".into(),
            upload_chunk_mb: 4,
            expires_at: now + Duration::from_secs(90),
            temporary: Some(temp),
            targets: [
                ("success", None, false),
                ("failed", Some("Upload failed"), false),
                ("conflict", Some("Different app ID"), true),
            ]
            .into_iter()
            .map(|(id, error, conflict)| DeviceResult {
                udid: id.into(),
                error: error.map(str::to_owned),
                conflict,
                verify_first: false,
                stopped_at: None,
            })
            .collect(),
        };
        assert!(lease.check_targets(&["failed".into()], false).is_ok());
        assert!(lease.check_targets(&["success".into()], false).is_err());
        assert!(lease.check_targets(&["other".into()], false).is_err());
        assert!(lease.check_targets(&["conflict".into()], false).is_err());
        assert!(lease
            .check_targets(&["conflict".into(), "failed".into()], true)
            .is_err());
        assert!(lease.check_targets(&["conflict".into()], true).is_ok());
        assert!(lease.result("fixture".into()).output_ipa.is_none());
        lease.expires_at = now;
        assert!(!lease.result("fixture".into()).can_retry);
        assert!(lease.check_targets(&["failed".into()], false).is_err());
        assert!(path.exists());
        drop(lease);
        assert!(!path.exists());
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobResult {
    pub job_id: String,
    pub output_ipa: Option<String>,
    pub error: Option<String>,
    pub devices: Vec<DeviceResult>,
    pub can_retry: bool,
    pub retry_until: Option<String>,
}

pub struct RetryInstall {
    pub receipt: Option<crate::history::Receipt>,
    pub token: uuid::Uuid,
    pub path: PathBuf,
    pub bundle_id: String,
    pub upload_chunk_mb: u32,
    pub targets: Vec<DeviceResult>,
    pub expires_at: tokio::time::Instant,
    // Owning the directory keeps an app-managed signed IPA available only while a retry is possible.
    pub temporary: Option<TempDir>,
}

impl RetryInstall {
    pub fn check_targets(&self, targets: &[String], replace: bool) -> anyhow::Result<()> {
        use anyhow::ensure;
        ensure!(
            self.expires_at > tokio::time::Instant::now(),
            "The retry window ended. Run Sign & Install again."
        );
        ensure!(!targets.is_empty(), "Select at least one failed device.");
        ensure!(
            !replace || targets.len() == 1,
            "Confirm removal for one device at a time."
        );
        for udid in targets {
            let allowed = self.targets.iter().any(|result| {
                result.udid == *udid && result.error.is_some() && result.conflict == replace
            });
            ensure!(
                allowed,
                "This device does not have a matching failed installation."
            );
        }
        Ok(())
    }

    pub fn result(&self, job_id: String) -> JobResult {
        let can_retry = self.targets.iter().any(|result| result.error.is_some())
            && self.expires_at > tokio::time::Instant::now();
        let remaining = self
            .expires_at
            .saturating_duration_since(tokio::time::Instant::now());
        JobResult {
            job_id,
            output_ipa: self
                .temporary
                .is_none()
                .then(|| self.path.to_string_lossy().into_owned()),
            error: None,
            can_retry,
            retry_until: can_retry.then(|| {
                (chrono::Utc::now() + chrono::TimeDelta::milliseconds(remaining.as_millis() as i64))
                    .to_rfc3339()
            }),
            devices: self.targets.clone(),
        }
    }
}
