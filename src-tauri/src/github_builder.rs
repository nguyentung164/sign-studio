use crate::injector;
use crate::ipa;
use crate::models::{
    GithubAssetInfo, GithubLocalBuildRequest, GithubReleaseInfo, TweakItem,
};
use anyhow::{anyhow, ensure, Context, Result};
use futures_util::StreamExt;
use reqwest::Client;
use serde_json::Value;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

fn http_client(github_token: Option<&str>) -> Result<Client> {
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(
        reqwest::header::USER_AGENT,
        reqwest::header::HeaderValue::from_static("SignStudio/1.0"),
    );
    if let Some(tok) = github_token.filter(|t| !t.trim().is_empty()) {
        if let Ok(val) = reqwest::header::HeaderValue::from_str(&format!("Bearer {}", tok.trim())) {
            headers.insert(reqwest::header::AUTHORIZATION, val);
        }
    }
    Ok(Client::builder()
        .default_headers(headers)
        .connect_timeout(std::time::Duration::from_secs(15))
        .timeout(std::time::Duration::from_secs(900))
        .build()?)
}

pub fn normalize_download_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.contains("dropbox.com") && trimmed.contains("dl=0") {
        return trimmed.replace("dl=0", "dl=1");
    }
    trimmed.to_string()
}

pub fn sanitize_filename(name: &str, fallback: &str) -> String {
    let base = Path::new(name)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(fallback);
    let cleaned: String = base
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' | '\0' => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

/// Parses `https://github.com/owner/repo/releases/tag/v1.38.0` or `owner/repo` -> `(owner/repo, Option<tag>)`.
pub fn parse_github_input(input: &str) -> Result<(String, Option<String>)> {
    let trimmed = input.trim().trim_end_matches('/');
    let path = trimmed
        .strip_prefix("https://github.com/")
        .or_else(|| trimmed.strip_prefix("http://github.com/"))
        .or_else(|| trimmed.strip_prefix("github.com/"))
        .unwrap_or(trimmed);

    let parts: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    if parts.len() < 2 {
        return Err(anyhow!(
            "Invalid GitHub repository URL or slug (expected owner/repo or GitHub release URL)"
        ));
    }
    let repo = format!("{}/{}", parts[0], parts[1]);
    let tag = if parts.len() >= 5 && parts[2] == "releases" && parts[3] == "tag" {
        Some(parts[4].to_string())
    } else {
        None
    };
    Ok((repo, tag))
}

pub async fn fetch_github_release(
    repo_or_url: &str,
    github_token: Option<&str>,
) -> Result<GithubReleaseInfo> {
    let (repo, tag) = parse_github_input(repo_or_url)?;
    let client = http_client(github_token)?;
    let url = match tag {
        Some(t) => format!("https://api.github.com/repos/{}/releases/tags/{}", repo, t),
        None => format!("https://api.github.com/repos/{}/releases/latest", repo),
    };

    let resp = client.get(&url).send().await?;
    let status = resp.status();
    let text = resp.text().await?;
    if !status.is_success() {
        return Err(anyhow!("GitHub API error ({}): {}", status, text));
    }

    let val: Value = serde_json::from_str(&text)?;
    let mut assets = Vec::new();
    if let Some(arr) = val.get("assets").and_then(|a| a.as_array()) {
        for a in arr {
            let name = a
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let lower = name.to_lowercase();
            let kind = if lower.ends_with(".deb") {
                "deb"
            } else if lower.ends_with(".ipa") {
                "ipa"
            } else if lower.ends_with(".dylib") {
                "dylib"
            } else if lower.ends_with(".zip") {
                "zip"
            } else {
                "other"
            }
            .to_string();

            assets.push(GithubAssetInfo {
                name,
                size: a.get("size").and_then(|v| v.as_u64()).unwrap_or(0),
                download_url: a
                    .get("browser_download_url")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                kind,
            });
        }
    }

    Ok(GithubReleaseInfo {
        repo,
        tag_name: val
            .get("tag_name")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        name: val
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        published_at: val
            .get("published_at")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        html_url: val
            .get("html_url")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        body: val
            .get("body")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        assets,
    })
}

// Publish only complete, validated downloads/builds. Never replace a previously
// installed IPA or the user's chosen input when filenames collide.
fn publish_file(staging: tempfile::NamedTempFile, preferred: &Path) -> Result<PathBuf> {
    let name = preferred.file_name().and_then(|n| n.to_str()).context("Invalid output name")?;
    ipa::validate_component(name)?;
    if name.to_ascii_lowercase().ends_with(".ipa") {
        ipa::inspect_ipa(staging.path())?;
    }
    match staging.persist_noclobber(preferred) {
        Ok(_) => Ok(preferred.to_owned()),
        Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
            let unique = preferred.with_file_name(format!("{}_{}", uuid::Uuid::new_v4(), name));
            error.file.persist_noclobber(&unique).map_err(|e| e.error)?;
            Ok(unique)
        }
        Err(error) => Err(error.error.into()),
    }
}

