use crate::models::StreamServer;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::RwLock;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize)]
pub struct StartTelemetry {
    pub resolve_ms: u64,
    pub cache_hit: bool,
    pub server_count: usize,
    pub buffer_profile: String,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct LiveTelemetry {
    pub resolve_ms: u64,
    pub cache_hit: bool,
}

pub struct FastStreamEngine {
    vod_cache: RwLock<HashMap<String, (Instant, Vec<StreamServer>)>>,
    telemetry: RwLock<StartTelemetry>,
    live_telemetry: RwLock<LiveTelemetry>,
}

impl FastStreamEngine {
    pub fn new() -> Self {
        Self {
            vod_cache: RwLock::new(HashMap::new()),
            telemetry: RwLock::new(StartTelemetry {
                resolve_ms: 0,
                cache_hit: false,
                server_count: 0,
                buffer_profile: "instant".to_string(),
            }),
            live_telemetry: RwLock::new(LiveTelemetry::default()),
        }
    }

    pub fn get_cached(&self, key: &str) -> Option<Vec<StreamServer>> {
        let guard = self.vod_cache.read().ok()?;
        let (ts, servers) = guard.get(key)?;
        if ts.elapsed() < Duration::from_secs(120) && !servers.is_empty() {
            Some(servers.clone())
        } else {
            None
        }
    }

    pub fn invalidate(&self, key: &str) {
        if let Ok(mut guard) = self.vod_cache.write() {
            guard.remove(key);
        }
    }

    pub fn put_cached(&self, key: String, servers: Vec<StreamServer>) {
        if servers.is_empty() {
            return;
        }
        if let Ok(mut guard) = self.vod_cache.write() {
            if guard.len() > 60 {
                guard.retain(|_, (ts, _)| ts.elapsed() < Duration::from_secs(120));
            }
            guard.insert(key, (Instant::now(), servers));
        }
    }

    pub fn record_resolve(&self, resolve_ms: u64, cache_hit: bool, server_count: usize) {
        if let Ok(mut t) = self.telemetry.write() {
            t.resolve_ms = resolve_ms;
            t.cache_hit = cache_hit;
            t.server_count = server_count;
        }
    }

    pub fn record_live_resolve(&self, resolve_ms: u64, cache_hit: bool) {
        if let Ok(mut t) = self.live_telemetry.write() {
            t.resolve_ms = resolve_ms;
            t.cache_hit = cache_hit;
        }
    }

    pub fn get_live_telemetry(&self) -> LiveTelemetry {
        self.live_telemetry
            .read()
            .map(|t| t.clone())
            .unwrap_or_default()
    }

    pub fn set_buffer_profile(&self, profile: &str) {
        if let Ok(mut t) = self.telemetry.write() {
            t.buffer_profile = profile.to_string();
        }
    }

    pub fn get_telemetry(&self) -> StartTelemetry {
        self.telemetry
            .read()
            .map(|t| t.clone())
            .unwrap_or_else(|_| StartTelemetry {
                resolve_ms: 0,
                cache_hit: false,
                server_count: 0,
                buffer_profile: "balanced".to_string(),
            })
    }
}
