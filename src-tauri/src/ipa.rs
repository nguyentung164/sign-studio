use crate::models::{BundleIdMode, IpaInfo, PluginInfo, SigningOptions};
use anyhow::{anyhow, Context, Result};
use base64::Engine;
use flate2::{read::DeflateDecoder, write::ZlibEncoder, Compression};
use goblin::mach::{Mach, MachO};
use plist::{Dictionary, Value};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use walkdir::WalkDir;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

const NOTIF_SERVICE: &str = "com.apple.usernotifications.service";
const NOTIF_CONTENT: &str = "com.apple.usernotifications.content-extension";

pub fn inspect_ipa(path: &Path) -> Result<IpaInfo> {
    let meta = fs::metadata(path).with_context(|| format!("IPA not found: {:?}", path))?;
    let file = File::open(path)?;
    let mut archive = ZipArchive::new(file).context("Invalid IPA/ZIP archive")?;

    // Locate Payload/<App>.app/Info.plist
    let mut app_prefix: Option<String> = None;
    for i in 0..archive.len() {
        let f = archive.by_index(i)?;
        let name = f.name().to_string();
        if name.starts_with("Payload/") && name.ends_with(".app/Info.plist") {
            let parts: Vec<&str> = name.split('/').collect();
            if parts.len() == 3 {
                app_prefix = Some(format!("Payload/{}/", parts[1]));
                break;
            }
        }
    }
    let app_prefix = app_prefix.ok_or_else(|| anyhow!("No Payload/*.app/Info.plist found inside IPA"))?;

    let info_plist_bytes = read_zip_entry(&mut archive, &format!("{}Info.plist", app_prefix))?;
    let info_val: Value = plist::from_bytes(&info_plist_bytes).context("Failed parsing Info.plist")?;
    let info = info_val
        .as_dictionary()
        .ok_or_else(|| anyhow!("Info.plist root is not a dictionary"))?;

    let bundle_id = get_str(info, "CFBundleIdentifier").unwrap_or_default();
    let app_name = get_str(info, "CFBundleName").unwrap_or_else(|| bundle_id.clone());
    let display_name = get_str(info, "CFBundleDisplayName").unwrap_or_else(|| app_name.clone());
    let version = get_str(info, "CFBundleShortVersionString").unwrap_or_else(|| "1.0".into());
    let build_number = get_str(info, "CFBundleVersion").unwrap_or_else(|| "1".into());
    let min_ios_version = get_str(info, "MinimumOSVersion").unwrap_or_else(|| "14.0".into());
    let executable_name = get_str(info, "CFBundleExecutable").unwrap_or_default();
    let file_sharing_enabled = info
        .get("UIFileSharingEnabled")
        .and_then(|v| v.as_boolean())
        .unwrap_or(false);
    let supported_devices = info
        .get("UISupportedDevices")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_string().map(|s| s.to_string()))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    // Scan archive entries for PlugIns, Watch, dylibs, icon candidates
    let mut plugin_plists: Vec<(String, String)> = Vec::new();
    let mut has_watch_app = false;
    let mut dylibs = Vec::new();
    let mut icon_candidates: Vec<(String, u64)> = Vec::new();

    let preferred_icon_names = extract_icon_prefixes(info);
    let plugins_prefix = format!("{}PlugIns/", app_prefix);
    let watch_prefix = format!("{}Watch/", app_prefix);

    for i in 0..archive.len() {
        let entry = archive.by_index(i)?;
        let name = entry.name().to_string();
        if !name.starts_with(&app_prefix) {
            continue;
        }
        if name.starts_with(&watch_prefix) {
            has_watch_app = true;
        }
        if name.starts_with(&plugins_prefix) && name.ends_with(".appex/Info.plist") {
            let rel = &name[plugins_prefix.len()..];
            if let Some(appex_name) = rel.strip_suffix("/Info.plist") {
                if !appex_name.contains('/') {
                    plugin_plists.push((appex_name.to_string(), name.clone()));
                }
            }
        }
        if name.ends_with(".dylib") {
            if let Some(fname) = Path::new(&name).file_name().and_then(|s| s.to_str()) {
                dylibs.push(fname.to_string());
            }
        }
        // Root-level PNG icons inside .app/
        let rel_app = &name[app_prefix.len()..];
        if !rel_app.contains('/') && rel_app.to_lowercase().ends_with(".png") {
            let lower = rel_app.to_lowercase();
            let matches_pref = preferred_icon_names
                .iter()
                .any(|p| lower.starts_with(&p.to_lowercase()));
            if matches_pref || lower.contains("appicon") || lower.starts_with("icon") {
                icon_candidates.push((name.clone(), entry.size()));
            }
        }
    }

    // Parse plugin Info.plists
    let mut plugins = Vec::new();
    for (appex_name, plist_entry) in plugin_plists {
        if let Ok(bytes) = read_zip_entry(&mut archive, &plist_entry) {
            if let Ok(val) = plist::from_bytes::<Value>(&bytes) {
                if let Some(dict) = val.as_dictionary() {
                    let p_bundle_id = get_str(dict, "CFBundleIdentifier").unwrap_or_default();
                    let ext_point = dict
                        .get("NSExtension")
                        .and_then(|v| v.as_dictionary())
                        .and_then(|d| get_str(d, "NSExtensionPointIdentifier"))
                        .unwrap_or_default();
                    let (category, is_notification) = classify_extension(&ext_point, &appex_name);
                    plugins.push(PluginInfo {
                        name: appex_name.clone(),
                        path_in_app: format!("PlugIns/{}", appex_name),
                        bundle_id: p_bundle_id,
                        extension_point: ext_point,
                        category,
                        is_notification,
                    });
                }
            }
        }
    }
    plugins.sort_by(|a, b| b.is_notification.cmp(&a.is_notification).then(a.name.cmp(&b.name)));

    // Inspect a bounded prefix of the main executable for encryption and signature metadata.
    let (is_encrypted, has_signature) = if !executable_name.is_empty() {
        let exec_entry = format!("{}{}", app_prefix, executable_name);
        zip_macho_metadata(&mut archive, &exec_entry).unwrap_or_default()
    } else {
        (false, false)
    };
    let embedded_profile = if has_signature && !is_encrypted {
        archive.by_name(&format!("{app_prefix}embedded.mobileprovision")).ok().and_then(|entry| {
            const LIMIT: u64 = 2 * 1024 * 1024;
            let mut bytes = Vec::new();
            entry.take(LIMIT + 1).read_to_end(&mut bytes).ok()?;
            (bytes.len() as u64 <= LIMIT).then(|| crate::signer::inspect_embedded_profile(&bytes).ok()).flatten()
        })
    } else {
        None
    };

    // Pick largest icon candidate and un-crush Apple CgBI PNG if needed
    icon_candidates.sort_by(|a, b| b.1.cmp(&a.1));
    let mut icon_base64 = None;
    for (icon_entry, _) in icon_candidates.into_iter().take(4) {
        if let Ok(raw_png) = read_zip_entry(&mut archive, &icon_entry) {
            let std_png = normalize_apple_png(&raw_png).unwrap_or(raw_png);
            if std_png.starts_with(b"\x89PNG\r\n\x1a\n") {
                icon_base64 = Some(format!(
                    "data:image/png;base64,{}",
                    base64::engine::general_purpose::STANDARD.encode(&std_png)
                ));
                break;
            }
        }
    }

    dylibs.sort();
    dylibs.dedup();

    Ok(IpaInfo {
        path: path.to_string_lossy().to_string(),
        file_name: path
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default(),
        file_size: meta.len(),
        app_name,
        display_name,
        bundle_id,
        version,
        build_number,
        min_ios_version,
        executable_name,
        icon_base64,
        is_encrypted,
        embedded_profile,
        has_watch_app,
        file_sharing_enabled,
        supported_devices,
        plugins,
        dylibs,
    })
}

