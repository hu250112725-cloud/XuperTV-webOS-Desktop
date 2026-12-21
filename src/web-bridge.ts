/**
 * Super TV v3 — Web & GitHub Pages Adapter (HTML5 + hls.js + Cloudflare Worker)
 * Activates automatically when running in a standard browser (no __TAURI__).
 */
import type HlsPlayer from 'hls.js';

export const IS_TAURI = Boolean((window as any).__TAURI__?.core?.invoke);

const WORKER_STORAGE_KEY = 'supertv_web_worker_url_v3';
const PROGRESS_STORAGE_KEY = 'supertv_web_progress_v3';
const CUSTOM_M3U_KEY = 'supertv_web_custom_m3u_v3';

export function getWorkerUrl(): string {
  const fromStorage = (localStorage.getItem(WORKER_STORAGE_KEY) || '').trim();
  const fromEnv = ((import.meta as any).env?.VITE_WORKER_URL || '').trim();
  return (fromStorage || fromEnv).replace(/\/+$/, '');
}

export function setWorkerUrl(url: string): void {
  const clean = url.trim().replace(/\/+$/, '');
  if (clean) localStorage.setItem(WORKER_STORAGE_KEY, clean);
  else localStorage.removeItem(WORKER_STORAGE_KEY);
}

export function webCachedImg(url?: string | null): string {
  const u = (url || '').trim();
  if (!u) return '';
  const worker = getWorkerUrl();
  if (worker && u.startsWith('http://')) {
    return `${worker}/api/img?url=${encodeURIComponent(u)}`;
  }
  return u;
}

function proxifyStream(rawUrl: string): string {
  const u = (rawUrl || '').trim();
  if (!u) return '';
  const worker = getWorkerUrl();
  if (!worker) return u;
  if (u.startsWith(worker)) return u;
  // Route http:// or Xtream/HLS streams through Cloudflare Worker for HTTPS + CORS
  if (u.startsWith('http://') || u.includes('/live/') || u.includes('/movie/') || u.includes('/series/')) {
    return `${worker}/api/stream?url=${encodeURIComponent(u)}`;
  }
  return u;
}

/* ─────────────────────────── WEB VIDEO ENGINE (hls.js) ─────────────────────────── */
class WebVideoSlot {
  private video: HTMLVideoElement;
  private hls: HlsPlayer | null = null;
  private generation = 0;
  private active = false;
  private lastError: string | null = null;
  private rect = { x: 0, y: 0, w: 0, h: 0, visible: false };

  constructor(id: string, zIndex: number) {
    this.video = document.createElement('video');
    this.video.id = id;
    this.video.playsInline = true;
    this.video.autoplay = true;
    this.video.style.cssText = `
      position: fixed;
      left: 0; top: 0; width: 0; height: 0;
      display: none;
      background: #000;
      object-fit: contain;
      z-index: ${zIndex};
      pointer-events: none;
    `;
    this.video.addEventListener('error', () => {
      if (!this.active || !this.video.error) return;
      this.lastError = 'No se pudo reproducir este enlace en el navegador (CORS/codec).';
    });
    document.body.appendChild(this.video);
  }

  setRect(x: number, y: number, w: number, h: number, visible: boolean) {
    this.rect = { x, y, w, h, visible };
    if (!visible || w <= 10 || h <= 10) {
      this.video.style.display = 'none';
      return;
    }
    this.video.style.display = 'block';
    this.video.style.left = `${Math.round(x)}px`;
    this.video.style.top = `${Math.round(y)}px`;
    this.video.style.width = `${Math.round(w)}px`;
    this.video.style.height = `${Math.round(h)}px`;
  }

