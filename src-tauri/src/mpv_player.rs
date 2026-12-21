use std::collections::HashMap;
use crate::models::VideoTrackInfo;
use crate::models::{PlayerStatus, ScalingOptions, TrackInfo};
use libloading::Library;
use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_double, c_int, c_void};
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[cfg(windows)]
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
#[cfg(windows)]
use windows_sys::Win32::Graphics::Gdi::{ClientToScreen, GetStockObject, BLACK_BRUSH};
#[cfg(windows)]
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
#[cfg(windows)]
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, GetClientRect, GetWindow, GetWindowRect,
    IsIconic, IsWindowVisible, GW_HWNDPREV,
    RegisterClassW, SetWindowPos, ShowWindow, SWP_NOACTIVATE, SWP_SHOWWINDOW, SW_HIDE, WNDCLASSW,
    WS_CLIPCHILDREN, WS_CLIPSIBLINGS, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
    WS_POPUP,
};

type MpvCreateFn = unsafe extern "C" fn() -> *mut c_void;
type MpvInitializeFn = unsafe extern "C" fn(*mut c_void) -> c_int;
type MpvSetOptionStringFn =
    unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char) -> c_int;
type MpvSetPropertyStringFn =
    unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char) -> c_int;
type MpvGetPropertyStringFn = unsafe extern "C" fn(*mut c_void, *const c_char) -> *mut c_char;
type MpvCommandFn = unsafe extern "C" fn(*mut c_void, *const *const c_char) -> c_int;
// libmpv/client.h. Event memory belongs to mpv until the next wait_event.
#[repr(C)]
struct MpvEvent {
    id: c_int,
    error: c_int,
    userdata: u64,
    data: *const c_void,
}
// Prefix of mpv_event_end_file (client.h). Only ERROR carries an mpv_error.
#[repr(C)]
struct MpvEndFile {
    reason: c_int,
    error: c_int,
}

fn playback_error(code: c_int) -> String {
    let message = match code {
        -13 => "No se pudo cargar la fuente",
        -14 => "No se pudo iniciar la salida de audio",
        -15 => "No se pudo iniciar la salida de vídeo",
        -16 => "No se pudo reproducir ninguna pista de audio o vídeo",
        -17 => "El reproductor no reconoció el formato recibido",
        -18 => "El reproductor no admite este contenido",
        _ => "Falló la reproducción",
    };
    format!("{message} (libmpv {code}).")
}

type MpvWaitEventFn = unsafe extern "C" fn(*mut c_void, c_double) -> *const MpvEvent;
const START_FILE: c_int = 6;
const END_FILE: c_int = 7;
const FILE_LOADED: c_int = 8;
const PLAYBACK_RESTART: c_int = 21;

type MpvFreeFn = unsafe extern "C" fn(*mut c_void);
type MpvTerminateDestroyFn = unsafe extern "C" fn(*mut c_void);
type MpvSetPropertyDoubleFn =
    unsafe extern "C" fn(*mut c_void, *const c_char, c_int, *mut c_double) -> c_int;

const MPV_FORMAT_DOUBLE: c_int = 5;

#[derive(Clone, Copy, Default)]
struct VideoBounds {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    visible: bool,
    fill_window: bool,
}

#[derive(Clone)]
struct OpenRequest {
    url: String,
    user_agent: Option<String>,
    referer: Option<String>,
    headers: Option<HashMap<String,String>>,
    is_live: bool,
}

struct PlaybackSnapshot {
    request: Option<OpenRequest>,
    active: bool,
    position: f64,
    paused: bool,
    muted: bool,
    volume: f64,
    speed: f64,
    audio_delay: f64,
    sub_delay: f64,
    keepaspect: Option<String>,
    panscan: Option<String>,
    scale: Option<String>,
    cscale: Option<String>,
    deband: Option<String>,
    tone_mapping: Option<String>,
    sigmoid_upscaling: Option<String>,
    glsl_shaders: Option<String>,
    vf: Option<String>,
    aid: Option<String>,
    sid: Option<String>,
    shaders_active: bool,
    bounds: VideoBounds,
    open_count: u64,
}

struct MpvHandle {
    _lib: Library,
    ctx: *mut c_void,
    #[cfg(windows)]
    parent_hwnd: isize,
    #[cfg(windows)]
    video_hwnd: isize,
    resource_dir: Option<PathBuf>,
    bounds: VideoBounds,
    set_prop: MpvSetPropertyStringFn,
    get_prop: MpvGetPropertyStringFn,
    set_prop_double: MpvSetPropertyDoubleFn,
    command: MpvCommandFn,
    free: MpvFreeFn,
    destroy: MpvTerminateDestroyFn,
    active: bool,
    gpu_mode: String,
    fallback_level: u8,
    no_vo_since: Option<Instant>,
    last_request: Option<OpenRequest>,
    shader_dir: PathBuf,
    shader_ver: u64,
    buffer_profile: String,
    is_live: bool,
    shaders_active: bool,
    has_hw_gpu: bool,
    open_started_at: Option<Instant>,
    first_frame_ms: Option<u64>,
    open_count: u64,
    wait_event: MpvWaitEventFn,
    entry_id: Option<i64>,
    started: bool,
    restarted: bool,
    failure: Option<String>,
    media_loaded: bool,
    open_cmd_ms: Option<u64>,
    file_loaded_ms: Option<u64>,
    first_audio_ms: Option<u64>,
    first_video_ms: Option<u64>,
}

unsafe impl Send for MpvHandle {}
unsafe impl Sync for MpvHandle {}

impl Drop for MpvHandle {
    fn drop(&mut self) {
        if !self.ctx.is_null() {
            unsafe { (self.destroy)(self.ctx) };
            self.ctx = ptr::null_mut();
        }
        #[cfg(windows)]
        if self.video_hwnd != 0 {
            unsafe {
                DestroyWindow(self.video_hwnd as HWND);
            }
            self.video_hwnd = 0;
        }
    }
}

impl MpvHandle {
    // Only consume events under the controller mutex, never on a second reader.
    // A previous file can still expose path, time-pos and video-params after stop.
    fn drain_events(&mut self) {
        loop {
            let event = unsafe { (self.wait_event)(self.ctx, 0.0).as_ref() };
            let Some(event) = event else { break };
            match event.id {
                0 => break,
                START_FILE => {
                    // mpv_event_start_file starts with int64_t playlist_entry_id.
                    let id = unsafe { event.data.cast::<i64>().as_ref().copied() };
                    self.started = self.entry_id.is_none() || self.entry_id == id;
                }
                FILE_LOADED if self.started => {
                    self.media_loaded = true;
                    self.file_loaded_ms = self.open_started_at.map(|t| t.elapsed().as_millis() as u64);
                }
                PLAYBACK_RESTART if self.media_loaded => self.restarted = true,
                END_FILE if self.started => {
                    let end = unsafe { event.data.cast::<MpvEndFile>().as_ref() };
                    self.started = false;
                    self.media_loaded = false;
                    self.restarted = false;
                    if end.is_some_and(|e| e.reason == 5) {
                        self.entry_id = None; // playlist redirect
                    } else {
                        self.failure = match end {
                            Some(e) if e.reason == 4 => Some(playback_error(e.error)),
                            _ if self.first_frame_ms.is_none() => {
                                Some("La fuente terminó antes de iniciar la reproducción.".into())
                            }
                            _ => None,
                        };
                        self.active = false;
                    }
                }
                _ => {}
            }
        }
    }

    fn refresh_open_stages(&mut self) {
        if !self.active {
            return;
        }
        let Some(started) = self.open_started_at else {
            return;
        };
        let elapsed_ms = || started.elapsed().as_millis() as u64;

        self.drain_events();
        if self.media_loaded {
            if self.first_audio_ms.is_none() {
                let codec = mpv_get_str(self, "audio-codec").unwrap_or_default();
                let aid = mpv_get_str(self, "aid").unwrap_or_default();
                if !codec.is_empty() && codec != "no" && aid != "no" {
                    self.first_audio_ms = Some(elapsed_ms());
                }
            }
            if self.first_video_ms.is_none() {
                let width = mpv_get_f64(self, "video-params/w");
                let height = mpv_get_f64(self, "video-params/h");
                if width > 0.0 && height > 0.0 {
                    self.first_video_ms = Some(elapsed_ms());
                }
            }
        }
    }

    fn refresh_first_frame(&mut self) {
        if self.first_frame_ms.is_some() || !self.active || !self.restarted {
            return;
        }
        let Some(started) = self.open_started_at else {
            return;
        };
        let pos = mpv_get_f64(self, "time-pos");
        let has_video = mpv_get_f64(self, "video-params/w") > 0.0;
        let vo_ready = is_vo_configured(self);
        let has_audio = mpv_get_str(self, "audio-codec")
            .map(|c| !c.is_empty() && c != "no")
            .unwrap_or(false);
        let frame_ready = if has_selected_video_track(self) {
            has_video && vo_ready
        } else {
            has_audio
        };
        if pos > 0.01 && frame_ready {
            self.first_frame_ms = Some(started.elapsed().as_millis() as u64);
        }
    }

    /// Captures enough runtime state to rebuild the mpv context (for a GPU mode
    /// change or automatic VO fallback) without bumping the frontend playback serial.
    fn snapshot(&self) -> PlaybackSnapshot {
        let volume = mpv_get_f64(self, "volume");
        let speed = mpv_get_f64(self, "speed");
        PlaybackSnapshot {
            request: self.last_request.clone(),
            active: self.active,
            position: mpv_get_f64(self, "time-pos"),
            paused: mpv_get_str(self, "pause").as_deref() == Some("yes"),
            muted: mpv_get_str(self, "mute").as_deref() == Some("yes"),
            volume: if volume >= 0.0 { volume } else { 100.0 },
            speed: if speed > 0.0 { speed } else { 1.0 },
            audio_delay: mpv_get_f64(self, "audio-delay"),
            sub_delay: mpv_get_f64(self, "sub-delay"),
            keepaspect: mpv_get_str(self, "keepaspect"),
            panscan: mpv_get_str(self, "panscan"),
            scale: mpv_get_str(self, "scale"),
            cscale: mpv_get_str(self, "cscale"),
            deband: mpv_get_str(self, "deband"),
            tone_mapping: mpv_get_str(self, "tone-mapping"),
            sigmoid_upscaling: mpv_get_str(self, "sigmoid-upscaling"),
            glsl_shaders: mpv_get_str(self, "glsl-shaders"),
            vf: mpv_get_str(self, "vf"),
            aid: mpv_get_str(self, "aid"),
            sid: mpv_get_str(self, "sid"),
            shaders_active: self.shaders_active,
            bounds: self.bounds,
            open_count: self.open_count,
        }
    }

