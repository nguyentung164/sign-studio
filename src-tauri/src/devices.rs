use crate::installation::DeviceProgress;
use crate::models::{DeviceInfo, InstalledAppInfo};
use anyhow::{anyhow, Result};
use idevice::afc::opcode::AfcFopenMode;
use idevice::afc::AfcClient;
use idevice::installation_proxy::InstallationProxyClient;
use idevice::lockdown::LockdownClient;
use idevice::provider::{IdeviceProvider, UsbmuxdProvider};
use idevice::syslog_relay::SyslogRelayClient;
use idevice::usbmuxd::{UsbmuxdAddr, UsbmuxdConnection};
use idevice::IdeviceService;
use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::time::{timeout, Instant};

const DEVICE_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const AFC_WRITE_TIMEOUT: Duration = Duration::from_secs(45);
const INSTALL_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Debug, thiserror::Error)]
#[error(
    "iOS did not confirm installation within {seconds} seconds. Check whether the app is installed before retrying."
)]
struct InstallConfirmationTimeout {
    seconds: u64,
}

pub fn installation_outcome_uncertain(error: &anyhow::Error) -> bool {
    error.is::<InstallConfirmationTimeout>() || error.is::<UnconfirmedInstall>()
}

#[derive(Debug, thiserror::Error)]
#[error("iOS did not confirm the result. Check the device before retrying. {0}")]
struct UnconfirmedInstall(String);

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
struct RejectedInstall(String);

fn connection_lost(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    ["connection", "disconnect", "broken pipe", "eof", "end of file", "timed out", "socket", "failed to fill whole buffer", "device was removed", "transport error"]
        .iter().any(|term| lower.contains(term))
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceScan {
    pub devices: Vec<DeviceInfo>,
    pub usb_service_available: bool,
}

pub async fn list_devices() -> Result<Vec<DeviceInfo>> {
    Ok(scan_devices().await.devices)
}

pub async fn scan_devices() -> DeviceScan {
    use futures_util::{stream, StreamExt};
    let mut map: HashMap<String, DeviceInfo> = HashMap::new();
    let usb = timeout(Duration::from_secs(5), async {
        let mut mux = UsbmuxdConnection::default().await?;
        mux.get_devices().await
    }).await;
    let usb_service_available = matches!(&usb, Ok(Ok(_)));
    if let Ok(Ok(devs)) = usb {
        let results = stream::iter(devs).map(|dev| async move {
            let connection = crate::watch::connection_name(&dev.connection_type);
            let provider = dev.to_provider(UsbmuxdAddr::default(), "SignStudio");
            let (name, model, ios_version, paired, free_bytes) = timeout(Duration::from_secs(4), query_lockdown_info(&provider, &|_| {}))
                .await.unwrap_or_else(|_| ("iOS Device".into(), String::new(), String::new(), false, None));
            DeviceInfo { udid: dev.udid, name, model, ios_version, connection,
                transport: "usbmuxd".into(), battery_level: None, paired, free_bytes }
        }).buffer_unordered(6).collect::<Vec<_>>().await;
        for item in results {
            map.entry(item.udid.clone()).and_modify(|old| {
                let connection = if old.connection == item.connection { old.connection.clone() }
                    else { "USB + Wi-Fi".to_owned() };
                if item.paired && !old.paired { *old = item.clone(); }
                old.connection = connection;
            }).or_insert(item);
        }
    }

    #[cfg(target_os = "macos")]
    if let Ok(Ok(core_devices)) = timeout(Duration::from_secs(6), list_macos_devicectl_devices()).await {
        for item in core_devices {
            map.entry(item.udid.clone()).and_modify(|previous| {
                if previous.name == "iOS Device" && !item.name.is_empty() { previous.name = item.name.clone(); }
                if previous.ios_version.is_empty() { previous.ios_version = item.ios_version.clone(); }
                if previous.model.is_empty() { previous.model = item.model.clone(); }
                previous.paired |= item.paired;
            }).or_insert(item);
        }
    }

    let mut devices: Vec<_> = map.into_values().collect();
    devices.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.udid.cmp(&b.udid)));
    DeviceScan { devices, usb_service_available }
}

