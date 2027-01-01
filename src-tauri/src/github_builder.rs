use crate::injector;
use crate::ipa;
use crate::models::{
    AltStoreApp, AltStoreSource, GithubAssetInfo, GithubLocalBuildRequest, GithubReleaseInfo,
    GithubWorkflowRunInfo, GithubWorkflowTriggerRequest, TweakItem,
};
use anyhow::{anyhow, Context, Result};
use futures_util::StreamExt;
use reqwest::Client;
use serde_json::Value;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use zip::ZipArchive;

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

pub async fn download_file(
    url: &str,
    dest_dir: &Path,
    preferred_name: Option<&str>,
    github_token: Option<&str>,
    log: &(dyn Fn(&str) + Send + Sync),
) -> Result<PathBuf> {
    fs::create_dir_all(dest_dir)?;
    let normalized_url = normalize_download_url(url);
    let client = http_client(github_token)?;
    log(&format!("Downloading {}...", normalized_url));

    let resp = client.get(&normalized_url).send().await?;
    if !resp.status().is_success() {
        return Err(anyhow!("Download failed ({}): {}", resp.status(), normalized_url));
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
    let mut file = File::create(&out_path)?;
    let mut stream = resp.bytes_stream();
    let mut total = 0u64;

    while let Some(chunk) = stream.next().await {
        let data = chunk?;
        file.write_all(&data)?;
        total += data.len() as u64;
    }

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
    ipa::package_ipa(&work_dir, &out_ipa)?;
    log("Local GitHub IPA build completed!");
    Ok(out_ipa)
}

/// Triggers a remote GitHub Actions `workflow_dispatch` build (for source-only repos).
pub async fn trigger_github_workflow(req: &GithubWorkflowTriggerRequest) -> Result<()> {
    let (repo, _) = parse_github_input(&req.repo)?;
    let client = http_client(Some(&req.github_token))?;
    let url = format!(
        "https://api.github.com/repos/{}/actions/workflows/{}/dispatches",
        repo, req.workflow_file
    );
    let body = serde_json::json!({
        "ref": req.git_ref,
        "inputs": req.inputs,
    });
    let resp = client.post(&url).json(&body).send().await?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(anyhow!("Workflow dispatch failed ({}): {}", status, text));
    }
    Ok(())
}

pub async fn list_github_workflow_runs(
    repo_or_url: &str,
    github_token: &str,
) -> Result<Vec<GithubWorkflowRunInfo>> {
    let (repo, _) = parse_github_input(repo_or_url)?;
    let client = http_client(Some(github_token))?;
    let url = format!(
        "https://api.github.com/repos/{}/actions/runs?per_page=10",
        repo
    );
    let resp = client.get(&url).send().await?;
    if !resp.status().is_success() {
        return Err(anyhow!(
            "Failed listing workflow runs ({}): {}",
            resp.status(),
            resp.text().await.unwrap_or_default()
        ));
    }
    let val: Value = resp.json().await?;
    let mut out = Vec::new();
    if let Some(runs) = val.get("workflow_runs").and_then(|v| v.as_array()) {
        for r in runs {
            out.push(GithubWorkflowRunInfo {
                id: r.get("id").and_then(|v| v.as_u64()).unwrap_or(0),
                name: r
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Workflow")
                    .to_string(),
                status: r
                    .get("status")
                    .and_then(|v| v.as_str())
                    .unwrap_or("unknown")
                    .to_string(),
                conclusion: r
                    .get("conclusion")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
                html_url: r
                    .get("html_url")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                created_at: r
                    .get("created_at")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
            });
        }
    }
    Ok(out)
}