    /// A selected video track whose window/audio is running but whose VO never
    /// becomes configured means the GPU output path failed (common with old Intel
    /// or Radeon drivers). Returns the next fallback level once it is stuck.
    fn next_fallback_level(&mut self) -> Option<u8> {
        if !self.active
            || self.fallback_level >= 2
            || !self.media_loaded
            || mpv_get_str(self, "pause").as_deref() == Some("yes")
            || is_vo_configured(self)
            || !has_selected_video_track(self)
        {
            self.no_vo_since = None;
            return None;
        }
        let pos = mpv_get_f64(self, "time-pos");
        let has_audio = mpv_get_str(self, "audio-codec")
            .map(|c| !c.is_empty() && c != "no")
            .unwrap_or(false);
        if pos <= 0.05 && !has_audio {
            self.no_vo_since = None;
            return None;
        }
        let since = *self.no_vo_since.get_or_insert_with(Instant::now);
        if since.elapsed() >= Duration::from_millis(4000) {
            self.no_vo_since = None;
            Some(self.fallback_level + 1)
        } else {
            None
        }
    }

    fn open(
        &mut self,
        url: &str,
        user_agent: Option<&str>,
        referer: Option<&str>,
        extra_headers: Option<&HashMap<String,String>>,
        is_live: bool,
        muted: bool,
        start_sec: Option<f64>,
    ) -> Result<(), String> {
        let ua = pick_header(
            user_agent,
            lookup_header(extra_headers, "user-agent"),
            Some("VLC/3.0.20 LibVLC/3.0.20"),
        )
        .unwrap_or("VLC/3.0.20 LibVLC/3.0.20");
        let referer = pick_header(
            referer,
            lookup_header(extra_headers, "referer")
                .or_else(|| lookup_header(extra_headers, "referrer")),
            None,
        );
        mpv_set_str(self, "user-agent", ua);
        mpv_set_str(self, "referrer", referer.unwrap_or(""));

        // Forward provider headers such as Content-Auth/Content-License.
        // Always rewrite the property so credentials never leak from a previous stream.
        let (header_fields, _header_count) = build_http_header_fields(extra_headers);
        mpv_set_str(self, "http-header-fields", &header_fields);

        let started = Instant::now();
        self.is_live = is_live;
        self.last_request = Some(OpenRequest {
            url: url.to_string(),
            user_agent: Some(ua.to_string()),
            referer: referer.map(|r| r.to_string()),
            headers: extra_headers.cloned(),
            is_live,
        });
        self.open_started_at = Some(started);
        self.no_vo_since = None;
        self.first_frame_ms = None;
        self.open_cmd_ms = None;
        self.file_loaded_ms = None;
        self.first_audio_ms = None;
        self.first_video_ms = None;
        self.media_loaded = false;
        self.started = false;
        self.restarted = false;
        self.failure = None;
        self.entry_id = None;
        self.open_count = self.open_count.saturating_add(1);
        let profile = self.buffer_profile.clone();
        apply_buffer_options(self, &profile, is_live);
        if let Some(sec) = start_sec.filter(|&s| s > 5.0 && !is_live) {
            mpv_set_str(self, "start", &format!("{:.1}", sec));
        } else {
            mpv_set_str(self, "start", "none");
        }
        mpv_set_str(self, "mute", if muted { "yes" } else { "no" });
        mpv_set_str(self, "pause", "no");

        mpv_cmd(self, &["loadfile", url, "replace"])?;
        self.entry_id = mpv_get_str(self, "playlist/0/id").and_then(|s| s.parse().ok());
        self.open_cmd_ms = Some(started.elapsed().as_millis() as u64);
        self.active = true;
        apply_window_bounds(self);
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AudioPreset {
    Off,
    Night,
    Level,
    VozClara,
    CineSala,
    VozIntensa,
    Maximo,
}

impl AudioPreset {
    fn parse(value: &str) -> Result<Self, String> {
        match value.trim() {
            "" | "off" | "original" => Ok(Self::Off),
            "night" => Ok(Self::Night),
            "level" => Ok(Self::Level),
            "voz_clara" => Ok(Self::VozClara),
            "cine_sala" => Ok(Self::CineSala),
            "voz_intensa" => Ok(Self::VozIntensa),
            "maximo" => Ok(Self::Maximo),
            other => Err(format!("Filtro de audio desconocido: {}", other)),
        }
    }

    fn id(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Night => "night",
            Self::Level => "level",
            Self::VozClara => "voz_clara",
            Self::CineSala => "cine_sala",
            Self::VozIntensa => "voz_intensa",
            Self::Maximo => "maximo",
        }
    }

    fn filters(self) -> &'static str {
        match self {
            Self::Off => "",
            Self::Night => "highpass=f=75,acompressor=threshold=0.07:ratio=6:attack=5:release=250:makeup=1.2,alimiter=limit=0.80:level=false",
            Self::Level => "dynaudnorm=f=150:g=7:m=3:p=0.9",
            Self::VozClara => "highpass=f=90,lowpass=f=11000,afftdn=nr=14:nf=-34:tn=1,equalizer=f=280:t=q:w=1:g=-3.5,equalizer=f=2200:t=q:w=1.1:g=4,equalizer=f=3300:t=q:w=1:g=5.5,equalizer=f=5200:t=q:w=1.2:g=2,acompressor=threshold=0.12:ratio=3.5:attack=10:release=180:makeup=1.5:knee=3:detection=rms:link=average,dynaudnorm=f=400:g=21:m=3:p=0.92",
            Self::CineSala => "highpass=f=100,lowpass=f=10000,afftdn=nr=18:nf=-32:tn=1,equalizer=f=180:t=q:w=0.9:g=-5,equalizer=f=340:t=q:w=1.1:g=-4,equalizer=f=2600:t=q:w=1.2:g=4.5,equalizer=f=4200:t=q:w=1.1:g=2.5,acompressor=threshold=0.12:ratio=3:attack=15:release=220:makeup=2.2:knee=3:detection=rms:link=average,dynaudnorm=f=500:g=25:m=3:p=0.94",
            Self::VozIntensa => "highpass=f=95,lowpass=f=11000,afftdn=nr=18:nf=-32:tn=1,equalizer=f=250:t=q:w=1:g=-4.5,equalizer=f=1900:t=q:w=1.1:g=4.5,equalizer=f=3200:t=q:w=1:g=7,equalizer=f=4800:t=q:w=1.2:g=2.5,acompressor=threshold=0.10:ratio=4.5:attack=8:release=160:makeup=1.9:knee=2.5:detection=rms:link=average,dynaudnorm=f=350:g=21:m=4:p=0.94",
            Self::Maximo => "highpass=f=105,lowpass=f=10500,afftdn=nr=22:nf=-30:tn=1,equalizer=f=220:t=q:w=0.9:g=-5.5,equalizer=f=380:t=q:w=1:g=-3.5,equalizer=f=1800:t=q:w=1.1:g=4.5,equalizer=f=3000:t=q:w=0.95:g=8,equalizer=f=5000:t=q:w=1.1:g=3,acompressor=threshold=0.09:ratio=5:attack=8:release=140:makeup=2.1:knee=2.5:detection=rms:link=average,dynaudnorm=f=300:g=15:m=4:p=0.94",
        }
    }
}

pub struct MpvController {
    desired_audio_preset: Mutex<AudioPreset>,
    inner: Mutex<Option<MpvHandle>>,
    desired_profile: Mutex<String>,
    desired_gpu: Mutex<String>,
}

