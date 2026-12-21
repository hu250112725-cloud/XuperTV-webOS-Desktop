use crate::db;
use crate::epg::EpgStore;
use crate::gpu_detect::DetectedGpuInfo;
use crate::img_cache;
use crate::media_controls::SmtcController;
use reqwest::Client;
use std::sync::Arc;
use tauri::{AppHandle, Emitter};
use tokio::sync::broadcast;

/// Unified internal event bus so every Rust module communicates reactively
/// (Playback -> SMTC + SQLite server ranking + Image Cache; EPG -> SQLite FTS5 + UI;
/// Catalog -> SQLite + EPG + Image Cache prune; GPU -> libmpv).
#[derive(Debug, Clone)]
pub enum HubEvent {
    PlaybackStarted {
        title: String,
        subtitle: String,
        cover_url: Option<String>,
        source_key: Option<String>,
        latency_ms: f64,
    },
    PlaybackFailed {
        source_key: String,
    },
    PlaybackStopped,
    EpgUpdated {
        program_count: usize,
    },
    CatalogReady {
        vod_count: usize,
        live_cats: usize,
    },
    GpuProfileDetected {
        info: DetectedGpuInfo,
    },
}

pub struct AppHub {
    tx: broadcast::Sender<HubEvent>,
}

impl AppHub {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(64);
        Self { tx }
    }

    pub fn emit(&self, event: HubEvent) {
        let _ = self.tx.send(event);
    }

    /// Starts the reactive coordinator task linking SMTC, SQLite, EPG, Image Cache, and UI.
    pub fn spawn_coordinator(
        &self,
        app: AppHandle,
        client: Client,
        smtc: Arc<SmtcController>,
        epg: Arc<EpgStore>,
    ) {
        let mut rx = self.tx.subscribe();
        tauri::async_runtime::spawn(async move {
            while let Ok(ev) = rx.recv().await {
                match ev {
                    HubEvent::PlaybackStarted {
                        title,
                        subtitle,
                        cover_url,
                        source_key,
                        latency_ms,
                    } => {
                        // 1) Update Windows SMTC Now Playing card automatically
                        smtc.set_now_playing(&title, &subtitle, cover_url.as_deref(), true);
                        // 2) Teach SQLite server ranking automatically
                        if let Some(sk) = source_key {
                            tokio::task::spawn_blocking(move || {
                                db::record_server_outcome(&sk, true, latency_ms);
                            });
                        }
                        // 3) Warm cover image into SQLite-indexed disk cache
                        if let Some(cu) = cover_url {
                            let c = client.clone();
                            tokio::spawn(async move {
                                let _ = img_cache::get_or_fetch_image(&c, &cu, 260).await;
                            });
                        }
                    }
                    HubEvent::PlaybackFailed { source_key } => {
                        tokio::task::spawn_blocking(move || {
                            db::record_server_outcome(&source_key, false, 5000.0);
                        });
                    }
                    HubEvent::PlaybackStopped => {
                        smtc.set_stopped();
                    }
                    HubEvent::EpgUpdated { program_count } => {
                        let _ = app.emit("epg-ready", program_count);
                    }
                    HubEvent::CatalogReady { vod_count, live_cats } => {
                        img_cache::prune_cache_if_needed();
                        let epg_c = Arc::clone(&epg);
                        let cli_c = client.clone();
                        let app_c = app.clone();
                        tokio::spawn(async move {
                            epg_c.load_default_guides(&cli_c).await;
                            let _ = app_c.emit("epg-ready", 1usize);
                        });
                        let _ = app.emit("catalog-synced", (vod_count, live_cats));
                    }
                    HubEvent::GpuProfileDetected { info } => {
                        let _ = app.emit("gpu-detected", info);
                    }
                }
            }
        });
    }
}
