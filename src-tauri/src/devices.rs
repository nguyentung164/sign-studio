use crate::installation::DeviceProgress;
use crate::models::{DeviceInfo, InstalledAppInfo};
use anyhow::{anyhow, Result};
use idevice::afc::opcode::AfcFopenMode;
use idevice::afc::AfcClient;
use idevice::installation_proxy::InstallationProxyClient;
use idevice::lockdown::LockdownClient;
use idevice::provider::{IdeviceProvider, UsbmuxdProvider};
use idevice::syslog_relay::SyslogRelayClient;
use idevice::usbmuxd::{Connection, UsbmuxdAddr, UsbmuxdConnection};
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
    error.is::<InstallConfirmationTimeout>()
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
            let connection = match &dev.connection_type {
                Connection::Usb => "USB".to_owned(),
                Connection::Network(_) => "Wi-Fi".to_owned(),
                Connection::Unknown(name) => name.clone(),
            };
            let provider = dev.to_provider(UsbmuxdAddr::default(), "SignStudio");
            let (name, model, ios_version, paired) = timeout(Duration::from_secs(4), query_lockdown_info(&provider))
                .await.unwrap_or_else(|_| ("iOS Device".into(), String::new(), String::new(), false));
            DeviceInfo { udid: dev.udid, name, model, ios_version, connection,
                transport: "usbmuxd".into(), battery_level: None, paired }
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

async fn query_lockdown_info(provider: &UsbmuxdProvider) -> (String, String, String, bool) {
    let mut name = "iOS Device".to_string();
    let mut model = String::new();
    let mut ios = String::new();
    let mut paired = false;

    if let Ok(mut lc) = LockdownClient::connect(provider).await {
        // Public device properties alone do not prove that this computer is trusted.
        if let Ok(pairing) = provider.get_pairing_file().await {
            paired = lc.start_session(&pairing).await.is_ok();
        }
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
    }
    (name, model, ios, paired)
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
                paired: true,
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
                    .await;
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
                if e.is::<InstallConfirmationTimeout>() {
                    return Err(e);
                }
                let msg = e.to_string();
                if is_deterministic_ios_install_error(&msg) {
                    return Err(anyhow!(format_friendly_install_error(&msg)));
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
            "Conflict with existing app on device (MismatchedApplicationIdentifierEntitlement): An older version signed with a different Profile/Apple ID is already installed. Delete the old app on the iPhone/iPad first, then install again. | Detail: {}",
            raw
        );
    }
    if raw.contains("DeviceNotProvisioned") || raw.contains("not in provisioning profile") {
        return format!(
            "Device UDID is not included in the selected Provisioning Profile. Register this device on Apple Developer and regenerate the .mobileprovision. | Detail: {}",
            raw
        );
    }
    if raw.contains("ApplicationVerificationFailed") {
        return format!(
            "iOS rejected the code signature (ApplicationVerificationFailed). Verify that your Certificate & Profile match and are not revoked/expired. | Detail: {}",
            raw
        );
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
            .map_err(|e| anyhow!("iOS installation failed: {}", e))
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
                        out.push(InstalledAppInfo {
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
                        .get("bundleVersion")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    out.push(InstalledAppInfo {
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
                if inst.uninstall(bundle_id, None).await.is_ok() {
                    return Ok(());
                }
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
