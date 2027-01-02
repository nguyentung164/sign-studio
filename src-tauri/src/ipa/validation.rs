//! Checks that must complete locally before any provisioning or installation.
use super::{get_str, is_valid_bundle_id, read_zip_entry, single_macho_metadata};
use crate::models::{IpaInfo, SigningOptions};
use anyhow::{ensure, Context, Result};
use chrono::{DateTime, Utc};
use goblin::mach::{
    constants::cputype::CPU_TYPE_ARM64,
    header::{MH_DYLIB, MH_EXECUTE},
    load_command::{CommandVariant, PLATFORM_IOS},
    MachO,
};
use plist::Dictionary;
use std::{
    collections::HashSet,
    fs::File,
    io::{self, Read},
    path::Path,
};
use zip::ZipArchive;

pub(crate) const MAX_IPA_BYTES: u64 = 16 * 1024 * 1024 * 1024;
const MAX_BINARY_BYTES: u64 = 1024 * 1024 * 1024;

// ZIP uses "/" on all platforms. Reject ambiguous names instead of normalizing
// different archive entries to the same destination on Windows or macOS.
pub(crate) fn validate_component(name: &str) -> Result<()> {
    ensure!(
        !name.is_empty() && !name.ends_with([' ', '.']) && !name.contains(['/', '\\', ':', '\0']),
        "Unsafe path component: {name:?}"
    );
    #[cfg(windows)]
    {
        let stem = name
            .split('.')
            .next()
            .unwrap_or_default()
            .trim_end()
            .to_ascii_uppercase();
        let reserved = matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        ) || ["COM", "LPT"].iter().any(|p| {
            stem.strip_prefix(p)
                .is_some_and(|n| n.len() == 1 && n.as_bytes()[0].is_ascii_digit())
        });
        ensure!(!reserved, "Reserved file name: {name:?}");
    }
    Ok(())
}

pub(crate) fn validate_archive(archive: &mut ZipArchive<File>, limit: u64) -> Result<u64> {
    ensure!(archive.len() <= 200_000, "Too many ZIP entries");
    let mut expanded = 0u64;
    let mut seen = HashSet::new();
    for i in 0..archive.len() {
        let entry = archive.by_index_raw(i)?;
        let name = entry.name().strip_suffix('/').unwrap_or(entry.name());
        ensure!(
            !entry.is_symlink() && entry.enclosed_name().is_some(),
            "Unsafe ZIP path: {name}"
        );
        for part in name.split('/') {
            validate_component(part)?;
        }
        ensure!(
            seen.insert(name.to_lowercase()),
            "Duplicate ZIP path: {name}"
        );
        expanded = expanded
            .checked_add(entry.size())
            .filter(|n| *n <= limit)
            .context("Expanded ZIP exceeds the size limit")?;
    }
    Ok(expanded)
}

pub(super) fn app_root(archive: &mut ZipArchive<File>) -> Result<(String, u64)> {
    let expanded = validate_archive(archive, MAX_IPA_BYTES)?;
    let mut app = None;
    for name in archive.file_names() {
        let Some(folder) = name
            .strip_prefix("Payload/")
            .and_then(|rel| rel.split('/').next())
            .filter(|name| name.ends_with(".app"))
        else {
            continue;
        };
        ensure!(
            *app.get_or_insert(folder) == folder,
            "Multiple apps in Payload/. Select an IPA with one main app."
        );
    }
    let prefix = format!(
        "Payload/{}/",
        app.context("No Payload/*.app found in the IPA")?
    );
    ensure!(
        archive
            .index_for_name(&format!("{prefix}Info.plist"))
            .is_some(),
        "Missing {prefix}Info.plist"
    );
    Ok((prefix, expanded))
}