fn read_zip_entry(archive: &mut ZipArchive<File>, name: &str) -> Result<Vec<u8>> {
    let mut entry = archive.by_name(name)?;
    let mut buf = Vec::with_capacity(entry.size() as usize);
    entry.read_to_end(&mut buf)?;
    Ok(buf)
}

fn zip_macho_metadata(archive: &mut ZipArchive<File>, name: &str) -> Result<(bool, bool)> {
    let mut entry = archive.by_name(name)?;
    let size = entry.size();
    let mut buf = vec![0u8; (size.min(1024 * 1024)) as usize];
    entry.read_exact(&mut buf)?;
    Ok(macho_metadata(&buf, size))
}

fn macho_metadata(bytes: &[u8], size: u64) -> (bool, bool) {
    match Mach::parse_lossy(bytes) {
        Ok(Mach::Binary(macho)) => single_macho_metadata(&macho, size),
        Ok(Mach::Fat(fat)) => {
            use goblin::mach::fat::{SIZEOF_FAT_ARCH, SIZEOF_FAT_HEADER};
            let available = bytes.len().saturating_sub(SIZEOF_FAT_HEADER) / SIZEOF_FAT_ARCH;
            if fat.narches > available.min(64) {
                return (false, false);
            }
            let mut encrypted = false;
            let mut signed = fat.narches > 0;
            for arch in fat.iter_arches() {
                let flags = arch.ok().and_then(|arch| {
                    let offset = arch.offset as usize;
                    let end = offset.checked_add(arch.size as usize)?;
                    if end as u64 > size { return None; }
                    let prefix = bytes.get(offset..end.min(bytes.len()))?;
                    MachO::parse_lossy(prefix, 0).ok().map(|macho| single_macho_metadata(&macho, u64::from(arch.size)))
                });
                encrypted |= flags.is_some_and(|(encrypted, _)| encrypted);
                signed &= flags.is_some_and(|(_, signed)| signed);
            }
            (encrypted, signed)
        }
        Err(_) => (false, false),
    }
}