  async open(url: string, startSec = 0, muted = false) {
    this.stop();
    const generation = this.generation;
    this.video.muted = muted;
    this.lastError = null;
    this.active = true;
    const finalUrl = proxifyStream(url);
    if (this.rect.visible && this.rect.w > 10) {
      this.video.style.display = 'block';
    }

    const isHls = /\.m3u8(?:[?#]|$)/i.test(url);
    const Hls = isHls && !this.video.canPlayType('application/vnd.apple.mpegurl')
      ? (await import('hls.js')).default : null;
    if (generation !== this.generation) return;
    if (Hls?.isSupported()) {
      let recoveries = 0;
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: true,
        backBufferLength: 30,
      });
      this.hls = hls;
      hls.loadSource(finalUrl);
      hls.attachMedia(this.video);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (generation !== this.generation) return;
        if (startSec > 1) this.video.currentTime = startSec;
        this.video.play().catch(() => {});
      });
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (generation !== this.generation) return;
        if (data.fatal) {
          if (++recoveries > 2) {
            this.lastError = 'No se pudo recuperar la reproducción HLS.';
            hls.destroy();
            this.hls = null;
            return;
          }
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            hls.startLoad();
          } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
          } else {
            this.lastError = `Error HLS: ${data.details}`;
            hls.destroy();
          }
        }
      });
    } else {
      this.video.src = finalUrl;
      if (startSec > 1) {
        this.video.addEventListener(
          'loadedmetadata',
          () => {
            if (generation === this.generation) this.video.currentTime = startSec;
          },
          { once: true }
        );
      }
      this.video.play().catch(() => {});
    }
  }

  stop() {
    this.generation++;
    this.active = false;
    this.lastError = null;
    if (this.hls) {
      try {
        this.hls.destroy();
      } catch {}
      this.hls = null;
    }
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
    this.video.style.display = 'none';
  }

  togglePause() {
    if (this.video.paused) this.video.play().catch(() => {});
    else this.video.pause();
  }

  seek(seconds: number, relative: boolean) {
    if (!Number.isFinite(this.video.duration)) return;
    const next = relative ? this.video.currentTime + seconds : seconds;
    this.video.currentTime = Math.max(0, Math.min(this.video.duration || 0, next));
  }

  setVolume(vol: number) {
    this.video.volume = Math.max(0, Math.min(1, vol / 100));
  }

  setMute(muted: boolean) {
    this.video.muted = muted;
  }

  setSpeed(rate: number) {
    this.video.playbackRate = Math.max(0.25, Math.min(3, rate));
  }

  setFit(mode: string) {
    this.video.style.objectFit = mode === 'fill' ? 'fill' : mode === 'zoom' ? 'cover' : 'contain';
  }

  getStatus() {
    let bufferedSec = 0;
    try {
      if (this.video.buffered.length > 0) {
        bufferedSec = Math.max(0, this.video.buffered.end(this.video.buffered.length - 1) - this.video.currentTime);
      }
    } catch {}
    return {
      active: this.active && !this.video.ended,
      playing: this.active && !this.video.paused && !this.video.ended,
      muted: this.video.muted,
      buffering: this.active && this.video.readyState < 3,
      position: Number.isFinite(this.video.currentTime) ? this.video.currentTime : 0,
      duration: Number.isFinite(this.video.duration) ? this.video.duration : 0,
      buffer_secs: bufferedSec,
      volume: Math.round(this.video.volume * 100),
      fps: 0,
      source_fps: 0,
      audio_tracks: [],
      sub_tracks: [],
      error: this.lastError,
    };
  }
}

let slot1: WebVideoSlot | null = null;
let slot2: WebVideoSlot | null = null;
function getSlot1() {
  if (!slot1) slot1 = new WebVideoSlot('supertv-web-video-1', 15);
  return slot1;
}
function getSlot2() {
  if (!slot2) slot2 = new WebVideoSlot('supertv-web-video-2', 15);
  return slot2;
}

/* ─────────────────────────── WEB CATALOG STORE ─────────────────────────── */
interface WebCatalog {
  movies: any[];
  series: any[];
  tmdb: any[];
  live: any[];
  liveCategories: any[];
  loaded: boolean;
}

const catalog: WebCatalog = {
  movies: [],
  series: [],
  tmdb: [],
  live: [],
  liveCategories: [],
  loaded: false,
};