pub(super) fn read_bounded(
    archive: &mut ZipArchive<File>,
    name: &str,
    limit: u64,
) -> Result<Vec<u8>> {
    let entry = archive
        .by_name(name)
        .with_context(|| format!("Missing {name}"))?;
    let size = entry.size();
    ensure!(
        size <= limit,
        "{name} exceeds the size limit of {} MiB",
        limit >> 20
    );
    let mut bytes = Vec::new();
    bytes.try_reserve_exact(size as usize)?;
    entry.take(size + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 == size, "Incorrect ZIP size for {name}");
    Ok(bytes)
}

pub(super) fn validate_platform(info: &Dictionary) -> Result<()> {
    if let Some(platforms) = info
        .get("CFBundleSupportedPlatforms")
        .and_then(|v| v.as_array())
    {
        ensure!(
            platforms.iter().any(|v| v.as_string() == Some("iPhoneOS")),
            "This bundle does not support physical iOS devices"
        );
    }
    if let Some(families) = info.get("UIDeviceFamily").and_then(|v| v.as_array()) {
        ensure!(
            families
                .iter()
                .any(|v| matches!(v.as_unsigned_integer(), Some(1 | 2))),
            "This bundle does not support iPhone or iPad"
        );
    }
    Ok(())
}

// Read only headers and load commands during preflight. Stream past other
// slices in a universal binary so a late ARM64 slice cannot escape inspection.
pub(super) fn inspect_binary(
    archive: &mut ZipArchive<File>,
    name: &str,
    library: bool,
) -> Result<(bool, bool)> {
    let mut file = archive
        .by_name(name)
        .with_context(|| format!("Missing {name}"))?;
    let size = file.size();
    let mut prefix = [0; 8];
    file.read_exact(&mut prefix)?;
    if prefix[..4] != 0xcafe_babe_u32.to_be_bytes() {
        return inspect_slice(&mut prefix.as_slice().chain(file), size, library);
    }
    let count = u32::from_be_bytes(prefix[4..].try_into()?);
    ensure!((1..=64).contains(&count), "Invalid FAT header");
    let mut slices = Vec::new();
    for _ in 0..count {
        let mut arch = [0; 20];
        file.read_exact(&mut arch)?;
        let cpu = u32::from_be_bytes(arch[..4].try_into()?);
        let offset = u32::from_be_bytes(arch[8..12].try_into()?) as u64;
        let len = u32::from_be_bytes(arch[12..16].try_into()?) as u64;
        ensure!(offset + len <= size, "Truncated FAT slice");
        if cpu == CPU_TYPE_ARM64 {
            slices.push((offset, len));
        }
    }
    ensure!(
        !slices.is_empty(),
        "No ARM64 slice for a physical iOS device"
    );
    slices.sort_unstable();
    let mut cursor = 8 + 20 * u64::from(count);
    let mut last_end = cursor;
    let (mut encrypted, mut signed) = (false, true);
    for (offset, len) in slices {
        ensure!(offset >= last_end, "Overlapping FAT slices");
        let skipped = io::copy(&mut file.by_ref().take(offset - cursor), &mut io::sink())?;
        ensure!(skipped == offset - cursor, "Truncated FAT binary");
        let mut slice = file.by_ref().take(len);
        let flags = inspect_slice(&mut slice, len, library)?;
        encrypted |= flags.0;
        signed &= flags.1;
        last_end = offset + len;
        cursor = last_end - slice.limit();
    }
    Ok((encrypted, signed))
}

pub(crate) fn inspect_library(mut data: &[u8]) -> Result<(bool, bool)> {
    let size = data.len() as u64;
    inspect_slice(&mut data, size, true)
}