#[test]
fn incomplete_or_duplicate_downloads_cannot_replace_an_existing_file() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let original = dir.path().join("download.ipa");
    fs::write(&original, b"original")?;
    let mut invalid = tempfile::NamedTempFile::new_in(dir.path())?;
    invalid.write_all(b"<html></html>")?;
    assert!(publish_file(invalid, &original).is_err());
    assert_eq!(fs::read(original)?, b"original");
    let asset = dir.path().join("tweak.zip");
    fs::write(&asset, b"old")?;
    let mut complete = tempfile::NamedTempFile::new_in(dir.path())?;
    complete.write_all(b"new")?;
    let saved = publish_file(complete, &asset)?;
    assert_eq!(fs::read(&asset)?, b"old");
    assert_eq!(fs::read(saved)?, b"new");
    Ok(())
}

pub async fn download_file(
    url: &str,
    dest_dir: &Path,
    preferred_name: Option<&str>,
    github_token: Option<&str>,
    log: &(dyn Fn(&str) + Send + Sync),
) -> Result<PathBuf> {
    fs::create_dir_all(dest_dir)?;
    let normalized_url = normalize_download_url(url);
    let url = reqwest::Url::parse(&normalized_url)?;
    let token = github_token.filter(|_| url.scheme() == "https"
        && matches!(url.host_str(), Some("github.com" | "api.github.com")));
    let client = http_client(token)?;
    log(&format!("Downloading from {}...", url.host_str().unwrap_or_default()));
    let resp = client.get(url).send().await.map_err(reqwest::Error::without_url)?;
    ensure!(resp.status().is_success(), "Download failed ({})", resp.status());
    let media = resp.headers().get(reqwest::header::CONTENT_TYPE)
        .and_then(|h| h.to_str().ok()).unwrap_or_default().to_ascii_lowercase();
    ensure!(!media.starts_with("text/html"), "Link returned an HTML page. Choose a direct download link.");
    let expected = resp.content_length();
    if let Some(size) = expected {
        ensure!(size <= ipa::MAX_IPA_BYTES, "Download exceeds the size limit");
        ipa::check_space(dest_dir, size)?;
    }

    let raw_name = preferred_name
        .map(|s| s.to_string())
        .or_else(|| {
            normalized_url
                .split('?')
                .next()
                .and_then(|u| u.rsplit('/').next())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
        })
        .unwrap_or_else(|| format!("download_{}.bin", uuid::Uuid::new_v4()));
    let safe_name = sanitize_filename(&raw_name, "download.bin");

    let out_path = dest_dir.join(safe_name);
    let mut file = tempfile::NamedTempFile::new_in(dest_dir)?;
    let mut stream = resp.bytes_stream();
    let mut total = 0u64;

    while let Some(chunk) = stream.next().await {
        let data = chunk.map_err(reqwest::Error::without_url)?;
        total += data.len() as u64;
        ensure!(total <= ipa::MAX_IPA_BYTES, "Download exceeds the size limit");
        file.write_all(&data)?;
    }
    ensure!(total > 0 && expected.is_none_or(|n| total == n), "Empty or incomplete download");
    file.flush()?;
    let out_path = publish_file(file, &out_path)?;

    log(&format!(
        "Downloaded {:.2} MB -> {:?}",
        total as f64 / (1024.0 * 1024.0),
        out_path.file_name().unwrap_or_default()
    ));
    Ok(out_path)
}

