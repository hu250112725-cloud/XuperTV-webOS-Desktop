//! Network-level ad and tracker blocking for embedded third-party players (VideoAPI).
//!
//! The embed runs in a cross-origin iframe, so the page cannot touch it. WebView2's
//! WebResourceRequested event sees every request from every frame, and answering it
//! with an empty 403 stops ad servers, VAST/VPAID video ads, pop-under scripts and
//! analytics before they load. The app's own hosts are never blocked.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

static ENABLED: AtomicBool = AtomicBool::new(true);
static BLOCKED: AtomicU64 = AtomicU64::new(0);

/// Ad networks, video-ad servers, pop-under networks and trackers (host suffixes).
const BLOCKED_HOSTS: &[&str] = &[
    // Google ads, video ads (IMA SDK) and analytics
    "doubleclick.net", "googlesyndication.com", "googleadservices.com", "google-analytics.com",
    "googletagmanager.com", "googletagservices.com", "adservice.google.com", "imasdk.googleapis.com",
    "pagead2.googlesyndication.com", "2mdn.net", "app-measurement.com",
    // Programmatic / header bidding
    "adnxs.com", "adsrvr.org", "criteo.com", "criteo.net", "pubmatic.com", "rubiconproject.com",
    "openx.net", "casalemedia.com", "bidswitch.net", "smartadserver.com", "adform.net",
    "amazon-adsystem.com", "moatads.com", "sharethrough.com", "teads.tv", "3lift.com",
    "yieldmo.com", "media.net", "contextweb.com", "lijit.com", "sovrn.com", "indexww.com",
    // Video ad servers
    "spotxchange.com", "spotx.tv", "springserve.com", "vidoomy.com", "aniview.com",
    "innovid.com", "tremorhub.com", "adtelligent.com", "vi.ai", "jwpltx.com", "imrworldwide.com",
    // Pop-under, push and redirect networks common on streaming embeds
    "popads.net", "popcash.net", "propellerads.com", "propellerclick.com", "adsterra.com",
    "adsterratools.com", "exoclick.com", "exdynsrv.com", "exosrv.com", "juicyads.com",
    "trafficjunky.net", "hilltopads.net", "hilltopads.com", "a-ads.com", "adcash.com",
    "onclickads.net", "onclkds.com", "clickadu.com", "mgid.com", "rtmark.net", "adskeeper.com",
    "ad-maven.com", "admaven.com", "realsrv.com", "tsyndicate.com", "displayvertising.com",
    "revcontent.com", "zedo.com", "taboola.com", "outbrain.com", "pushame.com", "richpush.co",
    "pushwhy.com", "notix.io", "monetag.com", "highperformanceformat.com", "profitablecpmrate.com",
    "profitablegatecpm.com", "effectivegatecpm.com", "galaksion.com", "adxadserv.com",
    "bidvertiser.com", "yllix.com", "ylx-1.com", "ylx-2.com", "admitad.com", "clickaine.com",
    // Trackers and session recorders
    "hotjar.com", "mc.yandex.ru", "yandex.ru/metrika", "scorecardresearch.com", "quantserve.com",
    "connect.facebook.net", "analytics.tiktok.com", "clarity.ms", "mixpanel.com", "segment.io",
    "amplitude.com", "newrelic.com", "nr-data.net", "histats.com", "statcounter.com",
    "cloudflareinsights.com", "mouseflow.com", "fullstory.com", "matomo.cloud",
];

/// Words that only show up in gambling/ad hosts, e.g. the casino pre-rolls.
const BLOCKED_HOST_WORDS: &[&str] = &[
    "casino", "pin-up", "pinup", "1xbet", "mostbet", "melbet", "betwinner", "1win", "bet365",
    "adserver", "adsrv", "adservice", "popunder", "clickunder",
];

/// Path fragments of ad tags and video-ad (VAST/VPAID) requests.
const BLOCKED_PATH_PARTS: &[&str] = &[
    "/vast", "vast.xml", "vast=", "/vpaid", "vmap", "/prebid", "prebid.js", "/ima3.js",
    "/pagead/", "/adtag", "/ad_tag", "/adserver", "/ads.js?", "/ad.js?", "/popunder", "/pop.js",
];

/// Hosts that belong to the app or its local helpers: never blocked.
fn is_app_host(host: &str) -> bool {
    host.is_empty()
        || host == "localhost"
        || host.ends_with(".localhost")
        || host.starts_with("127.")
        || host == "[::1]"
        || host == "tauri.localhost"
}

/// AdAngle and similar networks rotate numbered domains (agl001.com, agl003.com, ...),
/// so match the pattern instead of one name.
fn is_rotating_ad_host(host: &str) -> bool {
    let labels: Vec<&str> = host.split('.').collect();
    let Some(base) = labels.len().checked_sub(2).map(|i| labels[i]) else { return false };
    let numbered = |prefix: &str| {
        base.strip_prefix(prefix).is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()))
    };
    numbered("agl") || base.contains("adangle")
}

fn host_matches(host: &str, suffix: &str) -> bool {
    host == suffix || host.ends_with(&format!(".{suffix}"))
}

