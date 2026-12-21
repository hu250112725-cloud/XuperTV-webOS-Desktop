use crate::{db, mpv_player};
use libloading::Library;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreflightCheckResult {
    pub id: String,
    pub ok: bool,
    pub detail: String,
    pub can_auto_install: bool,
}

const VERIFIED_KV_KEY: &str = "setup_verified_v1";

pub fn is_verified() -> bool {
    db::kv_get(VERIFIED_KV_KEY).as_deref() == Some("1")
}

pub fn mark_verified() -> Result<(), String> {
    db::kv_set(VERIFIED_KV_KEY, "1")
}

#[cfg(target_os = "windows")]
fn can_load_system_dll(name: &str) -> bool {
    unsafe { Library::new(name).is_ok() }
}

pub fn check_item(id: &str, resource_dir: Option<&PathBuf>) -> PreflightCheckResult {
    match id {
        "vc_redist" => {
            #[cfg(target_os = "windows")]
            {
                let required = ["vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll"];
                let missing: Vec<&str> = required
                    .iter()
                    .copied()
                    .filter(|dll| !can_load_system_dll(dll))
                    .collect();
                if missing.is_empty() {
                    PreflightCheckResult {
                        id: id.to_string(),
                        ok: true,
                        detail: "Visual C++ 2015–2022 (x64) instalado".to_string(),
                        can_auto_install: false,
                    }
                } else {
                    PreflightCheckResult {
                        id: id.to_string(),
                        ok: false,
                        detail: format!("Falta Visual C++ x64 ({})", missing.join(", ")),
                        can_auto_install: true,
                    }
                }
            }
            #[cfg(not(target_os = "windows"))]
            {
                PreflightCheckResult {
                    id: id.to_string(),
                    ok: true,
                    detail: "Librerías del sistema listas".to_string(),
                    can_auto_install: false,
                }
            }
        }
        "libmpv" => {
            if let Some(dll_path) = mpv_player::find_libmpv_dll(resource_dir) {
                let load_ok = unsafe {
                    match Library::new(&dll_path) {
                        Ok(lib) => {
                            let sym: Result<
                                libloading::Symbol<unsafe extern "C" fn() -> *mut std::os::raw::c_void>,
                                _,
                            > = lib.get(b"mpv_create\0");
                            sym.is_ok()
                        }
                        Err(_) => false,
                    }
                };
                if load_ok {
                    PreflightCheckResult {
                        id: id.to_string(),
                        ok: true,
                        detail: "Motor de video libmpv cargado y listo".to_string(),
                        can_auto_install: false,
                    }
                } else {
                    PreflightCheckResult {
                        id: id.to_string(),
                        ok: false,
                        detail: "libmpv presente pero no pudo cargar (revisando Visual C++ / DLL)".to_string(),
                        can_auto_install: cfg!(target_os = "windows"),
                    }
                }
            } else {
                PreflightCheckResult {
                    id: id.to_string(),
                    ok: false,
                    detail: "Falta motor de video libmpv-2.dll".to_string(),
                    can_auto_install: cfg!(target_os = "windows"),
                }
            }
        }
        "database" => match db::health_check() {
            Ok(msg) => PreflightCheckResult {
                id: id.to_string(),
                ok: true,
                detail: msg,
                can_auto_install: false,
            },
            Err(err) => PreflightCheckResult {
                id: id.to_string(),
                ok: false,
                detail: err,
                can_auto_install: false,
            },
        },
        "graphics" => {
            #[cfg(target_os = "windows")]
            {
                let d3d_ok = can_load_system_dll("d3d11.dll") && can_load_system_dll("dxgi.dll");
                PreflightCheckResult {
                    id: id.to_string(),
                    ok: true,
                    detail: if d3d_ok {
                        "Direct3D 11 + WebView2 listos".to_string()
                    } else {
                        "Modo compatible (CPU/OpenGL) + WebView2 listos".to_string()
                    },
                    can_auto_install: false,
                }
            }
            #[cfg(not(target_os = "windows"))]
            {
                PreflightCheckResult {
                    id: id.to_string(),
                    ok: true,
                    detail: "Entorno gráfico y WebView listos".to_string(),
                    can_auto_install: false,
                }
            }
        }
        _ => PreflightCheckResult {
            id: id.to_string(),
            ok: false,
            detail: "Verificación desconocida".to_string(),
            can_auto_install: false,
        },
    }
}

pub async fn install_item(
    client: &Client,
    id: &str,
    resource_dir: Option<&PathBuf>,
) -> Result<PreflightCheckResult, String> {
    match id {
        "vc_redist" => {
            #[cfg(target_os = "windows")]
            {
                install_vc_redist_windows(client).await?;
                Ok(check_item("vc_redist", resource_dir))
            }
            #[cfg(not(target_os = "windows"))]
            {
                Ok(check_item("vc_redist", resource_dir))
            }
        }
        "libmpv" => {
            #[cfg(target_os = "windows")]
            {
                install_libmpv_windows(client).await?;
                Ok(check_item("libmpv", resource_dir))
            }
            #[cfg(not(target_os = "windows"))]
            {
                Ok(check_item("libmpv", resource_dir))
            }
        }
        "database" => Ok(check_item("database", resource_dir)),
        _ => Ok(check_item(id, resource_dir)),
    }
}