pub(super) fn inspect_slice(
    reader: &mut impl Read,
    size: u64,
    library: bool,
) -> Result<(bool, bool)> {
    let mut header = vec![0; 32];
    reader.read_exact(&mut header)?;
    let commands = u32::from_le_bytes(header[20..24].try_into()?) as usize;
    ensure!(
        commands <= 1024 * 1024 && (32 + commands) as u64 <= size,
        "Invalid Mach-O header size"
    );
    header.resize(32 + commands, 0);
    reader.read_exact(&mut header[32..])?;
    let macho = MachO::parse_lossy(&header, 0)?;
    ensure!(
        macho.is_64 && macho.header.cputype == CPU_TYPE_ARM64,
        "ARM64 binary required"
    );
    let expected_kind = if library { MH_DYLIB } else { MH_EXECUTE };
    ensure!(
        macho.header.filetype == expected_kind,
        "Unexpected Mach-O file type"
    );
    for command in &macho.load_commands {
        let ios = match command.command {
            CommandVariant::BuildVersion(v) => v.platform == PLATFORM_IOS,
            CommandVariant::VersionMinMacosx(_)
            | CommandVariant::VersionMinTvos(_)
            | CommandVariant::VersionMinWatchos(_) => false,
            _ => true,
        };
        ensure!(ios, "Binary targets a simulator or another platform");
    }
    Ok(single_macho_metadata(&macho, size))
}

pub(crate) fn check_space(dir: &Path, bytes: u64) -> Result<()> {
    let available = fs2::available_space(dir)
        .with_context(|| format!("Cannot read free space on {}", dir.display()))?;
    ensure!(
        available >= bytes,
        "Insufficient disk space on {}. Need {} MiB, available {} MiB.",
        dir.display(),
        bytes.div_ceil(1024 * 1024),
        available >> 20
    );
    Ok(())
}

/// iOS requires the profile to grant the application identifier in the code signature. That is usually
/// the Bundle ID, but an app signed to keep its notifications carries another App ID.
fn verify_profile(
    archive: &mut ZipArchive<File>,
    folder: &str,
    bundle_id: &str,
    signed_id: &str,
    targets: &[String],
) -> Result<()> {
    let bytes = read_zip_entry(archive, &format!("{folder}/embedded.mobileprovision"))?;
    let profile = crate::signer::inspect_embedded_profile(&bytes)?;
    ensure!(
        matches!(
            profile.profile_type.as_str(),
            "Ad Hoc" | "Development" | "Enterprise"
        ),
        "Cannot install a {} profile directly. Use Sign & Install.",
        profile.profile_type
    );
    ensure!(
        DateTime::parse_from_rfc3339(&profile.expires_at)? > Utc::now(),
        "Expired profile for {bundle_id}. Use Sign & Install."
    );
    ensure!(
        crate::preflight::matches_bundle(&profile.app_id, signed_id),
        "Profile does not cover {bundle_id}. Use Sign & Install."
    );
    ensure!(
        profile.profile_type == "Enterprise"
            || targets.iter().all(|udid| profile
                .provisioned_devices
                .iter()
                .any(|allowed| allowed.eq_ignore_ascii_case(udid))),
        "Profile for {bundle_id} does not include the selected device. Use Sign & Install."
    );
    Ok(())
}

/// Returns the signed application identifier, when there is one.
fn verify_binary(archive: &mut ZipArchive<File>, name: &str) -> Result<Option<String>> {
    let bytes = read_bounded(archive, name, MAX_BINARY_BYTES)?;
    // This verifies local code digests and CMS. Only iOS can decide whether
    // the device accepts the trust chain, entitlements and revocation status.
    let issues = apple_codesign::verify_macho_data(&bytes);
    if let Some(issue) = issues.first() {
        anyhow::bail!("Signature validation failed for {name}: {issue}. Use Sign & Install.");
    }
    Ok(get_str(&crate::signer::signed_entitlements(&bytes)?, "application-identifier"))
}

