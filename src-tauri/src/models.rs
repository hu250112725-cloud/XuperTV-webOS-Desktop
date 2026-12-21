use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaItem {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub original_title: Option<String>,
    pub kind: String, // "movie" | "series" | "live"
    pub source_id: String,
    pub source_name: String,
    pub poster_url: Option<String>,
    pub backdrop_url: Option<String>,
    pub description: Option<String>,
    pub rating: Option<String>,
    pub year: Option<String>,
    #[serde(default)]
    pub release_date: Option<String>,
    pub group: Option<String>,
    pub stream_url: Option<String>,
    pub http_headers: HashMap<String, String>,
    pub tmdb_id: Option<i64>,
    pub imdb_id: Option<String>,
    pub xtream_series_id: Option<String>,
    pub lamovie_slug: Option<String>,
    #[serde(default)]
    pub backend_content_id: Option<String>,
    #[serde(default)]
    pub is_backend_item: bool,
    pub is_anime: bool,
    pub is_kids: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SeriesEpisode {
    pub id: String,
    pub title: String,
    pub season: i32,
    pub episode: i32,
    pub stream_url: String,
    pub still_url: Option<String>,
    pub overview: Option<String>,
    pub lamovie_ep_path: Option<String>,
    #[serde(default)]
    pub backend_content_id: Option<String>,
    #[serde(default)]
    pub backend_series_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StreamServer {
    pub id: String,
    pub label: String,
    pub language: String,
    pub stream_url: String,
    pub http_headers: HashMap<String, String>,
    pub verified: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LiveCategory {
    pub id: String,
    pub name: String,
    pub count: usize,
    #[serde(default)]
    pub is_magis: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PersonCredit {
    pub id: i64,
    pub name: String,
    pub role: String,
    pub profile_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DetailMeta {
    pub tmdb_id: Option<i64>,
    pub imdb_id: Option<String>,
    pub author: Option<String>,
    pub logo_url: Option<String>,
    pub backdrop_url: Option<String>,
    pub overview: Option<String>,
    pub rating: Option<String>,
    pub year: Option<String>,
    pub people: Vec<PersonCredit>,
    pub similar: Vec<MediaItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogSnapshot {
    pub total_movies: usize,
    pub total_series: usize,
    pub total_anime: usize,
    pub total_kids: usize,
    pub total_live: usize,
    pub starlatino_count: usize,
    pub tmdb_count: usize,
    pub lamovie_count: usize,
    pub magis_count: usize,
    #[serde(default)]
    pub videoapi_count: usize,
    pub magis_ready: bool,
    pub live_categories: Vec<LiveCategory>,
    pub hero: Vec<MediaItem>,
    pub rows: Vec<CatalogRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogRow {
    pub title: String,
    pub items: Vec<MediaItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlayerStatus {
    pub active: bool,
    pub playing: bool,
    pub muted: bool,
    pub buffering: bool,
    pub stalled: bool,
    pub position: f64,
    pub duration: f64,
    pub buffer_secs: f64,
    pub volume: f64,
    pub fps: f64,
    pub source_fps: f64,
    pub audio_tracks: Vec<TrackInfo>,
    pub sub_tracks: Vec<TrackInfo>,
    #[serde(default)]
    pub video_tracks: Vec<VideoTrackInfo>,
    pub error: Option<String>,
    pub playback_serial: u64,
    pub first_frame_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrackInfo {
    pub id: i64,
    pub title: String,
    pub lang: String,
    pub selected: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VideoTrackInfo {
    pub id: i64,
    pub width: i64,
    pub height: i64,
    pub bitrate: i64,
    pub codec: String,
    pub selected: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScalingOptions {
    pub enabled: bool,
    pub frame_gen: String,    // OFF, LSFG3, LSFG2, LSFG1
    pub target_fps: i32,      // 48, 60, 75, 90, 120
    pub scaling_type: String, // OFF, Anime4K, FSR, LS1, NIS, BCAS
    pub anime4k_size: String, // S, M, L, VL, UL
    pub sharpness: i32,       // 0..10
    pub hdr_support: bool,
    pub draw_fps: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CustomM3uSource {
    pub id: String,
    pub name: String,
    pub url: String,
}