impl MpvController {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(None),
            desired_profile: Mutex::new("instant".to_string()),
            desired_audio_preset: Mutex::new(AudioPreset::Off),
            desired_gpu: Mutex::new("auto".to_string()),
        }
    }

    pub fn ensure_init(
        &self,
        parent_hwnd: isize,
        resource_dir: Option<PathBuf>,
    ) -> Result<(), String> {
        let desired_profile = self
            .desired_profile
            .lock()
            .map(|p| p.clone())
            .unwrap_or_else(|_| "instant".to_string());
        let desired_gpu = self
            .desired_gpu
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| "auto".to_string());
        let mut guard = self.inner.lock().map_err(|e| e.to_string())?;
        if guard.is_some() {
            return Ok(());
        }
        let handle = build_handle(parent_hwnd, resource_dir, &desired_profile, &desired_gpu, 0)?;
        *guard = Some(handle);
        Ok(())
    }

    fn rebuild(&self, mode_override: Option<&str>, fallback_level: u8) -> Result<(), String> {
        let desired_profile = self
            .desired_profile
            .lock()
            .map(|p| p.clone())
            .unwrap_or_else(|_| "instant".to_string());
        let desired_gpu = self
            .desired_gpu
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| "auto".to_string());
        let mut guard = self.inner.lock().map_err(|e| e.to_string())?;
        let (requested_gpu, snapshot, parent_hwnd, resource_dir) = {
            let Some(old) = guard.as_ref() else {
                return Ok(());
            };
            let requested = if let Some(mode) = mode_override {
                mode.to_string()
            } else if fallback_level > 0 {
                // Fallback must keep the resolved GPU profile rather than
                // re-expanding "auto" into a fresh primary attempt.
                old.gpu_mode.clone()
            } else {
                desired_gpu.clone()
            };
            #[cfg(windows)]
            let parent = old.parent_hwnd;
            #[cfg(not(windows))]
            let parent: isize = 0;
            (
                requested,
                old.snapshot(),
                parent,
                old.resource_dir.clone(),
            )
        };

        let mut new_handle =
            build_handle(parent_hwnd, resource_dir, &desired_profile, &requested_gpu, fallback_level)?;
        new_handle.bounds = snapshot.bounds;
        new_handle.shaders_active = snapshot.shaders_active;
        new_handle.open_count = snapshot.open_count;

        if snapshot.active {
            if let Some(req) = &snapshot.request {
                let resume_at = if !req.is_live && snapshot.position > 5.5 {
                    Some((snapshot.position - 0.5).max(0.0))
                } else {
                    None
                };
                if let Some(track) = &snapshot.aid {
                    mpv_set_str(&new_handle, "aid", track);
                }
                if let Some(track) = &snapshot.sid {
                    mpv_set_str(&new_handle, "sid", track);
                }
                new_handle.open(
                    &req.url,
                    req.user_agent.as_deref(),
                    req.referer.as_deref(),
                    req.headers.as_ref(),
                    req.is_live,
                    snapshot.muted,
                    resume_at,
                )?;
                new_handle.open_count = snapshot.open_count;
                set_volume_value(&new_handle, snapshot.volume);
                mpv_set_str(
                    &new_handle,
                    "mute",
                    if snapshot.muted { "yes" } else { "no" },
                );
                mpv_set_str(
                    &new_handle,
                    "speed",
                    &format!("{:.2}", snapshot.speed.clamp(0.25, 3.0)),
                );
                mpv_set_str(
                    &new_handle,
                    "audio-delay",
                    &format!("{:.2}", snapshot.audio_delay.clamp(-5.0, 5.0)),
                );
                mpv_set_str(
                    &new_handle,
                    "sub-delay",
                    &format!("{:.2}", snapshot.sub_delay.clamp(-15.0, 15.0)),
                );
                mpv_set_str(
                    &new_handle,
                    "pause",
                    if snapshot.paused { "yes" } else { "no" },
                );
                if let Some(v) = &snapshot.keepaspect {
                    mpv_set_str(&new_handle, "keepaspect", v);
                }
                if let Some(v) = &snapshot.panscan {
                    mpv_set_str(&new_handle, "panscan", v);
                }
                if let Some(v) = &snapshot.scale {
                    mpv_set_str(&new_handle, "scale", v);
                }
                if let Some(v) = &snapshot.cscale {
                    mpv_set_str(&new_handle, "cscale", v);
                }
                if let Some(v) = &snapshot.deband {
                    mpv_set_str(&new_handle, "deband", v);
                }
                if let Some(v) = &snapshot.tone_mapping {
                    mpv_set_str(&new_handle, "tone-mapping", v);
                }
                if let Some(v) = &snapshot.sigmoid_upscaling {
                    mpv_set_str(&new_handle, "sigmoid-upscaling", v);
                }
                if let Some(v) = &snapshot.glsl_shaders {
                    if !v.is_empty() {
                        mpv_set_str(&new_handle, "glsl-shaders", v);
                    }
                }
                if let Some(v) = &snapshot.vf {
                    mpv_set_str(&new_handle, "vf", v);
                }
            }
        } else {
            new_handle.active = false;
        }

        // Shader properties were restored after build_handle ran its initial
        // hwdec setup, so re-apply the decoder mode for the restored shader state.
        apply_hwdec_mode(&new_handle);
        apply_window_bounds(&new_handle);
        *guard = Some(new_handle);
        Ok(())
    }

    pub fn set_rect(
        &self,
        x: i32,
        y: i32,
        w: i32,
        h: i32,
        visible: bool,
        fill_window: bool,
    ) {
        let mut guard = match self.inner.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        let Some(mpv) = guard.as_mut() else { return };
        mpv.bounds = VideoBounds {
            x,
            y,
            w,
            h,
            visible,
            fill_window,
        };
        apply_window_bounds(mpv);
    }

    /// Called whenever the main Tauri window moves, resizes, minimizes, or focuses
    /// so the DWM-composited libmpv surface stays glued pixel-for-pixel behind WebView2.
    pub fn sync_bounds(&self) {
        // SetWindowPos can synchronously re-enter the main window event handler.
        // The next status heartbeat also applies the latest bounds.
        let guard = match self.inner.try_lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        let Some(mpv) = guard.as_ref() else { return };
        apply_window_bounds(mpv);
    }

    pub fn open(
        &self,
        url: &str,
        user_agent: Option<&str>,
        referer: Option<&str>,
        is_live: bool,
        muted: bool,
        start_sec: Option<f64>,
    ) -> Result<(), String> {
        self.open_with_headers(url, user_agent, referer, None, is_live, muted, start_sec)
    }

    pub fn open_with_headers(
        &self,
        url: &str,
        user_agent: Option<&str>,
        referer: Option<&str>,
        extra_headers: Option<&HashMap<String,String>>,
        is_live: bool,
        muted: bool,
        start_sec: Option<f64>,
    ) -> Result<(), String> {
        let mut guard = self.inner.lock().map_err(|e| e.to_string())?;
        let mpv = guard
            .as_mut()
            .ok_or_else(|| "Reproductor libmpv no inicializado".to_string())?;
        if let Ok(preset) = self.desired_audio_preset.lock() {
            let _ = apply_audio_preset(mpv, *preset);
        }
        mpv.open(url, user_agent, referer, extra_headers, is_live, muted, start_sec)
    }

    pub fn playback_serial(&self) -> u64 {
        self.inner
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(|mpv| mpv.open_count))
            .unwrap_or(0)
    }

    pub fn stop(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(mpv) = guard.as_mut() {
                let _ = mpv_cmd(mpv, &["stop"]);
                mpv.active = false;
                mpv.open_started_at = None;
                mpv.no_vo_since = None;
                mpv.last_request = None;
                mpv.first_frame_ms = None;
                mpv.entry_id = None;
                mpv.started = false;
                mpv.restarted = false;
                mpv.failure = None;
                mpv.media_loaded = false;
                mpv.open_cmd_ms = None;
                mpv.file_loaded_ms = None;
                mpv.first_audio_ms = None;
                mpv.first_video_ms = None;
                mpv.bounds.visible = false;
                apply_window_bounds(mpv);
            }
        }
    }

    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            *guard = None;
        }
    }

    pub fn toggle_pause(&self) {
        if let Ok(guard) = self.inner.lock() {
            if let Some(mpv) = guard.as_ref() {
                let _ = mpv_cmd(mpv, &["cycle", "pause"]);
            }
        }
    }

    pub fn set_mute(&self, muted: bool) {
        if let Ok(guard) = self.inner.lock() {
            if let Some(mpv) = guard.as_ref() {
                mpv_set_str(mpv, "mute", if muted { "yes" } else { "no" });
            }
        }
    }

    pub fn seek(&self, seconds: f64, relative: bool) {
        if let Ok(guard) = self.inner.lock() {
            if let Some(mpv) = guard.as_ref() {
                let s = format!("{:.2}", seconds);
                let mode = if relative { "relative" } else { "absolute" };
                let _ = mpv_cmd(mpv, &["seek", &s, mode]);
            }
        }
    }

    pub fn set_volume(&self, vol: f64) {
        if let Ok(guard) = self.inner.lock() {
            if let Some(mpv) = guard.as_ref() {
                let v = vol.clamp(0.0, 200.0);
                set_volume_value(mpv, v);
                if v > 0.0 {
                    mpv_set_str(mpv, "mute", "no");
                }
            }
        }
    }

    pub fn set_speed(&self, rate: f64) {
        if let Ok(guard) = self.inner.lock() {
            if let Some(mpv) = guard.as_ref() {
                mpv_set_str(mpv, "speed", &format!("{:.2}", rate.clamp(0.25, 3.0)));
            }
        }
    }

    pub fn set_fit_mode(&self, mode: i32) {
        if let Ok(guard) = self.inner.lock() {
            if let Some(mpv) = guard.as_ref() {
                match mode {
                    1 => {
                        // Estirar 16:9
                        mpv_set_str(mpv, "keepaspect", "no");
                        mpv_set_str(mpv, "panscan", "0.0");
                    }
                    2 => {
                        // Zoom (cover)
                        mpv_set_str(mpv, "keepaspect", "yes");
                        mpv_set_str(mpv, "panscan", "1.0");
                    }
                    _ => {
                        // Ajustar (contain)
                        mpv_set_str(mpv, "keepaspect", "yes");
                        mpv_set_str(mpv, "panscan", "0.0");
                    }
                }
            }
        }
    }

    pub fn set_audio_delay(&self, sec: f64) {
        if let Ok(guard) = self.inner.lock() {
            if let Some(mpv) = guard.as_ref() {
                mpv_set_str(mpv, "audio-delay", &format!("{:.2}", sec.clamp(-5.0, 5.0)));
            }
        }
    }

    pub fn set_sub_delay(&self, sec: f64) {
        if let Ok(guard) = self.inner.lock() {
            if let Some(mpv) = guard.as_ref() {
                mpv_set_str(mpv, "sub-delay", &format!("{:.2}", sec.clamp(-15.0, 15.0)));
            }
        }
    }

    /// Starts (`Some(path)`) or stops (`None`) copying the demuxed stream to disk
    /// without re-encoding (mpv `stream-record`).
    pub fn set_stream_record(&self, path: Option<&str>) -> Result<(), String> {
        let guard = self.inner.lock().map_err(|_| "Reproductor ocupado".to_string())?;
        let mpv = guard.as_ref().ok_or_else(|| "Reproductor no iniciado".to_string())?;
        if path.is_some() && !mpv.active {
            return Err("No hay ningún canal reproduciéndose".into());
        }
        mpv_set_str_result(mpv, "stream-record", path.unwrap_or(""))
    }

    /// Live timeshift inside the demuxer cache. Returns seconds behind the newest cached frame.
    pub fn live_timeshift(&self, action: &str) -> Result<f64, String> {
        let guard = self.inner.lock().map_err(|_| "Reproductor ocupado".to_string())?;
        let mpv = guard.as_ref().ok_or_else(|| "Reproductor no iniciado".to_string())?;
        if !mpv.active {
            return Err("No hay ningún canal reproduciéndose".into());
        }
        match action {
            "back" => mpv_cmd(mpv, &["seek", "-10", "relative"])?,
            "forward" => mpv_cmd(mpv, &["seek", "10", "relative"])?,
            "pause" => mpv_set_str_result(mpv, "pause", "yes")?,
            "resume" => mpv_set_str_result(mpv, "pause", "no")?,
            "live" => {
                let end = mpv_get_f64(mpv, "demuxer-cache-time");
                if end > 1.0 {
                    mpv_cmd(mpv, &["seek", &format!("{:.2}", end - 1.0), "absolute"])?;
                }
                mpv_set_str_result(mpv, "pause", "no")?;
            }
            "status" => {}
            _ => return Err("Acción de directo no válida".into()),
        }
        Ok(timeshift_behind(mpv_get_f64(mpv, "demuxer-cache-time"), mpv_get_f64(mpv, "time-pos")))
    }

    pub fn add_sub_url(&self, url: &str) {
        if let Ok(guard) = self.inner.lock() {
            if let Some(mpv) = guard.as_ref() {
                let _ = mpv_cmd(mpv, &["sub-add", url, "select"]);
            }
        }
    }

    pub fn set_audio_track(&self, id: i64) {
        if let Ok(guard) = self.inner.lock() {
            if let Some(mpv) = guard.as_ref() {
                mpv_set_str(mpv, "aid", &id.to_string());
            }
        }
    }

    pub fn set_audio_preset(&self, preset_id: &str) -> Result<String, String> {
        let preset = AudioPreset::parse(preset_id)?;
        let mut guard = self.inner.lock().map_err(|e| e.to_string())?;
        let mpv = guard
            .as_mut()
            .ok_or_else(|| "Reproductor no inicializado".to_string())?;
        apply_audio_preset(mpv, preset)?;
        if let Ok(mut desired) = self.desired_audio_preset.lock() {
            *desired = preset;
        }
        Ok(preset.id().to_string())
    }

    pub fn set_sub_track(&self, id: i64) {
        if let Ok(guard) = self.inner.lock() {
            if let Some(mpv) = guard.as_ref() {
                if id <= 0 {
                    mpv_set_str(mpv, "sid", "no");
                } else {
                    mpv_set_str(mpv, "sid", &id.to_string());
                }
            }
        }
    }

    pub fn set_sub_scale(&self, scale: f64) {
        if let Ok(guard) = self.inner.lock() {
            if let Some(mpv) = guard.as_ref() {
                mpv_set_str(mpv, "sub-scale", &format!("{:.2}", scale.clamp(0.6, 2.2)));
            }
        }
    }

    pub fn set_video_track(&self, id: i64) {
        if let Ok(guard) = self.inner.lock() {
            if let Some(mpv) = guard.as_ref() {
                if id <= 0 {
                    mpv_set_str(mpv, "vid", "auto");
                } else {
                    mpv_set_str(mpv, "vid", &id.to_string());
                }
            }
        }
    }

    pub fn set_gpu_mode(&self, mode: &str) {
        if let Ok(mut desired) = self.desired_gpu.lock() {
            *desired = mode.to_string();
        }
        // The video output driver and hardware decoder both have to be rebuilt
        // for a GPU mode change (especially legacy/CPU compatibility modes).
        let _ = self.rebuild(Some(mode), 0);
    }

    /// Applies one of 3 startup/buffering profiles: "instant" | "balanced" | "stable"
    pub fn set_buffer_profile(&self, profile: &str) {
        if let Ok(mut desired) = self.desired_profile.lock() {
            *desired = profile.to_string();
        }
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(mpv) = guard.as_mut() {
                mpv.buffer_profile = profile.to_string();
                let is_live = mpv.is_live;
                apply_buffer_options(mpv, profile, is_live);
            }
        }
    }

    pub fn apply_scaling(&self, opts: &ScalingOptions) -> Result<String, String> {
        let mut guard = self.inner.lock().map_err(|e| e.to_string())?;
        let mpv = guard
            .as_mut()
            .ok_or_else(|| "Reproductor no inicializado".to_string())?;

        if !opts.enabled {
            mpv.shaders_active = false;
            mpv_set_str(mpv, "glsl-shaders", "");
            mpv_set_str(mpv, "vf", "");
            mpv_set_str(mpv, "scale", "bilinear");
            mpv_set_str(mpv, "deband", "no");
            apply_hwdec_mode(mpv);
            return Ok("Escalado GPU desactivado".to_string());
        }

        mpv.shaders_active = (opts.scaling_type != "OFF"
            && opts.scaling_type != "SharpBilinear"
            && opts.scaling_type != "Integer")
            || opts.frame_gen != "OFF";

        let mut shaders: Vec<String> = Vec::new();
        let scale: &str;
        mpv.shader_ver += 1;
        let ver = mpv.shader_ver;

        let mut add_shader = |file_name: &str, intensity: f32| {
            let src_path = mpv.shader_dir.join(file_name);
            if let Ok(tpl) = std::fs::read_to_string(&src_path) {
                let rendered = tpl.replace(
                    "@INTENSITY@",
                    &format!("{:.2}", intensity.clamp(0.0, 1.0)),
                );
                let tmp = std::env::temp_dir()
                    .join(format!("supertv_tauri_{}_{}.glsl", file_name, ver));
                if std::fs::write(&tmp, rendered).is_ok() {
                    shaders.push(tmp.to_string_lossy().replace('\\', "/"));
                }
            }
        };

        let sharp = (opts.sharpness as f32 / 10.0).clamp(0.15, 1.0);
        match opts.scaling_type.as_str() {
            "Anime4K" => {
                let str_val = match opts.anime4k_size.as_str() {
                    "S" => 0.35,
                    "M" => 0.55,
                    "L" => 0.72,
                    "VL" => 0.85,
                    "UL" => 1.0,
                    _ => 0.55,
                };
                add_shader("anime4k_fast.glsl", str_val);
                scale = "ewa_lanczossharp";
            }
            "FSR" | "SGSR" => {
                add_shader("fsr1_easu_rcas.glsl", sharp);
                scale = "spline36";
            }
            "LS1" => {
                add_shader("cas_sharpen.glsl", sharp);
                add_shader("adaptive_sharpen.glsl", (sharp * 0.7).clamp(0.1, 0.85));
                scale = "ewa_lanczossharp";
            }
            "NIS" | "BCAS" => {
                add_shader("cas_sharpen.glsl", sharp);
                scale = if opts.scaling_type == "BCAS" {
                    "bicubic"
                } else {
                    "spline36"
                };
            }
            "SharpBilinear" => {
                scale = "bilinear";
            }
            "Integer" | "XBR" => {
                scale = "nearest";
            }
            _ => {
                scale = "bilinear";
            }
        }

        mpv_set_str(mpv, "scale", scale);
        mpv_set_str(mpv, "cscale", "spline36");
        mpv_set_str(mpv, "sigmoid-upscaling", "no");
        mpv_set_str(
            mpv,
            "deband",
            if opts.scaling_type == "OFF" {
                "no"
            } else {
                "yes"
            },
        );
        mpv_set_str(
            mpv,
            "tone-mapping",
            if opts.hdr_support { "hable" } else { "auto" },
        );
        mpv_set_str(mpv, "glsl-shaders", &shaders.join(if cfg!(windows) { ";" } else { ":" }));

        if opts.frame_gen != "OFF" {
            let fps = opts.target_fps.clamp(48, 120);
            mpv_set_str(
                mpv,
                "vf",
                &format!("lavfi=[minterpolate=fps={}:mi_mode=blend]", fps),
            );
        } else {
            mpv_set_str(mpv, "vf", "");
        }

        apply_hwdec_mode(mpv);

        Ok(format!(
            "Escalado nativo activo: {} · {}",
            opts.scaling_type,
            if opts.frame_gen == "OFF" {
                "FPS nativos".to_string()
            } else {
                format!("{} {} FPS", opts.frame_gen, opts.target_fps)
            }
        ))
    }

    pub fn apply_custom_shaders(&self, items: &[(String, f32)]) -> Result<String, String> {
        let mut guard = self.inner.lock().map_err(|e| e.to_string())?;
        let mpv = guard
            .as_mut()
            .ok_or_else(|| "Reproductor no inicializado".to_string())?;

        if items.iter().any(|(name, strength)| !strength.is_finite() || !matches!(
            name.as_str(), "anime4k_fast.glsl" | "fsr1_easu_rcas.glsl" |
                "cas_sharpen.glsl" | "adaptive_sharpen.glsl"
        )) {
            return Err("Shader no reconocido".into());
        }
        if items.is_empty() {
            mpv.shaders_active = false;
            mpv_set_str(mpv, "glsl-shaders", "");
            mpv_set_str(mpv, "scale", "bilinear");
            apply_hwdec_mode(mpv);
            return Ok("Shaders GPU desactivados".to_string());
        }

        mpv.shaders_active = true;
        mpv.shader_ver += 1;
        let ver = mpv.shader_ver;
        let mut paths = Vec::new();
        for (file_name, intensity) in items {
            let src_path = mpv.shader_dir.join(file_name);
            if let Ok(tpl) = std::fs::read_to_string(&src_path) {
                let rendered = tpl.replace(
                    "@INTENSITY@",
                    &format!("{:.2}", intensity.clamp(0.0, 1.0)),
                );
                let tmp = std::env::temp_dir()
                    .join(format!("supertv_tauri_custom_{}_{}.glsl", file_name, ver));
                if std::fs::write(&tmp, rendered).is_ok() {
                    paths.push(tmp.to_string_lossy().replace('\\', "/"));
                }
            }
        }
        mpv_set_str(mpv, "scale", "spline36");
        mpv_set_str(mpv, "sigmoid-upscaling", "no");
        mpv_set_str(mpv, "glsl-shaders", &paths.join(if cfg!(windows) { ";" } else { ":" }));
        apply_hwdec_mode(mpv);
        Ok(format!("Shaders GPU activos: {}", paths.len()))
    }

    pub fn get_status(&self) -> PlayerStatus {
        let (status, fallback_to) = {
            let mut guard = match self.inner.lock() {
                Ok(g) => g,
                Err(_) => return empty_status(),
            };
            let Some(mpv) = guard.as_mut() else {
                return empty_status();
            };
            mpv.refresh_open_stages();
            mpv.refresh_first_frame();
            // Re-assert the DWM z-order/visibility on every heartbeat. Maximize,
            // unmaximize and fullscreen transitions can make Windows reshuffle the
            // top-level popup even when the frontend bounds did not change.
            apply_window_bounds(mpv);
            let fallback_to = mpv.next_fallback_level();
            let paused = mpv_get_str(mpv, "pause").as_deref() == Some("yes");
            let muted = mpv_get_str(mpv, "mute").as_deref() == Some("yes");
            let buffering = mpv_get_str(mpv, "paused-for-cache").as_deref() == Some("yes")
                || mpv_get_str(mpv, "core-idle").as_deref() == Some("yes");
            let stalled = mpv.active && buffering;
            let pos = if mpv.media_loaded { mpv_get_f64(mpv, "time-pos") } else { 0.0 };
            let dur = if mpv.media_loaded { mpv_get_f64(mpv, "duration") } else { 0.0 };
            let buf = mpv_get_f64(mpv, "demuxer-cache-duration");
            let vol = mpv_get_f64(mpv, "volume");
            let fps = mpv_get_f64(mpv, "estimated-vf-fps");
            let src_fps = mpv_get_f64(mpv, "container-fps");

            let (audio_tracks, sub_tracks, video_tracks) = parse_tracks(mpv);

            (
                PlayerStatus {
                    active: mpv.active,
                    playing: mpv.active && !paused,
                    muted,
                    buffering: stalled && pos <= 0.1,
                    stalled,
                    position: pos,
                    duration: dur,
                    buffer_secs: buf,
                    volume: if vol >= 0.0 { vol } else { 100.0 },
                    fps,
                    source_fps: src_fps,
                    audio_tracks,
                    sub_tracks,
                    video_tracks,
                    error: mpv.failure.clone(),
                    playback_serial: mpv.open_count,
                    first_frame_ms: mpv.first_frame_ms,
                },
                fallback_to,
            )
        };

        if let Some(level) = fallback_to {
            if self.rebuild(None, level).is_err() {
                if let Ok(mut guard) = self.inner.lock() {
                    if let Some(mpv) = guard.as_mut() {
                        mpv.fallback_level = level;
                        mpv.no_vo_since = None;
                    }
                }
            }
        }
        status
    }

    pub fn get_stats(&self) -> serde_json::Value {
        let Ok(mut guard) = self.inner.lock() else {
            return serde_json::json!({});
        };
        let Some(mpv) = guard.as_mut() else {
            return serde_json::json!({});
        };
        mpv.refresh_open_stages();
        mpv.refresh_first_frame();
        if !mpv.media_loaded {
            return serde_json::json!({
                "open_count": mpv.open_count, "playback_serial": mpv.open_count,
                "open_cmd_ms": mpv.open_cmd_ms, "is_live": mpv.is_live,
                "gpu_mode": mpv.gpu_mode, "buffer_profile": mpv.buffer_profile,
            });
        }
        let width = mpv_get_f64(mpv, "video-params/w") as i64;
        let height = mpv_get_f64(mpv, "video-params/h") as i64;
        let fps = mpv_get_f64(mpv, "estimated-vf-fps");
        let container_fps = mpv_get_f64(mpv, "container-fps");
        let vcodec = mpv_get_str(mpv, "video-codec").unwrap_or_else(|| "—".to_string());
        let acodec = mpv_get_str(mpv, "audio-codec").unwrap_or_else(|| "—".to_string());
        let hwdec = mpv_get_str(mpv, "hwdec-current").unwrap_or_else(|| "—".to_string());
        let dropped = mpv_get_f64(mpv, "frame-drop-count") as i64;
        let cache_secs = mpv_get_f64(mpv, "demuxer-cache-duration");
        let cache_kb = (mpv_get_f64(mpv, "demuxer-cache-state/fw-bytes") / 1024.0) as i64;
        let speed = mpv_get_f64(mpv, "speed");
        let current_vo = mpv_get_str(mpv, "current-vo").unwrap_or_default();
        let vo_configured = is_vo_configured(mpv);
        serde_json::json!({
            "width": width,
            "height": height,
            "fps": fps,
            "container_fps": container_fps,
            "video_codec": vcodec,
            "audio_codec": acodec,
            "hwdec": hwdec,
            "dropped_frames": dropped,
            "cache_secs": cache_secs,
            "cache_kb": cache_kb,
            "speed": speed,
            "gpu_mode": mpv.gpu_mode.clone(),
            "effective_vo": current_vo,
            "vo_configured": vo_configured,
            "fallback_level": mpv.fallback_level,
            "buffer_profile": mpv.buffer_profile.clone(),
            "is_live": mpv.is_live,
            "first_frame_ms": mpv.first_frame_ms,
            "open_count": mpv.open_count,
            "playback_serial": mpv.open_count,
            "open_cmd_ms": mpv.open_cmd_ms,
            "file_loaded_ms": mpv.file_loaded_ms,
            "first_audio_ms": mpv.first_audio_ms,
            "first_video_ms": mpv.first_video_ms,
        })
    }
}