fn validate_targets(
    archive: &mut ZipArchive<File>,
    root: &str,
    expected_id: &str,
    signing: Option<&SigningOptions>,
    targets: &[String],
) -> Result<()> {
    let mut bundles = HashSet::new();
    let mut libraries = HashSet::new();
    for name in archive.file_names().filter(|n| n.starts_with(root)) {
        let rel = &name[root.len()..];
        if let Some(options) = signing {
            if rel.starts_with("Watch/") {
                ensure!(
                    options.remove_watch_app,
                    "Re-signing Watch apps is not supported. Select Remove Watch app."
                );
                continue;
            }
            ensure!(
                !rel.starts_with("AppClips/") && !rel.starts_with("Extensions/"),
                "Re-signing this nested target is unsupported: {rel}"
            );
            if let Some(folder) = rel
                .strip_prefix("PlugIns/")
                .and_then(|p| p.split('/').next())
            {
                if folder.ends_with(".appex")
                    && !options.keep_all_plugins
                    && !options.keep_plugins.iter().any(|n| n == folder)
                {
                    continue;
                }
            }
        }
        if name.ends_with(".dylib") {
            libraries.insert(name.to_owned());
        }
        let mut path = name;
        while let Some((parent, _)) = path.rsplit_once('/') {
            if parent.ends_with(".app")
                || parent.ends_with(".appex")
                || parent.ends_with(".framework")
            {
                if signing.is_some()
                    && parent.ends_with(".app")
                    && parent != root.trim_end_matches('/')
                {
                    anyhow::bail!("Unsupported nested app: {parent}");
                }
                bundles.insert(parent.to_owned());
                break;
            }
            path = parent;
        }
    }
    let mut seen_ids = HashSet::new();
    for folder in bundles {
        let info: Dictionary =
            plist::from_bytes(&read_zip_entry(archive, &format!("{folder}/Info.plist"))?)
                .with_context(|| format!("Invalid Info.plist in {folder}"))?;
        let exec = get_str(&info, "CFBundleExecutable")
            .with_context(|| format!("No CFBundleExecutable in {folder}"))?;
        validate_component(&exec)?;
        let name = format!("{folder}/{exec}");
        if folder.ends_with(".framework") {
            libraries.insert(name);
            continue;
        }
        let id = get_str(&info, "CFBundleIdentifier").context("Missing CFBundleIdentifier")?;
        ensure!(
            is_valid_bundle_id(&id) && seen_ids.insert(id.to_lowercase()),
            "Invalid or duplicate bundle ID: {id}"
        );
        if folder == root.trim_end_matches('/') {
            ensure!(id == expected_id, "IPA identity changed. Re-add the IPA.");
        } else {
            let suffix = id
                .strip_prefix(expected_id)
                .filter(|s| s.starts_with('.'))
                .with_context(|| format!("Extension {id} is not a child of {expected_id}"))?;
            if let Some(options) = signing {
                let parent = crate::preflight::bundle_id(expected_id, options);
                ensure!(
                    is_valid_bundle_id(&format!("{parent}{suffix}")),
                    "Invalid extension ID: {parent}{suffix}"
                );
            }
        }
        if !folder.contains("/Watch/") {
            validate_platform(&info)?;
            let (encrypted, _) = inspect_binary(archive, &name, false)
                .with_context(|| format!("Invalid iOS executable {name}"))?;
            ensure!(!encrypted, "Encrypted executable: {name}");
        }
        if signing.is_none() {
            let signed_id = verify_binary(archive, &name)?;
            if !folder.contains("/Watch/") {
                let signed_id = signed_id.with_context(|| format!("{id} is signed without an application identifier. Use Sign & Install."))?;
                verify_profile(archive, &folder, &id, &signed_id, targets)?;
            }
        }
    }
    for name in libraries {
        if !name.contains("/Watch/") {
            let (encrypted, _) = inspect_binary(archive, &name, true)
                .with_context(|| format!("Invalid iOS library {name}"))?;
            ensure!(!encrypted, "Encrypted library: {name}");
        }
        if signing.is_none() {
            verify_binary(archive, &name)?;
        }
    }
    Ok(())
}

/// A signed IPA stops working when the first required profile expires.
pub(crate) fn earliest_expiry(path: &Path) -> Result<Option<DateTime<Utc>>> {
    let mut archive = ZipArchive::new(File::open(path)?)?;
    let mut earliest = None;
    let names: Vec<_> = archive
        .file_names()
        .filter(|n| {
            n.starts_with("Payload/")
                && (n.ends_with(".app/embedded.mobileprovision")
                    || n.ends_with(".appex/embedded.mobileprovision"))
        })
        .map(str::to_owned)
        .collect();
    for name in names {
        let bytes = read_zip_entry(&mut archive, &name)?;
        let profile = crate::signer::inspect_embedded_profile(&bytes)?;
        let expiry = profile.expires_at.parse::<DateTime<Utc>>()?;
        earliest = Some(expiry.min(earliest.unwrap_or(expiry)));
    }
    Ok(earliest)
}