#[cfg(target_os = "windows")]
async fn download_to_file(client: &Client, url: &str, dest: &PathBuf) -> Result<u64, String> {
    use tokio::io::AsyncWriteExt;
    if let Some(parent) = dest.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let mut resp = client
        .get(url)
        .header("User-Agent", "SuperTV-Setup/3.0")
        .timeout(std::time::Duration::from_secs(240))
        .send()
        .await
        .map_err(|e| format!("Error descargando {}: {}", url, e))?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {} descargando {}", resp.status(), url));
    }
    let mut file = tokio::fs::File::create(dest)
        .await
        .map_err(|e| format!("No se pudo crear archivo temporal: {}", e))?;
    let mut total: u64 = 0;
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Error leyendo descarga: {}", e))?
    {
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("Error escribiendo archivo: {}", e))?;
        total += chunk.len() as u64;
    }
    let _ = file.flush().await;
    Ok(total)
}

#[cfg(target_os = "windows")]
async fn install_vc_redist_windows(client: &Client) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let setup_dir = std::env::temp_dir().join("SuperTV-Setup");
    let exe_path = setup_dir.join("vc_redist.x64.exe");
    let bytes = download_to_file(
        client,
        "https://aka.ms/vs/17/release/vc_redist.x64.exe",
        &exe_path,
    )
    .await?;
    if bytes < 5_000_000 {
        return Err("La descarga de Visual C++ quedó incompleta.".to_string());
    }

    let escaped = exe_path.to_string_lossy().replace('\'', "''");
    let ps_cmd = format!(
        "$p = Start-Process -FilePath '{}' -ArgumentList '/install','/passive','/norestart' -Verb RunAs -PassThru -Wait; exit $p.ExitCode",
        escaped
    );
    let status = tokio::task::spawn_blocking(move || {
        std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-Command",
                &ps_cmd,
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .status()
    })
    .await
    .map_err(|e| format!("Error ejecutando instalador Visual C++: {}", e))?
    .map_err(|e| format!("No se pudo iniciar instalador Visual C++: {}", e))?;

    let _ = std::fs::remove_file(&exe_path);
    // Exit codes 0 (OK), 1638 (newer already installed), 3010 (installed, reboot optional) are success
    let code = status.code().unwrap_or(-1);
    if code == 0 || code == 1638 || code == 3010 {
        Ok(())
    } else {
        Err(format!(
            "Instalador de Visual C++ cancelado o falló (código {}).",
            code
        ))
    }
}

#[cfg(target_os = "windows")]
async fn install_libmpv_windows(client: &Client) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    // Resolve latest SuperTV Portable ZIP from GitHub Releases (standard ZIP, contains libmpv-2.dll)
    let rel: serde_json::Value = client
        .get("https://api.github.com/repos/Jeremy200045/XuperTV-webOS-Desktop/releases/latest")
        .header("User-Agent", "SuperTV-Setup/3.0")
        .timeout(std::time::Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| format!("No se pudo consultar GitHub Releases: {}", e))?
        .json()
        .await
        .map_err(|e| format!("Respuesta inválida de GitHub Releases: {}", e))?;

    let zip_url = rel
        .get("assets")
        .and_then(|v| v.as_array())
        .and_then(|arr| {
            arr.iter().find_map(|a| {
                let name = a.get("name")?.as_str()?;
                if name.to_lowercase().contains("portable") && name.to_lowercase().ends_with(".zip") {
                    a.get("browser_download_url")?.as_str().map(|s| s.to_string())
                } else {
                    None
                }
            })
        })
        .ok_or_else(|| "No se encontró el paquete con libmpv-2.dll en GitHub Releases.".to_string())?;

    let setup_dir = std::env::temp_dir().join("SuperTV-Setup");
    let zip_path = setup_dir.join("supertv-libmpv.zip");
    let bytes = download_to_file(client, &zip_url, &zip_path).await?;
    if bytes < 10_000_000 {
        return Err("La descarga de libmpv-2.dll quedó incompleta.".to_string());
    }

    // Prefer exe directory if writable; otherwise %LOCALAPPDATA%\SuperTV-Tauri\bin
    let target_dir = std::env::current_exe()
        .ok()
        .and_then(|e| e.parent().map(|p| p.to_path_buf()))
        .filter(|dir| {
            let probe = dir.join(".supertv_write_test");
            if std::fs::write(&probe, b"ok").is_ok() {
                let _ = std::fs::remove_file(&probe);
                true
            } else {
                false
            }
        })
        .unwrap_or_else(|| {
            dirs::data_local_dir()
                .unwrap_or_else(std::env::temp_dir)
                .join("SuperTV-Tauri")
                .join("bin")
        });
    let _ = std::fs::create_dir_all(&target_dir);
    let dest_dll = target_dir.join("libmpv-2.dll");

    let zip_esc = zip_path.to_string_lossy().replace('\'', "''");
    let dest_esc = dest_dll.to_string_lossy().replace('\'', "''");
    let ps_cmd = format!(
        "Add-Type -AssemblyName System.IO.Compression.FileSystem; \
         $z = [System.IO.Compression.ZipFile]::OpenRead('{}'); \
         try {{ \
           $e = $z.Entries | Where-Object {{ $_.Name -ieq 'libmpv-2.dll' }} | Select-Object -First 1; \
           if (-not $e) {{ exit 2 }}; \
           [System.IO.Compression.ZipFileExtensions]::ExtractToFile($e, '{}', $true); \
         }} finally {{ $z.Dispose() }}",
        zip_esc, dest_esc
    );

    let status = tokio::task::spawn_blocking(move || {
        std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-Command",
                &ps_cmd,
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .status()
    })
    .await
    .map_err(|e| format!("Error extrayendo libmpv-2.dll: {}", e))?
    .map_err(|e| format!("No se pudo extraer libmpv-2.dll: {}", e))?;

    let _ = std::fs::remove_file(&zip_path);
    if !status.success() || !dest_dll.exists() {
        return Err("No se pudo extraer libmpv-2.dll del paquete.".to_string());
    }
    Ok(())
}