/// What happens between plugging a device in and being able to use it.
#[derive(Debug, Clone, Copy, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Step { Connecting, Trust, Details }

pub async fn query_lockdown_info(
    provider: &UsbmuxdProvider,
    step: &(dyn Fn(Step) + Send + Sync),
) -> (String, String, String, bool, Option<u64>) {
    step(Step::Connecting);
    let mut name = "iOS Device".to_string();
    let mut model = String::new();
    let mut ios = String::new();
    let mut paired = false;
    let mut free_bytes = None;

    if let Ok(mut lc) = LockdownClient::connect(provider).await {
        step(Step::Trust);
        // Public device properties alone do not prove that this computer is trusted.
        if let Ok(pairing) = provider.get_pairing_file().await {
            paired = lc.start_session(&pairing).await.is_ok();
        }
        step(Step::Details);
        if let Ok(v) = lc.get_value(Some("DeviceName"), None).await {
            if let Some(s) = v.as_string() {
                name = s.to_string();
            }
        }
        if let Ok(v) = lc.get_value(Some("ProductType"), None).await {
            if let Some(s) = v.as_string() {
                model = s.to_string();
            }
        }
        if let Ok(v) = lc.get_value(Some("ProductVersion"), None).await {
            if let Some(s) = v.as_string() {
                ios = s.to_string();
            }
        }
        if paired {
            free_bytes = timeout(Duration::from_millis(500), lc.get_value(Some("TotalDataAvailable"), Some("com.apple.disk_usage")))
                .await.ok().and_then(Result::ok).and_then(|v| v.as_unsigned_integer());
        }
    }
    (name, model, ios, paired, free_bytes)
}