pub(crate) fn verify_signed_ipa(path: &Path, expected_id: &str, targets: &[String]) -> Result<()> {
    let mut archive = ZipArchive::new(File::open(path)?)?;
    let (root, _) = app_root(&mut archive)?;
    validate_targets(&mut archive, &root, expected_id, None, targets)
}

/// Read the original signature before modifying the IPA. Ignore extensions the user deselected.
pub(crate) fn signing_capabilities(ipa: &IpaInfo, options: &SigningOptions) -> Result<crate::capabilities::SigningCapabilities> {
    use crate::capabilities::{retained_requests, SigningCapabilities};
    let mut archive = ZipArchive::new(File::open(&ipa.path)?)?;
    let (root, _) = app_root(&mut archive)?;
    let read = |archive: &mut ZipArchive<File>, folder: &str, executable: &str| -> Result<Dictionary> {
        validate_component(executable)?;
        let binary = format!("{folder}{executable}");
        let bytes = read_bounded(archive, &binary, MAX_BINARY_BYTES)?;
        let entitlements = crate::signer::signed_entitlements(&bytes)
            .with_context(|| format!("Cannot read signing capabilities for {binary}"))?;
        Ok(retained_requests(&entitlements))
    };
    let mut requirements = SigningCapabilities {
        main: read(&mut archive, &root, &ipa.executable_name)?,
        ..Default::default()
    };
    for extension in ipa.plugins.iter().filter(|plugin| options.keep_all_plugins || options.keep_plugins.contains(&plugin.name)) {
        let suffix = extension.bundle_id.strip_prefix(&ipa.bundle_id).filter(|suffix| suffix.starts_with('.'))
            .with_context(|| format!("Invalid extension Bundle ID: {}", extension.bundle_id))?;
        validate_component(&extension.name)?;
        let folder = format!("{root}PlugIns/{}/", extension.name);
        let info: Dictionary = plist::from_bytes(&read_zip_entry(&mut archive, &format!("{folder}Info.plist"))?)?;
        let executable = get_str(&info, "CFBundleExecutable").with_context(|| format!("Missing executable name in {folder}"))?;
        let rights = read(&mut archive, &folder, &executable)?;
        if !rights.is_empty() {
            requirements.extensions.insert(suffix.to_owned(), rights);
        }
    }
    Ok(requirements)
}