fn build_handle(
    parent_hwnd: isize,
    resource_dir: Option<PathBuf>,
    desired_profile: &str,
    desired_gpu: &str,
    fallback_level: u8,
) -> Result<MpvHandle, String> {
    let dll_path = find_libmpv_dll(resource_dir.as_ref())
        .ok_or_else(|| "No se encontró libmpv-2.dll junto al ejecutable.".to_string())?;
    let dll_path = prepare_libmpv_dll(dll_path);
    let shader_dir = find_shader_dir(resource_dir.as_ref());
    let lib = load_libmpv_library(&dll_path)?;

    unsafe {
        let mpv_create: MpvCreateFn = *lib
            .get::<MpvCreateFn>(b"mpv_create\0")
            .map_err(|e| format!("libmpv inválido (mpv_create): {}", e))?;
        let mpv_initialize: MpvInitializeFn = *lib
            .get::<MpvInitializeFn>(b"mpv_initialize\0")
            .map_err(|e| format!("libmpv inválido (mpv_initialize): {}", e))?;
        let mpv_set_option_string: MpvSetOptionStringFn = *lib
            .get::<MpvSetOptionStringFn>(b"mpv_set_option_string\0")
            .map_err(|e| format!("libmpv inválido (mpv_set_option_string): {}", e))?;
        let set_prop: MpvSetPropertyStringFn = *lib
            .get::<MpvSetPropertyStringFn>(b"mpv_set_property_string\0")
            .map_err(|e| format!("libmpv inválido (mpv_set_property_string): {}", e))?;
        let get_prop: MpvGetPropertyStringFn = *lib
            .get::<MpvGetPropertyStringFn>(b"mpv_get_property_string\0")
            .map_err(|e| format!("libmpv inválido (mpv_get_property_string): {}", e))?;
        let set_prop_double: MpvSetPropertyDoubleFn = *lib
            .get::<MpvSetPropertyDoubleFn>(b"mpv_set_property\0")
            .map_err(|e| format!("libmpv inválido (mpv_set_property): {}", e))?;
        let command: MpvCommandFn = *lib
            .get::<MpvCommandFn>(b"mpv_command\0")
            .map_err(|e| format!("libmpv inválido (mpv_command): {}", e))?;
        let wait_event = *lib.get::<MpvWaitEventFn>(b"mpv_wait_event\0")
            .map_err(|e| format!("libmpv inválido (mpv_wait_event): {}", e))?;
        let free: MpvFreeFn = *lib
            .get::<MpvFreeFn>(b"mpv_free\0")
            .map_err(|e| format!("libmpv inválido (mpv_free): {}", e))?;
        let destroy: MpvTerminateDestroyFn = *lib
            .get::<MpvTerminateDestroyFn>(b"mpv_terminate_destroy\0")
            .map_err(|e| format!("libmpv inválido (mpv_terminate_destroy): {}", e))?;

        let ctx = mpv_create();
        if ctx.is_null() {
            return Err("mpv_create() devolvió null".to_string());
        }

        #[cfg(windows)]
        let video_hwnd = match if cfg!(test) {
            Ok(0)
        } else {
            create_mpv_popup_hwnd()
        } {
            Ok(hwnd) => hwnd,
            Err(e) => {
                destroy(ctx);
                return Err(e);
            }
        };
        #[cfg(not(windows))]
        let video_hwnd: isize = 0;

        let set = |k: &str, v: &str| {
            if let (Ok(ck), Ok(cv)) = (CString::new(k), CString::new(v)) {
                mpv_set_option_string(ctx, ck.as_ptr(), cv.as_ptr());
            }
        };

        let wid_str = video_hwnd.to_string();
        set("wid", &wid_str);

        #[cfg(windows)]
        let (has_hw_gpu, effective_gpu) = {
            let gpu = crate::gpu_detect::detect_primary_gpu();
            let low = gpu.name.to_lowercase();
            let has_real_gpu = !low.contains("microsoft basic")
                && !low.contains("basic render")
                && !low.contains("virtual")
                && !low.contains("remote")
                && gpu.vendor != "unknown";
            let requested = if desired_gpu == "auto" || desired_gpu.trim().is_empty() {
                gpu.recommended_mode.clone()
            } else {
                desired_gpu.to_string()
            };
            let effective = if requested.is_empty() || requested == "auto" {
                "d3d11".to_string()
            } else {
                requested
            };
            let legacy_mode = matches!(
                effective.as_str(),
                "dxva2" | "cpu" | "legacy" | "amd_legacy" | "intel_legacy" | "nvidia_legacy"
            );
            if !has_real_gpu || fallback_level >= 2 {
                // Compatibility path: no GPU present, or both the selected GPU
                // path and the OpenGL/D3D9 compatibility path failed.
                if fallback_level >= 2 {
                    set("vo", "direct3d");
                } else {
                    set("vo", "gpu,direct3d");
                }
                set("hwdec", "no");
            } else if fallback_level >= 1 || legacy_mode {
                // Legacy/compatibility profile: avoids gpu-next and D3D11 flip
                // presentation, which commonly fail on old Intel/Radeon drivers.
                set("vo", "gpu,direct3d");
                set("gpu-api", "opengl");
                set("gpu-context", "win");
                set("d3d11-flip", "no");
                set("angle-flip", "no");
                set("tone-mapping", "bt.2446a");
                set("dither-depth", "auto");
            } else {
                // Flip-model presentation must stay disabled for transparent/DWM
                // composition and often misbehaves on older Windows drivers.
                set("vo", "gpu-next,gpu");
                set("gpu-api", "d3d11");
                set("gpu-context", "d3d11");
                set("d3d11-flip", "no");
                set("angle-flip", "no");
                set("tone-mapping", "bt.2446a");
                set("dither-depth", "auto");
            }
            set(
                "hwdec",
                hwdec_value(has_real_gpu, &effective, fallback_level, false),
            );
            (has_real_gpu, effective)
        };
        #[cfg(not(windows))]
        let (has_hw_gpu, effective_gpu) = {
            let requested = if desired_gpu.is_empty() { "auto" } else { desired_gpu };
            let effective = match requested {
                "cpu" => "cpu".to_string(),
                "auto" => "auto".to_string(),
                _ => "auto".to_string(),
            };
            set(
                "vo",
                if fallback_level >= 1 {
                    "gpu"
                } else {
                    "gpu-next,gpu"
                },
            );
            set(
                "hwdec",
                hwdec_value(true, &effective, fallback_level, false),
            );
            set("tone-mapping", "bt.2446a");
            set("dither-depth", "auto");
            (true, effective)
        };

        set("vd-lavc-fast", "yes");
        set("video-sync", "audio");
        set("deinterlace", "auto");
        set("tls-verify", "yes");
        set("cache", "yes");
        set("cache-on-disk", "no");
        set("cache-pause-initial", "no");
        set("cache-pause-wait", "1.0");
        set("cache-secs", "900");
        set("stream-buffer-size", "4MiB");
        set("demuxer-max-bytes", vod_cache_budget().0);
        set("demuxer-max-back-bytes", vod_cache_budget().1);
        set("demuxer-readahead-secs", "900");
        set("demuxer-lavf-probesize", "1048576");
        set("demuxer-lavf-analyzeduration", "1.5");
        set("network-timeout", "15");
        // Reconnect options belong to the FFmpeg protocol layer, not the demuxer.
        // Keeping them on demuxer-lavf-o made mpv silently ignore them.
        set(
            "stream-lavf-o",
            "reconnect=1,reconnect_streamed=1,reconnect_delay_max=4,reconnect_on_network_error=1",
        );
        set("aid", "auto");
        set("alang", "es-419,es-mx,lat,es,spa,en,eng");
        set("audio-channels", "stereo");
        set("audio-normalize-downmix", "yes");
        set("audio-pitch-correction", "yes");
        set("volume-max", "200");
        set("keep-open", "no");
        set("osc", if cfg!(windows) { "no" } else { "yes" });
        set("osd-level", "0");

        #[cfg(test)]
        {
            set("vo", "null");
            set("ao", "null");
            set("hwdec", "no");
        }
        let rc = mpv_initialize(ctx);
        if rc < 0 {
            destroy(ctx);
            #[cfg(windows)]
            {
                DestroyWindow(video_hwnd as HWND);
            }
            return Err(format!("mpv_initialize falló con código {}", rc));
        }

        let handle = MpvHandle {
            _lib: lib,
            ctx,
            #[cfg(windows)]
            parent_hwnd,
            #[cfg(windows)]
            video_hwnd,
            resource_dir,
            bounds: VideoBounds::default(),
            set_prop,
            get_prop,
            set_prop_double,
            command,
            free,
            destroy,
            active: false,
            gpu_mode: effective_gpu,
            fallback_level,
            no_vo_since: None,
            last_request: None,
            shader_dir,
            shader_ver: 0,
            buffer_profile: desired_profile.to_string(),
            is_live: false,
            shaders_active: false,
            has_hw_gpu,
            open_started_at: None,
            first_frame_ms: None,
            open_count: 0,
            wait_event,
            entry_id: None,
            started: false,
            restarted: false,
            failure: None,
            media_loaded: false,
            open_cmd_ms: None,
            file_loaded_ms: None,
            first_audio_ms: None,
            first_video_ms: None,
        };
        apply_hwdec_mode(&handle);
        apply_buffer_options(&handle, desired_profile, false);
        Ok(handle)
    }
}