fn single_macho_metadata(macho: &MachO, size: u64) -> (bool, bool) {
    use goblin::mach::load_command::CommandVariant;
    let mut encrypted = false;
    let mut signed = false;
    for lc in &macho.load_commands {
        match lc.command {
            CommandVariant::EncryptionInfo32(info) => encrypted |= info.cryptid != 0,
            CommandVariant::EncryptionInfo64(info) => encrypted |= info.cryptid != 0,
            CommandVariant::CodeSignature(info) => signed |= info.dataoff > 0 && info.datasize > 0
                && u64::from(info.dataoff) + u64::from(info.datasize) <= size,
            _ => {}
        }
    }
    (encrypted, signed)
}

#[cfg(test)]
#[test]
fn macho_signature_metadata_requires_a_valid_range_and_detects_encryption() {
    fn put(buf: &mut [u8], offset: usize, value: u32) {
        buf[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
    }

    let mut buf = [0_u8; 128];
    put(&mut buf, 0, 0xfeed_facf);
    put(&mut buf, 4, 0x0100_000c); // ARM64
    put(&mut buf, 12, 2); // MH_EXECUTE
    assert_eq!(macho_metadata(&buf, 128), (false, false));

    put(&mut buf, 16, 1);
    put(&mut buf, 20, 16);
    put(&mut buf, 32, 0x1d); // LC_CODE_SIGNATURE
    put(&mut buf, 36, 16);
    put(&mut buf, 40, 96);
    put(&mut buf, 44, 16);
    assert_eq!(macho_metadata(&buf[..80], 128), (false, true));
    assert_eq!(macho_metadata(&buf, 100), (false, false));

    put(&mut buf, 16, 2);
    put(&mut buf, 20, 40);
    put(&mut buf, 48, 0x2c); // LC_ENCRYPTION_INFO_64
    put(&mut buf, 52, 24);
    put(&mut buf, 64, 1);
    assert_eq!(macho_metadata(&buf, 128), (true, true));
    assert_eq!(macho_metadata(&[0xca, 0xfe, 0xba, 0xbe, 0xff, 0xff, 0xff, 0xff], 128), (false, false));
}

fn classify_extension(ext_point: &str, name: &str) -> (String, bool) {
    let lower = name.to_lowercase();
    if ext_point == NOTIF_SERVICE {
        ("notification_service".into(), true)
    } else if ext_point == NOTIF_CONTENT {
        ("notification_content".into(), true)
    } else if ext_point.contains("Safari") || lower.contains("safari") {
        ("safari".into(), false)
    } else if ext_point.contains("share-services") || lower.contains("share") {
        ("share".into(), false)
    } else if ext_point.contains("widgetkit") || lower.contains("widget") {
        ("widget".into(), false)
    } else if lower.contains("notification") {
        ("notification_service".into(), true)
    } else {
        ("other".into(), false)
    }
}

fn extract_icon_prefixes(info: &Dictionary) -> Vec<String> {
    let mut names = Vec::new();
    for key in ["CFBundleIcons", "CFBundleIcons~ipad"] {
        if let Some(files) = info
            .get(key)
            .and_then(|v| v.as_dictionary())
            .and_then(|d| d.get("CFBundlePrimaryIcon"))
            .and_then(|v| v.as_dictionary())
            .and_then(|d| d.get("CFBundleIconFiles"))
            .and_then(|v| v.as_array())
        {
            for f in files {
                if let Some(s) = f.as_string() {
                    names.push(s.to_string());
                }
            }
        }
        if let Some(icon_name) = info
            .get(key)
            .and_then(|v| v.as_dictionary())
            .and_then(|d| d.get("CFBundlePrimaryIcon"))
            .and_then(|v| v.as_dictionary())
            .and_then(|d| d.get("CFBundleIconName"))
            .and_then(|v| v.as_string())
        {
            names.push(icon_name.to_string());
        }
    }
    names
}

fn get_str(dict: &Dictionary, key: &str) -> Option<String> {
    dict.get(key).and_then(|v| v.as_string()).map(|s| s.to_string())
}

/// Pure-Rust Apple CgBI PNG un-crusher so iOS app icons render in standard browsers/WebViews.
pub fn normalize_apple_png(data: &[u8]) -> Result<Vec<u8>> {
    const SIG: &[u8] = b"\x89PNG\r\n\x1a\n";
    if data.len() < 8 || &data[..8] != SIG {
        return Err(anyhow!("Not a PNG"));
    }

    let mut pos = 8usize;
    let mut is_cgbi = false;
    let mut width = 0u32;
    let mut height = 0u32;
    let mut idat_all = Vec::new();
    let mut chunks: Vec<([u8; 4], Vec<u8>)> = Vec::new();

    while pos + 12 <= data.len() {
        let len = u32::from_be_bytes(data[pos..pos + 4].try_into()?) as usize;
        let ctype: [u8; 4] = data[pos + 4..pos + 8].try_into()?;
        let end = pos + 8 + len;
        if end + 4 > data.len() {
            break;
        }
        let cdata = &data[pos + 8..end];
        pos = end + 4;

        match &ctype {
            b"CgBI" => {
                is_cgbi = true;
            }
            b"IHDR" => {
                if cdata.len() >= 8 {
                    width = u32::from_be_bytes(cdata[0..4].try_into()?);
                    height = u32::from_be_bytes(cdata[4..8].try_into()?);
                }
                chunks.push((ctype, cdata.to_vec()));
            }
            b"IDAT" => {
                idat_all.extend_from_slice(cdata);
            }
            b"IEND" => {
                chunks.push((ctype, cdata.to_vec()));
                break;
            }
            _ => {
                chunks.push((ctype, cdata.to_vec()));
            }
        }
    }

    if !is_cgbi {
        return Ok(data.to_vec());
    }

    // Raw deflate decompress (no zlib header in Apple CgBI)
    let mut decoder = DeflateDecoder::new(&idat_all[..]);
    let mut raw = Vec::new();
    decoder.read_to_end(&mut raw)?;

    // Convert BGRA -> RGBA per scanline (4 bytes per pixel + 1 filter byte)
    let stride = (width as usize) * 4 + 1;
    if raw.len() >= stride * (height as usize) {
        for y in 0..(height as usize) {
            let row = &mut raw[y * stride + 1..(y + 1) * stride];
            for px in row.chunks_exact_mut(4) {
                px.swap(0, 2); // B <-> R
            }
        }
    }

    // Recompress with standard zlib header
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(&raw)?;
    let new_idat = encoder.finish()?;

    // Rebuild standard PNG
    let mut out = Vec::from(SIG);
    for (ctype, cdata) in chunks {
        if &ctype == b"IEND" {
            write_png_chunk(&mut out, *b"IDAT", &new_idat);
        }
        write_png_chunk(&mut out, ctype, &cdata);
    }
    Ok(out)
}

fn write_png_chunk(out: &mut Vec<u8>, ctype: [u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(&ctype);
    out.extend_from_slice(data);
    let crc = crc32_png(&ctype, data);
    out.extend_from_slice(&crc.to_be_bytes());
}

fn crc32_png(ctype: &[u8; 4], data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in ctype.iter().chain(data.iter()) {
        crc ^= b as u32;
        for _ in 0..8 {
            if (crc & 1) != 0 {
                crc = (crc >> 1) ^ 0xEDB8_8320;
            } else {
                crc >>= 1;
            }
        }
    }
    !crc
}

pub fn unpack_ipa(ipa_path: &Path, work_dir: &Path) -> Result<PathBuf> {
    let file = File::open(ipa_path).with_context(|| format!("Failed opening {:?}", ipa_path))?;
    let mut archive = ZipArchive::new(file)?;

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i)?;
        let Some(rel_path) = entry.enclosed_name().map(|p| p.to_path_buf()) else {
            continue;
        };
        // Skip macOS archive metadata junk
        if rel_path
            .components()
            .any(|c| c.as_os_str() == "__MACOSX" || c.as_os_str() == ".DS_Store")
        {
            continue;
        }
        let out_path = work_dir.join(&rel_path);
        if entry.is_dir() {
            fs::create_dir_all(&out_path)?;
        } else {
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent)?;
            }
            #[cfg(unix)]
            {
                if let Some(mode) = entry.unix_mode() {
                    if (mode & 0o170000) == 0o120000 {
                        let mut target = String::new();
                        entry.read_to_string(&mut target)?;
                        let target = target.trim();
                        if !target.is_empty() && !target.starts_with('/') {
                            let _ = fs::remove_file(&out_path);
                            let _ = std::os::unix::fs::symlink(target, &out_path);
                            continue;
                        }
                    }
                }
            }
            let mut outfile = File::create(&out_path)?;
            std::io::copy(&mut entry, &mut outfile)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Some(mode) = entry.unix_mode() {
                    let _ = fs::set_permissions(&out_path, fs::Permissions::from_mode(mode));
                }
            }
        }
    }

    find_app_bundle(work_dir)
}

