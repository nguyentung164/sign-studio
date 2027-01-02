use crate::models::{HookFramework, TweakItem};
use anyhow::{anyhow, ensure, Context, Result};
use std::collections::HashSet;
use flate2::read::GzDecoder;
use goblin::mach::{constants::cputype::CPU_TYPE_ARM64, header::MH_DYLIB};
use plist::Value;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use tar::Archive as TarArchive;
use walkdir::WalkDir;
use xz2::read::XzDecoder;
use zip::ZipArchive;

const MAX_TWEAK_BYTES: u64 = 512 * 1024 * 1024;
const MH_MAGIC_64: u32 = 0xfeed_facf;
const FAT_MAGIC: u32 = 0xcafe_babe;
const FAT_CIGAM: u32 = 0xbeba_feca;
const LC_LOAD_DYLIB: u32 = 0x0000_000c;
const LC_LOAD_WEAK_DYLIB: u32 = 0x8000_0018;
const LC_REEXPORT_DYLIB: u32 = 0x8000_001f;
const LC_RPATH: u32 = 0x8000_001c;
const LC_SEGMENT_64: u32 = 0x0000_0019;

const LEGACY_SUBSTRATE_PATHS: &[&str] = &[
    "/Library/Frameworks/CydiaSubstrate.framework/CydiaSubstrate",
    "/usr/lib/libsubstrate.dylib",
    "/usr/lib/substrate/SubstrateInserter.dylib",
    "@executable_path/Frameworks/CydiaSubstrate.framework/CydiaSubstrate",
    "@loader_path/CydiaSubstrate.framework/CydiaSubstrate",
    "@rpath/CydiaSubstrate.framework/CydiaSubstrate",
    "@rpath/ElleKit.framework/ElleKit",
    "@rpath/Substitute.framework/Substitute",
    "/usr/lib/libsubstitute.dylib",
    "/usr/lib/libellekit.dylib",
];

pub struct InjectionResult {
    pub injected_dylibs: Vec<String>,
    pub copied_bundles: Vec<String>,
    pub copied_extensions: Vec<String>,
    /// Libraries the injected tweaks need at launch but the app does not contain.
    pub missing_libraries: Vec<String>,
}

/// Pure-Rust tweak injector: extracts .deb / .zip / .dylib / .framework, copies assets,
/// rewrites Substrate paths, embeds chosen hooking framework, and patches LC_LOAD_DYLIB into Mach-O.
pub fn inject_tweaks(
    app_dir: &Path,
    tweaks: &[TweakItem],
    hook_framework: &HookFramework,
    sideload_spoofer: bool,
    frameworks_cache_dir: &Path,
    include_extensions: bool,
    log: &dyn Fn(&str),
) -> Result<InjectionResult> {
    let (result, loads) = stage_tweaks(
        app_dir, tweaks, hook_framework, sideload_spoofer, frameworks_cache_dir,
        include_extensions, log, None,
    )?;
    if !loads.is_empty() {
        let main_exec_path = find_main_executable(app_dir)?;
        let mut data = fs::read(&main_exec_path)?;
        apply_loads(&mut data, &loads)?;
        fs::write(&main_exec_path, data)?;
        for load in &loads {
            log(&format!("Injected LC_LOAD_DYLIB -> {load}"));
        }
    }
    let shared: Vec<String> = tweaks.iter()
        .filter(|tweak| tweak.loads_in_extensions() && tweak.path.to_ascii_lowercase().ends_with(".dylib"))
        .filter_map(|tweak| Some(format!("@rpath/{}", Path::new(&tweak.path).file_name()?.to_string_lossy())))
        .collect();
    if !shared.is_empty() {
        inject_into_extensions(app_dir, &shared, log)?;
    }
    Ok(result)
}

/// Extensions run as separate processes, so a fix loaded by the app alone does not reach them.
fn inject_into_extensions(app_dir: &Path, loads: &[String], log: &dyn Fn(&str)) -> Result<()> {
    let plugins = app_dir.join("PlugIns");
    if !plugins.is_dir() {
        return Ok(());
    }
    for entry in fs::read_dir(&plugins)? {
        let path = entry?.path();
        if !path.is_dir() || path.extension().is_none_or(|ext| ext != "appex") {
            continue;
        }
        let binary = find_main_executable(&path)?;
        let mut data = fs::read(&binary)?;
        for (offset, size) in find_macho_slices(&data)? {
            let slice = &mut data[offset..offset + size];
            insert_load_command_64(slice, LC_RPATH, "@executable_path/../../Frameworks", false)?;
            for load in loads {
                insert_load_command_64(slice, LC_LOAD_DYLIB, load, true)
                    .with_context(|| format!("Failed injecting {load} into {}", path.display()))?;
            }
        }
        fs::write(&binary, data)?;
        log(&format!("Injected {} into {}", loads.join(", "), path.file_name().unwrap_or_default().to_string_lossy()));
    }
    Ok(())
}

fn apply_loads(data: &mut [u8], loads: &[String]) -> Result<()> {
    for (offset, size) in find_macho_slices(data)? {
        let slice = &mut data[offset..offset + size];
        insert_load_command_64(slice, LC_RPATH, "@executable_path/Frameworks", false)?;
        for path in loads {
            insert_load_command_64(slice, LC_LOAD_DYLIB, path, true)
                .with_context(|| format!("Failed injecting {path}"))?;
        }
    }
    Ok(())
}