#[cfg(target_os = "macos")]
async fn list_macos_devicectl_devices() -> Result<Vec<DeviceInfo>> {
    let tmp = tempfile::NamedTempFile::new()?;
    let json_path = tmp.path().to_path_buf();

    let output = tokio::process::Command::new("xcrun")
        .kill_on_drop(true)
        .args([
            "devicectl",
            "list",
            "devices",
            "--json-output",
            &json_path.to_string_lossy(),
        ])
        .output()
        .await?;

    if !output.status.success() {
        return Ok(Vec::new());
    }

    let raw = tokio::fs::read_to_string(&json_path).await?;
    let val: serde_json::Value = serde_json::from_str(&raw)?;
    let mut out = Vec::new();

    if let Some(devices) = val
        .get("result")
        .and_then(|r| r.get("devices"))
        .and_then(|d| d.as_array())
    {
        for d in devices {
            let conn_props = d.get("connectionProperties");
            let pairing_state = conn_props
                .and_then(|c| c.get("pairingState"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let tunnel_state = conn_props
                .and_then(|c| c.get("tunnelState"))
                .and_then(|v| v.as_str())
                .unwrap_or("");

            // Only show paired devices that are currently available / connected
            if pairing_state != "paired" || tunnel_state == "unavailable" {
                continue;
            }

            let hw = d.get("hardwareProperties");
            let dev_props = d.get("deviceProperties");
            let reality = hw
                .and_then(|h| h.get("reality"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if reality != "physical" {
                continue;
            }
            let platform = hw
                .and_then(|h| h.get("platform"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if platform != "iOS" && platform != "iPadOS" {
                continue;
            }

            let udid = hw
                .and_then(|h| h.get("udid"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if udid.is_empty() {
                continue;
            }

            let name = dev_props
                .and_then(|p| p.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or("iOS Device")
                .to_string();
            let model = hw
                .and_then(|h| h.get("marketingName"))
                .or_else(|| hw.and_then(|h| h.get("productType")))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let ios_version = dev_props
                .and_then(|p| p.get("osVersionNumber"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let transport_type = conn_props
                .and_then(|c| c.get("transportType"))
                .and_then(|v| v.as_str())
                .unwrap_or("localNetwork");
            let connection = if transport_type == "wired" {
                "USB".to_string()
            } else {
                "Wi-Fi".to_string()
            };

            out.push(DeviceInfo {
                udid,
                name,
                model,
                ios_version,
                connection,
                transport: "devicectl".to_string(),
                battery_level: None,
                paired: true, free_bytes: None,
            });
        }
    }

    Ok(out)
}

/// Installs a signed IPA (or .app bundle on macOS devicectl) onto a target iOS device.
/// Uses pure-Rust usbmuxd + AFC + InstallationProxy across macOS & Windows, with automatic
/// CoreDevice `xcrun devicectl` fallback on macOS for Wi-Fi iOS 17+ devices.
/// When `auto_replace_mismatched` is true and iOS rejects with MismatchedApplicationIdentifierEntitlement,
/// automatically uninstalls the conflicting app and retries installation once.
pub async fn install_to_device(
    udid: &str,
    ipa_path: &Path,
    unpacked_app_path: Option<&Path>,
    upload_chunk_mb: u32,
    bundle_id: Option<&str>,
    auto_replace_mismatched: bool,
    log: &(dyn Fn(&str) + Send + Sync),
    progress: &(dyn Fn(DeviceProgress) + Send + Sync),
) -> Result<()> {
    match install_to_device_once(udid, ipa_path, unpacked_app_path, upload_chunk_mb, log, progress).await {
        Ok(()) => Ok(()),
        Err(first_err) => {
            let err_str = first_err.to_string();
            if auto_replace_mismatched
                && err_str.contains("MismatchedApplicationIdentifierEntitlement")
            {
                if let Some(bid) = bundle_id.filter(|s| !s.trim().is_empty()) {
                    log(&format!(
                        "Conflicting profile detected for {} — uninstalling old version automatically...",
                        bid
                    ));
                    progress(DeviceProgress::Removing);
                    let uninstall = timeout(Duration::from_secs(60), uninstall_app(udid, bid))
                        .await
                        .map_err(|_| {
                            anyhow!(
                                "iOS did not confirm removal of '{}'. Check the device before retrying.",
                                bid
                            )
                        })?;
                    if let Err(uninst_err) = uninstall {
                        let umsg = uninst_err.to_string();
                        if umsg.contains("unlocked") || umsg.contains("locked") {
                            return Err(anyhow!(
                                "Cannot auto-uninstall '{}' because the app/device is protected by Face ID / Touch ID lock. Delete it manually on the device and retry. | Detail: {}",
                                bid,
                                umsg
                            ));
                        }
                        return Err(anyhow!(
                            "Auto-uninstall of conflicting app '{}' failed: {}",
                            bid,
                            umsg
                        ));
                    }
                    log("Old conflicting app uninstalled. Waiting briefly for iOS SpringBoard, then retrying install...");
                    tokio::time::sleep(std::time::Duration::from_millis(900)).await;
                    return install_to_device_once(
                        udid,
                        ipa_path,
                        unpacked_app_path,
                        upload_chunk_mb,
                        log,
                        progress,
                    )
                    .await.map_err(|e| anyhow!("The previous app was removed, but reinstallation failed: {e}"));
                }
            }
            Err(first_err)
        }
    }
}

async fn install_to_device_once(
    udid: &str,
    ipa_path: &Path,
    unpacked_app_path: Option<&Path>,
    upload_chunk_mb: u32,
    log: &(dyn Fn(&str) + Send + Sync),
    progress: &(dyn Fn(DeviceProgress) + Send + Sync),
) -> Result<()> {
    progress(DeviceProgress::Connecting);
    // First try pure-Rust usbmuxd (USB / Wi-Fi lockdown — works on Windows & macOS)
    let device = timeout(DEVICE_CONNECT_TIMEOUT, async {
        let mut mux = UsbmuxdConnection::default().await?;
        mux.get_device(udid).await
    })
    .await;
    if let Ok(Ok(dev)) = device {
        let provider = dev.to_provider(UsbmuxdAddr::default(), "SignStudio");
        match install_via_usbmuxd(&provider, ipa_path, upload_chunk_mb, log, progress).await {
            Ok(()) => return Ok(()),
            Err(e) => {
                if installation_outcome_uncertain(&e) {
                    return Err(e);
                }
                let msg = e.to_string();
                if is_deterministic_ios_install_error(&msg) || e.is::<RejectedInstall>() {
                    return Err(e);
                }
                #[cfg(target_os = "macos")]
                log(&format!("usbmuxd install attempt failed ({}), checking fallback...", msg));
                #[cfg(not(target_os = "macos"))]
                return Err(e);
            }
        }
    }

    // Fallback on macOS: `xcrun devicectl device install app` (handles iOS 17–27 Wi-Fi CoreDevice seamlessly)
    #[cfg(target_os = "macos")]
    {
        progress(DeviceProgress::CoreDevice);
        let prepared = if unpacked_app_path.is_none() {
            let ipa = ipa_path.to_path_buf();
            log("Preparing the signed app for CoreDevice...");
            Some(tokio::task::spawn_blocking(move || -> Result<_> {
                let directory = tempfile::tempdir()?;
                let app = crate::ipa::unpack_ipa(&ipa, directory.path())?;
                Ok((directory, app))
            }).await??)
        } else {
            None
        };
        let target_path = unpacked_app_path.or_else(|| prepared.as_ref().map(|(_, path)| path.as_path()))
            .expect("CoreDevice requires an unpacked app path");
        log(&format!(
            "Installing via macOS CoreDevice (devicectl) -> {}...",
            udid
        ));
        let mut command = tokio::process::Command::new("xcrun");
        command
            .kill_on_drop(true)
            .args([
                "devicectl",
                "device",
                "install",
                "app",
                "--device",
                udid,
                &target_path.to_string_lossy(),
                "--timeout",
                &INSTALL_TIMEOUT.as_secs().to_string(),
            ]);
        let output = timeout(INSTALL_TIMEOUT + Duration::from_secs(5), command.output())
            .await
            .map_err(|_| InstallConfirmationTimeout {
                seconds: INSTALL_TIMEOUT.as_secs() + 5,
            })??;

        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        if !stdout.trim().is_empty() {
            for line in stdout.lines().take(12) {
                log(line);
            }
        }
        if !output.status.success() {
            let raw_err = format!("{} {}", stderr.trim(), stdout.trim());
            let message = raw_err.to_ascii_lowercase();
            if message.contains("timed out") || message.contains("time limit exceeded") {
                return Err(InstallConfirmationTimeout { seconds: INSTALL_TIMEOUT.as_secs() }.into());
            }
            if connection_lost(&raw_err) { return Err(UnconfirmedInstall(raw_err).into()); }
            return Err(anyhow!(format_friendly_install_error(&raw_err)));
        }
        log("Installed successfully via CoreDevice!");
        return Ok(());
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = unpacked_app_path;
        Err(anyhow!(
            "Device {} not reachable via usbmuxd. Make sure iTunes / Apple Devices is installed and your iPhone/iPad is unlocked & trusted.",
            udid
        ))
    }
}

fn is_deterministic_ios_install_error(msg: &str) -> bool {
    [
        "MismatchedApplicationIdentifierEntitlement",
        "ApplicationVerificationFailed",
        "DeviceNotProvisioned",
        "IncorrectArchitecture",
        "MissingBundleIdentifier",
        "AppexBundleIDNotPrefixed",
        "BundleIdentifierMismatch",
        "MinimumOSVersion",
    ]
    .iter()
    .any(|needle| msg.contains(needle))
}

fn format_friendly_install_error(raw: &str) -> String {
    if raw.contains("MismatchedApplicationIdentifierEntitlement") {
        return format!(
            "Conflict with existing app on device (MismatchedApplicationIdentifierEntitlement): An older version signed with a different Profile/Apple ID is already installed. Select the original signing team or install a separate copy with a new Bundle ID. Removing the existing app can erase its data. | Detail: {}",
            raw
        );
    }
    if raw.contains("DeviceNotProvisioned") || raw.contains("not in provisioning profile") {
        return format!(
            "Device UDID is not included in the selected Provisioning Profile. Run Sign & Install again with the correct team to renew the profile for this device. | Detail: {}",
            raw
        );
    }
    if raw.contains("ApplicationVerificationFailed") {
        return format!(
            "iOS rejected the code signature (ApplicationVerificationFailed). Verify that your Certificate & Profile match and are not revoked/expired. | Detail: {}",
            raw
        );
    }
    let lower = raw.to_ascii_lowercase();
    for (codes, help) in [
        (&["maximum number of apps", "maximum number of installed apps", "maximum number of applications", "0xe8008029"][..], "Free app limit reached. Check installed apps before adding another."),
        (&["nospace", "no space left", "insufficientstorage", "disk full", "not enough space"], "Free up storage on the device, then retry."),
        (&["deviceislocked", "passwordprotected", "device locked"], "Unlock the device and trust this computer, then retry."),
        (&["installprohibited", "installationprohibited", "mdmrestriction"], "Installation is restricted by device policy. Contact the administrator."),
        (&["incorrectarchitecture", "minimumosversion", "devicetypenotsupported"], "Use a build compatible with this device and iOS version."),
        (&["appexbundleidnotprefixed", "bundleidentifiermismatch", "invalidentitlements"], "Check each extension's Bundle ID, profile and entitlements."),
    ] {
        if codes.iter().any(|s| lower.contains(s)) { return format!("{help} | {raw}"); }
    }
    format!("Install failed: {}", raw)
}

async fn install_via_usbmuxd(
    provider: &UsbmuxdProvider,
    ipa_path: &Path,
    upload_chunk_mb: u32,
    log: &(dyn Fn(&str) + Send + Sync),
    progress: &(dyn Fn(DeviceProgress) + Send + Sync),
) -> Result<()> {
    let remote_path = format!("PublicStaging/SignStudio-{}.ipa", uuid::Uuid::new_v4());
    let install_result = async {
        upload_ipa_via_afc(provider, ipa_path, &remote_path, upload_chunk_mb, log, progress).await?;
        progress(DeviceProgress::Installing { percent: None });
        log("Upload complete. Waiting for iOS to install the app...");

        let mut inst = timeout(
            DEVICE_CONNECT_TIMEOUT,
            InstallationProxyClient::connect(provider),
        )
        .await
        .map_err(|_| anyhow!("Timed out connecting to InstallationProxy."))?
        .map_err(|e| anyhow!("InstallationProxy connect failed: {}", e))?;
        let install = inst.install_with_callback(
            &remote_path,
            None,
            |(pct, ())| async move {
                progress(DeviceProgress::Installing { percent: (pct <= 100).then_some(pct) });
                log(&format!("iOS installation progress: {}%", pct));
            },
            (),
        );
        timeout(INSTALL_TIMEOUT, install)
            .await
            .map_err(|_| InstallConfirmationTimeout {
                seconds: INSTALL_TIMEOUT.as_secs(),
            })?
            .map_err(|e| {
                let raw = e.to_string();
                if connection_lost(&raw) { anyhow::Error::new(UnconfirmedInstall(raw)) }
                else { anyhow::Error::new(RejectedInstall(format_friendly_install_error(&raw))) }
            })
    }
    .await;

    // A timed-out AFC session may have an incomplete protocol exchange. Use a fresh session for cleanup.
    let cleanup = timeout(DEVICE_CONNECT_TIMEOUT, async {
        let mut afc = AfcClient::connect(provider).await?;
        afc.remove(&remote_path).await
    });
    let _ = cleanup.await;
    install_result?;

    log("Installed successfully via InstallationProxy!");
    Ok(())
}

async fn upload_ipa_via_afc(
    provider: &UsbmuxdProvider,
    ipa_path: &Path,
    remote_path: &str,
    upload_chunk_mb: u32,
    log: &(dyn Fn(&str) + Send + Sync),
    progress: &(dyn Fn(DeviceProgress) + Send + Sync),
) -> Result<()> {
    let mut local = tokio::fs::File::open(ipa_path).await?;
    let total_bytes = local.metadata().await?.len();
    if total_bytes == 0 {
        return Err(anyhow!("The IPA file is empty."));
    }
    let mut afc = timeout(DEVICE_CONNECT_TIMEOUT, AfcClient::connect(provider))
        .await
        .map_err(|_| anyhow!("Timed out connecting to AFC."))?
        .map_err(|e| anyhow!("AFC connect failed: {}", e))?;
    // PublicStaging can already exist.
    let _ = timeout(DEVICE_CONNECT_TIMEOUT, afc.mk_dir("PublicStaging"))
        .await
        .map_err(|_| anyhow!("Timed out preparing PublicStaging on the device."))?;
    let mut remote = timeout(DEVICE_CONNECT_TIMEOUT, afc.open(remote_path, AfcFopenMode::WrOnly))
        .await
        .map_err(|_| anyhow!("Timed out opening the destination IPA on the device."))?
        .map_err(|e| anyhow!("AFC open failed: {}", e))?;

    const MIB: u64 = 1024 * 1024;
    let chunk_mb = upload_chunk_mb.clamp(1, 16);
    let chunk_size = chunk_mb as usize * MIB as usize;

    log(&format!(
        "Uploading {:.1} MiB to device via AFC ({} MiB read buffer)...",
        total_bytes as f64 / MIB as f64,
        chunk_mb
    ));

    let mut buf = vec![0u8; chunk_size];
    let mut sent: u64 = 0;
    let mut last_pct = 0;
    let mut last_log = Instant::now();
    let mut last_update = Instant::now();
    progress(DeviceProgress::Uploading { sent_bytes: 0, total_bytes });

    loop {
        let n = local.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        // idevice sends up to 1 MiB per AFC write. Start a new deadline for each acknowledgment.
        for packet in buf[..n].chunks(MIB as usize) {
            let write = timeout(AFC_WRITE_TIMEOUT, remote.write_entire(packet)).await;
            if !matches!(&write, Ok(Ok(()))) {
                progress(DeviceProgress::Uploading { sent_bytes: sent, total_bytes });
            }
            write
                .map_err(|_| anyhow!(
                    "AFC upload timed out at {}% ({:.1}/{:.1} MiB confirmed). The device did not acknowledge the next packet within {} seconds.",
                    sent * 100 / total_bytes,
                    sent as f64 / MIB as f64,
                    total_bytes as f64 / MIB as f64,
                    AFC_WRITE_TIMEOUT.as_secs(),
                ))?
                .map_err(|e| anyhow!("AFC upload failed at {}%: {}", sent * 100 / total_bytes, e))?;
            sent += packet.len() as u64;
            let pct = (sent * 100) / total_bytes;
            if last_update.elapsed() >= Duration::from_millis(250) || sent == total_bytes {
                progress(DeviceProgress::Uploading { sent_bytes: sent, total_bytes });
                last_update = Instant::now();
            }
            if pct >= last_pct + 10 || last_log.elapsed() >= Duration::from_secs(5) || sent == total_bytes {
                log(&format!(
                    "Upload progress: {}% ({:.1}/{:.1} MiB)",
                    pct,
                    sent as f64 / MIB as f64,
                    total_bytes as f64 / MIB as f64,
                ));
                last_pct = pct;
                last_log = Instant::now();
            }
        }
    }
    timeout(DEVICE_CONNECT_TIMEOUT, remote.close())
        .await
        .map_err(|_| anyhow!("Timed out closing the staged IPA on the device."))?
        .map_err(|e| anyhow!("Closing the staged IPA failed: {}", e))?;
    if sent != total_bytes {
        return Err(anyhow!("The IPA size changed during upload."));
    }
    Ok(())
}

/// iOS does not say whether a team is free. It only reports the signing certificate and team.
fn is_development_signer(identity: &str) -> bool {
    identity.starts_with("iPhone Developer") || identity.starts_with("Apple Development")
}

pub async fn list_installed_apps(udid: &str) -> Result<Vec<InstalledAppInfo>> {
    // Try usbmuxd first
    if let Ok(mut mux) = UsbmuxdConnection::default().await {
        if let Ok(dev) = mux.get_device(udid).await {
            let provider = dev.to_provider(UsbmuxdAddr::default(), "SignStudio");
            if let Ok(mut inst) = InstallationProxyClient::connect(&provider).await {
                if let Ok(apps_map) = inst.get_apps(Some("User".into()), None).await {
                    let mut out = Vec::new();
                    for (bundle_id, val) in apps_map {
                        let dict = val.as_dictionary();
                        let name = dict
                            .and_then(|d| {
                                d.get("CFBundleDisplayName")
                                    .or_else(|| d.get("CFBundleName"))
                            })
                            .and_then(|v| v.as_string())
                            .unwrap_or(&bundle_id)
                            .to_string();
                        let version = dict
                            .and_then(|d| d.get("CFBundleShortVersionString"))
                            .and_then(|v| v.as_string())
                            .unwrap_or("")
                            .to_string();
                        let rights = dict.and_then(|d| d.get("Entitlements")).and_then(|v| v.as_dictionary());
                        let entitlement = |key: &str| rights.and_then(|d| d.get(key)).and_then(|v| v.as_string()).map(str::to_owned);
                        out.push(InstalledAppInfo {
                            build_number: dict.and_then(|d| d.get("CFBundleVersion")).and_then(|v| v.as_string()).unwrap_or_default().into(),
                            team_id: entitlement("com.apple.developer.team-identifier"),
                            application_identifier: entitlement("application-identifier"),
                            developer_signed: dict.and_then(|d| d.get("SignerIdentity")).and_then(|v| v.as_string())
                                .map(is_development_signer),
                            bundle_id,
                            name,
                            version,
                            app_type: "User".to_string(),
                        });
                    }
                    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
                    return Ok(out);
                }
            }
        }
    }

    // Fallback on macOS: `xcrun devicectl device info apps`
    #[cfg(target_os = "macos")]
    {
        let tmp = tempfile::NamedTempFile::new()?;
        let json_path = tmp.path().to_path_buf();
        let output = tokio::process::Command::new("xcrun")
            .args([
                "devicectl",
                "device",
                "info",
                "apps",
                "--device",
                udid,
                "--include-all-apps",
                "--json-output",
                &json_path.to_string_lossy(),
            ])
            .output()
            .await?;

        if output.status.success() {
            let raw = tokio::fs::read_to_string(&json_path).await?;
            let val: serde_json::Value = serde_json::from_str(&raw)?;
            let mut out = Vec::new();
            if let Some(apps) = val
                .get("result")
                .and_then(|r| r.get("apps"))
                .and_then(|a| a.as_array())
            {
                for app in apps {
                    let hidden = app.get("hidden").and_then(|v| v.as_bool()).unwrap_or(false);
                    let app_clip = app.get("appClip").and_then(|v| v.as_bool()).unwrap_or(false);
                    let internal = app.get("internal").and_then(|v| v.as_bool()).unwrap_or(false);
                    if hidden || app_clip || internal {
                        continue;
                    }
                    let bundle_id = app
                        .get("bundleIdentifier")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    if bundle_id.is_empty() || bundle_id.starts_with("com.apple.") {
                        continue;
                    }
                    let name = app
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or(&bundle_id)
                        .to_string();
                    let version = app
                        .get("shortBundleVersion").or_else(|| app.get("bundleVersion"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    out.push(InstalledAppInfo {
                        build_number: app.get("bundleVersion").and_then(|v| v.as_str()).unwrap_or_default().into(),
                        team_id: app.get("teamIdentifier").and_then(|v| v.as_str()).map(str::to_owned),
                        application_identifier: None, developer_signed: None,
                        bundle_id,
                        name,
                        version,
                        app_type: "User".to_string(),
                    });
                }
            }
            out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
            return Ok(out);
        }
    }

    Err(anyhow!("Unable to list apps on device {}", udid))
}

pub async fn uninstall_app(udid: &str, bundle_id: &str) -> Result<()> {
    if let Ok(mut mux) = UsbmuxdConnection::default().await {
        if let Ok(dev) = mux.get_device(udid).await {
            let provider = dev.to_provider(UsbmuxdAddr::default(), "SignStudio");
            if let Ok(mut inst) = InstallationProxyClient::connect(&provider).await {
                return inst.uninstall(bundle_id, None).await.map_err(|e| anyhow!("Uninstall failed: {e}"));
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        let output = tokio::process::Command::new("xcrun")
            .kill_on_drop(true)
            .args([
                "devicectl",
                "device",
                "uninstall",
                "app",
                "--device",
                udid,
                bundle_id,
            ])
            .output()
            .await?;
        if output.status.success() {
            return Ok(());
        }
        return Err(anyhow!(
            "Uninstall failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }

    #[cfg(not(target_os = "macos"))]
    Err(anyhow!("Failed uninstalling {} on device {}", bundle_id, udid))
}

pub async fn capture_device_syslog(udid: &str, max_lines: usize) -> Result<Vec<String>> {
    let mut mux = UsbmuxdConnection::default()
        .await
        .map_err(|e| anyhow!("usbmuxd unavailable: {}", e))?;
    let dev = mux
        .get_device(udid)
        .await
        .map_err(|e| anyhow!("Device {} not connected over usbmuxd for syslog: {}", udid, e))?;
    let provider = dev.to_provider(UsbmuxdAddr::default(), "SignStudio");
    let mut syslog = SyslogRelayClient::connect(&provider)
        .await
        .map_err(|e| anyhow!("Syslog relay connect failed: {}", e))?;

    let mut lines = Vec::new();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
    while lines.len() < max_lines {
        match tokio::time::timeout_at(deadline, syslog.next()).await {
            Ok(Ok(line)) => lines.push(line),
            _ => break,
        }
    }
    Ok(lines)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_development_certificates_count_toward_the_free_limit() {
        assert!(is_development_signer("iPhone Developer: a@example.invalid (ABC)"));
        assert!(is_development_signer("Apple Development: a@example.invalid (ABC)"));
        assert!(!is_development_signer("Apple Distribution: Example (ABC)"));
        assert!(!is_development_signer("Apple iPhone OS Application Signing"));
    }

    #[test]
    fn lost_connections_are_uncertain_but_ios_rejections_are_not() {
        for message in ["Broken pipe (os error 32)", "device was removed", "operation timed out"] {
            assert!(connection_lost(message), "{message}");
        }
        for message in ["ApplicationVerificationFailed", "MismatchedApplicationIdentifierEntitlement", "MinimumOSVersion"] {
            assert!(!connection_lost(message), "{message}");
        }
    }

    #[tokio::test]
    #[ignore = "Reads app metadata from a connected, trusted device"]
    async fn connected_device_reports_the_fields_used_for_updates_and_limits() {
        let scan = scan_devices().await;
        assert!(scan.devices.iter().any(|device| device.paired), "Connect and trust a device first.");
        for device in scan.devices.iter().filter(|device| device.paired) {
            let apps = list_installed_apps(&device.udid).await.unwrap();
            assert!(device.free_bytes.is_some() && !apps.is_empty());
            assert!(apps.iter().all(|app| !app.build_number.is_empty() && app.developer_signed.is_some()));
            let signed: Vec<_> = apps.iter().filter(|app| app.developer_signed == Some(true)).collect();
            assert!(signed.iter().all(|app| app.team_id.is_some()));
            let teams: std::collections::HashSet<_> = signed.iter().map(|app| &app.team_id).collect();
            println!("{}: {} apps, {} development-signed by {} teams", device.model, apps.len(), signed.len(), teams.len());
        }
    }
}