fn hwdec_value(has_hw_gpu: bool, gpu_mode: &str, fallback_level: u8, copy: bool) -> &'static str {
    if !has_hw_gpu || gpu_mode == "cpu" || fallback_level >= 2 {
        return "no";
    }
    if fallback_level == 1 {
        if matches!(
            gpu_mode,
            "dxva2" | "legacy" | "amd_legacy" | "intel_legacy"
        ) {
            return "dxva2-copy,auto-safe";
        }
        if cfg!(windows) {
            return "d3d11va-copy,auto-safe";
        }
        return "auto-copy";
    }
    match gpu_mode {
        "nvdec" | "nvidia" => {
            if copy {
                "nvdec-copy,d3d11va-copy,auto-safe"
            } else {
                "nvdec,d3d11va,auto-safe"
            }
        }
        "dxva2" | "legacy" | "amd_legacy" | "intel_legacy" => "dxva2-copy,auto-safe",
        // Old NVIDIA cards use the OpenGL compatibility VO, so decode on the
        // GPU and copy frames back instead of requesting a D3D11 interop path.
        "nvidia_legacy" => "d3d11va-copy,auto-safe",
        "d3d11" | "amd" | "intel" => {
            if copy {
                "d3d11va-copy,auto-safe"
            } else {
                "d3d11va,auto-safe"
            }
        }
        _ => {
            if copy {
                if cfg!(windows) {
                    "d3d11va-copy,auto-safe"
                } else {
                    "auto-copy"
                }
            } else if cfg!(windows) {
                "d3d11va,auto-safe"
            } else {
                "auto-safe"
            }
        }
    }
}