pub(crate) fn validate_payload(
    ipa: &IpaInfo,
    options: &SigningOptions,
    output: &Path,
    cache: &Path,
) -> Result<()> {
    let mut archive = ZipArchive::new(File::open(&ipa.path)?)?;
    let (root, expanded) = app_root(&mut archive)?;
    let temp = std::env::temp_dir();
    std::fs::create_dir_all(output)
        .with_context(|| format!("Cannot create {}", output.display()))?;
    tempfile::NamedTempFile::new_in(output)
        .with_context(|| format!("Cannot write to {}", output.display()))?;
    #[cfg(unix)]
    let same_volume = {
        use std::os::unix::fs::MetadataExt;
        temp.metadata()?.dev() == output.metadata()?.dev()
    };
    #[cfg(not(unix))]
    let same_volume =
        temp.canonicalize()?.components().next() == output.canonicalize()?.components().next();
    let target_bytes = ipa.file_size.saturating_add(ipa.file_size / 10);
    check_space(
        &temp,
        expanded.saturating_add(if same_volume { target_bytes } else { 0 }),
    )?;
    if !same_volume {
        check_space(output, target_bytes)?;
    }
    if let Some(icon) = options
        .custom_icon_path
        .as_ref()
        .filter(|p| !p.trim().is_empty())
    {
        image::image_dimensions(icon)
            .with_context(|| format!("Invalid replacement icon: {icon}"))?;
    }
    validate_targets(&mut archive, &root, &ipa.bundle_id, Some(options), &[])?;
    if !options.tweaks.is_empty() || options.sideload_spoofer {
        let mut executable = read_bounded(&mut archive, &format!("{root}{}", ipa.executable_name), MAX_BINARY_BYTES)?;
        let files = archive
            .file_names()
            .filter_map(|n| n.strip_prefix(&root))
            .collect::<HashSet<_>>();
        crate::injector::validate_tweaks(options, &files, cache, &mut executable)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::{write::SimpleFileOptions, ZipWriter};

    fn make_zip(files: &[(&str, &[u8])]) -> ZipArchive<File> {
        let mut zip = ZipWriter::new(tempfile::tempfile().unwrap());
        for &(name, data) in files {
            zip.start_file(name, SimpleFileOptions::default()).unwrap();
            zip.write_all(data).unwrap();
        }
        ZipArchive::new(zip.finish().unwrap()).unwrap()
    }

    fn binary(cpu: u32, platform: u32) -> Vec<u8> {
        let mut bytes = Vec::new();
        for word in [
            0xfeed_facf,
            cpu,
            0,
            MH_EXECUTE,
            1,
            24,
            0,
            0,
            0x32,
            24,
            platform,
            0,
            0,
            0,
        ] {
            bytes.extend_from_slice(&word.to_le_bytes());
        }
        bytes
    }

    #[test]
    fn rejects_paths_links_duplicates_and_oversized_entries() {
        for name in [
            "../outside",
            "A/../B",
            "a\\b",
            "C:/hidden",
            "/tmp/file",
            "x:stream",
        ] {
            assert!(
                validate_archive(&mut make_zip(&[(name, b"")]), 100).is_err(),
                "{name}"
            );
        }
        assert!(validate_archive(&mut make_zip(&[("A", b""), ("a", b"")]), 100).is_err());
        assert!(validate_archive(&mut make_zip(&[("A", b"1234"), ("B", b"56")]), 5).is_err());
        let mut zip = ZipWriter::new(tempfile::tempfile().unwrap());
        zip.add_symlink("data", "../../outside", SimpleFileOptions::default())
            .unwrap();
        let mut archive = ZipArchive::new(zip.finish().unwrap()).unwrap();
        assert!(validate_archive(&mut archive, 100).is_err());
    }

    #[test]
    fn requires_exactly_one_app_before_extraction() {
        let mut zip = make_zip(&[
            ("Payload/One.app/Info.plist", b""),
            ("Payload/Two.app/missing", b""),
        ]);
        assert!(app_root(&mut zip).is_err());
        let mut zip = make_zip(&[("Payload/One.app/Info.plist", b"123")]);
        assert_eq!(
            app_root(&mut zip).unwrap(),
            ("Payload/One.app/".to_owned(), 3)
        );
        assert!(read_bounded(&mut zip, "Payload/One.app/Info.plist", 2).is_err());
    }

    #[test]
    fn rejects_simulator_wrong_architecture_and_unsigned_install() {
        for (cpu, platform, valid) in [
            (CPU_TYPE_ARM64, 2, true),
            (CPU_TYPE_ARM64, 7, false),
            (0x0100_0007, 2, false),
        ] {
            let app = binary(cpu, platform);
            let mut zip = make_zip(&[("App", &app)]);
            assert_eq!(inspect_binary(&mut zip, "App", false).is_ok(), valid);
            assert!(verify_binary(&mut zip, "App").is_err());
        }
    }

    #[test]
    fn checks_late_fat_arm64_slice_for_encryption() {
        let mut app = binary(CPU_TYPE_ARM64, 2);
        app[32..36].copy_from_slice(&0x2cu32.to_le_bytes());
        app[48..52].copy_from_slice(&1u32.to_le_bytes());
        let offset = 1024 * 1024 + 4096;
        let mut fat = Vec::new();
        for word in [
            0xcafe_babe,
            1,
            CPU_TYPE_ARM64,
            0,
            offset,
            app.len() as u32,
            12,
        ] {
            fat.extend_from_slice(&word.to_be_bytes());
        }
        fat.resize(offset as usize, 0);
        fat.extend_from_slice(&app);
        let mut zip = make_zip(&[("App", &fat)]);
        assert_eq!(
            inspect_binary(&mut zip, "App", false).unwrap(),
            (true, false)
        );
    }

    #[test]
    fn extension_expiry_and_udid_are_checked_independently() -> Result<()> {
        let path = tempfile::NamedTempFile::new()?;
        let mut zip = ZipWriter::new(File::create(path.path())?);
        for (folder, id, day) in [
            ("Payload/One.app", "org.test.app", "09"),
            ("Payload/One.app/PlugIns/Widget.appex", "org.test.app.widget", "03"),
        ] {
            zip.start_file(format!("{folder}/embedded.mobileprovision"), SimpleFileOptions::default())?;
            write!(zip, "<plist version=\"1.0\"><dict>
                <key>ExpirationDate</key><date>2099-01-{day}T00:00:00Z</date>
                <key>ProvisionedDevices</key><array><string>DEVICE</string></array>
                <key>Entitlements</key><dict><key>application-identifier</key><string>TEST.{id}</string></dict>
                </dict></plist>")?;
        }
        zip.finish()?;
        assert_eq!(earliest_expiry(path.path())?, Some("2099-01-03T00:00:00Z".parse()?));
        let mut zip = ZipArchive::new(File::open(path.path())?)?;
        let widget = "Payload/One.app/PlugIns/Widget.appex";
        let verify = |zip: &mut _, signed: &str, device: &str| verify_profile(zip, widget, "org.original.app", signed, &[device.into()]);
        verify(&mut zip, "TEST.org.test.app.widget", "device")?;
        assert!(verify(&mut zip, "TEST.org.test.app", "device").is_err());
        assert!(verify(&mut zip, "OTHER.org.test.app.widget", "device").is_err());
        assert!(verify(&mut zip, "TEST.org.test.app.widget", "other").is_err());
        Ok(())
    }

    #[test]
    fn verifies_signed_arm64_fixture_and_detects_changed_content() -> Result<()> {
        use apple_codesign::{
            create_self_signed_code_signing_certificate, macho_builder::MachOBuilder,
            CertificateProfile, MachoTarget, Platform, SigningSettings, UnifiedSigner,
        };
        use x509_certificate::{EcdsaCurve, KeyAlgorithm};
        let (cert, key) = create_self_signed_code_signing_certificate(
            KeyAlgorithm::Ecdsa(EcdsaCurve::Secp256r1),
            CertificateProfile::AppleDevelopment,
            "TEST000001",
            "Test Developer",
            "US",
            chrono::Duration::hours(1),
        )?;
        let mut settings = SigningSettings::default();
        settings.set_signing_key(&key, cert);
        let temp = tempfile::tempdir()?;
        let path = temp.path().join("Fixture");
        let app = MachOBuilder::new_aarch64(MH_EXECUTE)
            .macho_target(MachoTarget {
                platform: Platform::IOs,
                minimum_os_version: "15.0.0".parse()?,
                sdk_version: "16.0.0".parse()?,
            })
            .write_macho()?;
        std::fs::write(&path, app)?;
        UnifiedSigner::new(settings).sign_path_in_place(&path)?;
        let mut signed = std::fs::read(&path)?;
        let mut zip = make_zip(&[("Fixture", &signed)]);
        assert_eq!(inspect_binary(&mut zip, "Fixture", false)?, (false, true));
        verify_binary(&mut zip, "Fixture")?;
        signed[2048] ^= 1;
        let mut changed = make_zip(&[("Fixture", &signed)]);
        assert!(verify_binary(&mut changed, "Fixture").is_err());
        Ok(())
    }
}