/// Local GitHub IPA Builder (e.g., ThreadsPulse v1.38.0):
/// Downloads selected GitHub release tweak assets (.deb / .zip / .dylib), combines them with a
/// local or direct-URL decrypted base .ipa, injects tweaks & resources, and packages a new .ipa.
pub async fn build_ipa_locally_from_github(
    req: &GithubLocalBuildRequest,
    builds_dir: &Path,
    frameworks_dir: &Path,
    github_token: Option<&str>,
    log: &(dyn Fn(&str) + Send + Sync),
) -> Result<PathBuf> {
    let tmp = tempfile::tempdir()?;
    let dl_dir = tmp.path().join("downloads");
    let work_dir = tmp.path().join("work");
    fs::create_dir_all(&dl_dir)?;
    fs::create_dir_all(&work_dir)?;

    // Fast path: if user selected a direct ready-made .ipa asset from GitHub Release and no tweaks
    let ipa_assets: Vec<&String> = req
        .asset_urls
        .iter()
        .filter(|u| {
            u.split('?')
                .next()
                .unwrap_or("")
                .to_lowercase()
                .ends_with(".ipa")
        })
        .collect();
    if ipa_assets.len() == 1 && req.asset_urls.len() == 1 {
        fs::create_dir_all(builds_dir)?;
        let preferred = req
            .output_name
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(|s| {
                let clean = sanitize_filename(s, "ReleaseApp.ipa");
                if clean.to_lowercase().ends_with(".ipa") {
                    clean
                } else {
                    format!("{}.ipa", clean)
                }
            });
        log("Selected asset is already a ready-made .ipa — downloading directly...");
        return download_file(
            ipa_assets[0],
            builds_dir,
            preferred.as_deref(),
            github_token,
            log,
        )
        .await;
    }

    // 1. Obtain base decrypted IPA
    let base_ipa: PathBuf = if let Some(p) = req.base_ipa_path.as_ref().filter(|s| !s.trim().is_empty()) {
        let pb = PathBuf::from(p.trim());
        if !pb.exists() {
            return Err(anyhow!("Base IPA not found: {}", p));
        }
        pb
    } else if let Some(u) = req.base_ipa_url.as_ref().filter(|s| !s.trim().is_empty()) {
        download_file(u.trim(), &dl_dir, Some("base.ipa"), None, log).await?
    } else {
        return Err(anyhow!(
            "Please provide either a local decrypted base .ipa or a direct download URL."
        ));
    };

    ensure!(!ipa::inspect_ipa(&base_ipa)?.is_encrypted, "Encrypted base IPA. Select an unencrypted build.");
    // 2. Download selected GitHub tweak assets
    let mut tweaks: Vec<TweakItem> = Vec::new();
    for url in &req.asset_urls {
        // Entries without a web address are files the user added from this computer.
        let downloaded = if url.starts_with("https://") || url.starts_with("http://") {
            download_file(url, &dl_dir, None, github_token, log).await?
        } else {
            PathBuf::from(url)
        };
        let fname = downloaded
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "tweak.deb".into());
        let kind = downloaded
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("deb")
            .to_lowercase();
        tweaks.push(TweakItem {
            path: downloaded.to_string_lossy().to_string(),
            name: fname,
            kind,
            into_extensions: None,
        });
    }

    if tweaks.is_empty() {
        return Err(anyhow!("Select at least one GitHub release asset (.deb / .zip / .dylib)"));
    }

    // 3. Unpack base IPA & inject tweaks
    log("Unpacking base decrypted IPA...");
    let app_dir = ipa::unpack_ipa(&base_ipa, &work_dir)?;

    log(&format!("Injecting {} GitHub tweak asset(s)...", tweaks.len()));
    let inj = injector::inject_tweaks(
        &app_dir,
        &tweaks,
        &req.hook_framework,
        false,
        frameworks_dir,
        req.include_safari_extension,
        log,
    )?;

    log(&format!(
        "Injected {} dylib(s), {} bundle(s), {} extension(s)",
        inj.injected_dylibs.len(),
        inj.copied_bundles.len(),
        inj.copied_extensions.len()
    ));

    if !inj.missing_libraries.is_empty() {
        return Err(anyhow!("MISSING_LIBRARIES:{}", inj.missing_libraries.join(", ")));
    }

    // 4. Package output IPA
    let out_name = req
        .output_name
        .as_ref()
        .filter(|s| !s.trim().is_empty())
        .map(|s| {
            let clean = sanitize_filename(s, "BuiltApp.ipa");
            if clean.to_lowercase().ends_with(".ipa") {
                clean
            } else {
                format!("{}.ipa", clean)
            }
        })
        .unwrap_or_else(|| {
            let stem = base_ipa
                .file_stem()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "BuiltApp".into());
            sanitize_filename(&format!("{}_Patched.ipa", stem), "BuiltApp_Patched.ipa")
        });

    let out_ipa = builds_dir.join(out_name);
    log(&format!("Packaging patched IPA -> {:?}...", out_ipa));
    fs::create_dir_all(builds_dir)?;
    let stage = tempfile::NamedTempFile::new_in(builds_dir)?;
    ipa::package_ipa(&work_dir, stage.path())?;
    let out_ipa = publish_file(stage, &out_ipa)?;
    log("Local GitHub IPA build completed!");
    Ok(out_ipa)
}