pub fn find_app_bundle(work_dir: &Path) -> Result<PathBuf> {
    let payload = work_dir.join("Payload");
    if !payload.exists() {
        return Err(anyhow!("Payload directory missing after unpacking IPA"));
    }
    for entry in fs::read_dir(&payload)? {
        let entry = entry?;
        let p = entry.path();
        if p.is_dir() && p.extension().and_then(|s| s.to_str()) == Some("app") {
            return Ok(p);
        }
    }
    Err(anyhow!("No .app bundle found inside Payload/"))
}

pub fn patch_app_bundle(
    app_dir: &Path,
    options: &SigningOptions,
    log: &dyn Fn(&str),
) -> Result<(String, String)> {
    // 1. Clean Watch, Extensions, old _CodeSignature
    if options.remove_watch_app {
        let watch = app_dir.join("Watch");
        if watch.exists() {
            fs::remove_dir_all(&watch)?;
            log("Removed Watch/ app bundle");
        }
    }
    for stale in ["Extensions", "_CodeSignature"] {
        let p = app_dir.join(stale);
        if p.exists() {
            let _ = fs::remove_dir_all(&p);
        }
    }

    // 2. Filter PlugIns
    let plugins_dir = app_dir.join("PlugIns");
    if plugins_dir.exists() {
        for entry in fs::read_dir(&plugins_dir)? {
            let entry = entry?;
            let path = entry.path();
            if !path.is_dir() || path.extension().and_then(|s| s.to_str()) != Some("appex") {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            let keep = if options.keep_all_plugins {
                true
            } else {
                options.keep_plugins.iter().any(|k| k == &name)
            };

            if keep {
                let cs = path.join("_CodeSignature");
                if cs.exists() {
                    let _ = fs::remove_dir_all(&cs);
                }
                log(&format!("Keeping plugin: {}", name));
            } else {
                fs::remove_dir_all(&path)?;
                log(&format!("Removed unused plugin: {}", name));
            }
        }
    }

    // 3. Patch Info.plist
    let info_path = app_dir.join("Info.plist");
    let mut info_val = Value::from_file(&info_path).context("Failed reading app Info.plist")?;
    let info = info_val
        .as_dictionary_mut()
        .ok_or_else(|| anyhow!("Info.plist is not a dictionary"))?;

    let orig_bundle_id = get_str(info, "CFBundleIdentifier").unwrap_or_default();
    let final_bundle_id = match options.bundle_id_mode {
        BundleIdMode::PreserveOriginal => orig_bundle_id.clone(),
        BundleIdMode::Custom => {
            let custom_id = options
                .custom_bundle_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    anyhow!(
                        "Custom Bundle ID mode is selected, but Custom Bundle ID is empty. Enter a valid Bundle ID (e.g. com.example.app)."
                    )
                })?;
            if !is_valid_bundle_id(custom_id) {
                return Err(anyhow!(
                    "Invalid Custom Bundle ID '{}'. Use reverse-DNS format with letters, digits, hyphens, and dots (e.g. com.example.app).",
                    custom_id
                ));
            }
            info.insert("CFBundleIdentifier".into(), Value::String(custom_id.to_string()));
            log(&format!("Changed CFBundleIdentifier: {} -> {}", orig_bundle_id, custom_id));
            custom_id.to_string()
        }
    };

    if let Some(new_name) = options.custom_display_name.as_ref().filter(|s| !s.trim().is_empty()) {
        let name = new_name.trim().to_string();
        info.insert("CFBundleDisplayName".into(), Value::String(name.clone()));
        info.insert("CFBundleName".into(), Value::String(name.clone()));
        patch_localized_display_names(app_dir, &name);
        log(&format!("Updated display name -> {}", name));
    }

    if let Some(ver) = options.custom_version.as_ref().filter(|s| !s.trim().is_empty()) {
        info.insert("CFBundleShortVersionString".into(), Value::String(ver.trim().to_string()));
        log(&format!("Updated version -> {}", ver.trim()));
    }

    if let Some(min_ios) = options.custom_min_ios.as_ref().filter(|s| !s.trim().is_empty()) {
        info.insert("MinimumOSVersion".into(), Value::String(min_ios.trim().to_string()));
        log(&format!("Updated MinimumOSVersion -> {}", min_ios.trim()));
    }

    if options.enable_file_sharing {
        info.insert("UIFileSharingEnabled".into(), Value::Boolean(true));
        info.insert("LSSupportsOpeningDocumentsInPlace".into(), Value::Boolean(true));
        log("Enabled Files app sharing (UIFileSharingEnabled)");
    }

    if options.remove_supported_devices && info.contains_key("UISupportedDevices") {
        info.remove("UISupportedDevices");
        log("Removed UISupportedDevices restriction");
    }

    // 4. Optional custom App Icon replacement
    if let Some(icon_path) = options.custom_icon_path.as_ref().filter(|s| !s.trim().is_empty()) {
        replace_app_icon(app_dir, info, Path::new(icon_path))?;
        log(&format!("Replaced App Icon from {}", icon_path));
    }

    let final_display_name = get_str(info, "CFBundleDisplayName")
        .or_else(|| get_str(info, "CFBundleName"))
        .unwrap_or_else(|| "App".into());

    info_val.to_file_binary(&info_path)?;

    // If Custom Bundle ID mode, also update kept plugin bundle ID prefixes so iOS validates them cleanly
    if options.bundle_id_mode == BundleIdMode::Custom && final_bundle_id != orig_bundle_id && plugins_dir.exists() {
        for entry in fs::read_dir(&plugins_dir)? {
            let path = entry?.path();
            let p_info = path.join("Info.plist");
            if p_info.exists() {
                if let Ok(mut pv) = Value::from_file(&p_info) {
                    if let Some(pd) = pv.as_dictionary_mut() {
                        if let Some(old_pid) = get_str(pd, "CFBundleIdentifier") {
                            let suffix = old_pid
                                .strip_prefix(&orig_bundle_id)
                                .unwrap_or(".extension");
                            let new_pid = format!("{}{}", final_bundle_id, suffix);
                            pd.insert("CFBundleIdentifier".into(), Value::String(new_pid));
                            let _ = pv.to_file_binary(&p_info);
                        }
                    }
                }
            }
        }
    }

    Ok((final_bundle_id, final_display_name))
}