/// Decides from the URL alone, so it is cheap and testable.
pub fn is_blocked(url: &str) -> bool {
    if !ENABLED.load(Ordering::Relaxed) {
        return false;
    }
    let lower = url.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix("https://").or_else(|| lower.strip_prefix("http://")) else {
        return false; // data:, blob:, custom schemes
    };
    let (authority, path) = rest.split_at(rest.find(['/', '?', '#']).unwrap_or(rest.len()));
    let host = authority.rsplit('@').next().unwrap_or("");
    let host = host.split(':').next().unwrap_or("");
    if is_app_host(host) {
        return false;
    }
    if is_rotating_ad_host(host) {
        return true;
    }
    let host_and_path = format!("{host}{path}");
    BLOCKED_HOSTS.iter().any(|s| {
        if s.contains('/') {
            host_and_path.starts_with(s) || host_and_path.contains(&format!(".{s}"))
        } else {
            host_matches(host, s)
        }
    }) || BLOCKED_HOST_WORDS.iter().any(|w| host.contains(w))
        || BLOCKED_PATH_PARTS.iter().any(|p| path.contains(p))
}

pub fn set_enabled(on: bool) {
    ENABLED.store(on, Ordering::Relaxed);
}

pub fn is_enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
}

pub fn blocked_count() -> u64 {
    BLOCKED.load(Ordering::Relaxed)
}

/// 0 = not installed, 1 = installed (main document only), 2 = installed for iframes too.
static MODE: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);
static SEEN: AtomicU64 = AtomicU64::new(0);

/// (mode, requests seen) for diagnostics: tells whether the filter is really running.
pub fn diagnostics() -> (u8, u64) {
    (MODE.load(Ordering::Relaxed), SEEN.load(Ordering::Relaxed))
}

/// Installs the filter on the main window's WebView2. Safe to call more than once:
/// it is called at start-up and again on page load in case the webview was not ready.
#[cfg(windows)]
pub fn hook(wv: tauri::webview::PlatformWebview) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_2, ICoreWebView2_22, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
        COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
    };
    use webview2_com::WebResourceRequestedEventHandler;
    use windows::core::{Interface, HSTRING, PWSTR};

    if MODE.load(Ordering::SeqCst) != 0 {
        return;
    }
    unsafe {
        let Ok(core) = wv.controller().CoreWebView2() else { return };
        let Ok(env) = core.cast::<ICoreWebView2_2>().and_then(|c| c.Environment()) else { return };
        let filter = HSTRING::from("*");
        // The newer API also covers cross-origin iframes and workers, where embed ads live.
        let mode = match core.cast::<ICoreWebView2_22>() {
            Ok(c22) if c22
                .AddWebResourceRequestedFilterWithRequestSourceKinds(
                    &filter,
                    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                    COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
                )
                .is_ok() => 2,
            _ => {
                if core.AddWebResourceRequestedFilter(&filter, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL).is_err() {
                    return;
                }
                1
            }
        };
        let reason = HSTRING::from("Blocked");
        let headers = HSTRING::from("Content-Type: text/plain");
        let mut token = 0i64;
        let registered = core.add_WebResourceRequested(
            &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                SEEN.fetch_add(1, Ordering::Relaxed);
                let request = args.Request()?;
                let mut uri = PWSTR::null();
                request.Uri(&mut uri)?;
                let uri = webview2_com::take_pwstr(uri);
                if is_blocked(&uri) {
                    BLOCKED.fetch_add(1, Ordering::Relaxed);
                    let response = env.CreateWebResourceResponse(None, 403, &reason, &headers)?;
                    args.SetResponse(&response)?;
                }
                Ok(())
            })),
            &mut token,
        );
        if registered.is_ok() {
            MODE.store(mode, Ordering::SeqCst);
        }
    }
}

#[cfg(not(windows))]
pub fn hook(_wv: tauri::webview::PlatformWebview) {}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_ad_networks_video_ads_and_trackers() {
        for url in [
            "https://securepubads.g.doubleclick.net/gampad/ads?x=1",
            "https://imasdk.googleapis.com/js/sdkloader/ima3.js",
            "https://www.google-analytics.com/collect",
            "https://cdn.pin-up.casino/promo/preroll.mp4",
            "https://ads.example.com/vast.xml?id=4",
            "https://player.example.com/vpaid/loader.js",
            "https://pl12345.profitablecpmrate.com/a.js",
            "https://mc.yandex.ru/metrika/tag.js",
            "https://static.cloudflareinsights.com/beacon.min.js",
            "https://cvt-s2.agl003.com/o?vst=abc&lang=en",
            "https://cdn.agl001.com/overroll.js",
        ] {
            assert!(is_blocked(url), "{url}");
        }
    }

    #[test]
    fn leaves_players_streams_and_the_app_alone() {
        for url in [
            "https://videoapi.la/e/movie/123?autoplay=1",
            "https://videoapp.zip/e/tv/1/1/1",
            "https://cdn.example.com/hls/master.m3u8",
            "https://image.tmdb.org/t/p/w342/abc.jpg",
            "http://supertvimg.localhost/?u=x",
            "http://127.0.0.1:8080/stream.mp4",
            "http://tauri.localhost/assets/index.js",
            "https://www.betterhelp.com/",
            "https://vimeos.net/embed-abc.html",
            "https://eagle.com/x",
            "https://fonts.gstatic.com/s/inter.woff2",
            "data:text/plain,hello",
        ] {
            assert!(!is_blocked(url), "{url}");
        }
    }
}