function parseM3u(text: string, catId: string, catName: string) {
  const lines = text.split('\n');
  const out: any[] = [];
  let cur: any = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const logo = line.match(/tvg-logo="([^"]+)"/)?.[1] || null;
      const group = line.match(/group-title="([^"]+)"/)?.[1] || catName;
      const comma = line.lastIndexOf(',');
      const title = comma >= 0 ? line.slice(comma + 1).trim() : 'Canal';
      cur = { title, logo, group };
    } else if (!line.startsWith('#') && cur) {
      if (line.startsWith('https://')) {
        out.push({
          id: `web_m3u_${catId}_${out.length}`,
          title: cur.title,
          kind: 'live',
          source_id: 'iptv_web',
          source_name: 'Web IPTV HTTPS',
          poster_url: cur.logo,
          backdrop_url: cur.logo,
          description: null,
          rating: null,
          year: null,
          group: cur.group || catName,
          category_id: catId,
          stream_url: line,
          http_headers: {},
          is_anime: false,
          is_kids: false,
        });
      }
      cur = null;
    }
  }
  return out;
}

async function fetchPublicHttpsIptv() {
  const feeds = [
    { id: 'web_ar', name: 'Argentina (Web HTTPS)', url: 'https://iptv-org.github.io/iptv/countries/ar.m3u' },
    { id: 'web_co', name: 'Colombia (Web HTTPS)', url: 'https://iptv-org.github.io/iptv/countries/co.m3u' },
    { id: 'web_mx', name: 'México (Web HTTPS)', url: 'https://iptv-org.github.io/iptv/countries/mx.m3u' },
    { id: 'web_sports', name: 'Deportes (Web HTTPS)', url: 'https://iptv-org.github.io/iptv/categories/sports.m3u' },
  ];
  const cats: any[] = [];
  const all: any[] = [];
  await Promise.all(
    feeds.map(async (f) => {
      try {
        const res = await fetch(f.url);
        if (!res.ok) return;
        const txt = await res.text();
        const chs = parseM3u(txt, f.id, f.name);
        if (chs.length > 0) {
          cats.push({ id: f.id, name: f.name, count: chs.length });
          all.push(...chs);
        }
      } catch {}
    })
  );
  return { cats, all };
}

function buildRows(items: any[], limitPerRow = 28) {
  const byGroup = new Map<string, any[]>();
  for (const it of items) {
    const g = (it.group || (it.kind === 'series' ? 'Series' : 'Películas')).trim();
    if (!byGroup.has(g)) byGroup.set(g, []);
    const arr = byGroup.get(g)!;
    if (arr.length < limitPerRow) arr.push(it);
  }
  return Array.from(byGroup.entries())
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, 18)
    .map(([title, list]) => ({ title, items: list }));
}

function buildSnapshot(source = 'principal', tab = 'home', serviceFilter?: string | null) {
  const allVod = [...catalog.movies, ...catalog.series, ...catalog.tmdb];
  let filtered = allVod;
  if (source === 'starlatino_xtream' || source === 'starlatino') filtered = [...catalog.movies, ...catalog.series];
  else if (source === 'tmdb_tercero' || source === 'tmdb') filtered = [...catalog.tmdb];

  if (tab === 'movies') filtered = filtered.filter((i) => i.kind === 'movie');
  else if (tab === 'series') filtered = filtered.filter((i) => i.kind === 'series');
  else if (tab === 'anime') filtered = filtered.filter((i) => i.is_anime);
  else if (tab === 'kids') filtered = filtered.filter((i) => i.is_kids);
  else if (tab === 'novelas') filtered = filtered.filter((i) => /novela|telenovela|turca/i.test(`${i.title} ${i.group || ''}`));

  if (serviceFilter) {
    const sf = String(serviceFilter).toLowerCase();
    const byService = filtered.filter((i) =>
      `${i.group || ''} ${i.title || ''}`.toLowerCase().includes(sf)
    );
    if (byService.length > 0) filtered = byService;
  }

  const hero = filtered.filter((i) => i.backdrop_url || i.poster_url).slice(0, 10);
  const rows = buildRows(filtered);

  return {
    total_movies: catalog.movies.length + catalog.tmdb.filter((i) => i.kind === 'movie').length,
    total_series: catalog.series.length + catalog.tmdb.filter((i) => i.kind === 'series').length,
    total_anime: allVod.filter((i) => i.is_anime).length,
    total_kids: allVod.filter((i) => i.is_kids).length,
    total_live: catalog.live.length,
    starlatino_count: catalog.movies.length + catalog.series.length,
    tmdb_count: catalog.tmdb.length,
    lamovie_count: 0,
    magis_count: 0,
    magis_ready: false,
    live_categories: catalog.liveCategories,
    hero,
    rows,
  };
}