pub fn is_valid_bundle_id(id: &str) -> bool {
    let parts: Vec<&str> = id.split('.').collect();
    if parts.len() < 2 {
        return false;
    }
    parts.iter().all(|seg| {
        !seg.is_empty()
            && seg
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            && !seg.starts_with('-')
            && !seg.ends_with('-')
    })
}

fn patch_localized_display_names(app_dir: &Path, new_name: &str) {
    if let Ok(entries) = fs::read_dir(app_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() && path.extension().and_then(|s| s.to_str()) == Some("lproj") {
                let strings_path = path.join("InfoPlist.strings");
                if strings_path.exists() {
                    if let Ok(mut val) = Value::from_file(&strings_path) {
                        if let Some(dict) = val.as_dictionary_mut() {
                            if dict.contains_key("CFBundleDisplayName") {
                                dict.insert("CFBundleDisplayName".into(), Value::String(new_name.to_string()));
                                let _ = val.to_file_binary(&strings_path);
                            }
                        }
                    }
                }
            }
        }
    }
}

fn replace_app_icon(app_dir: &Path, info: &mut Dictionary, icon_src: &Path) -> Result<()> {
    let img = image::open(icon_src).with_context(|| format!("Cannot decode custom icon {:?}", icon_src))?;
    let sizes = [("SignStudioIcon60x60@2x.png", 120u32), ("SignStudioIcon60x60@3x.png", 180u32), ("SignStudioIcon76x76@2x.png", 152u32)];
    for (fname, sz) in sizes {
        let resized = img.resize_exact(sz, sz, image::imageops::FilterType::Lanczos3);
        resized.save(app_dir.join(fname))?;
    }

    let mut primary = Dictionary::new();
    primary.insert(
        "CFBundleIconFiles".into(),
        Value::Array(vec![
            Value::String("SignStudioIcon60x60".into()),
            Value::String("SignStudioIcon76x76".into()),
        ]),
    );
    primary.insert("CFBundleIconName".into(), Value::String("SignStudioIcon".into()));

    let mut icons = Dictionary::new();
    icons.insert("CFBundlePrimaryIcon".into(), Value::Dictionary(primary));
    info.insert("CFBundleIcons".into(), Value::Dictionary(icons.clone()));
    info.insert("CFBundleIcons~ipad".into(), Value::Dictionary(icons));
    Ok(())
}

