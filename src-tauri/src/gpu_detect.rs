use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DetectedGpuInfo {
    pub name: String,
    pub vendor: String,
    pub recommended_mode: String,
    pub recommended_hwdec: String,
    pub tier: String,
}

#[cfg(windows)]
pub fn detect_primary_gpu() -> DetectedGpuInfo {
    use windows_sys::Win32::Graphics::Gdi::{EnumDisplayDevicesW, DISPLAY_DEVICEW};
    let mut best_name = String::new();
    let mut fallback_name = String::new();
    unsafe {
        let mut idx: u32 = 0;
        loop {
            let mut dev: DISPLAY_DEVICEW = std::mem::zeroed();
            dev.cb = std::mem::size_of::<DISPLAY_DEVICEW>() as u32;
            if EnumDisplayDevicesW(std::ptr::null(), idx, &mut dev, 0) == 0 {
                break;
            }
            let end = dev
                .DeviceString
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(dev.DeviceString.len());
            let name = String::from_utf16_lossy(&dev.DeviceString[..end]).trim().to_string();
            if !name.is_empty() {
                let low = name.to_lowercase();
                let is_fallback = low.contains("microsoft basic")
                    || low.contains("basic render")
                    || low.contains("virtual")
                    || low.contains("remote");
                if is_fallback {
                    // Keep a fallback name in case no real adapter is present, but
                    // never let it hide an Intel/AMD GPU enumerated after it.
                    if fallback_name.is_empty() {
                        fallback_name = name;
                    }
                } else if best_name.is_empty()
                    || low.contains("nvidia")
                    || low.contains("geforce")
                    || low.contains("radeon")
                    || low.contains("amd")
                {
                    // Prefer NVIDIA/AMD over Intel if both are present.
                    best_name = name;
                }
            }
            idx += 1;
            if idx > 12 {
                break;
            }
        }
    }

    if best_name.is_empty() {
        best_name = if fallback_name.is_empty() {
            "GPU DirectX / Windows".to_string()
        } else {
            fallback_name
        };
    }

    classify_gpu(best_name)
}

#[cfg(windows)]
fn classify_gpu(best_name: String) -> DetectedGpuInfo {
    let low = best_name.to_lowercase();
    if low.contains("microsoft basic")
        || low.contains("basic render")
        || low.contains("virtual")
        || low.contains("remote")
    {
        return DetectedGpuInfo {
            name: best_name,
            vendor: "Genérica".to_string(),
            recommended_mode: "cpu".to_string(),
            recommended_hwdec: "no".to_string(),
            tier: "Sin GPU dedicada (compatibilidad por software)".to_string(),
        };
    }

    if low.contains("nvidia") || low.contains("geforce") || low.contains("quadro") || low.contains("rtx") || low.contains("gtx") {
        let is_legacy = low.contains("gt 1030")
            || low.contains("gt 10")
            || low.contains("gt 7")
            || low.contains("gt 6")
            || low.contains("gt 9")
            || low.contains("gtx 7")
            || low.contains("gtx 9")
            || low.contains("mx");
        DetectedGpuInfo {
            name: best_name,
            vendor: "NVIDIA".to_string(),
            recommended_mode: if is_legacy { "nvidia_legacy".to_string() } else { "nvidia".to_string() },
            recommended_hwdec: "d3d11va-copy".to_string(),
            tier: if is_legacy { "Equilibrado (GPU NVIDIA clásica)".to_string() } else { "Alto (NVIDIA NVDEC/D3D11)".to_string() },
        }
    } else if low.contains("amd") || low.contains("radeon") || low.contains("ati ") || low.contains("rx ") {
        // Radeon HD 2xxx-8xxx and older ATI cards predate reliable D3D11/flip-model
        // support in current mpv builds; route them to the compatibility profile.
        let is_legacy = low.contains("radeon hd")
            || low.contains("ati radeon")
            || low.contains("mobility radeon")
            || low.contains("radeon x")
            || low.contains("radeon express");
        DetectedGpuInfo {
            name: best_name,
            vendor: "AMD".to_string(),
            recommended_mode: if is_legacy { "amd_legacy".to_string() } else { "amd".to_string() },
            recommended_hwdec: if is_legacy { "dxva2-copy".to_string() } else { "d3d11va-copy".to_string() },
            tier: if is_legacy { "Compatibilidad (AMD Radeon clásica)".to_string() } else { "Alto (AMD D3D11VA)".to_string() },
        }
    } else if low.contains("intel") {
        let is_legacy = low.contains("gma ")
            || low.contains("hd graphics 1000")
            || low.contains("hd graphics 2000")
            || low.contains("hd graphics 3000")
            || low.contains("hd graphics 4000")
            || low.contains("hd graphics 5000");
        DetectedGpuInfo {
            name: best_name,
            vendor: "Intel".to_string(),
            recommended_mode: if is_legacy { "intel_legacy".to_string() } else { "intel".to_string() },
            recommended_hwdec: if is_legacy { "dxva2-copy".to_string() } else { "d3d11va-copy".to_string() },
            tier: if is_legacy { "Compatibilidad (Intel HD clásica)".to_string() } else { "Eficiente (Intel QuickSync / D3D11)".to_string() },
        }
    } else {
        DetectedGpuInfo {
            name: best_name,
            vendor: "Genérica".to_string(),
            recommended_mode: "auto".to_string(),
            recommended_hwdec: "auto-safe".to_string(),
            tier: "Compatible universal".to_string(),
        }
    }
}

#[cfg(not(windows))]
pub fn detect_primary_gpu() -> DetectedGpuInfo {
    DetectedGpuInfo {
        name: "GPU del sistema".to_string(),
        vendor: "Genérica".to_string(),
        recommended_mode: "auto".to_string(),
        recommended_hwdec: "auto-safe".to_string(),
        tier: "Compatible universal".to_string(),
    }
}

#[cfg(all(windows, test))]
#[test]
fn adapter_profiles() {
    for (name, profile) in [
        ("Intel(R) UHD Graphics 630", "intel"),
        ("ATI Radeon HD 5450", "amd_legacy"),
        ("Microsoft Basic Display Adapter", "cpu"),
        ("Virtual Display", "cpu"),
        ("Remote Display", "cpu"),
    ] {
        assert_eq!(classify_gpu(name.into()).recommended_mode, profile);
    }
}