async function loadWebCatalog() {
  const worker = getWorkerUrl();
  let movies: any[] = [];
  let series: any[] = [];
  let tmdb: any[] = [];
  let live: any[] = [];
  let liveCats: any[] = [];

  if (worker) {
    try {
      const res = await fetch(`${worker}/api/bootstrap`);
      if (res.ok) {
        const data = await res.json();
        movies = Array.isArray(data.movies) ? data.movies : [];
        series = Array.isArray(data.series) ? data.series : [];
        tmdb = Array.isArray(data.tmdb) ? data.tmdb : [];
        live = Array.isArray(data.live) ? data.live : [];
        liveCats = Array.isArray(data.live_categories) ? data.live_categories : [];
      }
    } catch {}
  }

  // Always add public HTTPS IPTV-Org channels so Web Live TV works even before Worker setup
  const pub = await fetchPublicHttpsIptv();
  live = [...live, ...pub.all];
  liveCats = [...liveCats, ...pub.cats];

  // Saved custom M3U lists
  try {
    const savedM3u = JSON.parse(localStorage.getItem(CUSTOM_M3U_KEY) || '[]');
    for (const entry of savedM3u) {
      if (Array.isArray(entry.channels) && entry.channels.length) {
        liveCats.push({ id: entry.id, name: entry.name, count: entry.channels.length });
        live.push(...entry.channels);
      }
    }
  } catch {}

  catalog.movies = movies;
  catalog.series = series;
  catalog.tmdb = tmdb;
  catalog.live = live;
  catalog.liveCategories = liveCats;
  catalog.loaded = true;
  return buildSnapshot('principal', 'home');
}

/* ─────────────────────────── WEB FLOATING CONTROLS ─────────────────────────── */
export function mountWebToolbar() {
  if (IS_TAURI || document.getElementById('supertv-web-bar')) return;
  document.title = 'Super TV v3 Web';
  document.body.classList.add('is-web-mode');

  const style = document.createElement('style');
  style.id = 'supertv-web-style';
  style.textContent = `
    body.is-web-mode, html {
      background: #0b0e14 !important;
      overflow-x: hidden !important;
    }
    body.is-web-mode #live-video-hole,
    body.is-web-mode #live-video-hole-2,
    body.is-web-mode .live-video-frame,
    body.is-web-mode .live-video-stage,
    body.is-web-mode .player-video-hole,
    body.is-web-mode .detail-video-hole {
      background: #000 !important;
      box-shadow: none !important;
    }
    body.is-web-mode .live-overlay-top,
    body.is-web-mode .live-overlay-bottom,
    body.is-web-mode .live-controls,
    body.is-web-mode .live-empty-prompt,
    body.is-web-mode .player-hud,
    body.is-web-mode .player-topbar,
    body.is-web-mode .player-bottombar {
      z-index: 30 !important;
    }
    body.is-web-mode .live-shell {
      height: calc(100vh - 148px) !important;
      max-height: calc(100vh - 148px) !important;
    }
    body.is-web-mode .dock-wrap,
    body.is-web-mode .bottom-dock {
      bottom: 12px !important;
      z-index: 90 !important;
    }
    body.is-web-mode .modal-backdrop,
    body.is-web-mode .modal-overlay {
      z-index: 120 !important;
    }
  `;
  document.head.appendChild(style);

  const bar = document.createElement('div');
  bar.id = 'supertv-web-bar';
  bar.style.cssText = `
    position: fixed;
    top: 10px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 9999;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 12px;
    border-radius: 999px;
    background: rgba(14, 18, 28, 0.82);
    backdrop-filter: blur(14px);
    border: 1px solid rgba(255, 255, 255, 0.14);
    font-size: 12px;
    color: #e5e7eb;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
  `;

  const worker = getWorkerUrl();
  const statusDot = worker ? '🟢 Cloudflare Conectado' : '🟡 Modo Web (Sin Worker)';

  bar.innerHTML = `
    <span style="font-weight:600;opacity:.92">Super TV v3 Web</span>
    <span style="opacity:.5">·</span>
    <button id="web-worker-btn" style="background:rgba(255,255,255,.09);border:1px solid rgba(255,255,255,.15);color:#fff;border-radius:999px;padding:3px 10px;cursor:pointer;font-size:11px">${statusDot}</button>
    <a href="https://github.com/Jeremy200045/XuperTV-webOS-Desktop/releases/latest" target="_blank" rel="noopener" style="background:linear-gradient(135deg,#ff9f43,#ff6b6b);color:#101114;font-weight:700;border-radius:999px;padding:3px 10px;text-decoration:none;font-size:11px">⬇ App Nativa</a>
  `;
  document.body.appendChild(bar);

  document.getElementById('web-worker-btn')?.addEventListener('click', () => {
    const cur = getWorkerUrl();
    const next = window.prompt(
      'Pegá la URL de tu Cloudflare Worker (ej: https://supertv-v3-worker.tu-usuario.workers.dev) para activar StarLatino + TMDB + proxy HTTPS:',
      cur
    );
    if (next !== null) {
      setWorkerUrl(next);
      window.location.reload();
    }
  });
}