fn apply_hwdec_mode(mpv: &MpvHandle) {
    let hwdec = hwdec_value(
        mpv.has_hw_gpu,
        &mpv.gpu_mode,
        mpv.fallback_level,
        mpv.shaders_active,
    );
    mpv_set_str(mpv, "hwdec", hwdec);
}

fn set_volume_value(mpv: &MpvHandle, vol: f64) {
    let mut v = vol.clamp(0.0, 200.0);
    if let Ok(ck) = CString::new("volume") {
        unsafe {
            (mpv.set_prop_double)(mpv.ctx, ck.as_ptr(), MPV_FORMAT_DOUBLE, &mut v);
        }
    }
}

/// Live profiles actually change cache size, readahead and probe time. The previous
/// implementation let `open()` overwrite probesize/analyzeduration, so the UI profile
/// was mostly cosmetic for live streams.
fn apply_buffer_options(mpv: &MpvHandle, profile: &str, is_live: bool) {
    let (
        cache_secs,
        readahead,
        probesize,
        analyze,
        pause_wait,
        stream_buf,
        max_bytes,
        max_back,
        hls_edge,
    ) = if is_live {
        match profile {
            "instant" => (
                "4", "1", "262144", "0.3", "0.2", "3MiB", "64MiB", "16MiB", "1",
            ),
            "stable" => (
                "16", "4", "1048576", "1.5", "3.0", "8MiB", "256MiB", "48MiB", "3",
            ),
            _ => (
                "8", "2", "524288", "0.6", "1.0", "4MiB", "128MiB", "32MiB", "2",
            ),
        }
    } else {
        let (probesize, analyze, pause_wait, stream_buf) = match profile {
            "instant" => ("524288", "0.8", "0.5", "2MiB"),
            "stable" => ("2097152", "2.5", "3.0", "8MiB"),
            _ => ("1048576", "1.5", "1.0", "4MiB"),
        };
        (
            "600", "600", probesize, analyze, pause_wait, stream_buf, vod_cache_budget().0, vod_cache_budget().1, "3",
        )
    };

    mpv_set_str(mpv, "cache-secs", cache_secs);
    mpv_set_str(mpv, "demuxer-readahead-secs", readahead);
    mpv_set_str(mpv, "demuxer-lavf-probesize", probesize);
    mpv_set_str(mpv, "demuxer-lavf-analyzeduration", analyze);
    mpv_set_str(mpv, "cache-pause-wait", pause_wait);
    mpv_set_str(mpv, "stream-buffer-size", stream_buf);
    mpv_set_str(mpv, "demuxer-max-bytes", max_bytes);
    mpv_set_str(mpv, "demuxer-max-back-bytes", max_back);
    // Start close to the live edge in the instant profile. Default is 3 segments,
    // which can add seconds before the first decodable segment is reached.
    mpv_set_str(mpv, "hls-live-edge", hls_edge);
    // Allow seeking back inside the already-downloaded cache on live streams (timeshift).
    mpv_set_str(mpv, "demuxer-seekable-cache", "yes");
}

fn timeshift_behind(cache_end: f64, position: f64) -> f64 {
    if cache_end > 0.0 && position > 0.0 && cache_end.is_finite() && position.is_finite() {
        (cache_end - position).max(0.0)
    } else {
        0.0
    }
}

#[test]
fn timeshift_behind_ignores_missing_values() {
    assert_eq!(timeshift_behind(0.0, 12.0), 0.0);
    assert_eq!(timeshift_behind(30.0, 0.0), 0.0);
    assert_eq!(timeshift_behind(f64::NAN, 3.0), 0.0);
    assert_eq!(timeshift_behind(30.0, 40.0), 0.0);
    assert!((timeshift_behind(52.5, 40.0) - 12.5).abs() < 1e-9);
}

fn apply_window_bounds(mpv: &MpvHandle) {
    #[cfg(windows)]
    unsafe {
        let vhwnd = mpv.video_hwnd as HWND;
        let phwnd = mpv.parent_hwnd as HWND;
        if vhwnd.is_null() || phwnd.is_null() {
            return;
        }
        let b = mpv.bounds;
        if !mpv.active || !b.visible
            || b.w <= 0
            || b.h <= 0
            || IsIconic(phwnd) != 0
            || IsWindowVisible(phwnd) == 0
        {
            if IsWindowVisible(vhwnd) != 0 {
                ShowWindow(vhwnd, SW_HIDE);
            }
            return;
        }
        let (mut x, mut y, mut w, mut h) = (b.x, b.y, b.w, b.h);
        if b.fill_window {
            // The frontend viewport (innerWidth/innerHeight/DPR) can lag during
            // maximize or fullscreen transitions. Ask Win32 for the authoritative
            // client rect instead so the popup always covers the whole window.
            let mut rc: RECT = std::mem::zeroed();
            if GetClientRect(phwnd, &mut rc) != 0 {
                let mut top_left = POINT {
                    x: rc.left,
                    y: rc.top,
                };
                let mut bottom_right = POINT {
                    x: rc.right,
                    y: rc.bottom,
                };
                if ClientToScreen(phwnd, &mut top_left) != 0
                    && ClientToScreen(phwnd, &mut bottom_right) != 0
                {
                    let cw = bottom_right.x - top_left.x;
                    let ch = bottom_right.y - top_left.y;
                    if cw > 0 && ch > 0 {
                        x = top_left.x;
                        y = top_left.y;
                        w = cw;
                        h = ch;
                    }
                }
            }
        } else {
            let mut pt = POINT { x, y };
            if ClientToScreen(phwnd, &mut pt) != 0 {
                x = pt.x;
                y = pt.y;
            }
        }
        if w <= 0 || h <= 0 {
            if IsWindowVisible(vhwnd) != 0 {
                ShowWindow(vhwnd, SW_HIDE);
            }
            return;
        }
        // This runs on every status heartbeat. Re-placing an unchanged window makes
        // Windows recomposite the video surface, which shows up as periodic stutter,
        // so only touch it when its rect, visibility or z-order actually drifted.
        let mut cur: RECT = std::mem::zeroed();
        let placed = GetWindowRect(vhwnd, &mut cur) != 0
            && cur.left == x
            && cur.top == y
            && cur.right - cur.left == w
            && cur.bottom - cur.top == h;
        if placed && IsWindowVisible(vhwnd) != 0 && GetWindow(vhwnd, GW_HWNDPREV) == phwnd {
            return;
        }
        // Position the borderless DWM popup immediately BEHIND the transparent
        // main WebView2 window so video shines cleanly through transparent regions
        // while Vesper Glass HUD controls float razor-sharp on top.
        SetWindowPos(
            vhwnd,
            phwnd,
            x,
            y,
            w,
            h,
            SWP_NOACTIVATE | SWP_SHOWWINDOW,
        );
    }
    #[cfg(not(windows))]
    let _ = mpv;
}