/// Stage only the selected tweaks, not the whole IPA, before reserving Apple
/// resources. Resolve dependencies against both the staging area and IPA.
pub(crate) fn validate_tweaks(
    options: &crate::models::SigningOptions,
    ipa_files: &HashSet<&str>,
    cache: &Path,
    executable: &mut [u8],
) -> Result<()> {
    let staging = tempfile::tempdir()?;
    let (result, loads) = stage_tweaks(
        staging.path(), &options.tweaks, &options.hook_framework, options.sideload_spoofer,
        cache, options.keep_all_plugins, &|_| {}, Some(ipa_files),
    )?;
    ensure!(result.copied_extensions.is_empty(),
        "Build the IPA with these extensions before provisioning: {}", result.copied_extensions.join(", "));
    ensure!(result.missing_libraries.is_empty(),
        "Missing tweak dependencies: {}", result.missing_libraries.join(", "));
    if !loads.is_empty() { apply_loads(executable, &loads)?; }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn stage_tweaks(
    app_dir: &Path,
    tweaks: &[TweakItem],
    hook_framework: &HookFramework,
    sideload_spoofer: bool,
    frameworks_cache_dir: &Path,
    include_extensions: bool,
    log: &dyn Fn(&str),
    ipa_files: Option<&HashSet<&str>>,
) -> Result<(InjectionResult, Vec<String>)> {
    let mut result = InjectionResult {
        injected_dylibs: Vec::new(),
        copied_bundles: Vec::new(),
        copied_extensions: Vec::new(),
        missing_libraries: Vec::new(),
    };

    if tweaks.is_empty() && !sideload_spoofer {
        return Ok((result, Vec::new()));
    }

    let frameworks_dir = app_dir.join("Frameworks");
    fs::create_dir_all(&frameworks_dir)?;

    let mut dylibs_to_load: Vec<String> = Vec::new();
    let mut needs_substrate = false;

    let temp_extract = tempfile::tempdir()?;

    // 1. Extract and collect tweak payloads
    for (idx, tweak) in tweaks.iter().enumerate() {
        let src = Path::new(&tweak.path);
        ensure!(!src.is_symlink(), "Symbolic links are not supported: {}", tweak.name);
        if src.is_file() {
            ensure!(src.metadata()?.len() <= MAX_TWEAK_BYTES, "Tweak is too large: {}", tweak.name);
        }
        if !src.exists() {
            return Err(anyhow!("Tweak file not found: {}", tweak.path));
        }
        let ext = src
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_lowercase();

        let before = result.injected_dylibs.len() + result.copied_bundles.len() + result.copied_extensions.len();
        log(&format!("Processing tweak: {} ({})", tweak.name, ext));

        match ext.as_str() {
            "dylib" => {
                let fname = src
                    .file_name()
                    .ok_or_else(|| anyhow!("Invalid dylib filename"))?
                    .to_string_lossy()
                    .to_string();
                let dst = frameworks_dir.join(&fname);
                fs::copy(src, &dst)?;
                if binary_references_substrate(&dst).unwrap_or(false) {
                    needs_substrate = true;
                }
                dylibs_to_load.push(format!("@rpath/{}", fname));
                result.injected_dylibs.push(fname);
            }
            "framework" => {
                let fname = src
                    .file_name()
                    .ok_or_else(|| anyhow!("Invalid framework name"))?
                    .to_string_lossy()
                    .to_string();
                let dst = frameworks_dir.join(&fname);
                copy_dir_recursive(src, &dst)?;
                let stem = src.file_stem().and_then(|s| s.to_str()).unwrap_or(&fname);
                if binary_references_substrate(&dst.join(stem)).unwrap_or(false) {
                    needs_substrate = true;
                }
                dylibs_to_load.push(format!("@rpath/{}/{}", fname, stem));
                result.injected_dylibs.push(fname);
            }
            "deb" => {
                let sub = temp_extract.path().join(format!("deb_{}", idx));
                fs::create_dir_all(&sub)?;
                extract_deb(src, &sub)?;
                collect_extracted_tweak_dir(
                    &sub,
                    app_dir,
                    &frameworks_dir,
                    include_extensions,
                    &mut dylibs_to_load,
                    &mut needs_substrate,
                    &mut result,
                    log,
                )?;
            }
            "zip" => {
                let sub = temp_extract.path().join(format!("zip_{}", idx));
                fs::create_dir_all(&sub)?;
                extract_zip_dir(src, &sub)?;
                collect_extracted_tweak_dir(
                    &sub,
                    app_dir,
                    &frameworks_dir,
                    include_extensions,
                    &mut dylibs_to_load,
                    &mut needs_substrate,
                    &mut result,
                    log,
                )?;
            }
            _ => {
                anyhow::bail!("Unsupported tweak format: {}", tweak.name);
            }
        }
        let after = result.injected_dylibs.len() + result.copied_bundles.len() + result.copied_extensions.len();
        ensure!(after > before, "No usable libraries, bundles or selected extensions in {}", tweak.name);
    }

    // 2. Embed chosen hooking runtime framework if cached/available & rewrite substrate paths
    let effective_hook = match hook_framework {
        HookFramework::Auto => {
            if needs_substrate {
                HookFramework::ElleKit
            } else {
                HookFramework::None
            }
        }
        other => other.clone(),
    };

    let target_substrate_rpath: Option<&str> = match effective_hook {
        HookFramework::None => None,
        HookFramework::ElleKit | HookFramework::Auto => {
            if let Some(fw) = find_cached_framework(frameworks_cache_dir, "ElleKit.framework")
                .or_else(|| find_cached_framework(frameworks_cache_dir, "CydiaSubstrate.framework"))
            {
                let name = fw.file_name().unwrap().to_string_lossy().to_string();
                let dst = frameworks_dir.join(&name);
                if !dst.exists() {
                    copy_dir_recursive(&fw, &dst)?;
                    log(&format!("Embedded runtime hooking framework: {}", name));
                }
                if name == "ElleKit.framework" {
                    Some("@rpath/ElleKit.framework/ElleKit")
                } else {
                    Some("@rpath/CydiaSubstrate.framework/CydiaSubstrate")
                }
            } else {
                log("Note: ElleKit.framework not yet cached locally — rewriting Substrate paths to @rpath/CydiaSubstrate.framework/CydiaSubstrate");
                Some("@rpath/CydiaSubstrate.framework/CydiaSubstrate")
            }
        }
        HookFramework::CydiaSubstrate => {
            if let Some(fw) = find_cached_framework(frameworks_cache_dir, "CydiaSubstrate.framework") {
                let dst = frameworks_dir.join("CydiaSubstrate.framework");
                if !dst.exists() {
                    copy_dir_recursive(&fw, &dst)?;
                    log("Embedded runtime hooking framework: CydiaSubstrate.framework");
                }
            }
            Some("@rpath/CydiaSubstrate.framework/CydiaSubstrate")
        }
        HookFramework::Substitute => {
            if let Some(fw) = find_cached_framework(frameworks_cache_dir, "Substitute.framework")
                .or_else(|| find_cached_framework(frameworks_cache_dir, "CydiaSubstrate.framework"))
            {
                let name = fw.file_name().unwrap().to_string_lossy().to_string();
                let dst = frameworks_dir.join(&name);
                if !dst.exists() {
                    copy_dir_recursive(&fw, &dst)?;
                    log(&format!("Embedded runtime hooking framework: {}", name));
                }
                if name == "Substitute.framework" {
                    Some("@rpath/Substitute.framework/Substitute")
                } else {
                    Some("@rpath/CydiaSubstrate.framework/CydiaSubstrate")
                }
            } else {
                Some("@rpath/CydiaSubstrate.framework/CydiaSubstrate")
            }
        }
    };

    if let Some(new_sub_path) = target_substrate_rpath {
        for dylib_name in &result.injected_dylibs {
            let mut dylib_path = frameworks_dir.join(dylib_name);
            if let Some(stem) = dylib_name.strip_suffix(".framework").filter(|_| dylib_path.is_dir()) {
                dylib_path.push(stem);
            }
            if dylib_path.is_file() {
                let rewritten = rewrite_macho_dylib_paths(&dylib_path, LEGACY_SUBSTRATE_PATHS, new_sub_path)
                    .with_context(|| format!("Cannot patch {dylib_name}"))?;
                if rewritten > 0 {
                    log(&format!("Patched {rewritten} substrate reference(s) in {dylib_name} -> {new_sub_path}"));
                }
            }
        }
    }

    // 3. Optional Sideload Spoofer dylib if cached in frameworks_cache_dir
    if sideload_spoofer {
        let spoofer = frameworks_cache_dir.join("SideloadSpoofer.dylib");
        if spoofer.exists() {
            let dst = frameworks_dir.join("SideloadSpoofer.dylib");
            fs::copy(&spoofer, &dst)?;
            dylibs_to_load.push("@rpath/SideloadSpoofer.dylib".into());
            result.injected_dylibs.push("SideloadSpoofer.dylib".into());
            log("Injected SideloadSpoofer.dylib");
        } else {
            anyhow::bail!("SideloadSpoofer.dylib is missing. Import it or disable Sideload Spoofer.");
        }
    }

    if let Some(files) = ipa_files {
        let mut injected = HashSet::new();
        for name in &result.injected_dylibs {
            let base = format!("Frameworks/{name}");
            let mut binary = frameworks_dir.join(name);
            let mut entry = base;
            if let Some(stem) = name.strip_suffix(".framework") {
                binary.push(stem);
                entry.push('/');
                entry.push_str(stem);
            }
            ensure!(!files.contains(entry.as_str()) && injected.insert(name.to_lowercase()),
                "Duplicate library in tweak or IPA: {name}");
            validate_dylib(&binary).with_context(|| format!("Incompatible tweak {name}"))?;
        }
    }
    result.missing_libraries = missing_libraries(&frameworks_dir, &result.injected_dylibs, ipa_files)?;
    if !result.missing_libraries.is_empty() {
        log(&format!("Warning: the app will not open without {}", result.missing_libraries.join(", ")));
    }
    Ok((result, dylibs_to_load))
}

fn validate_dylib(binary: &Path) -> Result<()> {
    let data = fs::read(binary)?;
    for (offset, size) in find_macho_slices(&data)? {
        let slice = &data[offset..offset + size];
        if slice[4..8] != CPU_TYPE_ARM64.to_le_bytes() { continue; }
        let (encrypted, _) = crate::ipa::inspect_library(slice)?;
        ensure!(!encrypted, "Encrypted library: {}", binary.display());
        return Ok(());
    }
    anyhow::bail!("No ARM64 slice in {}", binary.display())
}

fn missing_libraries(frameworks_dir: &Path, injected: &[String], ipa_files: Option<&HashSet<&str>>) -> Result<Vec<String>> {
    let mut missing = Vec::new();
    for name in injected {
        let mut binary = frameworks_dir.join(name);
        if let Some(stem) = name.strip_suffix(".framework") {
            binary.push(stem);
        }
        let data = fs::read(&binary).with_context(|| format!("Missing library executable: {name}"))?;
        let slices = find_macho_slices(&data).with_context(|| format!("Invalid library: {name}"))?;
        for (offset, size) in slices {
            for library in required_libraries(&data[offset..offset + size])? {
                // Swift runtime libraries ship with iOS. Jailbreak folders do not exist on a stock device.
                let relative = library.strip_prefix("@rpath/").filter(|path| !path.starts_with("libswift"));
                let absent = relative.is_some_and(|path| !frameworks_dir.join(path).is_file()
                    && !ipa_files.is_some_and(|files| files.contains(format!("Frameworks/{path}").as_str())))
                    || library.starts_with("/Library/") || library.starts_with("/var/jb/");
                let label = library.split('/').find(|part| part.ends_with(".framework"))
                    .or(library.rsplit('/').next()).unwrap_or(&library).to_owned();
                if absent && !missing.contains(&label) {
                    missing.push(label);
                }
            }
        }
    }
    Ok(missing)
}

/// Paths of the non-weak dynamic libraries a 64-bit Mach-O slice loads.
fn required_libraries(slice: &[u8]) -> Result<Vec<String>> {
    const LC_LOAD_DYLIB: u32 = 0xc;
    const LC_REEXPORT_DYLIB: u32 = 0x8000_001f;
    let word = |at: usize| -> Result<u32> {
        let bytes = slice.get(at..at + 4).context("Truncated Mach-O load commands")?;
        Ok(u32::from_le_bytes(bytes.try_into()?))
    };
    let mut libraries = Vec::new();
    let mut cursor = 32;
    for _ in 0..word(16)? {
        let (command, size) = (word(cursor)?, word(cursor + 4)? as usize);
        let bytes = slice.get(cursor..cursor + size).filter(|_| size >= 8).context("Invalid Mach-O load command")?;
        if matches!(command, LC_LOAD_DYLIB | LC_REEXPORT_DYLIB) {
            let name = bytes.get(word(cursor + 8)? as usize..).and_then(read_cstr);
            libraries.extend(name);
        }
        cursor += size;
    }
    Ok(libraries)
}

fn find_cached_framework(cache_dir: &Path, name: &str) -> Option<PathBuf> {
    let p = cache_dir.join(name);
    if p.exists() {
        Some(p)
    } else {
        None
    }
}

fn find_main_executable(app_dir: &Path) -> Result<PathBuf> {
    let info_val = Value::from_file(app_dir.join("Info.plist"))?;
    let exec_name = info_val
        .as_dictionary()
        .and_then(|d| d.get("CFBundleExecutable"))
        .and_then(|v| v.as_string())
        .ok_or_else(|| anyhow!("CFBundleExecutable missing in Info.plist"))?;
    crate::ipa::validate_component(exec_name)?;
    let exec_path = app_dir.join(exec_name);
    if !exec_path.exists() {
        return Err(anyhow!("Main executable not found: {:?}", exec_path));
    }
    Ok(exec_path)
}

fn extract_deb(deb_path: &Path, out_dir: &Path) -> Result<()> {
    unpack_deb(deb_path, out_dir, MAX_TWEAK_BYTES)
}

fn unpack_deb(deb_path: &Path, out_dir: &Path, limit: u64) -> Result<()> {
    let file = File::open(deb_path)?;
    let mut archive = ar::Archive::new(file);
    while let Some(entry_res) = archive.next_entry() {
        let mut entry = entry_res?;
        let name = String::from_utf8_lossy(entry.header().identifier()).to_string();
        if !name.starts_with("data.tar") {
            continue;
        }
        let mut bytes = Vec::new();
        if entry.header().size() > limit {
            return Err(anyhow!("Tweak archive exceeds the inspection limit."));
        }
        entry.read_to_end(&mut bytes)?;

        if name.ends_with(".gz") {
            let dec = GzDecoder::new(&bytes[..]);
            extract_tar(dec, out_dir, limit)?;
        } else if name.ends_with(".xz") || name.ends_with(".lzma") {
            // .lzma packages use the older container, which the plain xz decoder rejects.
            let dec = XzDecoder::new_stream(&bytes[..], xz2::stream::Stream::new_auto_decoder(512 * 1024 * 1024, 0)?);
            extract_tar(dec, out_dir, limit)?;
        } else if name.ends_with(".zst") {
            let dec = ruzstd::StreamingDecoder::new(&bytes[..])
                .map_err(|e| anyhow!("zstd decode error: {:?}", e))?;
            extract_tar(dec, out_dir, limit)?;
        } else {
            extract_tar(&bytes[..], out_dir, limit)?;
        }
        return Ok(());
    }
    Err(anyhow!("No data.tar.* member found in .deb archive"))
}

fn extract_tar(reader: impl Read, out_dir: &Path, limit: u64) -> Result<()> {
    let mut archive = TarArchive::new(reader.take(limit + 1));
    let mut remaining = limit;
    for (index, item) in archive.entries()?.enumerate() {
        ensure!(index < 16_384, "Too many files in tweak");
        let mut item = item?;
        let kind = item.header().entry_type();
        ensure!(kind.is_file() || kind.is_dir(), "Links and special files are not supported in tweaks");
        remaining = remaining.checked_sub(item.size()).context("Tweak exceeds extraction size limit")?;
        let path = item.path()?;
        for part in path.components() {
            match part {
                std::path::Component::Normal(component) =>
                    crate::ipa::validate_component(component.to_str().context("Invalid tweak filename")?)?,
                std::path::Component::CurDir => (),
                _ => anyhow::bail!("Unsafe tweak path: {}", path.display()),
            }
        }
        ensure!(item.unpack_in(out_dir)?, "Unsafe tweak archive path");
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn packages_compressed_with_xz_and_lzma_are_extracted() -> Result<()> {
    use std::io::Write;
    let mut tar = tar::Builder::new(Vec::new());
    let mut header = tar::Header::new_gnu();
    header.set_size(5);
    header.set_mode(0o644);
    header.set_cksum();
    tar.append_data(&mut header, "Library/tweak.txt", &b"hello"[..])?;
    let tar = tar.into_inner()?;
    for (name, stream) in [("data.tar.xz", xz2::stream::Stream::new_easy_encoder(6, xz2::stream::Check::Crc64)?),
        ("data.tar.lzma", xz2::stream::Stream::new_lzma_encoder(&xz2::stream::LzmaOptions::new_preset(6)?)?)] {
        let mut encoder = xz2::write::XzEncoder::new_stream(Vec::new(), stream);
        encoder.write_all(&tar)?;
        let data = encoder.finish()?;
        let dir = tempfile::tempdir()?;
        let package = dir.path().join("tweak.deb");
        let mut archive = ar::Builder::new(File::create(&package)?);
        archive.append(&ar::Header::new(name.into(), data.len() as u64), &data[..])?;
        drop(archive);
        let output = dir.path().join("out");
        fs::create_dir_all(&output)?;
        extract_deb(&package, &output).with_context(|| name.to_owned())?;
        assert_eq!(fs::read(output.join("Library/tweak.txt"))?, b"hello");
    }
    Ok(())
}

pub fn inspect_tweak_runtime(tweaks: &[TweakItem]) -> Result<bool> {
    const INSPECTION_LIMIT: u64 = 128 * 1024 * 1024;
    let mut needed = false;
    for tweak in tweaks {
        let path = Path::new(&tweak.path);
        let ext = path.extension().and_then(|value| value.to_str()).unwrap_or_default().to_ascii_lowercase();
        if ext == "dylib" {
            needed |= inspect_runtime_binary(path, INSPECTION_LIMIT)?;
            continue;
        }
        let staging = tempfile::tempdir()?;
        let root = match ext.as_str() {
            "deb" => {
                unpack_deb(path, staging.path(), INSPECTION_LIMIT)?;
                staging.path()
            }
            "zip" => {
                let mut archive = ZipArchive::new(File::open(path)?)?;
                if archive.len() > 4096 {
                    return Err(anyhow!("Too many entries to inspect the tweak archive."));
                }
                extract_zip_archive(&mut archive, staging.path(), INSPECTION_LIMIT)?;
                staging.path()
            }
            "framework" => path,
            _ => continue,
        };
        let mut remaining = INSPECTION_LIMIT;
        for entry in WalkDir::new(root).into_iter().filter_entry(|entry| {
            let name = entry.file_name().to_string_lossy();
            name != "__MACOSX" && !name.starts_with("._")
        }) {
            let entry = entry?;
            let path = entry.path();
            let framework_executable = path.parent().is_some_and(|parent| {
                parent.extension().is_some_and(|ext| ext == "framework") && parent.file_stem() == path.file_name()
            });
            if entry.file_type().is_file() && (framework_executable || path.extension().is_some_and(|ext| ext == "dylib")) {
                let size = entry.metadata()?.len();
                needed |= inspect_runtime_binary(path, remaining)?;
                remaining = remaining.saturating_sub(size);
            }
        }
    }
    Ok(needed)
}

fn inspect_runtime_binary(path: &Path, limit: u64) -> Result<bool> {
    let mut bytes = Vec::new();
    File::open(path)?.take(limit.saturating_add(1)).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(anyhow!("Tweak binary exceeds the inspection limit."));
    }
    for (offset, size) in find_macho_slices(&bytes)? {
        let slice = &bytes[offset..offset + size];
        let count = u32::from_le_bytes(slice[16..20].try_into()?);
        let mut rest = &slice[32..];
        for _ in 0..count {
            let header = rest.get(..8).context("Incomplete Mach-O load command")?;
            let kind = u32::from_le_bytes(header[..4].try_into()?);
            let size = u32::from_le_bytes(header[4..].try_into()?) as usize;
            let command = rest.get(..size).filter(|_| size >= 8).context("Invalid Mach-O load command size")?;
            if matches!(kind, LC_LOAD_DYLIB | LC_LOAD_WEAK_DYLIB | LC_REEXPORT_DYLIB) {
                let offset = u32::from_le_bytes(command.get(8..12).context("Invalid dylib load command")?.try_into()?) as usize;
                let path = command.get(offset..).context("Invalid dylib path offset")?;
                let path = path.split(|byte| *byte == 0).next().unwrap_or_default();
                if LEGACY_SUBSTRATE_PATHS.iter().any(|known| known.as_bytes() == path)
                    || [b"/ElleKit.framework/ElleKit".as_slice(), b"/CydiaSubstrate.framework/CydiaSubstrate", b"/Substitute.framework/Substitute"].iter().any(|name| path.ends_with(name))
                {
                    return Ok(true);
                }
            }
            rest = &rest[size..];
        }
    }
    Ok(false)
}

fn extract_zip_dir(zip_path: &Path, out_dir: &Path) -> Result<()> {
    let mut archive = ZipArchive::new(File::open(zip_path)?)?;
    extract_zip_archive(&mut archive, out_dir, MAX_TWEAK_BYTES)
}

fn extract_zip_archive(
    archive: &mut ZipArchive<File>,
    out_dir: &Path,
    limit: u64,
) -> Result<()> {
    let size = crate::ipa::validate_archive(archive, limit)?;
    crate::ipa::check_space(out_dir, size)?;
    for i in 0..archive.len() {
        let entry = archive.by_index(i)?;
        let rel = entry.enclosed_name().context("Unsafe ZIP entry")?;
        let target = out_dir.join(rel);
        if entry.is_dir() {
            fs::create_dir_all(&target)?;
        } else {
            if let Some(p) = target.parent() {
                fs::create_dir_all(p)?;
            }
            let mut out = File::create_new(&target)?;
            let expected = entry.size();
            let written = std::io::copy(&mut entry.take(expected + 1), &mut out)?;
            ensure!(written == expected, "Invalid ZIP entry length");
        }
    }
    Ok(())
}

pub fn import_runtime_zip(zip_path: &Path, cache_dir: &Path) -> Result<String> {
    let mut archive = ZipArchive::new(File::open(zip_path)?)?;
    const MAX_BYTES: u64 = 64 * 1024 * 1024;
    if archive.len() > 2048 {
        return Err(anyhow!(
            "Runtime ZIP must expand to at most 64 MiB and contain at most 2,048 entries."
        ));
    }

    let staging = tempfile::tempdir_in(cache_dir)?;
    extract_zip_archive(&mut archive, staging.path(), MAX_BYTES)?;
    let mut runtime = None;
    for entry in WalkDir::new(staging.path())
        .into_iter()
        .filter_entry(|e| e.file_name() != "__MACOSX")
    {
        let entry = entry?;
        let Some(name @ ("ElleKit.framework" | "CydiaSubstrate.framework" | "Substitute.framework")) =
            entry.file_name().to_str()
        else {
            continue;
        };
        if entry.file_type().is_dir()
            && runtime.replace((name.to_owned(), entry.into_path())).is_some()
        {
            return Err(anyhow!("Choose a ZIP containing only one supported runtime framework."));
        }
    }
    let (name, path) = runtime.ok_or_else(|| anyhow!(
        "The ZIP must contain an ElleKit.framework, CydiaSubstrate.framework, or Substitute.framework folder."
    ))?;
    let executable = path.join(name.trim_end_matches(".framework"));
    let data = fs::read(&executable).context("The runtime framework is missing its executable")?;
    let has_arm64_dylib = find_macho_slices(&data).is_ok_and(|slices| {
        slices.iter().any(|&(offset, _)| {
            data[offset + 4..offset + 8] == CPU_TYPE_ARM64.to_le_bytes()
                && data[offset + 12..offset + 16] == MH_DYLIB.to_le_bytes()
        })
    });
    if !has_arm64_dylib {
        return Err(anyhow!("The runtime framework must contain an arm64 Mach-O dynamic library."));
    }
    let destination = cache_dir.join(&name);
    if destination.exists() {
        return Err(anyhow!("{} is already present in the runtime cache.", name));
    }
    fs::rename(path, destination)?;
    Ok(name)
}

#[allow(clippy::too_many_arguments)]
fn collect_extracted_tweak_dir(
    extracted_root: &Path,
    app_dir: &Path,
    frameworks_dir: &Path,
    include_extensions: bool,
    dylibs_to_load: &mut Vec<String>,
    needs_substrate: &mut bool,
    result: &mut InjectionResult,
    log: &dyn Fn(&str),
) -> Result<()> {
    let mut visited_dirs: Vec<PathBuf> = Vec::new();

    for entry in WalkDir::new(extracted_root) {
        let entry = entry?;
        let path = entry.path();
        if path
            .components()
            .any(|c| c.as_os_str() == "__MACOSX" || c.as_os_str() == ".DS_Store")
        {
            continue;
        }
        if visited_dirs.iter().any(|d| path.starts_with(d) && path != d.as_path()) {
            continue;
        }
        let ext = path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_lowercase();

        if path.is_dir() && ext == "framework" {
            visited_dirs.push(path.to_path_buf());
            let name = path.file_name().unwrap().to_string_lossy().to_string();
            let dst = frameworks_dir.join(&name);
            copy_dir_recursive(path, &dst)?;
            let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or(&name);
            if binary_references_substrate(&dst.join(stem)).unwrap_or(false) {
                *needs_substrate = true;
            }
            let load = format!("@rpath/{}/{}", name, stem);
            if !dylibs_to_load.contains(&load) {
                dylibs_to_load.push(load);
            }
            result.injected_dylibs.push(name.clone());
            log(&format!("Extracted framework: {}", name));
        } else if path.is_dir() && ext == "bundle" {
            visited_dirs.push(path.to_path_buf());
            let name = path.file_name().unwrap().to_string_lossy().to_string();
            let dst = app_dir.join(&name);
            copy_dir_recursive(path, &dst)?;
            result.copied_bundles.push(name.clone());
            log(&format!("Copied resource bundle: {}", name));
        } else if path.is_dir() && ext == "appex" {
            visited_dirs.push(path.to_path_buf());
            if !include_extensions { continue; }
            let name = path.file_name().unwrap().to_string_lossy().to_string();
            let plugins_dir = app_dir.join("PlugIns");
            fs::create_dir_all(&plugins_dir)?;
            let dst = plugins_dir.join(&name);
            copy_dir_recursive(path, &dst)?;
            result.copied_extensions.push(name.clone());
            log(&format!("Added extension plugin: {}", name));
        } else if path.is_file() && ext == "dylib" {
            let name = path.file_name().unwrap().to_string_lossy().to_string();
            if name.starts_with("._") {
                continue;
            }
            let dst = frameworks_dir.join(&name);
            fs::copy(path, &dst)?;
            if binary_references_substrate(&dst).unwrap_or(false) {
                *needs_substrate = true;
            }
            let load = format!("@rpath/{}", name);
            if !dylibs_to_load.contains(&load) {
                dylibs_to_load.push(load);
            }
            result.injected_dylibs.push(name.clone());
            log(&format!("Extracted dylib: {}", name));
        }
    }
    Ok(())
}

pub fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<()> {
    if dst.exists() {
        fs::remove_dir_all(dst)?;
    }
    fs::create_dir_all(dst)?;
    let mut remaining = MAX_TWEAK_BYTES;
    for entry in WalkDir::new(src).follow_root_links(false) {
        let entry = entry?;
        ensure!(entry.file_type().is_dir() || entry.file_type().is_file(), "Unsafe file: {}", entry.path().display());
        if entry.file_type().is_file() {
            remaining = remaining.checked_sub(entry.metadata()?.len()).context("Framework exceeds size limit")?;
        }
        let rel = entry.path().strip_prefix(src)?;
        let target = dst.join(rel);
        if entry.path().is_dir() {
            fs::create_dir_all(&target)?;
        } else {
            if let Some(p) = target.parent() {
                fs::create_dir_all(p)?;
            }
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

fn binary_references_substrate(path: &Path) -> Result<bool> {
    inspect_runtime_binary(path, 128 * 1024 * 1024)
}

/// Pure-Rust Mach-O load command injector (supports thin 64-bit & Fat/Universal binaries).
#[cfg(test)]
pub fn insert_macho_load_dylib(binary_path: &Path, dylib_path: &str) -> Result<()> {
    let mut data = fs::read(binary_path)?;
    let slices = find_macho_slices(&data)?;
    for (offset, size) in slices {
        let slice = &mut data[offset..offset + size];
        insert_load_command_64(slice, LC_LOAD_DYLIB, dylib_path, true)?;
    }
    fs::write(binary_path, data)?;
    Ok(())
}

#[cfg(test)]
pub fn ensure_macho_rpath(binary_path: &Path, rpath: &str) -> Result<()> {
    let mut data = fs::read(binary_path)?;
    let slices = find_macho_slices(&data)?;
    for (offset, size) in slices {
        let slice = &mut data[offset..offset + size];
        insert_load_command_64(slice, LC_RPATH, rpath, false)?;
    }
    fs::write(binary_path, data)?;
    Ok(())
}

pub fn rewrite_macho_dylib_paths(
    binary_path: &Path,
    old_paths: &[&str],
    new_path: &str,
) -> Result<usize> {
    let mut data = fs::read(binary_path)?;
    let slices = find_macho_slices(&data)?;
    let mut total_rewritten = 0usize;

    for (offset, size) in slices {
        let slice = &mut data[offset..offset + size];
        total_rewritten += rewrite_slice_dylib_paths(slice, old_paths, new_path)?;
    }

    if total_rewritten > 0 {
        fs::write(binary_path, data)?;
    }
    Ok(total_rewritten)
}

fn find_macho_slices(data: &[u8]) -> Result<Vec<(usize, usize)>> {
    if data.len() < 32 {
        return Err(anyhow!("Mach-O binary too small"));
    }
    let magic_le = u32::from_le_bytes(data[0..4].try_into()?);
    let magic_be = u32::from_be_bytes(data[0..4].try_into()?);

    if magic_le == MH_MAGIC_64 {
        return Ok(vec![(0, data.len())]);
    }
    if magic_be == FAT_MAGIC || magic_le == FAT_CIGAM {
        let nfat = u32::from_be_bytes(data[4..8].try_into()?) as usize;
        ensure!((1..=64).contains(&nfat) && 8 + nfat * 20 <= data.len(), "Invalid FAT header");
        let mut slices = Vec::new();
        for i in 0..nfat {
            let entry_off = 8 + i * 20;
            if entry_off + 20 > data.len() {
                break;
            }
            let off = u32::from_be_bytes(data[entry_off + 8..entry_off + 12].try_into()?) as usize;
            let sz = u32::from_be_bytes(data[entry_off + 12..entry_off + 16].try_into()?) as usize;
            if off + sz <= data.len() && sz >= 32 {
                let smagic = u32::from_le_bytes(data[off..off + 4].try_into()?);
                if smagic == MH_MAGIC_64 {
                    slices.push((off, sz));
                }
            }
        }
        if slices.is_empty() {
            return Err(anyhow!("No 64-bit Mach-O slices found inside Fat binary"));
        }
        return Ok(slices);
    }
    Err(anyhow!("Unsupported Mach-O header magic: 0x{:08x}", magic_le))
}

fn validate_commands(slice: &[u8]) -> Result<()> {
    let ncmds = u32::from_le_bytes(slice[16..20].try_into()?) as usize;
    let size = u32::from_le_bytes(slice[20..24].try_into()?) as usize;
    let mut commands = slice.get(32..32 + size).context("Truncated Mach-O load commands")?;
    for _ in 0..ncmds {
        let header = commands.get(..8).context("Missing Mach-O load command")?;
        let cmd = u32::from_le_bytes(header[..4].try_into()?);
        let len = u32::from_le_bytes(header[4..].try_into()?) as usize;
        ensure!(len >= 8 && len <= commands.len(), "Invalid Mach-O command length");
        if cmd == LC_SEGMENT_64 {
            ensure!(len >= 72, "Truncated Mach-O segment");
            let count = u32::from_le_bytes(commands[64..68].try_into()?) as usize;
            ensure!(count <= (len - 72) / 80, "Invalid Mach-O section count");
        }
        commands = &commands[len..];
    }
    ensure!(commands.is_empty(), "Incorrect Mach-O load command count");
    Ok(())
}

fn insert_load_command_64(slice: &mut [u8], cmd_type: u32, path: &str, is_dylib: bool) -> Result<()> {
    validate_commands(slice)?;
    let header_size = 32usize;
    let ncmds = u32::from_le_bytes(slice[16..20].try_into()?) as usize;
    let sizeofcmds = u32::from_le_bytes(slice[20..24].try_into()?) as usize;
    let cmds_end = header_size + sizeofcmds;

    // Scan existing load commands to avoid duplicates and find minimum section file offset (available padding)
    let mut cursor = header_size;
    let mut min_section_offset = slice.len();

    for _ in 0..ncmds {
        if cursor + 8 > slice.len() {
            break;
        }
        let cmd = u32::from_le_bytes(slice[cursor..cursor + 4].try_into()?);
        let cmdsize = u32::from_le_bytes(slice[cursor + 4..cursor + 8].try_into()?) as usize;
        if cmdsize < 8 || cursor + cmdsize > slice.len() {
            break;
        }

        if is_dylib && (cmd == LC_LOAD_DYLIB || cmd == LC_LOAD_WEAK_DYLIB || cmd == LC_REEXPORT_DYLIB) && cmdsize >= 24 {
            let str_off = u32::from_le_bytes(slice[cursor + 8..cursor + 12].try_into()?) as usize;
            if str_off < cmdsize {
                if let Some(existing) = read_cstr(&slice[cursor + str_off..cursor + cmdsize]) {
                    if existing == path {
                        return Ok(()); // Already loaded!
                    }
                }
            }
        } else if !is_dylib && cmd == LC_RPATH && cmdsize >= 12 {
            let str_off = u32::from_le_bytes(slice[cursor + 8..cursor + 12].try_into()?) as usize;
            if str_off < cmdsize {
                if let Some(existing) = read_cstr(&slice[cursor + str_off..cursor + cmdsize]) {
                    if existing == path {
                        return Ok(()); // Already has rpath!
                    }
                }
            }
        } else if cmd == LC_SEGMENT_64 && cmdsize >= 72 {
            let nsects = u32::from_le_bytes(slice[cursor + 64..cursor + 68].try_into()?) as usize;
            for s in 0..nsects {
                let s_off = cursor + 72 + s * 80;
                if s_off + 52 <= cursor + cmdsize {
                    let file_off = u32::from_le_bytes(slice[s_off + 48..s_off + 52].try_into()?) as usize;
                    if file_off > 0 && file_off < min_section_offset {
                        min_section_offset = file_off;
                    }
                }
            }
        }
        cursor += cmdsize;
    }

    let path_bytes = path.as_bytes();
    let base_hdr = if is_dylib { 24usize } else { 12usize };
    let unaligned = base_hdr + path_bytes.len() + 1;
    let cmdsize = (unaligned + 7) & !7; // 8-byte alignment for 64-bit Mach-O

    if cmds_end + cmdsize > min_section_offset {
        return Err(anyhow!(
            "Not enough Mach-O header padding ({} bytes free, need {} bytes) to inject {}",
            min_section_offset.saturating_sub(cmds_end),
            cmdsize,
            path
        ));
    }

    // Build new load command bytes
    let mut lc = vec![0u8; cmdsize];
    lc[0..4].copy_from_slice(&cmd_type.to_le_bytes());
    lc[4..8].copy_from_slice(&(cmdsize as u32).to_le_bytes());
    if is_dylib {
        lc[8..12].copy_from_slice(&(24u32).to_le_bytes()); // name.offset = 24
        lc[12..16].copy_from_slice(&(2u32).to_le_bytes()); // timestamp
        lc[16..20].copy_from_slice(&(0x0001_0000u32).to_le_bytes()); // current_version 1.0.0
        lc[20..24].copy_from_slice(&(0x0001_0000u32).to_le_bytes()); // compatibility_version 1.0.0
        lc[24..24 + path_bytes.len()].copy_from_slice(path_bytes);
    } else {
        lc[8..12].copy_from_slice(&(12u32).to_le_bytes()); // path.offset = 12
        lc[12..12 + path_bytes.len()].copy_from_slice(path_bytes);
    }

    slice[cmds_end..cmds_end + cmdsize].copy_from_slice(&lc);
    slice[16..20].copy_from_slice(&((ncmds + 1) as u32).to_le_bytes());
    slice[20..24].copy_from_slice(&((sizeofcmds + cmdsize) as u32).to_le_bytes());
    Ok(())
}

fn rewrite_slice_dylib_paths(slice: &mut [u8], old_paths: &[&str], new_path: &str) -> Result<usize> {
    validate_commands(slice)?;
    let header_size = 32usize;
    let ncmds = u32::from_le_bytes(slice[16..20].try_into()?) as usize;
    let mut sizeofcmds = u32::from_le_bytes(slice[20..24].try_into()?) as usize;

    // First pass: find minimum section file offset so we know how much header padding is free
    let mut min_section_offset = slice.len();
    {
        let mut c = header_size;
        for _ in 0..ncmds {
            if c + 8 > slice.len() {
                break;
            }
            let cmd = u32::from_le_bytes(slice[c..c + 4].try_into()?);
            let cmdsize = u32::from_le_bytes(slice[c + 4..c + 8].try_into()?) as usize;
            if cmdsize < 8 || c + cmdsize > slice.len() {
                break;
            }
            if cmd == LC_SEGMENT_64 && cmdsize >= 72 {
                let nsects = u32::from_le_bytes(slice[c + 64..c + 68].try_into()?) as usize;
                for s in 0..nsects {
                    let s_off = c + 72 + s * 80;
                    if s_off + 52 <= c + cmdsize {
                        let file_off =
                            u32::from_le_bytes(slice[s_off + 48..s_off + 52].try_into()?) as usize;
                        if file_off > 0 && file_off < min_section_offset {
                            min_section_offset = file_off;
                        }
                    }
                }
            }
            c += cmdsize;
        }
    }

    let mut cursor = header_size;
    let mut count = 0usize;

    for _ in 0..ncmds {
        if cursor + 8 > slice.len() {
            break;
        }
        let cmd = u32::from_le_bytes(slice[cursor..cursor + 4].try_into()?);
        let mut cmdsize = u32::from_le_bytes(slice[cursor + 4..cursor + 8].try_into()?) as usize;
        if cmdsize < 8 || cursor + cmdsize > slice.len() {
            break;
        }

        if (cmd == LC_LOAD_DYLIB || cmd == LC_LOAD_WEAK_DYLIB || cmd == LC_REEXPORT_DYLIB)
            && cmdsize >= 24
        {
            let str_off = u32::from_le_bytes(slice[cursor + 8..cursor + 12].try_into()?) as usize;
            if str_off < cmdsize {
                let avail = cmdsize - str_off;
                if let Some(existing) = read_cstr(&slice[cursor + str_off..cursor + cmdsize]) {
                    if old_paths.iter().any(|old| *old == existing) {
                        let needed = new_path.len() + 1;
                        if needed <= avail {
                            let dst = &mut slice[cursor + str_off..cursor + cmdsize];
                            dst.fill(0);
                            dst[..new_path.len()].copy_from_slice(new_path.as_bytes());
                            count += 1;
                        } else {
                            // Expand this load command into free Mach-O header padding (8-byte aligned)
                            let new_cmdsize = ((str_off + needed) + 7) & !7;
                            let delta = new_cmdsize - cmdsize;
                            let cmds_end = header_size + sizeofcmds;
                            ensure!(cmds_end + delta <= min_section_offset,
                                "Not enough Mach-O header padding to replace {existing}");
                            {
                                let tail_start = cursor + cmdsize;
                                slice.copy_within(tail_start..cmds_end, tail_start + delta);
                                slice[cursor + 4..cursor + 8]
                                    .copy_from_slice(&(new_cmdsize as u32).to_le_bytes());
                                let dst = &mut slice[cursor + str_off..cursor + new_cmdsize];
                                dst.fill(0);
                                dst[..new_path.len()].copy_from_slice(new_path.as_bytes());
                                sizeofcmds += delta;
                                slice[20..24]
                                    .copy_from_slice(&(sizeofcmds as u32).to_le_bytes());
                                cmdsize = new_cmdsize;
                                count += 1;
                            }
                        }
                    }
                }
            }
        }
        cursor += cmdsize;
    }
    Ok(count)
}

fn read_cstr(bytes: &[u8]) -> Option<String> {
    let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
    std::str::from_utf8(&bytes[..end]).ok().map(|s| s.to_string())
}