pub fn package_ipa(work_dir: &Path, out_ipa: &Path) -> Result<()> {
    if let Some(parent) = out_ipa.parent() {
        fs::create_dir_all(parent)?;
    }
    let file = File::create(out_ipa)?;
    let mut zip = ZipWriter::new(file);
    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .compression_level(Some(1));

    let payload_dir = work_dir.join("Payload");
    for entry in WalkDir::new(&payload_dir) {
        let entry = entry?;
        let path = entry.path();
        if let Some(fname) = path.file_name().and_then(|s| s.to_str()) {
            if fname == ".DS_Store" || fname.starts_with("._") {
                continue;
            }
        }
        let rel = path.strip_prefix(work_dir)?;
        let zip_name = rel.to_string_lossy().replace('\\', "/");

        if path.is_dir() {
            let dir_name = if zip_name.ends_with('/') {
                zip_name
            } else {
                format!("{}/", zip_name)
            };
            zip.add_directory(dir_name, options)?;
        } else {
            let meta = fs::symlink_metadata(path)?;
            #[cfg(unix)]
            if meta.file_type().is_symlink() {
                if let Ok(target) = fs::read_link(path) {
                    let link_opts = options.unix_permissions(0o120755);
                    zip.start_file(zip_name, link_opts)?;
                    zip.write_all(target.to_string_lossy().as_bytes())?;
                    continue;
                }
            }
            let mut file_opts = options;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                file_opts = file_opts.unix_permissions(meta.permissions().mode());
            }
            zip.start_file(zip_name, file_opts)?;
            let mut f = File::open(path)?;
            std::io::copy(&mut f, &mut zip)?;
        }
    }
    zip.finish()?;
    Ok(())
}