fn empty_status() -> PlayerStatus {
    PlayerStatus {
        active: false,
        playing: false,
        muted: false,
        buffering: false,
        stalled: false,
        position: 0.0,
        duration: 0.0,
        buffer_secs: 0.0,
        volume: 100.0,
        fps: 0.0,
        source_fps: 0.0,
        audio_tracks: vec![],
        sub_tracks: vec![],
        video_tracks: vec![],
        error: None,
        playback_serial: 0,
        first_frame_ms: None,
    }
}

fn valid_header_value(value: &str) -> bool {
    !value.is_empty()
        && !value
            .bytes()
            .any(|b| b == b'\r' || b == b'\n' || b == 0)
}

fn lookup_header<'a>(
    headers: Option<&'a HashMap<String, String>>,
    name: &str,
) -> Option<&'a str> {
    headers.and_then(|headers| {
        headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    })
}

fn pick_header<'a>(
    preferred: Option<&'a str>,
    fallback: Option<&'a str>,
    default: Option<&'a str>,
) -> Option<&'a str> {
    preferred
        .filter(|value| valid_header_value(value))
        .or_else(|| fallback.filter(|value| valid_header_value(value)))
        .or(default)
}

fn valid_header_name(name: &str) -> bool {
    !name.is_empty()
        && name.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'!' | b'#' | b'$' | b'%' | b'&' | b'\'' | b'*' | b'+' | b'-' | b'.' | b'^' | b'_' | b'`' | b'|' | b'~'
                )
        })
}

fn escape_mpv_list_item(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        if ch == '\\' || ch == ',' {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// Builds mpv's comma-separated `http-header-fields` list. User-Agent and
/// Referer are handled by dedicated mpv options; everything else (for example
/// Magis Content-Auth/Content-License) is forwarded verbatim after sanitizing.
fn build_http_header_fields(headers: Option<&HashMap<String, String>>) -> (String, usize) {
    let Some(headers) = headers else {
        return (String::new(), 0);
    };
    let mut entries = Vec::new();
    for (raw_name, raw_value) in headers {
        let name = raw_name.trim();
        if !valid_header_name(name)
            || !valid_header_value(raw_value)
            || name.eq_ignore_ascii_case("user-agent")
            || name.eq_ignore_ascii_case("referer")
            || name.eq_ignore_ascii_case("referrer")
        {
            continue;
        }
        entries.push(format!(
            "{}: {}",
            escape_mpv_list_item(name),
            escape_mpv_list_item(raw_value)
        ));
    }
    entries.sort();
    let count = entries.len();
    (entries.join(","), count)
}

fn mpv_set_str_result(mpv: &MpvHandle, key: &str, val: &str) -> Result<(), String> {
    let ck = CString::new(key).map_err(|e| e.to_string())?;
    let cv = CString::new(val).map_err(|e| e.to_string())?;
    let rc = unsafe { (mpv.set_prop)(mpv.ctx, ck.as_ptr(), cv.as_ptr()) };
    if rc < 0 {
        Err(format!("mpv_set_property_string({}) falló ({})", key, rc))
    } else {
        Ok(())
    }
}

fn apply_audio_preset(mpv: &MpvHandle, preset: AudioPreset) -> Result<(), String> {
    mpv_set_str_result(mpv, "af", preset.filters())
}

fn mpv_set_str(mpv: &MpvHandle, key: &str, val: &str) {
    if let (Ok(ck), Ok(cv)) = (CString::new(key), CString::new(val)) {
        unsafe { (mpv.set_prop)(mpv.ctx, ck.as_ptr(), cv.as_ptr()) };
    }
}

fn mpv_get_str(mpv: &MpvHandle, key: &str) -> Option<String> {
    let ck = CString::new(key).ok()?;
    unsafe {
        let ptr = (mpv.get_prop)(mpv.ctx, ck.as_ptr());
        if ptr.is_null() {
            return None;
        }
        let s = CStr::from_ptr(ptr).to_string_lossy().into_owned();
        (mpv.free)(ptr as *mut c_void);
        Some(s)
    }
}

fn mpv_get_f64(mpv: &MpvHandle, key: &str) -> f64 {
    mpv_get_str(mpv, key)
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|n| n.is_finite())
        .unwrap_or(0.0)
}

fn is_vo_configured(mpv: &MpvHandle) -> bool {
    matches!(
        mpv_get_str(mpv, "vo-configured").as_deref(),
        Some("yes") | Some("true") | Some("1")
    )
}

fn has_selected_video_track(mpv: &MpvHandle) -> bool {
    if let Some(raw) = mpv_get_str(mpv, "track-list") {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(arr) = val.as_array() {
                let selected = arr.iter().any(|t| {
                    t.get("type").and_then(|v| v.as_str()) == Some("video")
                        && t.get("selected").and_then(|v| v.as_bool()).unwrap_or(false)
                });
                if selected {
                    return true;
                }
                // A parsed track list without a selected video track is authoritative.
                if !arr.is_empty() {
                    return false;
                }
            }
        }
    }
    mpv_get_str(mpv, "video-codec")
        .map(|c| !c.is_empty() && c != "no" && c != "—")
        .unwrap_or(false)
}

fn mpv_cmd(mpv: &MpvHandle, args: &[&str]) -> Result<(), String> {
    let c_args: Vec<CString> = args
        .iter()
        .map(|a| CString::new(*a).map_err(|e| e.to_string()))
        .collect::<Result<_, _>>()?;
    let mut ptrs: Vec<*const c_char> = c_args.iter().map(|c| c.as_ptr()).collect();
    ptrs.push(ptr::null());
    let rc = unsafe { (mpv.command)(mpv.ctx, ptrs.as_ptr()) };
    if rc < 0 {
        Err(format!("mpv_command {} falló ({})", args.first().unwrap_or(&"unknown"), rc))
    } else {
        Ok(())
    }
}

fn parse_tracks(mpv: &MpvHandle) -> (Vec<TrackInfo>, Vec<TrackInfo>, Vec<VideoTrackInfo>) {
    let mut audio = Vec::new();
    let mut subs = Vec::new();
    let mut videos = Vec::new();
    let Some(raw) = mpv_get_str(mpv, "track-list") else {
        return (audio, subs, videos);
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return (audio, subs, videos);
    };
    if let Some(arr) = val.as_array() {
        for t in arr {
            let kind = t.get("type").and_then(|v| v.as_str()).unwrap_or("");
            let id = t.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
            let title = t
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let lang = t
                .get("lang")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let selected = t
                .get("selected")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if kind == "audio" {
                audio.push(TrackInfo { id, title, lang, selected });
            } else if kind == "sub" {
                subs.push(TrackInfo { id, title, lang, selected });
            } else if kind == "video" {
                let width = t.get("demux-w").and_then(|v| v.as_i64()).unwrap_or(0);
                let height = t.get("demux-h").and_then(|v| v.as_i64()).unwrap_or(0);
                let bitrate = t
                    .get("hls-bitrate")
                    .or_else(|| t.get("demux-bitrate"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                let codec = t
                    .get("codec")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                videos.push(VideoTrackInfo {
                    id,
                    width,
                    height,
                    bitrate,
                    codec,
                    selected,
                });
            }
        }
    }
    (audio, subs, videos)
}

#[cfg(windows)]
fn is_volatile_temp_path(path: &Path) -> bool {
    let tmp = std::env::temp_dir();
    if path.starts_with(&tmp) {
        return true;
    }
    let s = path.to_string_lossy().to_lowercase();
    s.contains("\\appdata\\local\\temp\\")
        || s.contains("\\temp\\rar$")
        || s.contains("\\temp\\")
        || s.starts_with("/tmp/")
}

/// Extractors such as WinRAR launch executables from volatile temp folders. Copy
/// libmpv to stable app data before loading so the DLL stays available and its
/// dependency lookup does not depend on the extractor's temporary directory.
fn prepare_libmpv_dll(path: PathBuf) -> PathBuf {
    #[cfg(not(windows))]
    {
        path
    }
    #[cfg(windows)]
    {
        if !is_volatile_temp_path(&path) {
            return path;
        }
        let Some(base) = dirs::data_local_dir() else {
            return path;
        };
        let dir = base.join("SuperTV-Tauri").join("runtime");
        let Some(name) = path.file_name() else {
            return path;
        };
        if std::fs::create_dir_all(&dir).is_err() {
            return path;
        }
        let dest = dir.join(name);
        // A same-sized file can be an older DLL. Publish only a complete copy.
        let tmp = dir.join(format!("{}.{}.part", name.to_string_lossy(), std::process::id()));
        if std::fs::copy(&path, &tmp).is_ok() && std::fs::rename(&tmp, &dest).is_ok() {
            return dest;
        }
        let _ = std::fs::remove_file(tmp);
        path
    }
}

#[cfg(windows)]
fn load_libmpv_library(path: &Path) -> Result<Library, String> {
    // Prefer loading dependencies from the DLL's own directory (stable runtime
    // folder or portable folder) instead of relying on PATH/current directory.
    let flags = 0x0000_0100u32 | 0x0000_1000u32; // DLL_LOAD_DIR | DEFAULT_DIRS
    unsafe { libloading::os::windows::Library::load_with_flags(path, flags) }
        .map(Library::from)
        .map_err(|e| format!(
            "Error cargando libmpv-2.dll ({}): {}. Extrae la carpeta completa y comprueba el runtime de Visual C++ x64.",
            path.display(), e
        ))
}

#[cfg(not(windows))]
fn load_libmpv_library(path: &Path) -> Result<Library, String> {
    unsafe { Library::new(path) }
        .map_err(|e| format!("Error cargando libmpv ({}): {}", path.display(), e))
}

pub fn find_libmpv_dll(resource_dir: Option<&PathBuf>) -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    let lib_names: &[&str] = &["libmpv-2.dll", "mpv-2.dll"];
    #[cfg(target_os = "macos")]
    let lib_names: &[&str] = &["libmpv.2.dylib", "libmpv.dylib"];
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    let lib_names: &[&str] = &["libmpv.so.2", "libmpv.so.1", "libmpv.so"];

    let mut search_dirs: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            search_dirs.push(dir.to_path_buf());
            search_dirs.push(dir.join("resources"));
            #[cfg(target_os = "macos")]
            {
                if let Some(contents) = dir.parent() {
                    search_dirs.push(contents.join("Resources"));
                    search_dirs.push(contents.join("Frameworks"));
                }
            }
            #[cfg(target_os = "linux")]
            {
                if let Some(prefix) = dir.parent() {
                    search_dirs.push(prefix.join("lib"));
                    search_dirs.push(prefix.join("lib").join("supertv-tauri"));
                }
            }
        }
    }
    if let Some(res) = resource_dir {
        search_dirs.push(res.clone());
    }
    #[cfg(debug_assertions)]
    if let Ok(cwd) = std::env::current_dir() {
        search_dirs.push(cwd.clone());
        search_dirs.push(cwd.join("src-tauri"));
    }

    #[cfg(target_os = "macos")]
    {
        search_dirs.push(PathBuf::from("/opt/homebrew/lib"));
        search_dirs.push(PathBuf::from("/usr/local/lib"));
    }
    #[cfg(target_os = "linux")]
    {
        search_dirs.push(PathBuf::from("/usr/lib/x86_64-linux-gnu"));
        search_dirs.push(PathBuf::from("/usr/lib/aarch64-linux-gnu"));
        search_dirs.push(PathBuf::from("/usr/lib64"));
        search_dirs.push(PathBuf::from("/usr/lib"));
    }

    for dir in search_dirs {
        for name in lib_names {
            let p = dir.join(name);
            if p.exists() {
                return Some(p);
            }
        }
    }
    None
}

