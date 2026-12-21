use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;

const DEFAULT_GITHUB_RELEASE_API: &str =
    "https://api.github.com/repos/Jeremy200045/XuperTV-webOS-Desktop/releases/latest";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub notes: String,
    pub download_url: Option<String>,
    pub release_page_url: String,
}

const RELEASES: &str = "https://github.com/Jeremy200045/XuperTV-webOS-Desktop/releases";
const LIMIT: u64 = 512 * 1024 * 1024;

struct Installer {
    url: String,
    size: u64,
    digest: String,
}

impl Installer {
    fn matches(&self, size: u64, hash: &[u8]) -> bool {
        size == self.size
            && hash.iter().map(|b| format!("{b:02x}")).collect::<String>() == self.digest
    }
}

fn newer(tag: &str) -> bool {
    let Ok(v) = semver::Version::parse(tag.trim_start_matches(['v', 'V'])) else {
        return false;
    };
    v.pre.is_empty()
        && semver::Version::parse(env!("CARGO_PKG_VERSION"))
            .is_ok_and(|current| v.cmp_precedence(&current).is_gt())
}

fn installer(json: &Value) -> Option<Installer> {
    let tag = json["tag_name"].as_str()?;
    if !newer(tag) || json["draft"] == true || json["prerelease"] == true {
        return None;
    }
    let prefix = format!("{RELEASES}/download/{tag}/");
    json["assets"].as_array()?.iter().find_map(|asset| {
        let url = asset["browser_download_url"].as_str()?;
        let file = url.strip_prefix(&prefix)?;
        let size = asset["size"].as_u64()?;
        let digest = asset["digest"].as_str()?.strip_prefix("sha256:")?;
        if file.contains(['/', '?', '#', '\\'])
            || !file.to_ascii_lowercase().ends_with("-setup.exe")
            || !(1..=LIMIT).contains(&size)
            || digest.len() != 64
            || !digest.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return None;
        }
        Some(Installer {
            url: url.into(),
            size,
            digest: digest.to_lowercase(),
        })
    })
}

async fn release(client: &Client, api: &str) -> Result<Value, String> {
    if !api.starts_with("https://") {
        return Err("La consulta requiere HTTPS".into());
    }
    let response = client
        .get(api)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "SuperTV-Updater")
        .timeout(Duration::from_secs(12))
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("Error consultando versiones: {}", e.without_url()))?;
    if response.url().scheme() != "https"
        || (api == DEFAULT_GITHUB_RELEASE_API
            && response.url().host_str() != Some("api.github.com"))
    {
        return Err("Destino de actualización no válido".into());
    }
    response
        .json()
        .await
        .map_err(|_| "Respuesta de actualización inválida".into())
}

pub async fn check_for_updates(client: &Client) -> Result<UpdateCheckResult, String> {
    let api = crate::env_config::get("SUPERTV_UPDATE_URL", DEFAULT_GITHUB_RELEASE_API);
    let json = release(client, &api).await?;
    let latest = json["tag_name"]
        .as_str()
        .or_else(|| json["version"].as_str())
        .unwrap_or("");
    let has_update = newer(latest) && json["draft"] != true && json["prerelease"] != true;
    // Custom feeds and non-Windows packages are notifications only.
    let download_url = if cfg!(windows) && api == DEFAULT_GITHUB_RELEASE_API {
        installer(&json).map(|a| a.url)
    } else {
        None
    };
    Ok(UpdateCheckResult {
        current_version: env!("CARGO_PKG_VERSION").into(),
        latest_version: latest.trim_start_matches(['v', 'V']).into(),
        has_update,
        notes: json["body"]
            .as_str()
            .or_else(|| json["notes"].as_str())
            .unwrap_or("")
            .into(),
        download_url,
        release_page_url: RELEASES.into(),
    })
}

#[cfg(not(windows))]
pub async fn download_and_launch_update(_: &Client, _: &str) -> Result<String, String> {
    Err("Usa la descarga manual de Releases en esta plataforma".into())
}

#[cfg(windows)]
pub async fn download_and_launch_update(
    client: &Client,
    download_url: &str,
) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    use tokio::io::AsyncWriteExt;
    let asset = installer(&release(client, DEFAULT_GITHUB_RELEASE_API).await?)
        .filter(|a| a.url == download_url)
        .ok_or("No coincide con el instalador oficial vigente")?;
    let mut response = client
        .get(&asset.url)
        .timeout(Duration::from_secs(300))
        .send()
        .await
        .map_err(|e| e.without_url().to_string())?;
    if response.status() != reqwest::StatusCode::OK || response.url().scheme() != "https" {
        return Err("Descarga de actualización no válida".into());
    }
    let dir = dirs::data_local_dir()
        .ok_or("Falta directorio local")?
        .join("SuperTV-Tauri")
        .join("updates");
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| e.to_string())?;
    let path = dir.join(format!(
        "SuperTV-{}-{}-setup.exe",
        std::process::id(),
        chrono::Utc::now().timestamp_micros()
    ));
    let mut file = tokio::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&path)
        .await
        .map_err(|e| e.to_string())?;
    let result = async {
        let mut hash = Sha256::new();
        let mut size = 0;
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| "Descarga interrumpida")?
        {
            size += chunk.len() as u64;
            if size > asset.size {
                return Err("Tamaño de instalador incorrecto".to_string());
            }
            hash.update(&chunk);
            file.write_all(&chunk).await.map_err(|e| e.to_string())?;
        }
        file.flush().await.map_err(|e| e.to_string())?;
        drop(file);
        if !asset.matches(size, &hash.finalize()) {
            return Err("No se pudo verificar el instalador".into());
        }
        std::process::Command::new(&path)
            .current_dir(dir)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok("Instalador verificado e iniciado.".into())
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(path).await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_new_official_setups_with_digest() {
        let mut j = serde_json::json!({"tag_name":"v99.0.0","assets":[{
            "size":42, "digest":format!("sha256:{}", "a".repeat(64)),
            "browser_download_url":format!("{RELEASES}/download/v99.0.0/SuperTV-setup.exe")
        }]});
        let asset = installer(&j).unwrap();
        assert!(asset.matches(42, &[0xaa; 32]));
        assert!(!asset.matches(41, &[0xaa; 32]));
        assert!(!asset.matches(42, &[0xab; 32]));
        for bad in [
            "https://example.org/setup.exe",
            &format!("{RELEASES}/download/v99.0.0/file.zip"),
        ] {
            let mut other = j.clone();
            other["assets"][0]["browser_download_url"] = bad.into();
            assert!(installer(&other).is_none());
        }
        j["assets"][0]["digest"] = Value::Null;
        assert!(installer(&j).is_none());
        for bad in [
            "v0.1.1",
            "v99.0.0-beta",
            "v99.2bad",
            env!("CARGO_PKG_VERSION"),
        ] {
            assert!(!newer(bad));
        }
    }
}