/* ─────────────────────────── WEB INVOKE ROUTER ─────────────────────────── */
export async function webInvoke<T>(cmd: string, args: Record<string, any> = {}): Promise<T> {
  switch (cmd) {
    case 'load_cached_catalog':
      return (catalog.loaded ? buildSnapshot('principal', 'home') : null) as T;
    case 'load_all_catalogs':
      return (await loadWebCatalog()) as T;
    case 'get_catalog_view':
      return buildSnapshot(
        args.sourceFilter || args.source || 'principal',
        args.section || args.tab || 'home',
        args.serviceFilter || null
      ) as T;
    case 'get_live_channels': {
      const catId = String(args.categoryId || args.category_id || '').trim();
      const groupFilter = String(args.groupFilter || '').trim().toLowerCase();
      const q = String(args.query || '').trim().toLowerCase();
      let list = catalog.live;
      if (catId && catId !== 'all' && catId !== '__all__') {
        const byCat = list.filter((c) => c.category_id === catId || c.group === catId);
        if (byCat.length > 0) list = byCat;
      }
      if (groupFilter) {
        list = list.filter((c) => String(c.group || '').toLowerCase() === groupFilter);
      }
      if (q) {
        list = list.filter((c) => String(c.title || '').toLowerCase().includes(q));
      }
      const groups = Array.from(new Set(list.map((c) => String(c.group || 'TV en vivo')))).sort();
      return [list, groups] as unknown as T;
    }
    case 'search_catalog': {
      const q = String(args.query || '').trim().toLowerCase();
      if (!q) return [] as unknown as T;
      const pool = [...catalog.movies, ...catalog.series, ...catalog.tmdb, ...catalog.live];
      return pool.filter((i) => String(i.title || '').toLowerCase().includes(q)).slice(0, 80) as unknown as T;
    }
    case 'get_popular_items':
      return [...catalog.tmdb, ...catalog.movies].slice(0, 24) as unknown as T;
    case 'get_service_sections': {
      const label = String(args.serviceLabel || '').trim().toLowerCase();
      const pool = [...catalog.movies, ...catalog.series, ...catalog.tmdb];
      const matched = label
        ? pool.filter((i) => `${i.group || ''} ${i.title || ''}`.toLowerCase().includes(label))
        : pool;
      return buildRows(matched.length > 0 ? matched : pool) as unknown as T;
    }
    case 'get_series_episodes': {
      const sid = String(
        args.xtreamSeriesId || args.item?.xtream_series_id || args.seriesId || ''
      ).trim();
      const worker = getWorkerUrl();
      if (worker && sid) {
        try {
          const res = await fetch(`${worker}/api/series?id=${encodeURIComponent(sid)}`);
          if (res.ok) return (await res.json()) as T;
        } catch {}
      }
      return [] as unknown as T;
    }
    case 'resolve_playable': {
      const item = args.item || {};
      if (item.stream_url) {
        return [
          {
            id: 'web_direct',
            label: `${item.source_name || 'Servidor'} · Web`,
            language: 'Latino',
            stream_url: item.stream_url,
            http_headers: {},
            verified: true,
          },
        ] as unknown as T;
      }
      return [] as unknown as T;
    }
    case 'resolve_episode': {
      const ep = args.episode || {};
      if (ep.stream_url) {
        return [
          {
            id: 'web_ep',
            label: 'StarLatino · Web',
            language: 'Latino',
            stream_url: ep.stream_url,
            http_headers: {},
            verified: true,
          },
        ] as unknown as T;
      }
      return [] as unknown as T;
    }
    case 'resolve_live_channel': {
      const ch = args.channel || {};
      return {
        id: ch.id || 'web_live',
        label: `${ch.source_name || 'TV'} · Web`,
        language: 'Latino',
        stream_url: ch.stream_url || '',
        http_headers: ch.http_headers || {},
        verified: true,
      } as unknown as T;
    }
    case 'get_detail_meta': {
      const item = args.item || {};
      const worker = getWorkerUrl();
      if (worker && item.tmdb_id) {
        try {
          const res = await fetch(
            `${worker}/api/tmdb/detail?id=${encodeURIComponent(item.tmdb_id)}&kind=${encodeURIComponent(item.kind || 'movie')}`
          );
          if (res.ok) {
            const d = await res.json();
            return {
              tmdb_id: item.tmdb_id,
              logo_url: d.logo_url || null,
              backdrop_url: d.backdrop_url || item.backdrop_url || null,
              overview: d.overview || item.description || null,
              rating: d.rating || item.rating || null,
              year: d.year || item.year || null,
              people: (d.cast || []).map((c: any) => ({
                id: c.id,
                name: c.name,
                role: c.character || 'Elenco',
                profile_url: c.profile_url || null,
              })),
              similar: [],
            } as unknown as T;
          }
        } catch {}
      }
      return {
        tmdb_id: item.tmdb_id || null,
        backdrop_url: item.backdrop_url || null,
        overview: item.description || null,
        rating: item.rating || null,
        year: item.year || null,
        people: [],
        similar: [],
      } as unknown as T;
    }
    case 'recover_missing_poster': {
      const worker = getWorkerUrl();
      if (worker && args.title) {
        try {
          const res = await fetch(
            `${worker}/api/tmdb/poster?title=${encodeURIComponent(args.title)}&kind=${encodeURIComponent(args.kind || 'movie')}`
          );
          if (res.ok) {
            const d = await res.json();
            return (d.poster_url || null) as T;
          }
        } catch {}
      }
      return null as T;
    }
    case 'add_custom_m3u': {
      const url = String(args.url || '').trim();
      const name = String(args.name || 'Lista M3U').trim();
      if (!url) return 0 as unknown as T;
      try {
        const res = await fetch(proxifyStream(url));
        if (!res.ok) return 0 as unknown as T;
        const txt = await res.text();
        const id = `custom_${Date.now()}`;
        const channels = parseM3u(txt, id, name);
        if (channels.length > 0) {
          catalog.liveCategories.push({ id, name, count: channels.length });
          catalog.live.push(...channels);
          const prev = JSON.parse(localStorage.getItem(CUSTOM_M3U_KEY) || '[]');
          prev.push({ id, name, channels });
          localStorage.setItem(CUSTOM_M3U_KEY, JSON.stringify(prev));
        }
        return channels.length as unknown as T;
      } catch {
        return 0 as unknown as T;
      }
    }

    /* ── Player Slot 1 ── */
    case 'mpv_set_rect':
      getSlot1().setRect(args.x || 0, args.y || 0, args.w || 0, args.h || 0, Boolean(args.visible));
      return undefined as T;
    case 'mpv_open':
      await getSlot1().open(String(args.url || ''), Number(args.startSec || args.start_sec || 0), !!args.muted);
      return undefined as T;
    case 'mpv_stop':
      getSlot1().stop();
      return undefined as T;
    case 'mpv_toggle_pause':
      getSlot1().togglePause();
      return undefined as T;
    case 'mpv_seek':
      getSlot1().seek(Number(args.seconds || 0), Boolean(args.relative));
      return undefined as T;
    case 'mpv_set_volume':
      getSlot1().setVolume(Number(args.volume ?? 100));
      return undefined as T;
    case 'mpv_set_mute':
      getSlot1().setMute(Boolean(args.muted));
      return undefined as T;
    case 'mpv_set_speed':
      getSlot1().setSpeed(Number(args.rate || 1));
      return undefined as T;
    case 'mpv_set_fit_mode':
      getSlot1().setFit(String(args.mode || 'fit'));
      return undefined as T;
    case 'mpv_status':
      return getSlot1().getStatus() as unknown as T;

    /* ── Player Slot 2 (Dual 2x Live TV) ── */
    case 'mpv2_set_rect':
      getSlot2().setRect(args.x || 0, args.y || 0, args.w || 0, args.h || 0, Boolean(args.visible));
      return undefined as T;
    case 'mpv2_open':
      await getSlot2().open(String(args.url || ''), 0, args.muted ?? true);
      return undefined as T;
    case 'mpv2_stop':
      getSlot2().stop();
      return undefined as T;
    case 'mpv2_set_mute':
      getSlot2().setMute(Boolean(args.muted));
      return undefined as T;

    /* ── Watch Progress (localStorage) ── */
    case 'delete_watch_progress':
    case 'clear_watch_progress':
    case 'save_watch_progress': {
      const list: any[] = JSON.parse(localStorage.getItem(PROGRESS_STORAGE_KEY) || '[]');
      const row = args.row;
      const pid = row?.profile_id ?? args.profileId ?? args.profile_id;
      const itemId = row?.item_id ?? args.itemId ?? args.item_id;
      if (!pid || (cmd !== 'clear_watch_progress' && !itemId)) throw new Error('Falta el perfil o el título.');
      const others = list.filter(r => r.profile_id !== pid);
      const current = list.filter(r => r.profile_id === pid && r.item_id !== itemId);
      const next = cmd === 'clear_watch_progress' ? [] :
        cmd === 'save_watch_progress' ? [row, ...current].slice(0, 60) : current;
      localStorage.setItem(PROGRESS_STORAGE_KEY, JSON.stringify([...next, ...others]));
      return undefined as T;
    }
    case 'get_watch_progress_list': {
      try {
        const list: any[] = JSON.parse(localStorage.getItem(PROGRESS_STORAGE_KEY) || '[]');
        const pid = args.profileId || args.profile_id;
        return (pid ? list.filter((r) => r.profile_id === pid) : list) as unknown as T;
      } catch {
        return [] as unknown as T;
      }
    }
    case 'get_item_watch_progress': {
      try {
        const list: any[] = JSON.parse(localStorage.getItem(PROGRESS_STORAGE_KEY) || '[]');
        const found = list.find(
          (r) => r.profile_id === (args.profileId || args.profile_id) && r.item_id === (args.itemId || args.item_id)
        );
        return (found || null) as T;
      } catch {
        return null as T;
      }
    }

    /* ── Browser Fullscreen ── */
    case 'toggle_fullscreen': {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen().catch(() => {});
        return true as unknown as T;
      } else {
        await document.exitFullscreen().catch(() => {});
        return false as unknown as T;
      }
    }

    /* ── Desktop-only no-ops ── */
    case 'get_detected_gpu':
      return { name: 'WebGL / Navegador', vendor: 'Browser', recommended_mode: 'balanced', recommended_hwdec: 'auto', tier: 'web' } as unknown as T;
    case 'check_app_update':
      return { available: false, current_version: '3.0.0', latest_version: '3.0.0', notes: '', download_url: null } as unknown as T;
    case 'list_offline_downloads':
    case 'search_epg_live':
    case 'probe_live_channels':
      return [] as unknown as T;
    default:
      return null as T;
  }
}

export async function webListen(_event: string, _cb: (ev: { payload: any }) => void): Promise<() => void> {
  return () => {};
}