fn find_shader_dir(resource_dir: Option<&PathBuf>) -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let p = dir.join("shaders");
            if p.exists() {
                return p;
            }
        }
    }
    if let Some(res) = resource_dir {
        let p = res.join("shaders");
        if p.exists() {
            return p;
        }
    }
    std::env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("shaders")
}

#[cfg(windows)]
unsafe extern "system" fn mpv_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if msg == windows_sys::Win32::UI::WindowsAndMessaging::WM_NCHITTEST {
        return windows_sys::Win32::UI::WindowsAndMessaging::HTTRANSPARENT as LRESULT;
    }
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

#[cfg(windows)]
fn create_mpv_popup_hwnd() -> Result<isize, String> {
    unsafe {
        let hinst = GetModuleHandleW(ptr::null());
        let class_name: Vec<u16> = "SuperTvMpvDwmHost\0".encode_utf16().collect();
        let wc = WNDCLASSW {
            style: 0,
            lpfnWndProc: Some(mpv_wnd_proc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: hinst,
            hIcon: ptr::null_mut(),
            hCursor: ptr::null_mut(),
            hbrBackground: GetStockObject(BLACK_BRUSH),
            lpszMenuName: ptr::null(),
            lpszClassName: class_name.as_ptr(),
        };
        RegisterClassW(&wc);

        let popup = CreateWindowExW(
            WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT,
            class_name.as_ptr(),
            ptr::null(),
            WS_POPUP | WS_CLIPSIBLINGS | WS_CLIPCHILDREN,
            0,
            0,
            1280,
            720,
            ptr::null_mut(),
            ptr::null_mut(),
            hinst,
            ptr::null(),
        );
        if popup.is_null() {
            return Err("No se pudo crear ventana nativa DWM para libmpv".to_string());
        }
        ShowWindow(popup, SW_HIDE);
        Ok(popup as isize)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn playback_error_keeps_the_native_cause() {
        for (code, expected) in [(-13, "cargar"), (-14, "audio"), (-15, "vídeo"), (-17, "formato")] {
            let message = playback_error(code);
            assert!(message.contains(expected) && message.contains(&code.to_string()));
        }
    }

    #[test]
    fn hwdec_fallback_is_bounded() {
        for mode in ["intel", "amd", "nvidia", "amd_legacy", "intel_legacy", "cpu"] {
            assert_eq!(hwdec_value(false, mode, 0, false), "no");
            assert_eq!(hwdec_value(true, mode, 2, true), "no");
        }
        assert_eq!(hwdec_value(true, "amd_legacy", 1, false), "dxva2-copy,auto-safe");
        assert_eq!(hwdec_value(true, "intel", 0, true), "d3d11va-copy,auto-safe");
    }

    #[cfg(windows)]
    #[test]
    fn stop_pending_http_then_reopen_audio() {
        use std::net::TcpListener;
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        assert!(dir.join("libmpv-2.dll").is_file(), "Falta libmpv-2.dll");
        let player = MpvController::new();
        player.ensure_init(0, Some(dir)).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}/wait", listener.local_addr().unwrap());
        player.open(&url, None, None, false, true, None).unwrap();
        let start = Instant::now();
        let _connection = loop {
            if let Ok((conn, _)) = listener.accept() { break conn; }
            assert!(start.elapsed().as_secs() < 4);
            std::thread::sleep(Duration::from_millis(20));
        };
        assert!(player.get_status().first_frame_ms.is_none());
        let stop = Instant::now();
        player.stop();
        assert!(stop.elapsed() < Duration::from_secs(2));
        player.open("av://lavfi:sine=frequency=440", None, None, false, true, None).unwrap();
        while player.get_status().first_frame_ms.is_none() {
            assert!(stop.elapsed().as_secs() < 5, "{:?}", player.get_stats());
            std::thread::sleep(Duration::from_millis(50));
        }
        let stats = player.get_stats();
        assert_eq!(stats["open_count"], 2);
        assert_ne!(stats["audio_codec"], "—");
        player.stop();
        player.open("nonexistent-supertv-test-file.mp4", None, None, false, true, None).unwrap();
        let deadline = Instant::now();
        loop {
            let status = player.get_status();
            assert_eq!(status.first_frame_ms, None);
            if let Some(error) = status.error {
                assert_eq!(error, playback_error(-13));
                break;
            }
            assert!(deadline.elapsed().as_secs() < 3);
            std::thread::sleep(Duration::from_millis(30));
        }
        player.shutdown();
    }

    #[cfg(windows)]
    #[test]
    fn local_video_stats_and_reopen() {
        let player = MpvController::new();
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        assert!(dir.join("libmpv-2.dll").is_file(), "Falta libmpv-2.dll");
        player.ensure_init(0, Some(dir)).unwrap();
        for preset in ["night", "level", "off"] {
            assert_eq!(player.set_audio_preset(preset).unwrap(), preset);
        }
        for serial in 1..=8 {
            player.open("av://lavfi:testsrc=size=160x90:rate=25", None, None, serial % 2 == 0, true, None).unwrap();
            let start = Instant::now();
            loop {
                let status = player.get_status();
                assert_eq!(status.playback_serial, serial);
                if status.first_frame_ms.is_some() {
                    let stats = player.get_stats();
                    assert_eq!(stats["width"], 160);
                    assert_eq!(stats["height"], 90);
                    assert_eq!(stats["open_count"], serial);
                    assert_eq!(stats["first_frame_ms"], status.first_frame_ms.unwrap());
                    assert!(status.fps > 0. || status.source_fps > 0.);
                    break;
                }
                assert!(start.elapsed().as_secs() < 5, "Sin frame: {:?}", player.get_stats());
                std::thread::sleep(Duration::from_millis(50));
            }
            player.stop();
            assert!(!player.get_status().active);
        }
        player.shutdown();
    }
}

/// Total physical memory in bytes (None when unknown).
#[cfg(windows)]
fn total_ram_bytes() -> Option<u64> {
    #[repr(C)]
    struct MemoryStatusEx {
        length: u32,
        memory_load: u32,
        total_phys: u64,
        avail_phys: u64,
        total_page_file: u64,
        avail_page_file: u64,
        total_virtual: u64,
        avail_virtual: u64,
        avail_extended_virtual: u64,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalMemoryStatusEx(buffer: *mut MemoryStatusEx) -> i32;
    }
    let mut status = MemoryStatusEx {
        length: std::mem::size_of::<MemoryStatusEx>() as u32,
        memory_load: 0, total_phys: 0, avail_phys: 0, total_page_file: 0,
        avail_page_file: 0, total_virtual: 0, avail_virtual: 0, avail_extended_virtual: 0,
    };
    // SAFETY: the struct matches MEMORYSTATUSEX and `length` is set as the API requires.
    let ok = unsafe { GlobalMemoryStatusEx(&mut status) };
    (ok != 0 && status.total_phys > 0).then_some(status.total_phys)
}

#[cfg(not(windows))]
fn total_ram_bytes() -> Option<u64> {
    None
}

/// Forward / back demuxer cache for movies and series, sized to the machine.
/// It was a fixed 384 + 96 MiB, which is a lot on a 4–8 GB laptop.
fn cache_budget_for(ram: Option<u64>) -> (&'static str, &'static str) {
    const GIB: u64 = 1 << 30;
    match ram {
        Some(r) if r <= 4 * GIB => ("96MiB", "24MiB"),
        Some(r) if r <= 8 * GIB => ("192MiB", "48MiB"),
        Some(r) if r <= 16 * GIB => ("288MiB", "64MiB"),
        _ => ("384MiB", "96MiB"),
    }
}

fn vod_cache_budget() -> (&'static str, &'static str) {
    static BUDGET: std::sync::OnceLock<(&'static str, &'static str)> = std::sync::OnceLock::new();
    *BUDGET.get_or_init(|| cache_budget_for(total_ram_bytes()))
}

#[cfg(test)]
mod cache_budget_tests {
    use super::cache_budget_for;
    #[test]
    fn smaller_machines_get_a_smaller_cache() {
        const GIB: u64 = 1 << 30;
        assert_eq!(cache_budget_for(Some(4 * GIB)), ("96MiB", "24MiB"));
        assert_eq!(cache_budget_for(Some(8 * GIB)), ("192MiB", "48MiB"));
        assert_eq!(cache_budget_for(Some(32 * GIB)), ("384MiB", "96MiB"));
        assert_eq!(cache_budget_for(None), ("384MiB", "96MiB"));
    }
}