pub async fn download_workflow_ipa_artifact(
    repo_or_url: &str,
    run_id: u64,
    github_token: &str,
    builds_dir: &Path,
    log: &(dyn Fn(&str) + Send + Sync),
) -> Result<PathBuf> {
    let (repo, _) = parse_github_input(repo_or_url)?;
    let client = http_client(Some(github_token))?;
    let url = format!(
        "https://api.github.com/repos/{}/actions/runs/{}/artifacts",
        repo, run_id
    );
    let resp = client.get(&url).send().await?;
    let val: Value = resp.json().await?;
    let artifacts = val
        .get("artifacts")
        .and_then(|v| v.as_array())
        .ok_or_else(|| anyhow!("No artifacts found for workflow run {}", run_id))?;

    if artifacts.is_empty() {
        return Err(anyhow!("Workflow run {} has no uploaded artifacts yet", run_id));
    }

    // Prefer artifacts whose name hints at an IPA / sideload build
    let mut ordered: Vec<&Value> = artifacts.iter().collect();
    ordered.sort_by_key(|a| {
        let name = a
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_lowercase();
        if name.contains("ipa") || name.contains("sideload") {
            0
        } else {
            1
        }
    });

    let tmp = tempfile::tempdir()?;
    for (idx, artifact) in ordered.into_iter().enumerate() {
        let Some(dl_url) = artifact.get("archive_download_url").and_then(|v| v.as_str()) else {
            continue;
        };
        let zip_path = download_file(
            dl_url,
            tmp.path(),
            Some(&format!("artifact_{}.zip", idx)),
            Some(github_token),
            log,
        )
        .await?;

        let f = File::open(&zip_path)?;
        let mut archive = ZipArchive::new(f)?;
        for i in 0..archive.len() {
            let mut entry = archive.by_index(i)?;
            if entry.name().to_lowercase().ends_with(".ipa") {
                let raw_fname = Path::new(entry.name())
                    .file_name()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_else(|| format!("workflow_{}.ipa", run_id));
                let fname = sanitize_filename(&raw_fname, &format!("workflow_{}.ipa", run_id));
                fs::create_dir_all(builds_dir)?;
                let out = builds_dir.join(fname);
                let mut out_f = File::create(&out)?;
                std::io::copy(&mut entry, &mut out_f)?;
                log(&format!("Extracted IPA artifact -> {:?}", out));
                return Ok(out);
            }
        }
    }
    Err(anyhow!("No .ipa file found inside workflow artifact archive(s)"))
}

/// Fetches an AltStore / Feather JSON repository feed.
pub async fn fetch_altstore_source(url: &str) -> Result<(AltStoreSource, Vec<AltStoreApp>)> {
    let client = http_client(None)?;
    let resp = client
        .get(url.trim())
        .send()
        .await
        .with_context(|| format!("Failed fetching source: {}", url))?;
    if !resp.status().is_success() {
        return Err(anyhow!("Source returned HTTP {}", resp.status()));
    }
    let val: Value = resp.json().await?;
    let source_name = val
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("AltStore Repo")
        .to_string();

    let mut apps = Vec::new();
    if let Some(arr) = val.get("apps").and_then(|v| v.as_array()) {
        for a in arr {
            let name = a.get("name").and_then(|v| v.as_str()).unwrap_or_default().to_string();
            let bundle_id = a
                .get("bundleIdentifier")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let developer_name = a
                .get("developerName")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let subtitle = a
                .get("subtitle")
                .or_else(|| a.get("localizedDescription"))
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let icon_url = a
                .get("iconURL")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();

            // Support both top-level downloadURL and AltStore v2 `versions[0]`
            let latest_ver = a.get("versions").and_then(|v| v.as_array()).and_then(|v| v.first());
            let version = a
                .get("version")
                .or_else(|| latest_ver.and_then(|lv| lv.get("version")))
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let version_date = a
                .get("versionDate")
                .or_else(|| latest_ver.and_then(|lv| lv.get("date")))
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let download_url = a
                .get("downloadURL")
                .or_else(|| latest_ver.and_then(|lv| lv.get("downloadURL")))
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let size = a
                .get("size")
                .or_else(|| latest_ver.and_then(|lv| lv.get("size")))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);

            if !download_url.is_empty() {
                apps.push(AltStoreApp {
                    name,
                    bundle_identifier: bundle_id,
                    developer_name,
                    version,
                    version_date,
                    subtitle,
                    icon_url,
                    download_url,
                    size,
                    source_name: source_name.clone(),
                });
            }
        }
    }

    let source = AltStoreSource {
        id: uuid::Uuid::new_v4().to_string(),
        name: source_name,
        url: url.trim().to_string(),
        app_count: apps.len(),
    };
    Ok((source, apps))
}
