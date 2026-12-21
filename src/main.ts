import './styles.css';
import { IS_TAURI, webInvoke, webListen, webCachedImg, mountWebToolbar } from './web-bridge';

// Tauri v2 global invoke & event listener (falls back to Web Adapter on GitHub Pages / browser)
const invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T> = IS_TAURI
  ? (window as any).__TAURI__.core.invoke
  : webInvoke;
const tauriListen: (event: string, cb: (ev: { payload: any }) => void) => Promise<() => void> = IS_TAURI
  ? (window as any).__TAURI__.event.listen
  : webListen;

if (!IS_TAURI) {
  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', () => mountWebToolbar());
  } else {
    mountWebToolbar();
  }
}

// Encode the CSS string before escaping the HTML attribute.
function backgroundUrl(value: string) {
  if (!validHttpUrl(value)) return '';
  return esc(value.replace(/['"()\\\x00-\x1f]/g, c => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')));
}

/** Turns any thrown value into text for the UI: backend messages pass through,
 *  internal JavaScript errors (TypeError…) become the given plain-language fallback. */
function friendlyError(e: unknown, fallback: string): string {
  if (e instanceof Error || e == null) return fallback;
  const text = String(e).trim();
  if (!text || /^(TypeError|ReferenceError|SyntaxError|RangeError)\b|\bundefined\b|\[object /.test(text)) return fallback;
  return text.length > 180 ? `${text.slice(0, 177)}…` : text;
}

/** Up to two initials for avatars and channels without artwork. */
function initials(name: string): string {
  const words = name.replace(/\b(HD|FHD|UHD|4K|SD|TV)\b/gi, ' ').trim().split(/[\s._-]+/).filter(Boolean);
  const letters = (words.length > 1 ? words[0][0] + words[1][0] : (words[0] || name).slice(0, 2)) || '?';
  return letters.toUpperCase();
}

/** Stable hue per name so the same channel or person keeps its colour. */
function nameHue(name: string): number {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

function channelBadge(title: string): string {
  return `<span class="ch-initials" style="--av-hue:${nameHue(title)}" aria-hidden="true">${esc(initials(title))}</span>`;
}

function cachedImg(url?: string | null, maxW = 260): string {
  const u = typeof url === 'string' ? url.trim() : '';
  if (!u) return '';
  if (!IS_TAURI) return webCachedImg(u);
  if (u.startsWith('http://') || u.startsWith('https://')) {
    return `http://supertvimg.localhost/?u=${encodeURIComponent(u)}&w=${maxW}`;
  }
  return u;
}

interface EpgNowNext {
  now_title: string;
  now_start: string;
  now_end: string;
  progress_pct: number;
  next_title?: string | null;
  next_start?: string | null;
}

interface DetectedGpuInfo {
  name: string;
  vendor: string;
  recommended_mode: string;
  recommended_hwdec: string;
  tier: string;
}

interface WatchProgressRow {
  profile_id: string;
  item_id: string;
  title: string;
  kind: string;
  poster_url?: string | null;
  season: number;
  episode: number;
  position_sec: number;
  duration_sec: number;
  updated_at: number;
  item_json: string;
}

interface OfflineDownloadRow {
  id: string;
  title: string;
  poster_url?: string | null;
  stream_url: string;
  file_path: string;
  downloaded_bytes: number;
  total_bytes: number;
  status: string;
  updated_at: number;
}

interface EpgSearchHit {
  channel_key: string;
  title: string;
  start_ts: number;
  end_ts: number;
  is_live_now: boolean;
}

/* ─────────────────────────── TYPES ─────────────────────────── */
interface MediaItem {
  id: string;
  title: string;
  original_title?: string | null;
  kind: 'movie' | 'series' | 'live';
  source_id: string;
  source_name: string;
  poster_url?: string | null;
  backdrop_url?: string | null;
  description?: string | null;
  rating?: string | null;
  year?: string | null;
  group?: string | null;
  stream_url?: string | null;
  http_headers: Record<string, string>;
  tmdb_id?: number | null;
  imdb_id?: string | null;
  xtream_series_id?: string | null;
  lamovie_slug?: string | null;
  backend_content_id?: string | null;
  is_backend_item?: boolean;
  is_anime: boolean;
  is_kids: boolean;
}

interface SeriesEpisode {
  id: string;
  title: string;
  season: number;
  episode: number;
  stream_url: string;
  still_url?: string | null;
  overview?: string | null;
  backend_content_id?: string | null;
  backend_series_id?: string | null;
}

interface StreamServer {
  id: string;
  label: string;
  language: string;
  stream_url: string;
  http_headers: Record<string, string>;
  verified: boolean;
}

interface LiveCategory {
  id: string;
  name: string;
  count: number;
  is_magis?: boolean;
}

interface PersonCredit {
  id: number;
  name: string;
  role: string;
  profile_url?: string | null;
}

interface DetailMeta {
  tmdb_id?: number | null;
  imdb_id?: string | null;
  author?: string | null;
  logo_url?: string | null;
  backdrop_url?: string | null;
  overview?: string | null;
  rating?: string | null;
  year?: string | null;
  people: PersonCredit[];
  similar: MediaItem[];
}

interface CatalogRow {
  title: string;
  items: MediaItem[];
}

interface CatalogSnapshot {
  total_movies: number;
  total_series: number;
  total_anime: number;
  total_kids: number;
  total_live: number;
  starlatino_count: number;
  tmdb_count: number;
  lamovie_count: number;
  magis_count: number;
  videoapi_count?: number;
  magis_ready: boolean;
  live_categories: LiveCategory[];
  hero: MediaItem[];
  rows: CatalogRow[];
}

interface TrackInfo {
  id: number;
  title: string;
  lang: string;
  selected: boolean;
}

interface VideoTrackInfo {
  id: number;
  width: number;
  height: number;
  bitrate: number;
  codec: string;
  selected: boolean;
}

interface CastSessionInfo {
  lan_ip: string;
  port: number;
  pin_code: string;
  tv_url: string;
  direct_tv_url: string;
  stream_url: string;
  title: string;
  is_live: boolean;
}

interface DlnaDevice {
  name: string;
  location: string;
  control_url: string;
}

interface PlayerStatus {
  active: boolean;
  playing: boolean;
  muted: boolean;
  buffering: boolean;
  stalled: boolean;
  position: number;
  duration: number;
  buffer_secs: number;
  volume: number;
  fps: number;
  source_fps: number;
  audio_tracks: TrackInfo[];
  sub_tracks: TrackInfo[];
  video_tracks?: VideoTrackInfo[];
  error?: string | null;
  playback_serial: number;
  first_frame_ms?: number | null;
}

interface ScalingOptions {
  enabled: boolean;
  frame_gen: string;
  target_fps: number;
  scaling_type: string;
  anime4k_size: string;
  sharpness: number;
  hdr_support: boolean;
  draw_fps: boolean;
}

const AUDIO_PRESETS = [
  { id: 'off', name: 'Original', desc: 'Sin filtro; audio original del proveedor' },
  { id: 'night', name: 'Modo nocturno', desc: 'Reduce picos fuertes y graves' },
  { id: 'level', name: 'Volumen uniforme', desc: 'Compensa cambios de nivel entre escenas' },
  { id: 'voz_clara', name: 'Voz clara', desc: 'Diálogos más presentes, menos ruido y volumen parejo. Recomendado para CAM' },
  { id: 'cine_sala', name: 'Cine / Sala', desc: 'Reduce retumbe y ruido de sala; voz suave y natural' },
  { id: 'voz_intensa', name: 'Voz intensa', desc: 'Realce fuerte de voz para grabaciones bajas o amortiguadas' },
  { id: 'maximo', name: 'Máximo', desc: 'Denoise y nivelación agresivos para CAM muy bajo o ruidoso' },
] as const;

function audioPresetInfo(id: string) {
  return AUDIO_PRESETS.find((p) => p.id === id) || AUDIO_PRESETS[0];
}

interface UserProfile {
  id: string;
  name: string;
  avatar: string;
  colorIndex: number;
  themeId: string;
  /** PBKDF2-SHA256 hex of the profile PIN (local deterrent, not account security). */
  pinHash?: string;
  /** Kids profile: only titles marked for children, no live TV. */
  kids?: boolean;
}

/* ─────────────────────────── EXACT VESPER CONSTANTS ─────────────────────────── */
const VESPER_PALETTES = [
  { id: 'ember', name: 'Ember', desc: 'Ámbar cálido cinematográfico', accent: '#FFB36B', deep: '#E2853F', on: '#101114', rgb: '255, 179, 107' },
  { id: 'veil', name: 'Veil', desc: 'Violeta suave nocturno', accent: '#B9A7FF', deep: '#7C66DC', on: '#101114', rgb: '185, 167, 255' },
  { id: 'aurora', name: 'Aurora', desc: 'Turquesa boreal', accent: '#5EEAD4', deep: '#14B8A6', on: '#081414', rgb: '94, 234, 212' },
  { id: 'haze', name: 'Haze', desc: 'Azul niebla cristal', accent: '#93C5FD', deep: '#3B82F6', on: '#0A101D', rgb: '147, 197, 253' },
  { id: 'glacier', name: 'Glacier', desc: 'Cian glacial nítido', accent: '#A5F3FC', deep: '#22D3EE', on: '#081316', rgb: '165, 243, 252' },
  { id: 'bloom', name: 'Bloom', desc: 'Rosa cinematográfico', accent: '#F9A8D4', deep: '#EC4899', on: '#170B12', rgb: '249, 168, 212' },
  { id: 'mono', name: 'Mono', desc: 'Minimalista monocromo', accent: '#E5E7EB', deep: '#9CA3AF', on: '#101114', rgb: '229, 231, 235' },
  { id: 'gilded', name: 'Gilded', desc: 'Oro clásico de sala', accent: '#EAB308', deep: '#CA8A04', on: '#141004', rgb: '234, 179, 8' },
];

const ATMOSPHERES = [
  { id: 'cinema', label: 'Cine' },
  { id: 'none', label: 'Ninguna' },
  { id: 'snow', label: 'Nieve' },
  { id: 'rain', label: 'Lluvia' },
  { id: 'embers', label: 'Brasas' },
  { id: 'bloom', label: 'Bloom' },
  { id: 'autumn', label: 'Otoño' },
  { id: 'christmas', label: 'Navidad' },
];

const PROFILE_COLORS: [string, string][] = [
  ['#FF8A3D', '#E24E1B'],
  ['#8B5CF6', '#5B21B6'],
  ['#14B8A6', '#0F766E'],
  ['#3B82F6', '#1D4ED8'],
  ['#EC4899', '#BE185D'],
  ['#F59E0B', '#B45309'],
  ['#10B981', '#047857'],
  ['#6366F1', '#4338CA'],
];

const PROFILE_AVATARS = ['🐾', '🎬', '🚀', '⚡', '🦊', '🎧', '🌟', '🎮', '🍿', '👑', '🐉', '🔥'];

const SERVICE_SLOTS = [
  { id: 'all', label: 'Todo', color: '#FFB36B', tmdbId: 0, logo: '' },
  { id: 'netflix', label: 'Netflix', color: '#E50914', tmdbId: 8, logo: 'https://raw.githubusercontent.com/bramst0ne/prism-wallpapers/main/collections/networks/213-netflix/logos/color/213_color_1.png' },
  { id: 'appletv', label: 'Apple TV+', color: '#F2F4F8', tmdbId: 350, logo: 'https://raw.githubusercontent.com/bramst0ne/prism-wallpapers/main/collections/networks/2552-apple-tv/logos/color/2552_color_1.png' },
  { id: 'disney', label: 'Disney+', color: '#5B8CFF', tmdbId: 337, logo: 'https://raw.githubusercontent.com/bramst0ne/prism-wallpapers/main/collections/networks/2739-disney/logos/color/2739_color_4.png' },
  { id: 'max', label: 'HBO Max', color: '#9B7BFF', tmdbId: 1899, logo: 'https://imkaptain.github.io/nuvio-assets/assets/images/6e4c10d3.webp' },
  { id: 'hulu', label: 'Hulu', color: '#1CE783', tmdbId: 15, logo: 'https://raw.githubusercontent.com/bramst0ne/prism-wallpapers/main/collections/networks/453-hulu/logos/color/453_color_1.png' },
  { id: 'prime', label: 'Prime Video', color: '#53B8FF', tmdbId: 119, logo: 'https://imkaptain.github.io/nuvio-assets/assets/images/f9b1d40a.webp' },
  { id: 'paramount', label: 'Paramount+', color: '#3B7BFF', tmdbId: 531, logo: 'https://raw.githubusercontent.com/bramst0ne/prism-wallpapers/main/collections/networks/4330-paramount/logos/color/4330_color_2.png' },
  { id: 'crunchyroll', label: 'Crunchyroll', color: '#F47521', tmdbId: 283, logo: 'https://upload.wikimedia.org/wikipedia/commons/thumb/d/de/Crunchyroll_logo_2024.png/960px-Crunchyroll_logo_2024.png' },
];

const DOCK_ITEMS = [
  { id: 'home', label: 'Inicio', icon: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5.5v-6.5h-5V21H4a1 1 0 0 1-1-1z"/>' },
  { id: 'live', label: 'TV en vivo', icon: '<rect x="2" y="6" width="20" height="14" rx="2"/><path d="M8 2l4 4 4-4"/>' },
  { id: 'movies', label: 'Películas', icon: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M7 4v16M17 4v16M2 12h20"/>' },
  { id: 'series', label: 'Series', icon: '<rect x="2" y="5" width="20" height="13" rx="2"/><path d="M8 21h8M12 18v3"/>' },
  { id: 'anime', label: 'Anime', icon: '<path d="M12 2l2.4 7.2L22 12l-7.6 2.8L12 22l-2.4-7.2L2 12l7.6-2.8z"/>' },
  { id: 'kids', label: 'Kids', icon: '<circle cx="12" cy="12" r="9"/><path d="M8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01"/>' },
  { id: 'novelas', label: 'Novelas', icon: '<path d="M12 21s-7-4.35-9.33-8.5C.6 8.8 3.2 4.5 7.5 4.5c2 0 3.5 1 4.5 2.5 1-1.5 2.5-2.5 4.5-2.5 4.3 0 6.9 4.3 4.83 8C19 16.65 12 21 12 21z"/>' },
  { id: 'history', label: 'Historial', icon: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>' },
];

/* ─────────────────────────── APP STATE ─────────────────────────── */
function readStored(key: string): unknown {
  try { return JSON.parse(localStorage.getItem(key) || 'null'); }
  catch { return null; }
}

function isProfile(value: any): value is UserProfile {
  return typeof value?.id === 'string' && /^[a-z0-9_-]{1,80}$/i.test(value.id)
    && typeof value.name === 'string' && !!value.name.trim() && typeof value.avatar === 'string'
    && Number.isSafeInteger(value.colorIndex) && value.colorIndex >= 0 && typeof value.themeId === 'string'
    && (value.pinHash === undefined || (typeof value.pinHash === 'string' && /^[0-9a-f]{64}$/.test(value.pinHash)))
    && (value.kids === undefined || typeof value.kids === 'boolean');
}

function isSavedTitle(value: any): value is MediaItem {
  return typeof value?.id === 'string' && typeof value.title === 'string'
    && typeof value.source_name === 'string' && ['movie', 'series', 'live'].includes(value.kind)
    && (!value.poster_url || typeof value.poster_url === 'string');
}

function readStrings(key: string): string[] {
  const values = readStored(key);
  return Array.isArray(values) ? values.filter(v => typeof v === 'string') : [];
}

function readTitles(key: string): MediaItem[] {
  const values = readStored(key);
  return Array.isArray(values) ? values.filter(isSavedTitle) : [];
}

function readScaling(defaults: ScalingOptions): ScalingOptions {
  const saved = readStored('supertv_scaling');
  if (!saved || typeof saved !== 'object') return defaults;
  for (const [key, value] of Object.entries(saved)) {
    if (Object.hasOwn(defaults, key) && typeof value === typeof defaults[key as keyof ScalingOptions]) {
      Object.assign(defaults, { [key]: value });
    }
  }
  return defaults;
}

const storedProfiles = readStored('supertv_profiles');
const profiles = Array.isArray(storedProfiles) ? storedProfiles.filter(isProfile) : [];
if (!profiles.length) profiles.push({id:'p1', name:'Principal', avatar:'🐾', colorIndex:0, themeId:'glacier'});
const initialProfile = profiles.find(p => p.id === localStorage.getItem('supertv_active_profile')) ?? profiles[0];

// Copy the old shared lists once. New profiles created after migration start empty.
function migrateLists(existing: UserProfile[]) {
  if (localStorage.getItem('supertv_lists_v2')) return;
  try {
    for (const key of ['supertv_watchlist', 'supertv_live_favs']) {
      const old = localStorage.getItem(key);
      if (!old) continue;
      for (const profile of existing) {
        const dest = key + '_' + profile.id;
        if (localStorage.getItem(dest) === null) localStorage.setItem(dest, old);
      }
    }
    localStorage.setItem('supertv_lists_v2', '1');
  } catch {
    // Keep the originals and retry only unfinished copies at the next launch.
    window.setTimeout(() => showToast('Falta espacio para copiar las listas de todos los perfiles.'), 500);
  }
}
migrateLists(profiles);

const state = {
  loading: true,
  section: 'home',
  sourceFilter: 'primary',
  serviceFilter: 'all',
  snapshot: null as CatalogSnapshot | null,
  heroIndex: 0,
  themeId: localStorage.getItem('supertv_theme') || 'glacier',
  atmosphere: localStorage.getItem('supertv_atmo') || 'cinema',
  gpuMode: localStorage.getItem('supertv_gpu') || 'auto',
  bufferProfile: (localStorage.getItem('supertv_buf_profile') || 'instant') as 'instant' | 'balanced' | 'stable',
  dockStyle: (['sidebar','duotone'].includes(localStorage.getItem('supertv_dock_style')||'')
    ? localStorage.getItem('supertv_dock_style') : 'liquid') as 'liquid' | 'duotone' | 'sidebar',
  dockAutoHide: localStorage.getItem('supertv_dock_autohide') === '1',

  // Profiles & Watchlist & History
  profiles,
  activeProfileId: initialProfile.id,
  watchlist: readTitles('supertv_watchlist_' + initialProfile.id),
  history: readHistory(initialProfile.id),

  // Live TV
  liveCatId: '',
  liveChannels: [] as MediaItem[],
  liveGroups: [] as string[],
  liveGroupFilter: '',
  liveSearch: '',
  liveShowSearch: false,
  liveOnlyFavs: false,
  liveShowCats: false,
  liveFavorites: new Set<string>(readStrings('supertv_live_favs_' + initialProfile.id)),
  liveActiveChannel: null as MediaItem | null,
  liveError: null as string | null,
  liveResolving: false,
  liveTuneToken: 0,
  liveTuneStartedAt: 0,
  liveZapMs: null as number | null,
  liveEpg: {} as Record<string, EpgNowNext>,
  liveEpgHits: [] as EpgSearchHit[],
  liveDualMode: false,
  liveDualTargetSlot: 1 as 1 | 2 | 3 | 4,
  liveDualAudioSlot: 1 as 1 | 2 | 3 | 4,
  liveSecondChannel: null as MediaItem | null,
  pipMode: false,
  detectedGpu: null as DetectedGpuInfo | null,
  watchProgress: [] as WatchProgressRow[],
  offlineDownloads: [] as OfflineDownloadRow[],
  playerCurrentItem: null as MediaItem | null,
  playerSeries: null as MediaItem | null,
  playerEpisodeList: [] as SeriesEpisode[],
  playerCurrentEpisode: null as SeriesEpisode | null,
  autoNextEnabled: localStorage.getItem('supertv_auto_next_' + initialProfile.id) !== '0',
  autoNextCountdown: 0,
  autoNextCancelled: false,
  showNerdStats: false,
  nerdStats: null as Record<string, any> | null,
  lastProgressSaveAt: 0,
  liveDeadIds: new Set<string>(readStrings('supertv_live_dead')),
  liveAliveIds: new Set<string>(),
  liveHideDead: false,
  liveScanning: false,
  liveScanBanner: '',
  liveScanDone: 0,
  liveScanTotal: 0,
  liveScanAlive: 0,
  liveScanDead: 0,
  liveStallSince: 0,
  liveLastProgressAt: 0,
  liveLastPosition: 0,
  liveRecoveryAttempts: 0,
  liveLastRecoveryAt: 0,
  // Vesper v1.5 features
  customWallpaper: localStorage.getItem('supertv_wallpaper') || '',
  stremioAddons: readStrings('supertv_stremio_addons'),
  stremioRows: [] as CatalogRow[],
  heroLogos: new Map<string, string>(),
  personDetail: null as null | {
    id: number;
    name: string;
    biography: string;
    birthday?: string | null;
    place_of_birth?: string | null;
    profile_url?: string | null;
    credits: MediaItem[];
  },

  // Detail Screen
  detailItem: null as MediaItem | null,
  detailMeta: null as DetailMeta | null,
  detailEpisodes: [] as SeriesEpisode[],
  detailSeason: 1,
  detailPreviewServers: [] as StreamServer[],
  detailPreviewPlaying: false,
  detailPreviewMuted: true,
  detailUnavailable: false,

  // Fullscreen Native Player
  playerOpen: false,
  playerTitle: '',
  playerSubtitle: '',
  playerIsLive: false,
  playerServers: [] as StreamServer[],
  playerServerIdx: 0,
  playerStatus: null as PlayerStatus | null,
  playerFitMode: 0, // 0=Ajustar, 1=Estirar 16:9, 2=Zoom
  playerSpeed: 1.0,
  playerAudioDelay: 0.0,
  playerAudioPreset: 'off',
  playerSubDelay: 0.0,
  playerSubScale: 1.0,
  playerQualityLabel: 'Auto HD',
  playerFullscreen: false,
  playerError: null as string | null,
  playerDownloading: false,
  playerDownloadStatus: '',
  controlsVisible: true,
  castSession: null as CastSessionInfo | null,
  dlnaDevices: [] as DlnaDevice[],
  dlnaScanning: false,
  scaling: readScaling({
    enabled: false,
    frame_gen: 'OFF',
    target_fps: 60,
    scaling_type: 'BCAS',
    anime4k_size: 'M',
    sharpness: 4,
    hdr_support: false,
    draw_fps: true,
  }),
  scalingTab: 0, // 0 = Escalado & FPS, 1 = Shaders GPU (libmpv)
  customShaders: new Set<string>(),
  scalingExtra: {
    lsfg3Mode: 'ADAPTIVE',
    lsfg3Mult: 2,
    flowScale: 85,
    perfMode: false,
    captureApi: 'DXGI',
    queueTarget: 1,
    clipCursor: false,
    scaleCursor: false,
    scalingMode: 'Auto',
    fitMode: 'AspectRatio',
    syncMode: 'DEFAULT',
    maxLatency: 3,
    gsync: true,
    multiMonitor: false,
  },

  // Modals
  modal: null as null | 'agenda' | 'search' | 'settings' | 'profiles' | 'services_hub' | 'add_m3u' | 'scaling' | 'servers' | 'audio' | 'subs' | 'speed' | 'quality' | 'player_settings' | 'episodes' | 'cast' | 'source_picker' | 'person',
  playerSettingsView: 'main' as 'main' | 'tools' | 'quality' | 'audio' | 'speed',
  settingsTab: 0,
  searchQuery: '',
  searchPending: false,
  searchProblem: '',
  searchModalTitle: '',
  searchRowItems: [] as MediaItem[],
  searchResults: [] as MediaItem[],
  popularItems: [] as MediaItem[],
  gridItems: [] as MediaItem[],
  gridTotal: 0,
  gridLoadingMore: false,
  searchNumbersMode: false,
  serviceHubIdx: 1,
  serviceHubRows: [] as CatalogRow[],
};

let heroTimer: number | null = null;
let playbackEpoch = 0;
let playbackSerial = 0;
let requestId = 0;
let startupTimer = 0;
let onPlaybackFailure: ((message: string) => void) | null = null;
let lastRequestedStartSec: number | undefined;
let categoryRequest = 0;
let guideRefresh = 0;
let guideSearch = 0;
let guideTimer = 0;
let guideMessage = '';

function clearLiveSearch() {
  guideSearch++;
  window.clearTimeout(guideTimer);
  state.liveSearch = '';
  state.liveEpgHits = [];
  guideMessage = '';
  state.liveShowSearch = false;
}
let categoryLoading = false;
let categoryError = '';
let returnToSearch: { id: string; scroll: number; pending: boolean; problem: string } | null = null;
let detailGeneration = 0;
let episodesLoading = false;
let episodesFailed = false;
let previewLoading = false;
let detailListing: boolean | null | undefined;
let previewEpisode: SeriesEpisode | undefined;
let previewRequest: Promise<StreamServer[]> | undefined;
let statusTimer: number | null = null;
let hideControlsTimer: number | null = null;
let toastTimer: number | null = null;
// 4-channel mosaic: channels in slots 3 and 4 (slots 1 and 2 are the dual view).
const mosaicChannels: (MediaItem | null)[] = [null, null];
const mosaicTune = [0, 0];
let mosaicMode = false;
// Chromecast (Google Cast) receivers found on the LAN and the active cast.
let castDevices: { name: string; ip: string; port: number }[] = [];
let castScanning = false;
let chromecastActive = false;
let castSourceUrl = '';
let castIsLive = false;
let castPosition = 0;
// "Porque viste X" rows for the active profile.
let recoRows: { seed_id: string; seed_title: string; items: MediaItem[] }[] = [];
let recoProfile = '';
let recoRevision = 0;
// Live timeshift / recording (main mpv instance).
let livePaused = false;
let liveBehindSec = 0;
let liveRecordingPath: string | null = null;
let liveRecordStopTimer = 0;
let timeshiftTimer = 0;
// Per-URL probe results from probe_vod_servers (latency in ms, null when unknown).
const serverProbes = new Map<string, { ok: boolean; ms: number | null }>();

/* ─────────────────────────── HELPERS ─────────────────────────── */
function esc(s: string | null | undefined): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const SVG_ICONS: Record<string, string> = {
  back: '<path d="M19 12H5M12 19l-7-7 7-7"/>',
  close: '<path d="M18 6 6 18M6 6l12 12"/>',
  play: '<polygon points="6 4 20 12 6 20 6 4" fill="currentColor" stroke="none"/>',
  pause: '<rect x="6" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/><rect x="14" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v5M14 11v5"/>',
  bookmark: '<path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/>',
  bookmark_fill: '<path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" fill="currentColor"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  tune: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
  stats: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  star: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
  star_fill: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" fill="currentColor"/>',
  plus_circle: '<circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/>',
  shield: '<path d="M12 2l7 4v6c0 5-3.5 8.5-7 10-3.5-1.5-7-5-7-10V6l7-4z"/><path d="M12 8v4M10 10h4"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  chev_up: '<path d="m18 15-6-6-6 6"/>',
  chev_down: '<path d="m6 9 6 6 6-6"/>',
  fullscreen: '<path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>',
  wrench: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  hd: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M7 9v6M11 9v6M7 12h4M15 9h2a2 2 0 0 1 0 6h-2V9z"/>',
  aspect: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M7 9h2v2M17 15h-2v-2"/>',
  server: '<rect x="3" y="4" width="18" height="6" rx="1.5"/><rect x="3" y="14" width="18" height="6" rx="1.5"/><circle cx="7" cy="7" r="1" fill="currentColor"/><circle cx="7" cy="17" r="1" fill="currentColor"/>',
  replay10: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>',
  fwd10: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
  vol: '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill="currentColor" stroke="none"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a9 9 0 0 1 0 14"/>',
  vol_mute: '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill="currentColor" stroke="none"/><path d="m22 9-6 6M16 9l6 6"/>',
  music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  cc: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M10 10a2 2 0 1 0 0 4M17 10a2 2 0 1 0 0 4"/>',
  hub: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M6 4h12M8 2h8"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  palette: '<circle cx="12" cy="12" r="9"/><circle cx="9" cy="10" r="1.2" fill="currentColor"/><circle cx="13" cy="8" r="1.2" fill="currentColor"/><circle cx="16" cy="11" r="1.2" fill="currentColor"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 20a8 8 0 0 1 16 0"/>',
  puzzle: '<path d="M19 13v4a2 2 0 0 1-2 2h-4v-2a2 2 0 0 0-4 0v2H5a2 2 0 0 1-2-2v-4h2a2 2 0 0 0 0-4H3V5a2 2 0 0 1 2-2h4v2a2 2 0 0 0 4 0V3h4a2 2 0 0 1 2 2v4h-2a2 2 0 0 0 0 4h2z"/>',
  bolt: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" fill="currentColor" stroke="none"/>',
  film: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M7 4v16M17 4v16M2 12h20"/>',
  ban: '<circle cx="12" cy="12" r="9"/><path d="m4.9 4.9 14.2 14.2"/>',
  snow: '<path d="M12 2v20M2 12h20M4.9 4.9l14.2 14.2M19.1 4.9 4.9 19.1"/>',
  rain: '<path d="M12 3s6 7 6 11a6 6 0 0 1-12 0c0-4 6-11 6-11z"/>',
  flame: '<path d="M12 2c2 4 6 6 6 11a6 6 0 1 1-12 0c0-2.5 1.5-5 3-6.5 0 2 1.5 3 2.5 3.5C11 7 12 4.5 12 2z"/>',
  tv: '<rect x="2" y="6" width="20" height="14" rx="2"/><path d="M8 2l4 4 4-4"/>',
  cast: '<path d="M2 16.1A5 5 0 0 1 5.9 20M2 12.05A9 9 0 0 1 9.95 20M2 8V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-6"/><line x1="2" y1="20" x2="2.01" y2="20"/>',
};

function formatLangLabel(lang?: string | null, title?: string | null, fallback = 'Pista'): string {
  const raw = `${(lang || '').toLowerCase()} ${(title || '').toLowerCase()}`;
  if (raw.includes('lat') || raw.includes('es-419') || raw.includes('mx') || raw.includes('latin')) {
    return title ? `${title} · Español Latino` : 'Español Latino';
  }
  if (raw.includes('cas') || raw.includes('es-es') || raw.includes('castellano') || raw.includes('espana') || raw.includes('españa')) {
    return title ? `${title} · Español (Castellano)` : 'Español (Castellano)';
  }
  if (raw.includes('spa') || /\bes\b/.test(raw) || raw.includes('español') || raw.includes('spanish')) {
    return title ? `${title} · Español` : 'Español';
  }
  if (raw.includes('eng') || /\ben\b/.test(raw) || raw.includes('english') || raw.includes('inglés')) {
    return title ? `${title} · Inglés (Original)` : 'Inglés (Original)';
  }
  if (raw.includes('jpn') || /\bja\b/.test(raw) || raw.includes('japan')) {
    return title ? `${title} · Japonés` : 'Japonés';
  }
  if (raw.includes('por') || /\bpt\b/.test(raw)) {
    return title ? `${title} · Portugués` : 'Portugués';
  }
  return title || (lang ? lang.toUpperCase() : fallback);
}

function providerShortLabel(it: MediaItem): string {
  switch (it.source_id) {
    case 'starlatino':
      return 'StarLatino';
    case 'magis_tv':
    case 'supertv_local':
      return 'Magis';
    case 'videoapi_catalog':
      return 'VideoAPI';
    case 'lamovie':
      return 'LaMovie';
    case 'androidlatino_live':
      return 'PlayLatino';
    case 'tmdb_third':
      return 'TMDB';
    default:
      return (it.source_name || 'Super TV').replace('Catálogo Tercero (TMDB)', 'TMDB').replace('Servidor LaMovie', 'LaMovie');
  }
}

function inferVideoApiType(item: MediaItem): 'movie' | 'tv' | 'anime' | 'novel' | 'wwe' {
  if (item.id.startsWith('videoapi_anime_')) return 'anime';
  if (item.id.startsWith('videoapi_novel_')) return 'novel';
  if (item.id.startsWith('videoapi_wwe_')) return 'wwe';
  if (item.id.startsWith('videoapi_tv_')) return 'tv';
  if (item.id.startsWith('videoapi_movie_')) return 'movie';
  if (item.kind === 'series') {
    const g = (item.group || '').toLowerCase();
    return item.is_anime ? 'anime' : g.includes('novela') ? 'novel' : 'tv';
  }
  return 'movie';
}

async function tryVideoApi(request: number, item: MediaItem, ep?: SeriesEpisode, startSec?: number) {
  const tmdbId = item.tmdb_id || (state.detailItem === item ? state.detailMeta?.tmdb_id : null);
  if (!tmdbId || request !== requestId) return false;
  const exists = await resolveWithDeadline(invoke<boolean>('check_videoapi_exists', {
    tmdbId, vtype: inferVideoApiType(item), season: ep?.season ?? null, episode: ep?.episode ?? null
  })).catch(() => undefined);
  if (request !== requestId) return true;
  if (exists !== true) {
    if (exists === undefined) {
      showToast('No se pudo consultar VideoAPI. Vuelve a intentarlo.');
      return true;
    }
    return false;
  }
  reportTitleHealth(item, true);
  if (state.playerOpen) await closeFullscreenPlayer();
  if (state.detailPreviewPlaying) {
    state.detailPreviewPlaying = false;
    resetPlayback();
    invoke('mpv_stop').catch(() => {});
    renderDetailOverlay();
  }
  openVideoApiEmbed(item, tmdbId, ep, startSec);
  return true;
}

/* Ad/tracker blocking for the external VideoAPI player (done natively in WebView2). */
let adblockOn = (() => { try { return localStorage.getItem('supertv_adblock') !== '0'; } catch { return true; } })();
function setAdblock(on: boolean) {
  adblockOn = on;
  try { localStorage.setItem('supertv_adblock', on ? '1' : '0'); } catch {}
  if (IS_TAURI) invoke('adblock_set', { enabled: on }).catch(() => {});
}
let adblockBase = -1;
function watchAdblockCount(overlay: HTMLElement) {
  if (!IS_TAURI || overlay.dataset.shieldWatch) return;
  overlay.dataset.shieldWatch = '1';
  const tick = async () => {
    if (!overlay.isConnected) { adblockBase = -1; return; }
    const res = await invoke<[boolean, number, number, number]>('adblock_status').catch(() => null);
    const label = overlay.querySelector('#va-shield-count');
    const button = overlay.querySelector<HTMLElement>('#va-shield');
    if (res && label) {
      const [on, blocked, mode, seen] = res;
      if (adblockBase < 0) adblockBase = blocked;
      const n = blocked - adblockBase;
      label.textContent = on && n > 0 ? `· ${n}` : '';
      // Diagnostics: mode 0 = filter not running, 1 = main page only, 2 = page and players.
      const why = mode === 0 ? 'El filtro no pudo activarse en este equipo.'
        : mode === 1 ? 'Filtro parcial: esta versión de WebView2 no permite filtrar dentro del reproductor. Actualiza Microsoft Edge WebView2.'
        : `Filtro activo en la página y el reproductor · ${n} bloqueados en esta sesión de vídeo · ${seen} peticiones revisadas en total.`;
      if (button) {
        button.title = why;
        button.dataset.mode = String(mode);
      }
    }
    window.setTimeout(tick, 2000);
  };
  void tick();
}

function openVideoApiEmbed(item: MediaItem, tmdbId: number, ep?: SeriesEpisode | null, startSec?: number) {
  const vtype = inferVideoApiType(item);

  const isEpisodic = vtype === 'tv' || vtype === 'anime' || vtype === 'novel';
  let curSeason = ep?.season || state.detailSeason || 1;
  let curEp = ep?.episode || 1;
  if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) return;
  const hosts = ['https://videoapi.la', 'https://videoapp.zip'];
  let hostIdx = 0;

  const buildUrl = () => {
    const qs = `autoplay=1&auto_next=${state.autoNextEnabled ? 1 : 0}&subtitles=1&quality_selector=1${startSec && startSec > 5 ? `&start_at=${Math.floor(startSec)}` : ''}`;
    const path = isEpisodic ? `/e/${vtype}/${tmdbId}/${curSeason}/${curEp}` : `/e/${vtype}/${tmdbId}`;
    return `${hosts[hostIdx]}${path}?${qs}`;
  };

  document.getElementById('va-embed-overlay')?.remove();
  const overlay = document.createElement('div');
  overlay.id = 'va-embed-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#07090e;display:flex;flex-direction:column;';

  const renderInner = () => {
    const embedUrl = buildUrl();
    const epTag = isEpisodic ? ` · T${curSeason}E${curEp}` : '';
    overlay.innerHTML = `
      <div style="height:54px;padding:0 18px;display:flex;align-items:center;gap:10px;background:rgba(11,14,20,0.96);border-bottom:1px solid rgba(255,255,255,0.08);">
        <button id="va-close" class="vesper-circle-btn" title="Volver">${ico('back', 16)}</button>
        <div style="font-weight:700;font-size:14.5px;color:#fff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;">${esc(item.title)}${esc(epTag)} <span class="provider-micro-tag" style="margin-left:8px;vertical-align:middle;">VideoAPI</span></div>
        ${
          isEpisodic
            ? `<button id="va-prev-ep" class="player-top-btn bordered" style="height:30px;font-size:11.5px;">◀ Ep. ant.</button>
               <button id="va-next-ep" class="player-top-btn bordered" style="height:30px;font-size:11.5px;">Sig. ep. ▶</button>`
            : ''
        }
        <button id="va-sig-0" class="player-top-btn bordered ${hostIdx === 0 ? 'active' : ''}" style="height:30px;font-size:11.5px;">Señal 1</button>
        <button id="va-sig-1" class="player-top-btn bordered ${hostIdx === 1 ? 'active' : ''}" style="height:30px;font-size:11.5px;">Señal 2</button>
        ${IS_TAURI ? `<button id="va-shield" class="player-top-btn bordered ${adblockOn ? 'active' : ''}" style="height:30px;font-size:11.5px;" aria-pressed="${adblockOn}" title="Bloquea anuncios, ventanas emergentes y rastreadores del reproductor externo">🛡 ${adblockOn ? 'Anuncios bloqueados' : 'Bloqueo desactivado'} <span id="va-shield-count"></span></button>` : ''}
        <button id="va-reload" class="player-top-btn" style="height:30px;font-size:11.5px;" title="Reconectar señal">↻ Reconectar</button>
      </div>
      <iframe
        sandbox="allow-scripts allow-same-origin allow-presentation"
        id="va-iframe"
        src="${esc(embedUrl)}"
        referrerpolicy="origin"
        allowfullscreen
        allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
        style="flex:1;width:100%;border:0;background:#000;"
      ></iframe>
    `;
    overlay.querySelector('#va-close')?.addEventListener('click', () => overlay.remove());
    overlay.querySelector('#va-sig-0')?.addEventListener('click', () => {
      hostIdx = 0;
      renderInner();
      showToast('Conectando a señal 1 (videoapi.la)');
    });
    overlay.querySelector('#va-sig-1')?.addEventListener('click', () => {
      hostIdx = 1;
      renderInner();
      showToast('Conectando a señal 2 (videoapp.zip)');
    });
    overlay.querySelector('#va-reload')?.addEventListener('click', () => {
      renderInner();
      showToast('Reconectando señal de VideoAPI...');
    });
    overlay.querySelector('#va-shield')?.addEventListener('click', () => {
      setAdblock(!adblockOn);
      renderInner();
      showToast(adblockOn ? 'Bloqueo de anuncios activado' : 'Bloqueo desactivado. Actívalo de nuevo si aparecen anuncios.');
    });
    watchAdblockCount(overlay);
    overlay.querySelector('#va-prev-ep')?.addEventListener('click', () => {
      if (curEp > 1) {
        curEp--;
        renderInner();
      }
    });
    overlay.querySelector('#va-next-ep')?.addEventListener('click', () => {
      curEp++;
      renderInner();
    });
  };

  renderInner();
  document.body.appendChild(overlay);
}

function scheduleMpvRectSettle() {
  syncMpvRectNow();
  window.setTimeout(() => syncMpvRectNow(), 60);
  window.setTimeout(() => syncMpvRectNow(), 210);
  window.setTimeout(() => syncMpvRectNow(), 460);
}

function ico(name: string, size = 16): string {
  const path = SVG_ICONS[name] || '';
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;">${path}</svg>`;
}

function fmtTime(sec: number): string {
  if (!isFinite(sec) || sec < 0) return '00:00';
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const pad = (n: number) => n.toString().padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
}

let notices:string[]=[];
function showToast(msg: string) {
  if(!isKidsProfile() && msg && !/https?:|[A-Za-z]:[\\/]|token|password|clave|contrase|PIN|api_key/i.test(msg)) {
    notices=[new Date().toLocaleTimeString('es',{hour:'2-digit',minute:'2-digit'})+' · '+msg.slice(0,160),...notices].slice(0,15);
  }
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.style.display = 'block';
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    el.style.display = 'none';
  }, 3200);
}

const languageCodes: Record<string,string[]> = {es:['spa','es'],en:['eng','en'],ja:['jpn','ja'],pt:['por','pt'],fr:['fre','fra','fr']};
const languageOptions = {'':'Del proveedor',es:'Español',en:'Inglés',ja:'Japonés',pt:'Portugués',fr:'Francés'};
const preferenceOptions = {
  density: ['Tamaño de carteles',{'':'Normal',compact:'Compacto',large:'Grande · TV'}],
  design: ['Apariencia',{'':'Original',oled:'Negro OLED',glass:'Cristal',cinema:'Cine'}],
  energy: ['Ahorro de energía',{'':'Desactivado',on:'Sin animaciones ni precarga'}],
  hide: ['Ocultar vistos en Inicio',{'':'No',on:'Sí'}],
  audio: ['Audio preferido',languageOptions],
  sub: ['Subtítulos preferidos',{...languageOptions,off:'Desactivados'}],
  rewind: ['Retroceder al retomar',{'':'Sin retroceso','5':'5 segundos','10':'10 segundos','20':'20 segundos'}],
  adaptive: ['Búfer adaptativo',{'':'Perfil fijo',on:'Aumentar ante cortes'}],
  remember: ['Búsquedas recientes',{'':'No guardar',on:'Guardar hasta 8'}],
  duplicate: ['Canales repetidos',{'':'Mostrar todos',on:'Agrupar nombre y grupo idénticos'}],
} as const;
type PreferenceKey = keyof typeof preferenceOptions;
function loadPreferences() {
  const raw = readProfileMap<string>('preferences');
  const values = {} as Record<PreferenceKey,string>;
  for (const key of Object.keys(preferenceOptions) as PreferenceKey[]) {
    const options = preferenceOptions[key][1];
    values[key] = typeof raw[key]==='string' && Object.hasOwn(options,raw[key]) ? raw[key] : '';
  }
  return values;
}
let preferences=loadPreferences();
function syncPreferences() {
  const flags = [preferences.density, preferences.design, preferences.energy?'eco':''];
  for(const name of ['compact','large','oled','glass','cinema','eco'])
    document.body.classList.toggle('view-'+name,flags.includes(name));
  updateAtmosphere();
}
function preferenceControls(){
  return `<section class="extra-pane preferences"><h3>Experiencia de este perfil</h3>${Object.entries(preferenceOptions).map(([key,[label,options]])=>
    `<label>${label}<select data-preference="${key}">${Object.entries(options).map(([value,text])=>
      `<option value="${value}" ${preferences[key as PreferenceKey]===value?'selected':''}>${text}</option>`).join('')}</select></label>`).join('')}</section>`;
}
function resumePosition(position:number) {
  return Math.max(0,position-Number(preferences.rewind||0));
}
function bindPreferences(root:HTMLElement) {
  root.querySelectorAll<HTMLSelectElement>('[data-preference]').forEach(select=>select.onchange=()=>{
    const key=select.dataset.preference as PreferenceKey;
    if (!Object.hasOwn(preferenceOptions,key) || !Object.hasOwn(preferenceOptions[key][1],select.value))return;
    preferences[key]=select.value;
    writeProfileMap('preferences',preferences);
    if(!preferences.remember)localStorage.removeItem('supertv_search_'+state.activeProfileId);
    syncPreferences();
    if(!state.playerOpen && !state.detailItem)renderStage();
  });
}

function applyTheme(themeId: string) {
  const pal = VESPER_PALETTES.find((p) => p.id === themeId) || VESPER_PALETTES[4];
  state.themeId = pal.id;
  localStorage.setItem('supertv_theme', pal.id);
  const root = document.documentElement.style;
  root.setProperty('--accent', pal.accent);
  root.setProperty('--accent-deep', pal.deep);
  root.setProperty('--on-accent', pal.on);
  root.setProperty('--accent-rgb', pal.rgb);
}

function getActiveProfile(): UserProfile {
  return state.profiles.find((p) => p.id === state.activeProfileId) || state.profiles[0];
}

function validHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try { return ['https:', 'http:'].includes(new URL(value).protocol); }
  catch { return false; }
}

function restoreBackup(data: any) {
  const validArray = (list: any, max: number, valid: (v: any) => boolean) =>
    list === undefined || (Array.isArray(list) && list.length <= max && list.every(valid));
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || !['profiles','themeId','watchlist','history','stremioAddons','customWallpaper','atmosphere'].some(k => k in data)
    || !validArray(data.profiles, 6, isProfile) || data.profiles?.length === 0
    || !validArray(data.watchlist, 120, isSavedTitle) || !validArray(data.history, 80, isSavedTitle)
    || !validArray(data.liveFavorites, 100000, v => typeof v === 'string')
    || !validArray(data.stremioAddons, 6, validHttpUrl)
    || (data.customWallpaper !== undefined && data.customWallpaper !== '' && !validHttpUrl(data.customWallpaper))
    || (data.themeId !== undefined && !VESPER_PALETTES.some(p => p.id === data.themeId))
    || (data.atmosphere !== undefined && !ATMOSPHERES.some(a => a.id === data.atmosphere))
    || (data.gpuMode !== undefined && typeof data.gpuMode !== 'string')) {
    throw new Error('Datos de copia inválidos');
  }
  const next: UserProfile[] = data.profiles ?? state.profiles;
  const ids = new Set(next.map(p => p.id));
  const id = data.activeProfileId ?? (ids.has(state.activeProfileId) ? state.activeProfileId : next[0].id);
  if (ids.size !== next.length || !ids.has(id)) throw new Error('Perfil inválido');
  const changes = new Map<string, string>();
  for (const [key, value] of [
    ['supertv_profiles', data.profiles], ['supertv_watchlist_' + id, data.watchlist],
    ['supertv_live_favs_' + id, data.liveFavorites], [historyKey(id), data.history],
    ['supertv_stremio_addons', data.stremioAddons],
  ] as const) if (value !== undefined) changes.set(key, JSON.stringify(value));
  for (const [key, value] of [
    ['supertv_active_profile', id], ['supertv_atmo', data.atmosphere], ['supertv_theme', data.themeId],
    ['supertv_wallpaper', data.customWallpaper], ['supertv_gpu', data.gpuMode],
  ]) if (value !== undefined) changes.set(key, value);
  const previous = new Map<string,string | null>();
  try {
    for (const [key,value] of changes) {
      const old = localStorage.getItem(key);
      localStorage.setItem(key, value);
      previous.set(key, old);
    }
  } catch (error) {
    for (const [key,old] of [...previous].reverse()) {
      if (old === null) localStorage.removeItem(key);
      else localStorage.setItem(key, old);
    }
    throw error;
  }
  state.profiles = next;
  selectProfile(id);
  applyTheme(data.themeId ?? getActiveProfile().themeId);
  state.atmosphere = data.atmosphere ?? state.atmosphere;
  updateAtmosphere();
  state.customWallpaper = data.customWallpaper ?? state.customWallpaper;
  state.gpuMode = data.gpuMode ?? state.gpuMode;
  if (data.stremioAddons) {
    state.stremioAddons = data.stremioAddons;
    void refreshStremioAddons();
  }
}

function saveWatchlist() {
  localStorage.setItem('supertv_watchlist_' + state.activeProfileId, JSON.stringify(state.watchlist.slice(0, 120)));
}

function historyKey(profile: string) {
  return profile === 'p1' ? 'supertv_history' : `supertv_history_${profile}`;
}

function readHistory(profile: string): MediaItem[] {
  return readTitles(historyKey(profile));
}

function selectProfile(id: string) {
  if (!state.profiles.some(p => p.id === id)) return;
  requestId++;
  stopMobile();
  flushWatchTime();
  unflushedSeconds=0;
  notices=[];
  cancelPlannedDownload();
  window.clearTimeout(queueTimer);
  runningEpisode=undefined;
  episodeJobs.length=0;
  queuePaused=false;
  queueStatus='';
  document.getElementById('epg-reminder-card')?.remove();
  localVideos=[];
  recentChannels=[];
  liveGuide=false;
  state.activeProfileId = id;
  restoreEpisodeQueue();
  opinions=readProfileMap<Opinion>('opinions');
  preferences=loadPreferences();
  syncPreferences();
  state.autoNextEnabled = localStorage.getItem('supertv_auto_next_' + id) !== '0';
  localStorage.setItem('supertv_active_profile', id);
  state.history = readHistory(id);
  state.watchlist = readTitles('supertv_watchlist_' + id);
  state.liveFavorites = new Set(readStrings('supertv_live_favs_' + id));
  state.watchProgress = [];
  returnToSearch = null;
  resetSearchContext();
  state.searchQuery = '';
  state.searchResults = [];
  state.searchProblem = '';
  state.searchPending = false;
  void loadWatchProgress();
  if (IS_TAURI) void loadRecommendations();
}

function persistHistory(): boolean {
  try {
    localStorage.setItem(historyKey(state.activeProfileId), JSON.stringify(state.history));
    return true;
  } catch {
    showToast('No se pudo guardar el historial.');
    return false;
  }
}

function addToHistory(item: MediaItem) {
  state.history = [item, ...state.history.filter((x) => x.id !== item.id)].slice(0, 80);
  persistHistory();
}

type ListFocus = { selector: string; index: number; element: HTMLElement };

function captureListFocus(selector: string): ListFocus | null {
  const active = document.activeElement as HTMLElement | null;
  if (!active || typeof active.matches !== 'function' || !active.matches(selector)) return null;
  const index = Array.from(document.querySelectorAll<HTMLElement>(selector)).indexOf(active);
  return index >= 0 ? { selector, index, element: active } : null;
}

function ownedListFocus(snapshot: ListFocus | null): ListFocus | null {
  return snapshot && document.activeElement === snapshot.element ? snapshot : null;
}

function restoreListFocus(snapshot: ListFocus | null, fallbackSelectors: string[] = []) {
  if (!snapshot) return;
  for (const selector of [snapshot.selector, ...fallbackSelectors]) {
    const items = Array.from(document.querySelectorAll<HTMLElement>(selector));
    if (!items.length) continue;
    const target = items[selector === snapshot.selector ? Math.min(snapshot.index, items.length - 1) : 0];
    if (!target || (target as HTMLButtonElement).disabled || typeof target.focus !== 'function') continue;
    target.focus({ preventScroll: true });
    return;
  }
  const fallback = document.querySelector<HTMLElement>('#vesper-dock .dock-tile.active')
    || document.querySelector<HTMLElement>('#vesper-dock .dock-tile');
  if (fallback && typeof fallback.focus === 'function') fallback.focus({ preventScroll: true });
}

const HISTORY_FOCUS_FALLBACK = ['#stage [data-quick-list]', '#stage [role="button"][tabindex="0"]'];
const RESUME_FOCUS_FALLBACK = ['#stage [data-service]', ...HISTORY_FOCUS_FALLBACK];

function removeFromHistory(id: string) {
  const focus = ownedListFocus(captureListFocus('[data-history-remove]'));
  const previous = state.history;
  state.history = state.history.filter((x) => x.id !== id);
  if (!persistHistory()) {
    state.history = previous;
    return;
  }
  showToast('Título quitado del historial.');
  renderAll();
  restoreListFocus(focus, HISTORY_FOCUS_FALLBACK);
}

function clearHistory() {
  const focus = ownedListFocus(captureListFocus('#clear-history-btn'));
  const previous = state.history;
  state.history = previous.filter(item => !allowedForProfile(item));
  if (!persistHistory()) {
    state.history = previous;
    return;
  }
  showToast('Historial borrado.');
  renderAll();
  restoreListFocus(focus, HISTORY_FOCUS_FALLBACK);
}

async function deleteWatchProgressItem(itemId: string) {
  const profileId = state.activeProfileId;
  const title = state.watchProgress.find((w) => w.item_id === itemId)?.title || 'el título';
  const captured = captureListFocus('[data-watch-remove]');
  try {
    await invoke('delete_watch_progress', { profileId, itemId });
  } catch (e) {
    showToast(`No se pudo quitar de Seguir viendo: ${e}`);
    return;
  }
  if (profileId !== state.activeProfileId) return;
  progressRevision++;
  state.watchProgress = state.watchProgress.filter((w) => w.item_id !== itemId);
  if (state.section === 'home' && !state.detailItem && !state.playerOpen) {
    const focus = ownedListFocus(captured);
    renderStage();
    restoreListFocus(focus, RESUME_FOCUS_FALLBACK);
  }
  showToast(`Quitado de Seguir viendo: ${title}`);
}

async function clearAllWatchProgress() {
  const profileId = state.activeProfileId;
  if (!state.watchProgress.length) return;
  const captured = captureListFocus('#clear-watch-progress-btn');
  try {
    await invoke('clear_watch_progress', { profileId });
  } catch (e) {
    showToast(`No se pudo borrar Seguir viendo: ${e}`);
    return;
  }
  if (profileId !== state.activeProfileId) return;
  progressRevision++;
  state.watchProgress = [];
  if (state.section === 'home' && !state.detailItem && !state.playerOpen) {
    const focus = ownedListFocus(captured);
    renderStage();
    restoreListFocus(focus, RESUME_FOCUS_FALLBACK);
  }
  showToast('Seguir viendo borrado.');
}

function isInWatchlist(id: string): boolean {
  return state.watchlist.some((w) => w.id === id);
}

function quickListButton(item: MediaItem): string {
  if (item.kind === 'live') return '';
  const saved = isInWatchlist(item.id);
  return `<button type="button" class="quick-list" data-quick-list="${esc(item.id)}"
    aria-label="Mi Lista · ${esc(item.title)}" aria-pressed="${saved}"
    title="${saved ? 'Quitar de Mi Lista' : 'Agregar a Mi Lista'}">${ico(saved ? 'bookmark_fill' : 'bookmark', 17)}</button>`;
}

function toggleWatchlist(item: MediaItem, quick = false) {
  const focus = quick && state.section === 'history' ? captureListFocus('#stage [data-quick-list]') : null;
  if (isInWatchlist(item.id)) {
    state.watchlist = state.watchlist.filter((w) => w.id !== item.id);
    showToast(`Quitado de Mi Lista: ${item.title}`);
  } else {
    if (state.watchlist.length >= 120) return showToast('Mi Lista admite 120 títulos. Quita uno para agregar otro.');
    state.watchlist = [item, ...state.watchlist];
    showToast(`Agregado a Mi Lista: ${item.title}`);
  }
  try { saveWatchlist(); }
  catch {
    state.watchlist = readTitles('supertv_watchlist_' + state.activeProfileId);
    showToast('No se pudo guardar Mi Lista.');
  }
  if (!quick) return renderAll();
  const restore = ownedListFocus(focus);
  if (state.section === 'history') renderStage();
  const saved = isInWatchlist(item.id);
  document.querySelectorAll<HTMLButtonElement>('[data-quick-list]').forEach(button => {
    if (button.dataset.quickList !== item.id) return;
    button.setAttribute('aria-pressed', String(saved));
    button.title = saved ? 'Quitar de Mi Lista' : 'Agregar a Mi Lista';
    button.innerHTML = ico(saved ? 'bookmark_fill' : 'bookmark', 17);
  });
  const hero = document.getElementById('hero-watchlist');
  if (hero?.dataset.listId === item.id) {
    hero.classList.toggle('active', saved);
    hero.setAttribute('aria-pressed', String(saved));
    hero.innerHTML = ico(saved ? 'bookmark_fill' : 'bookmark', 15) + (saved ? ' En Mi Lista' : ' Mi Lista');
  }
  if (state.section === 'history') restoreListFocus(restore, ['#stage [data-history-remove]', ...HISTORY_FOCUS_FALLBACK]);
}

function formatLiveClock(): string {
  const now = new Date();
  const days = ['DOM', 'LUN', 'MAR', 'MIÉ', 'JUE', 'VIE', 'SÁB'];
  const months = ['ENE', 'FEB', 'MAR', 'ABR', 'MAY', 'JUN', 'JUL', 'AGO', 'SEP', 'OCT', 'NOV', 'DIC'];
  const hh = now.getHours().toString().padStart(2, '0');
  const mm = now.getMinutes().toString().padStart(2, '0');
  return `${days[now.getDay()]} ${now.getDate()} ${months[now.getMonth()]} · ${hh}:${mm}`;
}

/* ─────────────────────────── DWM LIBMPV VIEWPORT SYNC ─────────────────────────── */
// Only Windows uses the embedded DWM popup behind WebView2. Making the webview
// transparent on Linux/WebKitGTK just reveals the desktop because libmpv cannot
// render into it (wid=0), so keep the app opaque there.
const IS_EMBEDDED_VIDEO = IS_TAURI && /Windows/i.test(navigator.userAgent || '');

function syncVideoPassthrough() {
  updateAtmosphere();
  const holeActive =
    state.playerOpen ||
    (state.section === 'live' && !state.detailItem) ||
    (state.detailItem !== null && state.detailPreviewPlaying);
  const passthrough = IS_EMBEDDED_VIDEO && holeActive && frameReady();

  document.documentElement.classList.toggle('video-passthrough', passthrough);
  document.body.classList.toggle('video-passthrough', passthrough);
  document.documentElement.classList.toggle('video-opaque', IS_TAURI && !IS_EMBEDDED_VIDEO);
  document.body.classList.toggle('video-opaque', IS_TAURI && !IS_EMBEDDED_VIDEO);
  document.body.classList.toggle('player-open', state.playerOpen);
  document.body.classList.toggle('mode-live', state.section === 'live' && !state.detailItem && !state.playerOpen);
  document.body.classList.toggle('detail-preview-active', state.detailItem !== null && state.detailPreviewPlaying && !state.playerOpen);
}

function scheduleMpvRectSync() {
  syncMpvRectNow();
  window.setTimeout(() => syncMpvRectNow(), 80);
  window.setTimeout(() => syncMpvRectNow(), 280);
  window.setTimeout(() => syncMpvRectNow(), 650);
}

function getPhysicalRect(el: HTMLElement | null): { x: number; y: number; w: number; h: number } {
  const dpr = IS_TAURI ? window.devicePixelRatio || 1 : 1;
  if (!el) {
    return { x: 0, y: 0, w: Math.round(window.innerWidth * dpr), h: Math.round(window.innerHeight * dpr) };
  }
  const r = el.getBoundingClientRect();
  return {
    x: Math.round(r.left * dpr),
    y: Math.round(r.top * dpr),
    w: Math.round(r.width * dpr),
    h: Math.round(r.height * dpr),
  };
}

async function syncMpvRectNow() {
  syncVideoPassthrough();
  if (state.pipMode) {
    const r = getPhysicalRect(null);
    await invoke('mpv_set_rect', { x: r.x, y: r.y, w: r.w, h: r.h, visible: true, fillWindow: true }).catch(() => {});
    return;
  }
  if (state.playerOpen) {
    const r = getPhysicalRect(null);
    await invoke('mpv_set_rect', { x: r.x, y: r.y, w: r.w, h: r.h, visible: true, fillWindow: true }).catch(() => {});
    return;
  }
  if (state.detailItem && state.detailPreviewPlaying) {
    const hole = document.getElementById('detail-preview-hole');
    if (hole) {
      const r = getPhysicalRect(hole);
      await invoke('mpv_set_rect', { x: r.x, y: r.y, w: r.w, h: r.h, visible: r.w > 40 && r.h > 40, fillWindow: false }).catch(() => {});
    }
    return;
  }
  if (state.section === 'live' && state.liveActiveChannel && !state.detailItem) {
    const hole = document.getElementById('live-video-hole');
    if (hole) {
      const r = getPhysicalRect(hole);
      await invoke('mpv_set_rect', { x: r.x, y: r.y, w: r.w, h: r.h, visible: r.w > 40 && r.h > 40, fillWindow: false }).catch(() => {});
    }
    if (state.liveDualMode && state.liveSecondChannel) {
      const hole2 = document.getElementById('live-video-hole-2');
      if (hole2) {
        const r2 = getPhysicalRect(hole2);
        await invoke('mpv2_set_rect', { x: r2.x, y: r2.y, w: r2.w, h: r2.h, visible: r2.w > 40 && r2.h > 40, fillWindow: false }).catch(() => {});
      }
    } else {
      await invoke('mpv2_set_rect', { x: 0, y: 0, w: 0, h: 0, visible: false, fillWindow: false }).catch(() => {});
    }
    for (const slot of [3, 4] as const) {
      if (!mosaicChannels[slot - 3]) continue;
      const holeN = document.getElementById(`live-video-hole-${slot}`);
      const rn = holeN ? getPhysicalRect(holeN) : { x: 0, y: 0, w: 0, h: 0 };
      await invoke('mpvx_set_rect', { slot, x: rn.x, y: rn.y, w: rn.w, h: rn.h, visible: !!holeN && rn.w > 40 && rn.h > 40 }).catch(() => {});
    }
    return;
  }
  await invoke('mpv_set_rect', { x: 0, y: 0, w: 0, h: 0, visible: false, fillWindow: false }).catch(() => {});
  await invoke('mpv2_set_rect', { x: 0, y: 0, w: 0, h: 0, visible: false, fillWindow: false }).catch(() => {});
}

/* ─────────────────────────── PLAYER CONTROL ─────────────────────────── */
function frameReady() {
  const st = state.playerStatus;
  return !!st?.active && (IS_TAURI
    ? playbackSerial > 0 && st.playback_serial === playbackSerial && st.first_frame_ms != null
    : st.position > 0);
}

function resetPlayback() {
  if (state.castSession) {
    state.castSession = null;
    void invoke('tv_cast_stop_session').catch(() => {});
  }
  if (chromecastActive) {
    chromecastActive = false;
    void invoke('chromecast_control', { action: 'stop', seekSec: null }).catch(() => {});
  }
  resetLiveTimeshift();
  window.clearTimeout(startupTimer);
  onPlaybackFailure = null;
  if (statusTimer) clearInterval(statusTimer);
  statusTimer = null;
  playbackSerial = 0;
  state.playerStatus = null;
  state.autoNextCountdown = 0;
  document.getElementById('auto-next-box')?.remove();
  state.nerdStats = null;
  state.liveTuneToken++;
  state.liveZapMs = null;
  updateNerdStatsOverlay();
  syncVideoPassthrough();
  return ++playbackEpoch;
}

// Keep failed URLs in memory only, scoped to this item/episode, never in history or logs.
type VodTarget = MediaItem | SeriesEpisode;
const vodFailures = new WeakMap<VodTarget, { message: string; urls: Set<string> }>();
function recordVodFailure(target: VodTarget | null, server: StreamServer, message: string) {
  if (!target) return;
  const urls = vodFailures.get(target)?.urls ?? new Set<string>();
  // Bound memory for providers that issue a new signed URL per retry.
  if (urls.size >= 10) urls.clear();
  urls.add(server.stream_url);
  vodFailures.set(target, { message, urls });
}

function preferUntried(target: VodTarget, servers: StreamServer[]) {
  const failed = vodFailures.get(target)?.urls;
  if (!failed) return servers;
  const untried = servers.filter(s => !failed.has(s.stream_url));
  return untried.length ? [...untried, ...servers.filter(s => failed.has(s.stream_url))] : servers;
}

/** Automatic recovery budget for the current title (reset when a title opens or the user retries). */
const AUTO_RECOVER_MAX = 6;
const autoRecover = { attempts: 0, reconnected: new Set<string>(), failed: new Set<string>(), refreshed: false };
function resetAutoRecover() {
  autoRecover.attempts = 0;
  autoRecover.reconnected.clear();
  autoRecover.failed.clear();
  autoRecover.refreshed = false;
}

async function openServer(index: number, startSec?: number, fallback = true, adoptPreview = false) {
  const srv = state.playerServers[index];
  if (!srv || !state.playerOpen) return;
  if (state.playerIsLive && state.liveActiveChannel) {
    return tuneLiveChannel(state.liveActiveChannel);
  }
  const normalizedStart = startSec && startSec > 5 ? startSec : undefined;
  lastRequestedStartSec = normalizedStart;
  const epoch = adoptPreview ? playbackEpoch : resetPlayback();
  if (adoptPreview) window.clearTimeout(startupTimer);
  state.playerServerIdx = index;
  state.playerError = null;
  resetHideControlsTimer();
  renderPlayerHud();
  const openedAt = performance.now();
  const fail = (message: string) => {
    if (epoch !== playbackEpoch || !state.playerOpen) return;
    recordVodFailure(state.playerCurrentEpisode ?? state.playerCurrentItem, srv, message);
    const sourceKey = srv.label.split('·')[0].trim();
    if (sourceKey) invoke('record_server_outcome', { sourceKey, success: false, latencyMs: performance.now() - openedAt }).catch(() => {});
    invoke('mpv_stop').catch(() => {});
    const lastPos = state.playerStatus?.position;
    if (lastPos && lastPos > 5) lastRequestedStartSec = lastPos;
    const target = state.playerCurrentEpisode ?? state.playerCurrentItem;
    const failedForTitle = target && vodFailures.get(target)?.urls;
    autoRecover.failed.add(srv.stream_url);
    const failed = { has: (u: string) => autoRecover.failed.has(u) || !!failedForTitle?.has(u) };
    const wasPlaying = frameReady() || (lastPos ?? 0) > 5;
    if (fallback && autoRecover.attempts < AUTO_RECOVER_MAX) {
      autoRecover.attempts++;
      const step = `${autoRecover.attempts}/${AUTO_RECOVER_MAX}`;
      // 1) A cut in the middle is often a network blip: reconnect the same source once, where it was.
      if (wasPlaying && !autoRecover.reconnected.has(srv.stream_url)) {
        autoRecover.reconnected.add(srv.stream_url);
        failedForTitle?.delete(srv.stream_url);
        autoRecover.failed.delete(srv.stream_url);
        showToast(`Se cortó la reproducción. Reconectando donde ibas… (${step})`);
        void openServer(index, lastRequestedStartSec, true);
        return;
      }
      // 2) Next source nobody has failed with yet.
      const next = state.playerServers.findIndex((s, i) =>
        i !== index && s.stream_url !== srv.stream_url && !failed.has(s.stream_url));
      if (next >= 0) {
        showToast(`${wasPlaying ? 'Fuente caída' : 'No se pudo iniciar'}. Probando otro servidor… (${step})`);
        void openServer(next, lastRequestedStartSec, true);
        return;
      }
      // 3) Every source failed: ask for fresh links once (signed URLs expire).
      const item = state.playerCurrentItem;
      if (!autoRecover.refreshed && item && !state.playerIsLive) {
        autoRecover.refreshed = true;
        showToast(`Buscando enlaces nuevos… (${step})`);
        const epoch2 = playbackEpoch;
        void resolveVod(item, state.playerCurrentEpisode ?? undefined, true).catch(() => [] as StreamServer[]).then(servers => {
          if (epoch2 !== playbackEpoch || !state.playerOpen) return;
          const fresh = servers.filter(s => !failed.has(s.stream_url));
          if (!fresh.length) return giveUp(message);
          state.playerServers = fresh;
          void openServer(0, lastRequestedStartSec, true);
        });
        return;
      }
    }
    giveUp(message);
  };
  const giveUp = (message: string) => {
    resetPlayback();
    state.playerError = message;
    resetHideControlsTimer();
    renderPlayerHud();
  };
  // Separate from status polling so a missing IPC reply cannot disable the deadline.
  onPlaybackFailure = fail;
  const timeoutMs = normalizedStart !== undefined ? 25000 : 12000;
  startupTimer = window.setTimeout(
    () => fail(`No se confirmó el inicio en ${timeoutMs / 1000} s. Reintenta${state.playerServers.some(s => s.stream_url !== srv.stream_url) ? ' o cambia de servidor' : ''}.`),
    timeoutMs
  );
  if (adoptPreview) {
    invoke('mpv_set_mute', { muted: false }).catch(() => {});
    scheduleMpvRectSync();
    return;
  }
  const r = getPhysicalRect(null);
  try {
    const serial = await invoke<number>('mpv_open', {
      url: srv.stream_url,
      httpHeaders: srv.http_headers || {},
      userAgent: srv.http_headers?.['User-Agent'] || srv.http_headers?.['user-agent'] || null,
      referer: srv.http_headers?.['Referer'] || srv.http_headers?.['referer'] || null,
      isLive: false, muted: false, x: r.x, y: r.y, w: r.w, h: r.h,
      startSec: normalizedStart ?? null, fillWindow: true,
    });
    if (epoch !== playbackEpoch) return;
    playbackSerial = serial;
    startStatusPolling();
    scheduleMpvRectSync();
  } catch (e) {
    fail(friendlyError(e, 'No se pudo abrir el servidor. Reintenta o cambia de servidor.'));
  }
}

async function retryCurrentServer() {
  resetAutoRecover();
  const srv = state.playerServers[state.playerServerIdx];
  if (!srv || !state.playerOpen) return;
  const lastPos = state.playerStatus?.position;
  const resumeSec = lastPos && lastPos > 5 ? lastPos : lastRequestedStartSec;
  showToast('Reconectando servidor...');
  const item = state.playerCurrentItem;
  if (state.playerError && item && !state.playerIsLive) {
    const request = ++requestId;
    const epoch = playbackEpoch;
    const servers = await resolveVod(item, state.playerCurrentEpisode ?? undefined, true).catch(() => []);
    if (request !== requestId || epoch !== playbackEpoch || !state.playerOpen) return;
    if (servers.length) {
      state.playerServers = preferUntried(state.playerCurrentEpisode ?? item, servers);
      return openServer(0, resumeSec);
    }
    showToast('No se obtuvo otra dirección. Reintentando la anterior…');
  }
  await openServer(state.playerServerIdx, resumeSec);
}

async function openFullscreenPlayer(opts: {
  title: string;
  subtitle?: string;
  servers: StreamServer[];
  isLive?: boolean;
  seamlessHandoff?: boolean;
  startSec?: number;
}) {
  if (!opts.servers.length) {
    showToast('No se encontró un servidor activo para este título.');
    return;
  }
  resetAutoRecover();
  exitDualView();
  const handoff = opts.seamlessHandoff && frameReady();
  const adoptPreview = !!opts.seamlessHandoff && !opts.isLive && state.detailPreviewPlaying
    && playbackSerial > 0 && opts.servers[0] === state.detailPreviewServers[0];
  state.playerOpen = true;
  state.playerTitle = opts.title;
  state.playerSubtitle = opts.subtitle || 'Super TV';
  state.playerIsLive = !!opts.isLive;
  state.playerServers = opts.servers;
  state.playerServerIdx = 0;
  state.playerError = null;
  state.controlsVisible = true;
  state.detailPreviewPlaying = false;
  syncVideoPassthrough();
  renderDetailOverlay();
  renderPlayerHud();
  resetHideControlsTimer();

  if (!handoff) return openServer(0, opts.startSec, true, adoptPreview);
  if (!opts.isLive) {
    lastRequestedStartSec = undefined;
    confirmVodStart();
    onPlaybackFailure = message => {
      recordVodFailure(state.playerCurrentEpisode ?? state.playerCurrentItem, opts.servers[0], message);
      resetPlayback();
      invoke('mpv_stop').catch(() => {});
      state.playerError = message;
      resetHideControlsTimer();
      renderPlayerHud();
    };
  }
  invoke('mpv_set_mute', { muted: false }).catch(() => {});
  scheduleMpvRectSync();
}

let progressRevision = 0;
async function loadWatchProgress() {
  const profileId = state.activeProfileId;
  const revision = ++progressRevision;
  const rows = await invoke<WatchProgressRow[]>('get_watch_progress_list', { profileId }).catch(() => null);
  if (!rows || revision !== progressRevision || profileId !== state.activeProfileId) return;
  state.watchProgress = rows;
  if (!state.playerOpen && !state.detailItem && state.section === 'home') renderStage();
}

async function saveCurrentWatchProgress(force = false) {
  if (!state.playerOpen || state.playerIsLive) return;
  const item = state.playerCurrentItem || state.detailItem;
  const st = state.playerStatus;
  if (!frameReady() || !item || !st || st.position < 15 || st.duration < 30) return;
  const nowMs = Date.now();
  if (!force && nowMs - state.lastProgressSaveAt < 8000) return;
  state.lastProgressSaveAt = nowMs;
  if(state.playerCurrentEpisode && st.duration>60 && st.position>=st.duration*0.95){
    markEpisodePlayed(item,state.playerCurrentEpisode,true);
  } else if(state.playerCurrentEpisode && st.duration>60){
    saveEpisodeFraction(item,state.playerCurrentEpisode,st.position/st.duration);
  }
  const activeSrv = state.playerServers[state.playerServerIdx] || null;
  // Never persist ephemeral localhost Magis proxy URLs across restarts (port changes!)
  const persistableSrv =
    activeSrv && activeSrv.stream_url && !activeSrv.stream_url.includes('127.0.0.1') && !activeSrv.stream_url.includes('localhost')
      ? activeSrv
      : null;
  const payloadWithResume = {
    ...item,
    _lastServer: persistableSrv,
    _lastEpisode: state.playerCurrentEpisode || null,
    _lastTitle: state.playerTitle,
    _lastSubtitle: state.playerSubtitle,
  };
  const row: WatchProgressRow = {
    profile_id: state.activeProfileId,
    item_id: item.id,
    title: item.title,
    kind: item.kind,
    poster_url: item.poster_url || null,
    season: state.playerCurrentEpisode?.season || 0,
    episode: state.playerCurrentEpisode?.episode || 0,
    position_sec: st.position,
    duration_sec: st.duration,
    updated_at: Math.floor(nowMs / 1000),
    item_json: JSON.stringify(payloadWithResume),
  };
  try {
    await invoke('save_watch_progress', { row });
    if (force && state.activeProfileId === row.profile_id) void loadWatchProgress();
  } catch {
    if (force && state.activeProfileId === row.profile_id) showToast('No se pudo guardar el progreso.');
  }
}

interface NewEpisodeEntry { item: MediaItem; label: string; at: number }
const NEW_EPISODE_CHECK_MS = 6 * 3600_000;
const NEW_EPISODE_KEEP_MS = 14 * 86400_000;
let newEpisodeCheckRunning = false;

function episodeRank(season: number, episode: number) {
  return season * 10000 + episode;
}

/** Series with an episode released since the last check, newest first. */
function newEpisodeItems(): MediaItem[] {
  const now = Date.now();
  return Object.values(readProfileMap<NewEpisodeEntry>('new_episodes'))
    .filter(e => e && e.item && now - e.at < NEW_EPISODE_KEEP_MS && allowedForProfile(e.item))
    .sort((a, b) => b.at - a.at)
    .map(e => ({ ...e.item, group: `Nuevo · ${e.label}` }));
}

function clearNewEpisode(seriesId: string) {
  const map = readProfileMap<NewEpisodeEntry>('new_episodes');
  if (!(seriesId in map)) return;
  delete map[seriesId];
  writeProfileMap('new_episodes', map);
}

/** Series the viewer follows: Mi Lista plus series in the history. */
function followedSeries(): MediaItem[] {
  const seen = new Set<string>();
  return [...state.watchlist, ...state.history]
    .filter(i => i.kind === 'series' && allowedForProfile(i) && !seen.has(i.id) && !!seen.add(i.id))
    .slice(0, 20);
}

/** Compares each followed series' latest episode with the one seen at the last check. */
async function checkNewEpisodes(force = false) {
  if (!IS_TAURI || newEpisodeCheckRunning) return;
  const stampKey = 'supertv_new_ep_check_' + (state.activeProfileId ?? 'default');
  const last = Number(localStorage.getItem(stampKey) || 0);
  if (!force && Date.now() - last < NEW_EPISODE_CHECK_MS) return;
  newEpisodeCheckRunning = true;
  const profile = state.activeProfileId;
  const found: string[] = [];
  try {
    const latest = readProfileMap<number>('ep_latest');
    for (const item of followedSeries()) {
      if (state.activeProfileId !== profile) return;
      const eps = await fetchSeriesEpisodes(item).catch(() => null);
      if (!eps?.length) continue;
      const top = eps.reduce((a, b) => episodeRank(b.season, b.episode) > episodeRank(a.season, a.episode) ? b : a);
      const rank = episodeRank(top.season, top.episode);
      const prev = latest[item.id];
      if (typeof prev === 'number' && rank > prev) {
        const map = readProfileMap<NewEpisodeEntry>('new_episodes');
        delete map[item.id];
        map[item.id] = { item, label: `T${top.season}E${top.episode}`, at: Date.now() };
        writeProfileMap('new_episodes', map, 60);
        found.push(`${item.title} T${top.season}E${top.episode}`);
      }
      delete latest[item.id];
      latest[item.id] = rank;
    }
    writeProfileMap('ep_latest', latest);
    localStorage.setItem(stampKey, String(Date.now()));
  } finally {
    newEpisodeCheckRunning = false;
  }
  if (!found.length) return;
  showToast(found.length === 1 ? `Nuevo episodio: ${found[0]}` : `${found.length} series tienen episodios nuevos`);
  if (state.section === 'home' && !state.playerOpen && !state.detailItem) renderStage();
}
function fetchSeriesEpisodes(item: MediaItem) {
  return resolveWithDeadline(invoke<SeriesEpisode[]>('get_series_episodes', {
    tmdbId: item.tmdb_id || null, originalTitle: item.original_title || null,
    xtreamSeriesId: item.xtream_series_id || null,
    backendContentId: item.backend_content_id || null, title: item.title,
  }));
}

let episodeSeason = 1;
let loadingEpisodeList: SeriesEpisode[] | null = null;

// The array belongs to this player session, even when the same title is reopened.
async function hydratePlayerEpisodes() {
  const series = state.playerSeries;
  const list = state.playerEpisodeList;
  if (!state.playerOpen || state.playerIsLive || !series || list.length || loadingEpisodeList === list) return;
  loadingEpisodeList = list;
  try {
    const episodes = await fetchSeriesEpisodes(series);
    if (!state.playerOpen || state.playerIsLive || state.playerSeries !== series || state.playerEpisodeList !== list) return;
    if (Array.isArray(episodes)) state.playerEpisodeList = episodes;
  } catch {
    // A failed episode lookup must not interrupt playback of the saved stream.
  } finally {
    if (loadingEpisodeList === list) {
      loadingEpisodeList = null;
      if (state.modal === 'episodes' && state.playerSeries === series) {
        renderModal();
        (document.getElementById('episode-season') || document.getElementById('episode-retry'))?.focus();
      }
    }
  }
}

function autoNextSwitch() {
  return `<button type="button" class="episode-switch" role="switch" id="episode-autoplay"
    aria-checked="${state.autoNextEnabled}" aria-label="Reproducir el siguiente episodio automáticamente">
    <span>Siguiente episodio automático<small>Solo para este perfil</small></span><i aria-hidden="true"></i>
  </button>`;
}

function toggleAutoNext() {
  const enabled = !state.autoNextEnabled;
  try {
    localStorage.setItem('supertv_auto_next_' + state.activeProfileId, enabled ? '1' : '0');
  } catch {
    showToast('No se pudo guardar la preferencia.');
    return;
  }
  state.autoNextEnabled = enabled;
  state.autoNextCancelled = false;
  state.autoNextCountdown = 0;
  document.getElementById('auto-next-box')?.remove();
  document.getElementById('episode-autoplay')?.setAttribute('aria-checked', String(enabled));
}

function openEpisodePicker() {
  if (!state.playerOpen || state.playerIsLive || !state.playerSeries || !state.playerCurrentEpisode) return;
  state.autoNextCountdown = 0;
  document.getElementById('auto-next-box')?.remove();
  episodeSeason = state.playerCurrentEpisode.season;
  state.modal = 'episodes';
  void hydratePlayerEpisodes();
  renderModal();
  (document.getElementById('episode-season') || document.getElementById('episode-autoplay'))?.focus();
}

function finishEpisodePicker() {
  state.modal = null;
  renderModal();
  resetHideControlsTimer();
  document.getElementById('p-episodes')?.focus({ preventScroll: true });
}

function episodePickerHtml() {
  const list = state.playerEpisodeList;
  const current = state.playerCurrentEpisode;
  const seasons = [...new Set(list.map(ep => ep.season))].sort((a,b) => a - b);
  if (!seasons.includes(episodeSeason)) episodeSeason = seasons[0] ?? 1;
  const rows = list.map((ep, index) => {
    if (ep.season !== episodeSeason) return '';
    const active = ep.season === current?.season && ep.episode === current.episode;
    return `<button class="episode-choice" data-player-episode="${index}" ${active ? 'aria-current="true"' : ''}>
      <span>E${ep.episode}</span><span>${esc(ep.title || 'Episodio ' + ep.episode)}</span>
      ${active ? '<small>Actual</small>' : ico('play', 13)}</button>`;
  }).join('');
  return `<section class="va-settings-popup episode-panel" role="dialog" aria-modal="true" aria-label="Episodios">
    <div class="va-settings-header"><span>Episodios</span><button class="va-settings-close" id="m-close" aria-label="Cerrar episodios">✕</button></div>
    ${autoNextSwitch()}
    ${list.length ? `<select id="episode-season" aria-label="Temporada">
      ${seasons.map(n => `<option value="${n}" ${n === episodeSeason ? 'selected' : ''}>Temporada ${n}</option>`).join('')}
    </select><div class="episode-choices">${rows}</div>`
      : loadingEpisodeList === list ? '<p role="status">Cargando episodios…</p>'
      : '<p role="status">No se pudo obtener la lista de episodios.</p><button class="vesper-pill" id="episode-retry">Reintentar</button>'}
  </section>`;
}

function getNextEpisode(): SeriesEpisode | null {
  if (!state.playerCurrentEpisode || !state.playerEpisodeList.length) return null;
  const cur = state.playerCurrentEpisode;
  const idx = state.playerEpisodeList.findIndex(
    (e) => e.season === cur.season && e.episode === cur.episode
  );
  if (idx >= 0 && idx + 1 < state.playerEpisodeList.length) {
    return state.playerEpisodeList[idx + 1];
  }
  return null;
}

function advanceNextEpisode(st: PlayerStatus, previous?: number) {
  if (state.playerIsLive || !state.playerSeries || !state.autoNextEnabled || state.autoNextCancelled) return;
  if (state.modal) {
    if (state.autoNextCountdown) {
      state.autoNextCountdown = 0;
      document.getElementById('auto-next-box')?.remove();
    }
    return;
  }
  const remaining = st.duration - st.position;
  updateSkipCreditsButton(st);
  const threshold = Math.max(15, learnedCreditsLength(state.playerSeries.id) ?? 0);
  if (st.duration <= 60 || remaining > threshold || (previous != null && st.position < previous - 0.5)) {
    state.autoNextCountdown = 0;
    document.getElementById('auto-next-box')?.remove();
    return;
  }
  if (!st.playing || st.stalled || st.buffering || remaining <= 0) return;
  const next = getNextEpisode();
  if (!next) return;
  const delta = previous == null ? 0 : Math.max(0, st.position - previous);
  if (!state.autoNextCountdown) {
    state.autoNextCountdown = Math.min(10, Math.max(1, remaining - 1));
  } else if (delta > 0) {
    state.autoNextCountdown = Math.max(0, state.autoNextCountdown - delta);
    if (!state.autoNextCountdown) {
      startNextEpisode(next);
      return;
    }
  }
  updateAutoNextOverlay();
}

const CREDITS_MAX_SEC = 240;

/** Seconds of credits learned for a series (time left when the viewer moved on). */
function learnedCreditsLength(seriesId: string): number | null {
  const v = readProfileMap<number>('credits_lengths')[seriesId];
  return typeof v === 'number' && v >= 15 && v <= CREDITS_MAX_SEC ? v : null;
}

/** Learns the credits length when the viewer skips ahead near the end of an episode. */
function learnCreditsLength() {
  const st = state.playerStatus;
  const series = state.playerSeries;
  if (!st || !series || st.duration <= 600) return;
  const remaining = Math.round(st.duration - st.position);
  if (remaining < 15 || remaining > CREDITS_MAX_SEC) return;
  const map = readProfileMap<number>('credits_lengths');
  delete map[series.id];
  map[series.id] = remaining;
  writeProfileMap('credits_lengths', map);
}

/** "Saltar créditos" pill in the last minutes, before the next-episode countdown. */
function updateSkipCreditsButton(st: PlayerStatus) {
  let btn = document.getElementById('skip-credits-btn');
  const remaining = st.duration - st.position;
  const next = getNextEpisode();
  const show = !!next && !!state.playerSeries && state.playerOpen && !state.playerIsLive && !state.playerError
    && !state.autoNextCancelled && st.duration > 600 && remaining <= 120 && remaining > 15 && !state.autoNextCountdown;
  if (!show || !next) { btn?.remove(); return; }
  const hud = document.getElementById('player-hud');
  if (!hud || (btn && btn.parentElement === hud)) return;
  btn?.remove();
  btn = document.createElement('button');
  btn.id = 'skip-credits-btn';
  btn.className = 'skip-intro-btn skip-credits-btn';
  btn.setAttribute('type', 'button');
  btn.textContent = `Saltar créditos · T${next.season}E${next.episode} (N)`;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    skipCredits();
  });
  hud.appendChild(btn);
}

function skipCredits() {
  const next = getNextEpisode();
  if (!next || !state.playerSeries) return;
  learnCreditsLength();
  document.getElementById('skip-credits-btn')?.remove();
  state.autoNextCancelled = false;
  startNextEpisode(next);
}

function startNextEpisode(next: SeriesEpisode) {
  if (!state.playerSeries || state.autoNextCancelled) return;
  state.autoNextCancelled = true;
  state.autoNextCountdown = 0;
  document.getElementById('auto-next-box')?.remove();
  void playEpisode(state.playerSeries, next);
}

function updateAutoNextOverlay() {
  let box = document.getElementById('auto-next-box');
  const nextEp = getNextEpisode();
  if (!state.playerOpen || state.playerIsLive || !nextEp || state.autoNextCountdown <= 0 || state.autoNextCancelled) {
    if (box) box.remove();
    return;
  }
  const counter = document.getElementById('an-count');
  if (box && counter) {
    counter.textContent = String(Math.ceil(state.autoNextCountdown));
    return;
  }
  if (!box) {
    box = document.createElement('div');
    box.id = 'auto-next-box';
    box.className = 'auto-next-card';
    document.getElementById('player-hud')?.appendChild(box);
  }
  box.innerHTML = `
    <div style="font-size:11px;font-weight:800;color:var(--accent);letter-spacing:0.6px;text-transform:uppercase;">Siguiente episodio en <span id="an-count">${Math.ceil(state.autoNextCountdown)}</span> s</div>
    <div style="font-size:14px;font-weight:800;margin:4px 0 10px;">T${nextEp.season}E${nextEp.episode} · ${esc(nextEp.title)}</div>
    <div style="display:flex;gap:8px;">
      <button class="btn-vesper-primary" id="an-play-now" style="height:32px;padding:0 14px;font-size:12px;">Ver ahora</button>
      <button class="vesper-pill" id="an-cancel" style="height:32px;padding:0 12px;font-size:12px;">Cancelar</button>
    </div>
  `;
  document.getElementById('an-play-now')?.addEventListener('click', (e) => {
    e.stopPropagation();
    learnCreditsLength();
    startNextEpisode(nextEp);
  });
  document.getElementById('an-cancel')?.addEventListener('click', (e) => {
    e.stopPropagation();
    state.autoNextCancelled = true;
    state.autoNextCountdown = 0;
    box?.remove();
  });
}

function updateNerdStatsOverlay() {
  let box = document.getElementById('nerd-stats-box');
  if (!state.showNerdStats || (!state.playerOpen && (state.section !== 'live' || state.detailItem))) {
    // Remove every possible instance: stale overlays from a previous player must
    // not survive a section change or a toggle.
    document
      .querySelectorAll('#nerd-stats-box, .nerd-stats-card')
      .forEach((el) => el.remove());
    return;
  }
  if (!box) {
    box = document.createElement('div');
    box.id = 'nerd-stats-box';
    box.className = 'nerd-stats-card';
    document.body.appendChild(box);
  }
  document.querySelectorAll('.nerd-stats-card').forEach((el) => {
    if (el !== box) el.remove();
  });
  const s = state.nerdStats || {};
  const res = s.width && s.height ? `${s.width}×${s.height}` : '—';
  const fps = s.fps || s.container_fps ? `${Number(s.fps || s.container_fps).toFixed(1)} fps` : '—';
  const buf = s.cache_secs ? `+${Number(s.cache_secs).toFixed(1)}s (${((Number(s.cache_kb) || 0) / 1024).toFixed(1)} MB)` : '—';
  const teleStr = s.is_live
    ? s.live_cache_hit
      ? '0 ms (Pre-resuelto ⚡)'
      : s.live_resolve_ms != null
      ? `${s.live_resolve_ms} ms`
      : '—'
    : s.cache_hit
    ? '0 ms (Pre-resuelto ⚡)'
    : s.resolve_ms != null
    ? `${s.resolve_ms} ms`
    : '—';
  const firstFrame = s.first_frame_ms != null ? `${s.first_frame_ms} ms` : '—';
  const zap = s.is_live && state.liveZapMs != null ? `${state.liveZapMs} ms` : '—';
  const stages = [
    `cmd ${s.open_cmd_ms != null ? `${s.open_cmd_ms} ms` : '—'}`,
    `archivo ${s.file_loaded_ms != null ? `${s.file_loaded_ms} ms` : '—'}`,
    `audio ${s.first_audio_ms != null ? `${s.first_audio_ms} ms` : '—'}`,
    `video ${s.first_video_ms != null ? `${s.first_video_ms} ms` : '—'}`,
  ].join(' · ');
  const profLabel = s.buffer_profile === 'instant' ? 'Instantáneo' : s.buffer_profile === 'stable' ? 'Estable' : 'Equilibrado';
  box.innerHTML = `
    <div style="font-weight:800;color:var(--accent);margin-bottom:6px;display:flex;justify-content:space-between;">
      <span>ESTADÍSTICAS LIBMPV (I)</span>
      <span style="opacity:0.7;">${esc(s.speed ? `${Number(s.speed).toFixed(2)}x` : '1.00x')}</span>
    </div>
    <div><b>Resolución:</b> ${esc(res)} · <b>FPS:</b> ${esc(fps)}</div>
    <div><b>Video:</b> ${esc(s.video_codec || '—')} · <b>HWDec:</b> ${esc(s.hwdec || '—')}</div>
    <div><b>Audio:</b> ${esc(s.audio_codec || '—')}</div>
    <div><b>Buffer:</b> ${esc(buf)} · <b>Drops:</b> ${esc(String(s.dropped_frames ?? 0))}</div>
    <div><b>API / Inicio:</b> ${esc(teleStr)} · <b>Modo:</b> ${esc(profLabel)}</div>
    <div><b>Primer frame:</b> ${esc(firstFrame)} · <b>Zapping:</b> ${esc(zap)} · <b>Aperturas:</b> ${esc(String(s.open_count ?? (playbackSerial || '—')))}</div>
    <div><b>Etapas:</b> ${esc(stages)}</div>
    ${state.liveRecoveryAttempts > 0 ? `<div><b>Recuperación:</b> intento ${state.liveRecoveryAttempts}/4</div>` : ''}
    <div><b>GPU:</b> ${esc(s.gpu_name || state.detectedGpu?.name || 'Auto')} · <b>VO:</b> ${esc(s.effective_vo || s.gpu_mode || '—')}${Number(s.fallback_level || 0) > 0 ? ` (respaldo ${esc(String(s.fallback_level))})` : ''}</div>
  `;
}

async function closeFullscreenPlayer() {
  if (!state.playerOpen) return;
  void saveCurrentWatchProgress(true);
  requestId++;
  releaseSeekThumb();
  setSleep(0);
  restoreBuffer();
  flushWatchTime();
  stopMobile();
  if (controlsLocked) toggleControlLock();
  if (state.pipMode) void togglePipMode();
  const keepLive = state.playerIsLive && state.section === 'live';
  state.playerOpen = false;
  state.modal = null;
  state.autoNextCountdown = 0;
  state.autoNextCancelled = false;
  if (state.playerAudioPreset !== 'off') {
    state.playerAudioPreset = 'off';
    void invoke('mpv_set_audio_preset', { preset: 'off' }).catch(() => {});
  }
  document.getElementById('auto-next-box')?.remove();
  if (state.playerFullscreen) {
    state.playerFullscreen = false;
    invoke('toggle_fullscreen').catch(() => {});
  }
  if (!keepLive) {
    resetPlayback();
    invoke('mpv_stop').catch(() => {});
    invoke('set_now_playing_os', { title: '', subtitle: '', coverUrl: null, playing: false }).catch(() => {});
  }
  syncVideoPassthrough();
  renderAll();
  updateNerdStatsOverlay();
  if (keepLive && state.liveActiveChannel) {
    scheduleMpvRectSync();
  }
}

async function resolveWithDeadline<T>(pending: Promise<T>, timeoutMs = 12000): Promise<T> {
  let timer = 0;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => reject(new Error(`La fuente no respondió en ${timeoutMs / 1000} s. Vuelve a intentarlo.`)), timeoutMs);
    })]);
  } finally {
    window.clearTimeout(timer);
  }
}

function showMissingSource(request: number) {
  if (request === requestId) showToast('No hay una fuente directa para este título.');
}

async function playMediaItem(item: MediaItem, resumeAtSec?: number) {
  if (!allowedForProfile(item)) return showToast('Este título no está disponible en el perfil infantil.');
  if (item.kind === 'series' && !item.stream_url) {
    if (state.detailItem !== item) return openDetail(item);
    if (episodesLoading) return showToast('Cargando episodios…');
    const selected = state.detailEpisodes.find(ep => ep.season === state.detailSeason);
    if (selected) return playEpisode(item, selected, resumeAtSec);
    showToast('Esta serie no tiene episodios disponibles para reproducir.');
    return;
  }
  const request = ++requestId;
  if (item.kind === 'live') {
    state.section = 'live';
    state.detailItem = null;
    state.detailPreviewPlaying = false;
    await tuneLiveChannel(item);
    return;
  }
  showToast(`Conectando ${item.title}...`);
  try {
    const inDetail = item === state.detailItem && !state.playerOpen;
    const fromPreview = inDetail && !resumeAtSec && state.detailPreviewPlaying && state.detailPreviewServers.length > 0;
    const servers = fromPreview ? state.detailPreviewServers
      : await ((inDetail && previewRequest) || resolveVod(item, undefined, inDetail && !!state.detailPreviewServers.length));
    if (request !== requestId) return;
    if (!servers.length) {
      if (await tryVideoApi(request, item, undefined, resumeAtSec)) return;
      reportTitleHealth(item, false);
      if (isTmdbMovie(item)) return showMovieNotice(item, request);
      return showMissingSource(request);
    }
    // Check SQLite saved progress if resumeAtSec not passed
    let seekPos = resumeAtSec || 0;
    if (!seekPos && !fromPreview) {
      const saved = await invoke<WatchProgressRow | null>('get_item_watch_progress', {
        profileId: state.activeProfileId,
        itemId: item.id,
      }).catch(() => null);
      if (saved && saved.position_sec > 20 && saved.duration_sec > 60 && saved.position_sec < saved.duration_sec - 45) {
        seekPos = resumePosition(saved.position_sec);
      }
    }
    if (request !== requestId) return;
    const ordered = fromPreview ? servers : preferUntried(item, servers);
    if (inDetail) state.detailPreviewServers = ordered;
    state.playerCurrentItem = item;
    state.playerSeries = null;
    state.playerCurrentEpisode = null;
    state.autoNextCountdown = 0;
    state.autoNextCancelled = false;
    await openFullscreenPlayer({
      title: item.title,
      subtitle: item.source_name,
      servers: ordered,
      isLive: false,
      seamlessHandoff: fromPreview,
      startSec: seekPos > 5 ? seekPos : undefined,
    });
    if (request === requestId && seekPos > 5 && !state.playerError) {
      showToast(`Reanudando desde ${fmtTime(seekPos)}`);
    }
  } catch (e: any) {
    if (request !== requestId) return;
    // No direct source, or the lookup was too slow: one more source before giving up.
    if (!state.playerOpen && await tryVideoApi(request, item, undefined, resumeAtSec)) return;
    if (request !== requestId) return;
    reportTitleHealth(item, false);
    if (isTmdbMovie(item) && !(e instanceof Error)) return showMovieNotice(item, request);
    showToast(e instanceof Error && !(e instanceof TypeError) ? e.message : friendlyError(e, 'No se pudo cargar este título. Vuelve a intentarlo.'));
  }
}

/** Tells the backend whether a title could be played, so Inicio shows working ones first. */
function reportTitleHealth(item: MediaItem | null | undefined, ok: boolean) {
  if (!IS_TAURI || !item || (item.kind !== 'movie' && item.kind !== 'series')) return;
  invoke('report_title_health', { item, ok }).catch(() => {});
}

/** After start-up, check in the background which Inicio titles still have a live source. */
let homeVerifyTimer = 0;
function scheduleHomeSourceCheck(delayMs = 8000) {
  if (!IS_TAURI) return;
  window.clearTimeout(homeVerifyTimer);
  homeVerifyTimer = window.setTimeout(async () => {
    if(preferences.energy || state.playerOpen || document.hidden)return;
    const checked = await invoke<number>('verify_home_sources').catch(() => 0);
    const stage = document.getElementById('stage');
    // Re-order Inicio only when it will not disturb the user.
    if (checked > 0 && state.section === 'home' && !state.detailItem && !state.playerOpen && !state.modal
        && (stage?.scrollTop ?? 0) < 40) {
      void refreshCatalogView();
    }
  }, delayMs);
}

async function showMovieNotice(item: MediaItem, request: number) {
  const listed = await movieListing(item);
  if (request === requestId) showToast(movieNotice(item, listed));
}

function resetHideControlsTimer() {
  state.controlsVisible = true;
  const hud = document.getElementById('player-hud');
  if (hud) hud.classList.remove('controls-hidden');
  if (hideControlsTimer) clearTimeout(hideControlsTimer);
  hideControlsTimer = window.setTimeout(() => {
    if (state.playerOpen && frameReady() && state.playerStatus?.playing && !state.modal && !controlsLocked) {
      if (hud?.querySelector(':focus-visible')) return;
      state.controlsVisible = false;
      document.getElementById('player-hud')?.classList.add('controls-hidden');
    }
  }, 4000);
}

function attemptLiveRecovery(ch: MediaItem, reason: string) {
  if (state.liveRecoveryAttempts >= 4) {
    resetPlayback();
    state.liveError = `No se pudo recuperar ${ch.title}. Prueba de nuevo.`;
    if (state.playerOpen) {
      state.playerError = state.liveError;
      resetHideControlsTimer();
    }
    state.liveRecoveryAttempts = 0;
    state.liveStallSince = 0;
    invoke('mpv_stop').catch(() => {});
    renderAll();
    return;
  }
  state.liveRecoveryAttempts++;
  state.liveLastRecoveryAt = performance.now();
  state.liveStallSince = 0;
  state.liveLastProgressAt = performance.now();
  state.liveLastPosition = 0;
  console.debug(`[live] recovery ${state.liveRecoveryAttempts}/4 (${reason}) ${ch.title}`);
  invoke('mpv_set_speed', { rate: 1.0 }).catch(() => {});
  showToast(`Reconectando ${ch.title} (${state.liveRecoveryAttempts}/4)...`);
  tuneLiveChannel(ch, undefined, true);
}

function confirmVodStart() {
  if(state.playerSpeed!==1 && state.playerSpeed>=0.25 && state.playerSpeed<=3) {
    void invoke('mpv_set_speed',{rate:state.playerSpeed}).catch(()=>{});
  }
  const target = state.playerCurrentEpisode ?? state.playerCurrentItem;
  if (target) vodFailures.delete(target);
  if (state.playerCurrentItem) {
    addToHistory(state.playerCurrentItem);
    if (frameReady()) writeProfileMap('played', {...readProfileMap<number>('played'),[state.playerCurrentItem.id]:Date.now()});
  }
  reportTitleHealth(state.playerCurrentItem, true);
  invoke('set_now_playing_os', {
    title: state.playerTitle, subtitle: state.playerSubtitle,
    coverUrl: state.playerCurrentItem?.poster_url || null, playing: true,
  }).catch(() => {});
  const sourceKey = state.playerServers[state.playerServerIdx]?.label.split('·')[0].trim();
  if (sourceKey) invoke('record_server_outcome', {
    sourceKey, success: true, latencyMs: state.playerStatus?.first_frame_ms ?? 0,
  }).catch(() => {});
}

let adaptiveRaised=false;
function restoreBuffer(){
  if (!adaptiveRaised) return;
  adaptiveRaised=false;
  void invoke('mpv_set_buffer_profile',{profile:state.bufferProfile}).catch(()=>{});
}
function monitorStalls() {
  let started=0, healthy=0, lastPosition=-1, lastMotion=0;
  return (st:PlayerStatus,now:number)=>{
    if (!state.playerOpen || !frameReady() || state.playerIsLive || !st.playing) {started=healthy=lastMotion=0;lastPosition=-1;return;}
    if(st.position!==lastPosition || !lastMotion){
      lastMotion=now;
      lastPosition=st.position;
    }
    // Some providers leave mpv playing with a frozen clock and no buffering flag.
    const frozen=st.duration>0 && st.duration-st.position>3 && now-lastMotion>=3000;
    if(frozen&&!started)started=lastMotion;
    if (!st.stalled && !st.buffering && !frozen) {
      started=0;
      if(!healthy)healthy=now;
      if(now-healthy>60000)restoreBuffer();
      return;
    }
    healthy=0;
    if(!started)started=now;
    if(preferences.adaptive && !adaptiveRaised && state.bufferProfile!=='stable' && now-started>=2200){
      adaptiveRaised=true;
      void invoke('mpv_set_buffer_profile',{profile:'stable'}).catch(()=>{adaptiveRaised=false;});
    }
    if(now-started>=15000){
      started=now;
      onPlaybackFailure?.('La reproducción lleva 15 s sin avanzar.');
    }
  };
}


function startStatusPolling(intervalMs = 450) {
  if (statusTimer) clearInterval(statusTimer);
  const epoch = playbackEpoch;
  const checkStall=monitorStalls();
  let polling = false;
  let fetchingStats = false;
  let hiddenTick = 0;
  statusTimer = window.setInterval(async () => {
    if (epoch !== playbackEpoch || polling) return;
    if (!state.playerOpen && !state.detailPreviewPlaying && state.section !== 'live') return;
    // Minimized or covered: nobody sees the HUD, so check about every 2 s instead of every 0.45 s.
    if (document.hidden && ++hiddenTick % 4 !== 0) return;
    polling = true;
    try {
      const st = await invoke<PlayerStatus>('mpv_status');
      if (epoch !== playbackEpoch || (IS_TAURI && st.playback_serial !== playbackSerial)) return;
      const readyBefore = frameReady();
      if (!st.active || st.error) {
        if (state.liveActiveChannel && state.section === 'live' && !state.detailItem && readyBefore) {
          attemptLiveRecovery(state.liveActiveChannel, 'inactive');
        } else if (!st.error && readyBefore && state.playerOpen) {
          void closeFullscreenPlayer();
        } else if (st.error || readyBefore) {
          onPlaybackFailure?.(st.error || 'La fuente dejó de reproducirse.');
        }
        return;
      }
      const previousPosition = state.playerStatus?.position;
      state.playerStatus = st;
      if (readyBefore && !frameReady()) {
        syncVideoPassthrough();
        startupTimer = window.setTimeout(() => onPlaybackFailure?.('No se recuperó la imagen.'), 12000);
      }
      if (!readyBefore && frameReady()) {
        window.clearTimeout(startupTimer);
        syncVideoPassthrough();
        if (state.playerOpen && !state.playerIsLive) confirmVodStart();
        else if (state.detailPreviewPlaying && state.detailItem) {
          vodFailures.delete(previewEpisode ?? state.detailItem);
          renderDetailOverlay();
          scheduleMpvRectSync();
        }
      }
      if (
        state.section === 'live' &&
        state.liveActiveChannel &&
        state.liveResolving &&
        state.liveZapMs == null &&
        !state.detailItem &&
        frameReady()
      ) {
        state.liveResolving = false;
        const channel = state.liveActiveChannel;
        rememberChannel(channel);
        const liveHistory=document.getElementById('live-history');
        if(liveHistory){liveHistory.innerHTML=liveHistoryHtml();bindLiveHistory();}
        invoke('set_now_playing_os', {
          title: channel.title, subtitle: state.liveEpg[channel.title]?.now_title || channel.group || 'TV en vivo',
          coverUrl: channel.poster_url || null, playing: true,
        }).catch(() => {});
        document.getElementById('live-video-status-slot')?.replaceChildren();
        state.liveZapMs = Math.round(performance.now() - state.liveTuneStartedAt);
        state.liveLastProgressAt = performance.now();
        state.liveLastPosition = st.position;
        state.liveStallSince = 0;
        // The fast tune poll has done its job; return to the low-cost cadence.
        if (intervalMs < 450) startStatusPolling(450);
      }
      if (state.playerOpen) {
        updatePlayerHudLive(st);
        languageDefaults(st);
        accountPlayback(st,previousPosition);
        checkStall(st,performance.now());
        if(epoch!==playbackEpoch)return;
        saveCurrentWatchProgress(false);
        advanceNextEpisode(st, previousPosition);
        updateSkipIntroOverlay(st);
        applyRememberedSubDelay();
      }
      if (IS_TAURI && state.showNerdStats && !fetchingStats) {
        fetchingStats = true;
        invoke<Record<string, any>>('mpv_get_stats')
          .then((ns) => {
            if (epoch !== playbackEpoch || ns.playback_serial !== playbackSerial) return;
            state.nerdStats = ns;
            updateNerdStatsOverlay();
          })
          .catch(() => {}).finally(() => { fetchingStats = false; });
      }
      // Live stability: detect real progress instead of counting poll ticks.
      // A mid-stream stall reports `stalled` (paused-for-cache/core-idle) even
      // when position is already far from zero, which the old `buffering` flag
      // could not express.
      const now = performance.now();
      if (
        state.section === 'live' && !state.detailItem &&
        state.liveActiveChannel &&
        state.liveZapMs != null &&
        !state.liveError &&
        !state.liveResolving &&
        st.active &&
        st.playing
      ) {
        const advanced = st.position > state.liveLastPosition + 0.05;
        if (advanced) {
          state.liveLastPosition = st.position;
          state.liveLastProgressAt = now;
          state.liveStallSince = 0;
          if (state.liveRecoveryAttempts > 0 && now - state.liveLastRecoveryAt > 10000) {
            state.liveRecoveryAttempts = 0;
          }
        } else {
          if (st.stalled && state.liveStallSince === 0) {
            state.liveStallSince = now;
          }
          const bufferingFor = state.liveStallSince > 0 ? now - state.liveStallSince : 0;
          const frozenFor = state.liveLastProgressAt > 0 ? now - state.liveLastProgressAt : 0;
          const threshold = 3000 + Math.min(state.liveRecoveryAttempts, 3) * 3000;
          if ((st.stalled && bufferingFor >= threshold) || frozenFor >= threshold + 3000) {
            attemptLiveRecovery(state.liveActiveChannel, st.stalled ? 'stall' : 'frozen');
          }
        }
      } else {
        state.liveStallSince = 0;
        if (st.active) {
          state.liveLastProgressAt = now;
          state.liveLastPosition = st.position;
        }
      }
    } catch {
      // Keep the startup deadline active across transient IPC failures.
    } finally {
      polling = false;
    }
    if (epoch !== playbackEpoch) return;
    if (state.playerDownloading) {
      try {
        const dp = await invoke<{ active: boolean; status: string; file_path?: string | null }>('get_download_progress');
        if (epoch !== playbackEpoch) return;
        state.playerDownloadStatus = dp.status;
        const btn = document.getElementById('p-download');
        if (btn && btn.dataset?.status!==dp.status) {
          if(btn.dataset)btn.dataset.status=dp.status;
          btn.title=dp.status;
          btn.innerHTML=`${ico('download', 15)} <span>${esc(dp.status || 'Descargando…')}</span>`;
        }
        if (!dp.active) {
          state.playerDownloading = false;
          showToast(dp.file_path ? `Descargado en: ${dp.file_path}` : dp.status);
          if (state.playerOpen) renderPlayerHud();
        }
      } catch {}
    }
  }, intervalMs);
}

/* ─────────────────────────── DETAIL SCREEN + LIVE PREVIEW ─────────────────────────── */
async function openDetail(item: MediaItem) {
  if (!allowedForProfile(item)) return showToast('Este título no está disponible en el perfil infantil.');
  if (item.kind === 'live') {
    state.section = 'live';
    state.detailItem = null;
    state.detailPreviewPlaying = false;
    await tuneLiveChannel(item);
    return;
  }
  exitDualView();
  requestId++;
  resetPlayback();
  invoke('mpv_stop').catch(() => {});
  const generation = ++detailGeneration;
  episodesFailed = false;
  episodesLoading = item.kind === 'series';
  previewLoading = true;
  detailListing = undefined;
  if (isTmdbMovie(item)) {
    void movieListing(item).then(result => {
      if (generation !== detailGeneration || state.detailItem !== item) return;
      detailListing = result;
      if (!previewLoading && !state.detailPreviewPlaying) renderDetailOverlay();
    });
  }
  previewRequest = previewEpisode = undefined;
  state.detailItem = item;
  updateNerdStatsOverlay();
  state.detailMeta = null;
  state.detailEpisodes = [];
  state.detailSeason = 1;
  state.detailPreviewServers = [];
  state.detailPreviewPlaying = false;
  state.detailPreviewMuted = true;
  state.detailUnavailable = false;
  renderAll();
  // A slow metadata service must not delay episodes or a playable preview.
  void invoke<DetailMeta>('get_detail_meta', {
    title: item.title,
    kind: item.kind,
    year: item.year || null,
    tmdbId: item.tmdb_id || null,
  }).then(meta => {
    if (generation !== detailGeneration || state.detailItem !== item) return;
    state.detailMeta = meta;
    renderDetailOverlay();
    if (state.detailPreviewPlaying && !state.playerOpen) scheduleMpvRectSync();
  }).catch(() => {});

  if (episodesLoading) {
    try {
      const eps = await fetchSeriesEpisodes(item);
      if (generation !== detailGeneration || state.detailItem !== item) return;
      state.detailEpisodes = eps;
      if (eps.length) state.detailSeason = eps[0].season;
    } catch {
      if (generation !== detailGeneration || state.detailItem !== item) return;
      episodesFailed = true;
      showToast('No se pudieron cargar los episodios. Vuelve a abrir la ficha.');
    }
    episodesLoading = false;
  }
  await preparePreview(item, state.detailEpisodes[0]);
}

function resolveVod(item: MediaItem, episode?: SeriesEpisode, forceRefresh = false) {
  return resolveWithDeadline(episode
    ? invoke<StreamServer[]>('resolve_episode', { episode, seriesTitle: item.title, forceRefresh })
    : invoke<StreamServer[]>('resolve_playable', { item, forceRefresh }));
}

async function preparePreview(item: MediaItem, episode?: SeriesEpisode) {
  previewEpisode = episode;
  state.detailPreviewServers = [];
  previewLoading = item.kind === 'movie' || !!episode;
  renderDetailOverlay();
  if (!previewLoading || state.playerOpen) return;
  const request = previewRequest = resolveVod(item, episode);
  const resolved = await request.catch(() => []);
  if (request !== previewRequest || state.detailItem !== item) return;
  // Probe all sources in parallel and try the fastest responsive one first.
  const servers = await rankServersByProbe(resolved);
  if (request !== previewRequest || state.detailItem !== item) return;
  previewRequest = undefined;
  previewLoading = false;
  state.detailPreviewServers = preferUntried(episode ?? item, servers);
  if (servers.length && !state.playerOpen) void startDetailPreview(state.detailPreviewServers[0]);
  else renderDetailOverlay();
}

async function startDetailPreview(srv: StreamServer, fallback = true) {
  const hole = document.getElementById('detail-preview-hole');
  if (!hole || !state.detailItem || state.playerOpen) return;
  const epoch = resetPlayback();
  const target = previewEpisode ?? state.detailItem;
  state.detailPreviewPlaying = true;
  state.detailPreviewMuted = true;
  syncVideoPassthrough();
  renderDetailOverlay();

  setTimeout(async () => {
    const h = document.getElementById('detail-preview-hole');
    if (epoch !== playbackEpoch || !h || !state.detailPreviewPlaying || state.playerOpen) return;
    const r = getPhysicalRect(state.pipMode ? null : h);
    try {
      const serial = await invoke<number>('mpv_open', {
        url: srv.stream_url,
        httpHeaders: srv.http_headers || {},
      userAgent: srv.http_headers?.['User-Agent'] || srv.http_headers?.['user-agent'] || null,
        referer: srv.http_headers?.['Referer'] || srv.http_headers?.['referer'] || null,
        isLive: false,
        muted: true,
        x: r.x,
        y: r.y,
        w: r.w,
        h: r.h,
        fillWindow: state.pipMode,
      });
      if (epoch !== playbackEpoch) return;
      playbackSerial = serial;
      startStatusPolling();
    } catch {
      stopPreview('No se pudo abrir la vista previa.');
    }
  }, 80);
  function stopPreview(message = 'La vista previa no inició en 12 s.') {
    if (epoch !== playbackEpoch) return;
    const failedStart = !frameReady();
    recordVodFailure(target, srv, message);
    state.detailPreviewPlaying = false;
    resetPlayback();
    invoke('mpv_stop').catch(() => {});
    if (fallback && failedStart) {
      state.detailPreviewServers = preferUntried(target, state.detailPreviewServers);
      const next = state.detailPreviewServers[0];
      if (next && !vodFailures.get(target)?.urls.has(next.stream_url)) {
        void startDetailPreview(next, false);
        return;
      }
    }
    renderDetailOverlay();
  }
  onPlaybackFailure = stopPreview;
  startupTimer = window.setTimeout(stopPreview, 12000);
}

async function closeDetail() {
  requestId++;
  detailGeneration++;
  previewRequest = previewEpisode = undefined;
  previewLoading = false;
  resetPlayback();
  const back = returnToSearch;
  if (back) {
    state.modal = 'search';
    state.searchProblem = back.problem;
  }
  returnToSearch = null;
  state.detailItem = null;
  state.detailPreviewPlaying = false;
  invoke('mpv_stop').catch(() => {});
  syncVideoPassthrough();
  renderAll();
  if (back) {
    const grid = document.querySelector('.search-grid-5');
    if (grid) grid.scrollTop = back.scroll;
    const card = Array.from(document.querySelectorAll<HTMLElement>('[data-search-id]'))
      .find(node => node.dataset.searchId === back.id);
    card?.focus({preventScroll: true});
    if (back.pending) void runSearch(state.searchQuery, true);
  }
  if (state.section === 'live' && state.liveActiveChannel) void tuneLiveChannel(state.liveActiveChannel);
}

async function togglePipMode() {
  try {
    const active = await invoke<boolean>('toggle_pip_mode');
    state.pipMode = active;
    document.body.classList.toggle('pip-mode', active);
    let pipOverlay = document.getElementById('pip-overlay-shell');
    if (active) {
      if (!pipOverlay) {
        pipOverlay = document.createElement('div');
        pipOverlay.id = 'pip-overlay-shell';
        pipOverlay.innerHTML = `
          <div class="pip-drag-surface" id="pip-drag-surface" title="Arrastra para mover · Doble clic para volver"></div>
          <div id="pip-floating-bar">
            <div class="pip-drag-title">${esc(state.playerOpen ? state.playerTitle : state.liveActiveChannel?.title || 'Super TV PiP')}</div>
            <div class="pip-actions">
              <button class="pip-btn" id="pip-pause" title="Play / Pausa">⏯</button>
              <button class="pip-btn" id="pip-restore" title="Volver a ventana normal">⤢</button>
            </div>
          </div>
          <div class="pip-edge pip-n" data-pip-dir="n"></div>
          <div class="pip-edge pip-s" data-pip-dir="s"></div>
          <div class="pip-edge pip-e" data-pip-dir="e"></div>
          <div class="pip-edge pip-w" data-pip-dir="w"></div>
          <div class="pip-edge pip-nw" data-pip-dir="nw"></div>
          <div class="pip-edge pip-ne" data-pip-dir="ne"></div>
          <div class="pip-edge pip-sw" data-pip-dir="sw"></div>
          <div class="pip-edge pip-se" data-pip-dir="se" title="Arrastra para achicar o agrandar"></div>
        `;
        document.body.appendChild(pipOverlay);
        const startDrag = (e: MouseEvent) => {
          if (e.button !== 0) return;
          if ((e.target as HTMLElement).closest('button, [data-pip-dir]')) return;
          e.preventDefault();
          invoke('pip_start_drag').catch(() => {});
        };
        document.getElementById('pip-drag-surface')?.addEventListener('mousedown', startDrag);
        document.getElementById('pip-floating-bar')?.addEventListener('mousedown', startDrag);
        document.getElementById('pip-drag-surface')?.addEventListener('dblclick', () => {
          togglePipMode();
        });
        pipOverlay.querySelectorAll<HTMLElement>('[data-pip-dir]').forEach((edge) => {
          edge.addEventListener('mousedown', (e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();
            invoke('pip_start_resize', { dir: edge.dataset.pipDir || 'se' }).catch(() => {});
          });
        });
        document.getElementById('pip-pause')?.addEventListener('click', (e) => {
          e.stopPropagation();
          invoke('mpv_toggle_pause').catch(() => {});
        });
        document.getElementById('pip-restore')?.addEventListener('click', (e) => {
          e.stopPropagation();
          togglePipMode();
        });
      }
    } else if (pipOverlay) {
      pipOverlay.remove();
    }
    setTimeout(() => {
      syncMpvRectNow();
      renderAll();
    }, 90);
    setTimeout(() => syncMpvRectNow(), 240);
    setTimeout(() => syncMpvRectNow(), 650);
  } catch (e: any) {
    showToast(`PiP: ${e}`);
  }
}

async function refreshLiveEpg() {
  if (!state.liveChannels.length) return;
  try {
    const revision = ++guideRefresh;
    const category = categoryRequest;
    const titles = state.liveChannels.slice(0, 250).map((c) => c.title);
    const active = state.liveActiveChannel?.title;
    if (active && !titles.includes(active)) titles.push(active);
    const data = await invoke<Record<string, EpgNowNext>>('get_epg_now_next', { titles });
    if (revision !== guideRefresh || category !== categoryRequest) return;
    if (data && (Object.keys(data).length || Object.keys(state.liveEpg).length)) {
      state.liveEpg = data;
      if (state.section === 'live' && !state.liveShowCats && !state.playerOpen) {
        const stage = document.getElementById('stage');
        if (stage) renderLiveTvStage(stage);
      }
    }
  } catch {}
}

/* ─────────────────────────── LIVE TV LOGIC ─────────────────────────── */
async function loadLiveCategory(catId: string, autoTune = true) {
  const request = ++categoryRequest;
  state.liveCatId = catId;
  state.liveGroupFilter = '';
  state.liveShowCats = false;
  state.liveChannels = [];
  state.liveGroups = [];
  categoryLoading = true;
  categoryError = '';
  renderAll();
  const timer = window.setTimeout(() => {
    if (request !== categoryRequest) return;
    categoryRequest++;
    categoryLoading = false;
    categoryError = 'La lista de canales tardó demasiado.';
    renderAll();
  }, 15000);
  try {
    const [channels, groups] = await invoke<[MediaItem[], string[]]>('get_live_channels', {
      categoryId: catId, groupFilter: null, query: null,
    });
    if (request !== categoryRequest || state.section !== 'live') return;
    categoryLoading = false;
    state.liveChannels = channels;
    state.liveGroups = groups;
    renderAll();
    refreshLiveEpg();
    if (autoTune && channels.length && !state.liveActiveChannel && !state.detailItem && !state.playerOpen) {
      const warm = preferences.energy ? null : invoke<StreamServer | null>('prefetch_live_channels', {
        channels: channels.slice(0, 3),
      }).catch(() => null);
      void tuneLiveChannel(channels[0], warm);
    }
  } catch (e) {
    if (request !== categoryRequest) return;
    categoryLoading = false;
    categoryError = `Error cargando canales: ${e}`;
    renderAll();
  } finally {
    window.clearTimeout(timer);
  }
}

async function tuneLiveChannel(
  ch: MediaItem,
  preResolved?: Promise<StreamServer | null> | StreamServer | null,
  recovering = false,
) {
  requestId++;
  resetPlayback();
  const token = state.liveTuneToken;
  const previousChannel = state.liveActiveChannel;
  const isRetry = previousChannel?.id === ch.id;
  state.liveTuneStartedAt = performance.now();
  state.liveActiveChannel = ch;
  state.liveError = null;
  state.liveResolving = true;
  state.liveStallSince = 0;
  state.liveLastProgressAt = performance.now();
  state.liveLastPosition = 0;
  if (!recovering) {
    state.liveRecoveryAttempts = 0;
    state.liveLastRecoveryAt = 0;
  }
  if (state.playerOpen) {
    state.playerError = null;
    state.playerTitle = ch.title;
    state.playerSubtitle = ch.group || 'TV en vivo';
    resetHideControlsTimer();
  }
  renderAll();
  const fail = (message: string) => {
    if (token !== state.liveTuneToken) return;
    resetPlayback();
    invoke('mpv_stop').catch(() => {});
    state.liveResolving = false;
    state.liveError = message;
    if (state.playerOpen) {
      state.playerError = message;
      resetHideControlsTimer();
    }
    renderAll();
  };
  onPlaybackFailure = fail;
  startupTimer = window.setTimeout(() => fail(`No se pudo iniciar ${ch.title} en 12 s. Reintenta o elige otro canal.`), 12000);
  try {
    await invoke('mpv_stop');
    if (token !== state.liveTuneToken) return;
    const cached = preResolved ? await preResolved : null;
    if (token !== state.liveTuneToken) return;
    const srv = cached || await invoke<StreamServer>('resolve_live_channel', { channel: ch, isRetry });
    if (token !== state.liveTuneToken) return;
    // Zero-Latency Zapping: pre-resolve next & previous channel silently in background
    const list = getFilteredLiveChannels();
    const curIdx = list.findIndex((c) => c.id === ch.id);
    if (!preferences.energy && curIdx >= 0 && list.length > 1) {
      const neighbors = [
        list[(curIdx + 1) % list.length],
        list[(curIdx - 1 + list.length) % list.length],
      ].filter(Boolean);
      invoke('prefetch_live_channels', { channels: neighbors }).catch(() => {});
    }
    if (token !== state.liveTuneToken || state.section !== 'live') return;
    const hole = document.getElementById('live-video-hole');
    const full = state.pipMode || state.playerOpen;
    const r = getPhysicalRect(full ? null : hole);
    const serial = await invoke<number>('mpv_open', {
      url: srv.stream_url,
      httpHeaders: srv.http_headers || {},
      userAgent: srv.http_headers?.['User-Agent'] || null,
      referer: srv.http_headers?.['Referer'] || null,
      isLive: true,
      muted: state.liveDualMode && state.liveDualAudioSlot === 2,
      x: r.x,
      y: r.y,
      w: r.w,
      h: r.h,
      fillWindow: full,
    });
    if (token !== state.liveTuneToken) return;
    playbackSerial = serial;
    // Faster status sampling only while zapping; the first frame restores 450 ms.
    startStatusPolling(80);
  } catch (e) {
    fail(friendlyError(e, `No se pudo abrir ${ch.title}. Reintenta o elige otro canal.`));
  }
}

let recentChannels: MediaItem[]=[];
let liveGuide=false;
function rememberChannel(ch:MediaItem){
  recentChannels=[ch,...recentChannels.filter(c=>c.id!==ch.id)].slice(0,7);
}
function previousLiveChannel(){
  return recentChannels.find(c=>c.id!==state.liveActiveChannel?.id);
}
function liveHistoryHtml(){
  const recent=recentChannels.filter(c=>c.id!==state.liveActiveChannel?.id);
  return `<div class="extra-line live-history">
    <button id="live-guide" aria-pressed="${liveGuide}">Guía</button>
    <button id="live-previous" ${recent.length?'':'disabled'} title="Canal anterior (R)">↶ Anterior</button>
    ${recent.length?`<select id="live-recent" aria-label="Canales recientes"><option value="">Recientes</option>${recent.map(c=>`<option value="${esc(c.id)}">${esc(c.title)}</option>`).join('')}</select>`:''}
  </div>`;
}
function bindLiveHistory(){
  document.getElementById('live-previous')?.addEventListener('click',()=>{
    const prev=previousLiveChannel();
    if(prev)void tuneLiveChannel(prev);
  });
  document.getElementById('live-recent')?.addEventListener('change',(e)=>{
    const channel=recentChannels.find(c=>c.id===(e.target as HTMLSelectElement).value);
    if(channel)void tuneLiveChannel(channel);
  });
  document.getElementById('live-guide')?.addEventListener('click',()=>{
    liveGuide=!liveGuide;renderStage();
    document.getElementById('live-guide')?.focus();
  });
}
function programBar(epg:EpgNowNext){
  const pct=Math.max(0,Math.min(100,Math.round(epg.progress_pct||0)));
  return `<div class="guide-time" role="progressbar" aria-label="Programa transcurrido" aria-valuenow="${pct}"><i style="width:${pct}%"></i></div>`;
}

function getFilteredLiveChannels(): MediaItem[] {
  let list = state.liveChannels;
  if (state.liveHideDead && state.liveDeadIds.size > 0) {
    list = list.filter((c) => !state.liveDeadIds.has(c.id) || c.id === state.liveActiveChannel?.id);
  }
  if (state.liveOnlyFavs) {
    list = list.filter((c) => state.liveFavorites.has(c.id));
  }
  if (state.liveGroupFilter) {
    list = list.filter((c) => (c.group || '').startsWith(state.liveGroupFilter));
  }
  if(preferences.duplicate){
    const groups=new Map<string,MediaItem>();
    for(const channel of list){
      const key=normalizedTitle(channel.title)+'|'+normalizedTitle(channel.group||'');
      const existing=groups.get(key);
      if(!existing || channel.id===state.liveActiveChannel?.id ||
        (existing.id!==state.liveActiveChannel?.id && state.liveDeadIds.has(existing.id) && !state.liveDeadIds.has(channel.id)))
        groups.set(key,channel);
    }
    list=[...groups.values()];
  }
  const q = state.liveSearch.trim().toLowerCase();
  if (q) {
    list = list.filter((c) => c.title.toLowerCase().includes(q));
  }
  return list;
}

async function runLiveChannelScan() {
  if (state.liveScanning) {
    state.liveScanning = false;
    state.liveScanBanner = 'Escaneo detenido.';
    renderAll();
    return;
  }
  const visible = getFilteredLiveChannels();
  // Match Flutter live_tv_screen.dart:1086 exactly: probe all channels with a direct HTTP URL
  // (excluding local proxy 127.0.0.1 and the currently playing channel so it never interrupts!)
  const directTargets = visible.filter((c) => {
    const u = (c.stream_url || '').trim();
    return (
      u.startsWith('http') &&
      !u.includes('127.0.0.1') &&
      !u.includes('localhost') &&
      c.id !== state.liveActiveChannel?.id
    );
  });

  if (directTargets.length === 0) {
    state.liveScanBanner =
      'Estos canales se resuelven en vivo con el motor Magis/TvPlus y se verifican al abrirlos (para no cortar el canal actual).';
    showToast(state.liveScanBanner);
    renderStage();
    return;
  }

  state.liveScanning = true;
  state.liveScanDone = 0;
  state.liveScanTotal = directTargets.length;
  state.liveScanAlive = 0;
  state.liveScanDead = 0;
  state.liveScanBanner = `Verificando 0/${directTargets.length}...`;
  renderStage();

  const batchSize = 14;
  for (let i = 0; i < directTargets.length && state.liveScanning; i += batchSize) {
    const batch = directTargets.slice(i, i + batchSize);
    const pairs = batch.map((c) => [c.id, c.stream_url || '']);
    try {
      const results = await invoke<{ id: string; alive: boolean }[]>('probe_live_channels', { channels: pairs });
      for (const r of results) {
        state.liveScanDone++;
        if (r.alive) {
          state.liveScanAlive++;
          state.liveAliveIds.add(r.id);
          state.liveDeadIds.delete(r.id);
        } else {
          state.liveScanDead++;
          state.liveAliveIds.delete(r.id);
          state.liveDeadIds.add(r.id);
        }
      }
      state.liveScanBanner = `Verificando ${state.liveScanDone}/${state.liveScanTotal} · ${state.liveScanAlive} activos · ${state.liveScanDead} caídos`;
      localStorage.setItem('supertv_live_dead', JSON.stringify([...state.liveDeadIds]));
      if (state.section === 'live') renderStage();
    } catch {
      break;
    }
  }
  state.liveScanning = false;
  state.liveScanBanner = `Listo: ${state.liveScanAlive} activos · ${state.liveScanDead} caídos`;
  showToast(state.liveScanBanner);
  if (state.section === 'live') renderStage();
}

async function refreshStremioAddons() {
  const rows: CatalogRow[] = [];
  for (const url of state.stremioAddons.slice(0, 6)) {
    try {
      const r = await invoke<CatalogRow[]>('load_stremio_addon', { manifestUrl: url });
      rows.push(...r);
    } catch {}
  }
  state.stremioRows = rows;
  if (state.section === 'home') renderStage();
}

async function openPersonModal(personId: number) {
  if (!personId) return;
  showToast('Cargando filmografía...');
  try {
    const det = await invoke<typeof state.personDetail>('get_person_detail', { personId });
    if (!det) {
      showToast('No se encontró información de esta persona.');
      return;
    }
    state.personDetail = det;
    state.modal = 'person';
    renderModal();
  } catch (e: any) {
    showToast(`${e}`);
  }
}

/* ─────────────────────────── CATALOG LOADING ─────────────────────────── */
let catalogViewSeq = 0;
let catalogErrorSection = '';
function visibleHeroItems(snapshot: CatalogSnapshot) {
  return isKidsProfile() ? snapshot.hero.filter(allowedForProfile) : snapshot.hero;
}
let gridObserver: IntersectionObserver | null = null;
let cacheHydratePromise: Promise<void> | null = null;

async function loadMoreSectionGrid() {
  if (state.gridLoadingMore) return;
  if (state.section !== 'anime' && state.section !== 'kids') return;
  if (state.gridItems.length >= state.gridTotal) return;
  const seq = catalogViewSeq;
  const {section, sourceFilter, serviceFilter, gridItems} = state;
  const current = () => seq === catalogViewSeq && gridItems === state.gridItems &&
    section === state.section && sourceFilter === state.sourceFilter && serviceFilter === state.serviceFilter;
  state.gridLoadingMore = true;
  const btn = document.getElementById('grid-load-more');
  if (btn) btn.textContent = 'Cargando +100...';
  try {
    const [batch, total] = await resolveWithDeadline(invoke<[MediaItem[], number]>('get_section_grid_page', {
      section: state.section,
      sourceFilter: state.sourceFilter,
      serviceFilter: state.serviceFilter,
      offset: state.gridItems.length,
      limit: 100,
    }));
    if (!current()) return;
    state.gridTotal = batch.length ? total : gridItems.length;
    if (batch.length > 0) {
      gridItems.push(...batch);
      const gridEl = document.getElementById('mega-grid-cards');
      const countEl = document.getElementById('mega-grid-count');
      if (gridEl) {
        const template = document.createElement('template');
        template.innerHTML = batch.map(renderGridCardHtml).join('');
        bindRailClicks(template.content, batch);
        gridEl.appendChild(template.content);
      }
      if (countEl) {
        countEl.textContent = `Mostrando ${state.gridItems.length} de ${state.gridTotal} títulos`;
      }
    }
    if (!batch.length) {
      const count = document.getElementById('mega-grid-count');
      if (count) count.textContent = `Mostrando ${gridItems.length} de ${state.gridTotal} títulos`;
    }
    const moreWrap = document.getElementById('mega-grid-more-wrap');
    if (moreWrap) {
      if (state.gridItems.length >= state.gridTotal) {
        moreWrap.innerHTML = `<div style="font-size:12px;color:var(--muted);">Has visto todos los ${state.gridTotal} títulos disponibles</div>`;
      } else if (btn) {
        btn.textContent = `Ver más (+100) · quedan ${state.gridTotal - state.gridItems.length}`;
      }
    }
  } catch (e: any) {
    if (!current()) return;
    if (btn) btn.textContent = 'Reintentar carga';
    showToast('No se pudo cargar la siguiente página.');
  } finally {
    if (current()) state.gridLoadingMore = false;
  }
}

function renderGridCardHtml(it: MediaItem): string {
  if (!allowedForProfile(it)) return '';
  return `
    <div class="vesper-card mega-grid-card" data-item-id="${esc(it.id)}">
      <div class="card-art">
        <div class="card-poster-box" ${it.poster_url ? '' : 'data-missing-poster'} role="button" tabindex="0" aria-label="${esc(it.title)}" data-p-title="${esc(it.title)}" data-p-year="${esc(it.year || '')}" data-p-kind="${esc(it.kind)}">
          ${it.poster_url ? `<img class="poster-img-auto" src="${esc(cachedImg(it.poster_url, 260))}" alt="${esc(it.title)}" loading="lazy" decoding="async">` : `<div class="poster-fallback-box">${ico('movie', 26)}<span>${esc(it.title)}</span></div>`}
          <span class="card-kind-pill ${it.kind === 'live' ? 'live' : ''}">${it.kind === 'series' ? 'SERIE' : it.kind === 'live' ? 'EN VIVO' : 'PELÍCULA'}</span>
          ${it.rating ? `<span class="card-rating-pill">★ ${esc(it.rating)}</span>` : ''}
        </div>
        ${quickListButton(it)}
      </div>
      <div class="card-title">${esc(it.title)}</div>
      <div class="card-sub-row">
        <span class="card-sub">${it.kind === 'series' ? 'Serie' : 'Película'}${it.year ? ` · ${esc(it.year)}` : ''}</span>
        <span class="provider-micro-tag">${esc(providerShortLabel(it))}</span>
      </div>
    </div>`;
}

async function reloadInitialCatalog() {
  const seq = ++catalogViewSeq;
  try {
    const snap = await resolveWithDeadline(invoke<CatalogSnapshot>('load_all_catalogs'), 60000);
    if (seq !== catalogViewSeq) return;
    state.snapshot = snap;
    state.liveCatId = snap.live_categories[0]?.id || '';
    startHeroRotation();
    await refreshCatalogView();
  } catch {
    if (seq === catalogViewSeq) renderAll();
  }
}

async function refreshCatalogView() {
  const seq = ++catalogViewSeq;
  state.gridLoadingMore = false;
  if (cacheHydratePromise) {
    await cacheHydratePromise.catch(() => {});
    if (seq !== catalogViewSeq) return;
  }
  const reqSection = state.section === 'history' || state.section === 'live' ? 'home' : state.section;
  const isMegaGrid = reqSection === 'anime' || reqSection === 'kids';
  try {
    const snapPromise = invoke<CatalogSnapshot>('get_catalog_view', {
      section: reqSection,
      sourceFilter: state.sourceFilter,
      serviceFilter: state.serviceFilter,
      maxRows: isMegaGrid ? 1 : 16,
    });
    const gridPromise = isMegaGrid
      ? invoke<[MediaItem[], number]>('get_section_grid_page', {
          section: reqSection,
          sourceFilter: state.sourceFilter,
          serviceFilter: state.serviceFilter,
          offset: 0,
          limit: 100,
        })
      : Promise.resolve<[MediaItem[], number]>([[], 0]);
    const [snap, [gridBatch, gridTotal]] = await resolveWithDeadline(Promise.all([snapPromise, gridPromise]));
    if (seq !== catalogViewSeq) return;
    catalogErrorSection = '';
    state.snapshot = snap;
    state.gridItems = gridBatch;
    state.gridTotal = gridTotal;
    state.gridLoadingMore = false;
    state.heroIndex = 0;
    renderAll();
    const stg = document.getElementById('stage');
    if (stg) stg.scrollTop = 0;
  } catch (e: any) {
    if (seq !== catalogViewSeq) return;
    catalogErrorSection = state.section;
    renderAll();
  }
}

interface PreflightCheckResult {
  id: string;
  ok: boolean;
  detail: string;
  can_auto_install: boolean;
}

async function runFirstLaunchPreflightIfNeeded(): Promise<void> {
  try {
    const lsOk = localStorage.getItem('supertv_preflight_v1') === '1';
    if (lsOk) return;
    const dbOk = await invoke<boolean>('preflight_is_verified').catch(() => false);
    if (dbOk) {
      localStorage.setItem('supertv_preflight_v1', '1');
      return;
    }
  } catch {}

  const items = [
    { id: 'vc_redist', name: 'Microsoft Visual C++ (x64)' },
    { id: 'libmpv', name: 'Motor de Video Nativo (libmpv)' },
    { id: 'database', name: 'Base de Datos Local (SQLite) y Caché' },
    { id: 'graphics', name: 'Entorno Gráfico y WebView2 (Win 7/8/10/11)' },
  ];

  await new Promise<void>((resolve) => {
    const overlay = document.createElement('div');
    overlay.id = 'preflight-overlay';
    overlay.className = 'preflight-overlay';
    overlay.innerHTML = `
      <div class="preflight-card">
        <div class="preflight-brand">
          <div class="preflight-badge">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>
          </div>
          <div>
            <div class="preflight-title">Verificación inicial de Super TV</div>
            <div class="preflight-sub">Comprobando librerías del sistema (solo se realiza una vez)</div>
          </div>
        </div>
        <div class="preflight-list">
          ${items
            .map(
              (it) => `
            <div class="preflight-row" id="pf-row-${it.id}">
              <div class="preflight-icon" id="pf-ico-${it.id}">•</div>
              <div class="preflight-meta">
                <div class="preflight-name">${esc(it.name)}</div>
                <div class="preflight-detail" id="pf-det-${it.id}">En espera...</div>
              </div>
            </div>`
            )
            .join('')}
        </div>
        <div class="preflight-footer">
          <div class="preflight-status" id="pf-status">Verificando componentes necesarios...</div>
          <div class="preflight-actions" id="pf-actions"></div>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    const checkSvg =
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
    const errSvg =
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';
    const spinHtml =
      '<span class="spinner" style="width:14px;height:14px;border-width:2px;margin:0;"></span>';

    const setRow = (id: string, mode: 'checking' | 'installing' | 'ok' | 'error', detail: string) => {
      const row = document.getElementById(`pf-row-${id}`);
      const icon = document.getElementById(`pf-ico-${id}`);
      const det = document.getElementById(`pf-det-${id}`);
      if (!row || !icon || !det) return;
      row.classList.remove('is-ok', 'is-installing', 'is-error');
      if (mode === 'ok') {
        row.classList.add('is-ok');
        icon.innerHTML = checkSvg;
      } else if (mode === 'installing') {
        row.classList.add('is-installing');
        icon.innerHTML = spinHtml;
      } else if (mode === 'error') {
        row.classList.add('is-error');
        icon.innerHTML = errSvg;
      } else {
        icon.innerHTML = spinHtml;
      }
      det.textContent = detail;
    };

    const closeAndEnter = (markDone: boolean) => {
      if (markDone) {
        try {
          localStorage.setItem('supertv_preflight_v1', '1');
        } catch {}
        invoke('preflight_mark_verified').catch(() => {});
      }
      overlay.classList.add('is-leaving');
      window.setTimeout(() => {
        overlay.remove();
        resolve();
      }, 340);
    };

    const runChecks = async () => {
      const statusEl = document.getElementById('pf-status');
      const actionsEl = document.getElementById('pf-actions');
      if (actionsEl) actionsEl.innerHTML = '';
      if (statusEl) {
        statusEl.className = 'preflight-status';
        statusEl.textContent = 'Verificando componentes necesarios...';
      }

      let allOk = true;
      for (const it of items) {
        setRow(it.id, 'checking', 'Verificando...');
        let res: PreflightCheckResult;
        try {
          res = await invoke<PreflightCheckResult>('preflight_check_item', { id: it.id });
        } catch (err) {
          res = { id: it.id, ok: false, detail: String(err), can_auto_install: false };
        }

        if (!res.ok && res.can_auto_install && window.confirm(`Falta ${it.name}. ¿Quieres descargar e instalar este componente ahora?`)) {
          const installMsg =
            it.id === 'vc_redist'
              ? 'Descargando e instalando Visual C++ (aceptá el permiso de Windows si aparece)...'
              : it.id === 'libmpv'
              ? 'Descargando motor libmpv-2.dll automáticamente...'
              : 'Reparando automáticamente...';
          setRow(it.id, 'installing', installMsg);
          try {
            res = await invoke<PreflightCheckResult>('preflight_install_item', { id: it.id });
          } catch (err) {
            res = { id: it.id, ok: false, detail: String(err), can_auto_install: true };
          }
        }

        if (res.ok) {
          setRow(it.id, 'ok', res.detail);
        } else {
          allOk = false;
          setRow(it.id, 'error', res.detail);
        }

      }

      if (allOk) {
        if (statusEl) {
          statusEl.className = 'preflight-status is-ok';
          statusEl.textContent = '✓ Todo listo. Abriendo Super TV...';
        }
        window.setTimeout(() => closeAndEnter(true), 250);
      } else {
        if (statusEl) {
          statusEl.className = 'preflight-status';
          statusEl.textContent = 'No se completó la verificación. Revisa los avisos y reintenta.';
        }
        if (actionsEl) {
          actionsEl.innerHTML = `
            <button class="btn-vesper-primary" id="pf-retry" style="height:34px;padding:0 14px;font-size:12px;">Reintentar</button>
            <button class="btn-vesper-outline" id="pf-skip" style="height:34px;padding:0 14px;font-size:12px;">Continuar igual</button>
          `;
          document.getElementById('pf-retry')?.addEventListener('click', () => runChecks());
          document.getElementById('pf-skip')?.addEventListener('click', () => closeAndEnter(false));
        }
      }
    };

    runChecks();
  });
}

async function bootApp() {
  applyTheme(state.themeId);
  if (IS_TAURI) await runFirstLaunchPreflightIfNeeded();
  await ensureActiveProfileUnlocked();
  restoreEpisodeQueue();
  if (!adblockOn) setAdblock(false);
  syncPreferences();
  await applyKidsMode(false);
  startAtmosphere();
  watchUiScrolling();
  window.setInterval(() => {
    const clk = document.getElementById('live-clock');
    if (clk) clk.textContent = formatLiveClock();
  }, 15000);

  // 0) Detect real GPU via Windows DXGI/GDI, load SQLite Watch Progress, apply FastStream buffer profile, check GitHub Updates, start Joystick & wire SMTC
  loadWatchProgress();
  startGamepadLoop();
  invoke('mpv_set_buffer_profile', { profile: state.bufferProfile }).catch(() => {});
  // Silent background check against GitHub Releases (Jeremy200045/XuperTV-webOS-Desktop)
  invoke<{
    current_version: string;
    latest_version: string;
    has_update: boolean;
    notes: string;
    download_url?: string | null;
    release_page_url: string;
  }>('check_app_update')
    .then((u) => {
      if (u?.current_version) appVersionLabel = u.current_version;
      if (u && u.has_update) {
        showUpdateBanner(u);
      }
    })
    .catch(() => {});
  startEpgReminderLoop();
  window.setTimeout(() => void loadRecommendations(), 3500);
  scheduleHomeSourceCheck();
  window.setTimeout(() => void checkNewEpisodes(), 20000);
  invoke<DetectedGpuInfo>('get_detected_gpu')
    .then((gpu) => {
      state.detectedGpu = gpu;
      const resolved = state.gpuMode === 'auto' ? gpu?.recommended_mode || 'auto' : state.gpuMode;
      invoke('mpv_set_gpu', { mode: resolved }).catch(() => {});
    })
    .catch(() => {
      invoke('mpv_set_gpu', { mode: state.gpuMode }).catch(() => {});
    });

  if (typeof tauriListen === 'function') {
    tauriListen('tauri://drag-drop',ev=>{
      if(!document.getElementById('off-backdrop')||isKidsProfile()||state.playerOpen)return;
      addLocalVideos(ev.payload?.paths);
    }).catch(()=>{});
    tauriListen('epg-ready', () => {
      if (state.section === 'live' && state.liveChannels.length > 0) {
        refreshLiveEpg();
      }
    }).catch(() => {});
    tauriListen('media-control', (ev) => {
      const action = String(ev.payload || '');
      if (action === 'toggle' || action === 'play' || action === 'pause') {
        invoke('mpv_toggle_pause').catch(() => {});
      } else if (action === 'next' && state.section === 'live') {
        document.getElementById('live-next')?.click();
      } else if (action === 'prev' && state.section === 'live') {
        document.getElementById('live-prev')?.click();
      } else if (action === 'stop') {
        invoke('mpv_stop').catch(() => {});
      }
    }).catch(() => {});
  }

  window.setInterval(() => {
    if (state.section === 'live' && state.liveChannels.length > 0) {
      refreshLiveEpg();
    }
  }, 60000);

  // 1) Ultra-instant (<50ms) pre-computed Home snapshot from SQLite kv_store!
  let usedCache = false;
  try {
    const instant = await resolveWithDeadline(invoke<CatalogSnapshot | null>('load_instant_snapshot'));
    if (instant && (instant.rows.length > 0 || instant.live_categories.length > 0)) {
      state.snapshot = instant;
      state.loading = false;
      if (instant.live_categories.length > 0) {
        state.liveCatId = instant.live_categories[0].id;
      }
      usedCache = true;
      renderAll();
      startHeroRotation();
      if (state.stremioAddons.length > 0) refreshStremioAddons();
    }
  } catch {}

  // 1b) Hydrate full 25,000+ catalog in RAM from SQLite (in background if instant snapshot is already on screen!)
  const hydrateCached = async () => {
    try {
      const cached = await resolveWithDeadline(invoke<CatalogSnapshot | null>('load_cached_catalog'));
      if (cached && (cached.rows.length > 0 || cached.live_categories.length > 0)) {
        state.loading = false;
        if (!state.liveCatId && cached.live_categories.length > 0) {
          state.liveCatId = cached.live_categories[0].id;
        }
        if (!usedCache) {
          state.snapshot = cached;
          usedCache = true;
          renderAll();
          startHeroRotation();
          if (state.stremioAddons.length > 0) refreshStremioAddons();
        } else if (state.section === 'home') {
          state.snapshot = cached;
        }
      }
    } catch {}
  };

  if (usedCache) {
    cacheHydratePromise = hydrateCached().finally(() => {
      cacheHydratePromise = null;
      if (state.section !== 'home' && state.section !== 'live' && state.section !== 'history' && !state.playerOpen && !state.detailItem) {
        void refreshCatalogView();
      }
    });
  } else {
    await hydrateCached();
    if (usedCache && state.section === 'kids') void refreshCatalogView();
  }

  if (!usedCache) {
    renderAll();
  }

  // 2) Fresh network + Magis load (silent in background when cache is already on screen!)
  try {
    const snap = await resolveWithDeadline(invoke<CatalogSnapshot>('load_all_catalogs'), 60000);
    const prevCatId = state.liveCatId;
    state.loading = false;
    if (!snap.live_categories.some(c => c.id === prevCatId)) {
      state.liveCatId = snap.live_categories[0]?.id || '';
      state.liveChannels = [];
      categoryRequest++;
      categoryLoading = false;
    }
    if (state.section === 'live' && state.liveCatId && !categoryLoading && !state.liveChannels.length) {
      void loadLiveCategory(state.liveCatId);
    }
    if (state.section === 'home') {
      catalogErrorSection = '';
      state.snapshot = snap;
      if (!usedCache) {
        renderAll();
        startHeroRotation();
        if (state.stremioAddons.length > 0) refreshStremioAddons();
      } else if (!state.playerOpen && !state.detailItem) {
        renderAll();
      }
    } else if (state.section === 'live') {
      if (state.snapshot) state.snapshot.live_categories = snap.live_categories;
      if (state.liveShowCats) {
        const stage = document.getElementById('stage');
        if (stage) renderLiveTvStage(stage);
      }
    } else if (!state.playerOpen && !state.detailItem && state.section !== 'history') {
      void refreshCatalogView();
    }
  } catch (e: any) {
    state.loading = false;
    if (!usedCache) {
      showToast('No se pudo iniciar el catálogo. Puedes reintentar.');
      renderAll();
    }
  }
}

function startHeroRotation() {
  if (heroTimer) clearInterval(heroTimer);
  heroTimer = window.setInterval(() => {
    if (preferences.energy || document.hidden || state.modal || state.playerOpen || state.detailItem || state.section === 'live') return;
    const slot = document.getElementById('hero-slot');
    if (!slot || slot.matches(':focus-within') || slot.querySelector('button:hover') || slot.getBoundingClientRect().bottom <= 0) return;
    const len = state.snapshot ? visibleHeroItems(state.snapshot).length : 0;
    if (len > 1) {
      state.heroIndex = (state.heroIndex + 1) % len;
      renderHero();
    }
  }, 9000);
}

/* While the user scrolls, cards stop reacting to the pointer (no hover zoom or shadow
   repaints as they slide under the cursor) and decorative particles pause. */
let lastUiScrollAt = 0;
function watchUiScrolling() {
  let idle = 0;
  document.addEventListener('scroll', () => {
    lastUiScrollAt = performance.now();
    document.body.classList.add('is-scrolling');
    window.clearTimeout(idle);
    idle = window.setTimeout(() => document.body.classList.remove('is-scrolling'), 160);
  }, { capture: true, passive: true });
}

/* ─────────────────────────── ATMOSPHERE PARTICLES ─────────────────────────── */
let updateAtmosphere = () => {};
function startAtmosphere() {
  const canvas = document.getElementById('atmosphere-canvas') as HTMLCanvasElement | null;
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const resize = () => {
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
  };
  let animation = 0;
  let phase = 0;
  let lastFrame = 0;
  let accent = '';
  let accentAt = 0;
  const draw = (now: number) => {
    animation = requestAnimationFrame(draw);
    if (state.playerOpen) return;
    // 30 FPS is plenty for slow particles and halves the CPU/GPU cost.
    if (now - lastFrame < 32 || now - lastUiScrollAt < 200) return;
    const dt = lastFrame ? Math.min(3, (now - lastFrame) / 16.7) : 1;
    lastFrame = now;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const mode = state.atmosphere;
    if (mode === 'snow' || mode === 'rain' || mode === 'embers') {
      phase = (phase + 0.0018 * dt) % 1;
      // Reading computed styles every frame forces style recalculation; refresh every 2 s.
      if (!accent || now - accentAt > 2000) {
        accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#FFB36B';
        accentAt = now;
      }
      for (let i = 0; i < 44; i++) {
        const seed = i * 37.17 + 11.3;
        const x = (((Math.sin(seed) * 0.5 + 0.5) * canvas.width + Math.sin(phase * Math.PI * 2 + seed) * 26) + canvas.width) % canvas.width;
        const speed = 0.16 + (i % 5) * 0.055;
        const y = (((Math.cos(seed * 1.7) * 0.5 + 0.5 + phase * speed) % 1) * canvas.height);
        if (mode === 'snow') {
          ctx.fillStyle = `rgba(255,255,255,${0.16 + (i % 3) * 0.06})`;
          ctx.beginPath();
          ctx.arc(x, y, 1.2 + (i % 3) * 0.8, 0, Math.PI * 2);
          ctx.fill();
        } else if (mode === 'rain') {
          ctx.strokeStyle = 'rgba(156, 200, 255, 0.35)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.lineTo(x - 2, y + 12);
          ctx.stroke();
        } else {
          ctx.fillStyle = accent;
          ctx.globalAlpha = 0.12 + (i % 4) * 0.03;
          ctx.beginPath();
          ctx.arc(x, y, 1.3 + (i % 4) * 0.7, 0, Math.PI * 2);
          ctx.fill();
          ctx.globalAlpha = 1;
        }
      }
    }
  };
  updateAtmosphere = () => {
    const active = !preferences.energy && !document.hidden && !state.playerOpen && !state.detailPreviewPlaying && state.section !== 'live'
      && ['snow', 'rain', 'embers'].includes(state.atmosphere);
    if (active && !animation) {
      resize();
      window.addEventListener('resize', resize);
      animation = requestAnimationFrame(draw);
    } else if (!active && animation) {
      cancelAnimationFrame(animation);
      animation = 0;
      window.removeEventListener('resize', resize);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  };
  window.addEventListener('visibilitychange', updateAtmosphere);
  updateAtmosphere();
}

/* ─────────────────────────── RENDERERS ─────────────────────────── */
function renderAll() {
  syncVideoPassthrough();
  renderTopBar();
  renderStage();
  renderDock();
  renderDetailOverlay();
  renderPlayerHud();
  renderModal();
  if (state.section === 'live' && !state.detailItem && !state.playerOpen) {
    setTimeout(() => syncMpvRectNow(), 40);
  }
}

function renderTopBar() {
  const el = document.getElementById('vesper-topbar');
  if (!el) return;
  const profile = getActiveProfile();
  const grad = PROFILE_COLORS[profile.colorIndex % PROFILE_COLORS.length];
  const secLabel = DOCK_ITEMS.find((d) => d.id === state.section)?.label.toUpperCase() || 'INICIO';
  const srcLabel =
    state.sourceFilter === 'starlatino'
      ? 'STARLATINO'
      : state.sourceFilter === 'lamovie'
      ? 'SERVIDOR LAMOVIE'
      : state.sourceFilter === 'magis'
      ? 'MAGIS TV'
      : state.sourceFilter === 'videoapi'
      ? 'VIDEOAPI'
      : state.sourceFilter === 'tmdb'
      ? 'TMDB'
      : 'TODO EL CATÁLOGO';

  const activeSvc = state.serviceFilter !== 'all' ? SERVICE_SLOTS.find((s) => s.id === state.serviceFilter) : null;
  const svcBadge = activeSvc ? ` · <span style="color:${activeSvc.color};font-weight:900;">${esc(activeSvc.label.toUpperCase())}</span>` : '';

  el.innerHTML = `
    <div class="topbar-brand">
      <div class="brand-row">
        <span class="brand-dot"></span>
        <span class="brand-word">SUPER TV</span>
        ${activeSvc ? `<span class="vesper-pill active" style="height:22px;padding:0 9px;font-size:10.5px;border-color:${activeSvc.color};color:${activeSvc.color};">${esc(activeSvc.label)}</span>` : ''}
        <span class="brand-clock" id="live-clock">${formatLiveClock()}</span>
      </div>
      <div class="brand-eyebrow">${secLabel} · ${srcLabel}${svcBadge}</div>
    </div>
    <div class="topbar-actions">
      <button class="vesper-pill" id="btn-hub">
        <span class="pill-icon">${ico('hub', 14)}</span> Servicios
      </button>
      <button class="vesper-pill" id="btn-source-picker">
        <span class="pill-icon">${ico('server', 14)}</span> ${srcLabel} ${ico('chev_down', 13)}
      </button>
      <button class="vesper-circle-btn" id="btn-search" title="Buscar (Ctrl+K)">
        ${ico('search', 16)}
      </button>
      ${!isKidsProfile()?`<button class="vesper-circle-btn" id="btn-agenda" aria-label="Agenda y avisos" title="Agenda y avisos"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 10a7 7 0 0 1 14 0v4l2 3H3l2-3zM10 20q2 3 4 0"/></svg></button>`:''}
      <button class="vesper-circle-btn" id="btn-settings" title="Configuración Vesper">
        ${ico('tune', 16)}
      </button>
      <button class="avatar-circle" id="btn-profile" title="Perfil: ${esc(profile.name)}" style="background:linear-gradient(135deg,${grad[0]},${grad[1]})">
        ${esc(profile.avatar)}
      </button>
    </div>
  `;

  document.getElementById('btn-hub')?.addEventListener('click', () => {
    state.modal = 'services_hub';
    loadServiceHubPreview(state.serviceHubIdx);
    renderModal();
  });
  document.getElementById('btn-source-picker')?.addEventListener('click', () => {
    state.modal = 'source_picker';
    renderModal();
  });
  document.getElementById('btn-search')?.addEventListener('click', openSearch);
  document.getElementById('btn-agenda')?.addEventListener('click',()=>{state.modal='agenda';renderModal();});
  document.getElementById('btn-settings')?.addEventListener('click', () => {
    state.modal = 'settings';
    renderModal();
  });
  document.getElementById('btn-profile')?.addEventListener('click', () => {
    state.modal = 'profiles';
    renderModal();
  });
}

function movieNotice(item: MediaItem, listed?: boolean | null) {
  if (isTmdbMovie(item)) {
    if (listed === false) return 'Solo en TMDB. No encontramos esta película en tus listas cargadas.';
    if (listed === null) return 'Ficha de TMDB. No hay listas de películas cargadas para comprobar su disponibilidad.';
    if (listed === true) return 'La película figura en tus listas, pero no se obtuvo una fuente de vídeo.';
  }
  return 'No se pudo obtener una fuente de vídeo. Vuelve a intentarlo.';
}

function isTmdbMovie(item: MediaItem) {
  return item.kind === 'movie' && item.source_id === 'tmdb_tercero' && !item.stream_url;
}

// Cache only within the current catalogue. null means no movie lists, undefined means unknown.
let listingSnapshot: CatalogSnapshot | null = null;
const listings = new Map<string, Promise<boolean | null | undefined>>();
function movieListing(item: MediaItem) {
  if (!IS_TAURI || !isTmdbMovie(item)) return Promise.resolve(undefined);
  if (listingSnapshot !== state.snapshot) {
    listingSnapshot = state.snapshot;
    listings.clear();
  }
  let lookup = listings.get(item.id);
  if (!lookup) {
    lookup = resolveWithDeadline(invoke<boolean | null>('movie_in_lists', { item })).catch(() => {
      if (listings.get(item.id) === lookup) listings.delete(item.id);
      return undefined;
    });
    listings.set(item.id, lookup);
  }
  return lookup;
}

function ratingList(items:MediaItem[]) {
  return groupTitles(items.filter(i=>i.kind!=='live' && scoreOf(i)>0))
    .map(group=>group.reduce((a,b)=>scoreOf(a)>=scoreOf(b)?a:b))
    .sort((a,b)=>scoreOf(b)-scoreOf(a)).slice(0,10);
}

type Opinion='like'|'skip';
let opinions=readProfileMap<Opinion>('opinions');
function homeSelection(items:MediaItem[]) {
  const seen=preferences.hide ? new Set(state.history.map(contentKey)) : null;
  return items.filter(item=>allowedForProfile(item) && opinions[contentKey(item)]!=='skip' && !seen?.has(contentKey(item)));
}
function collectionNames(){
  return readProfileMap<string>('collection');
}
function addToCollection(item:MediaItem) {
  const groups=collectionNames();
  const name=window.prompt('Nombre de la lista. Déjalo vacío para quitar el título de esta lista.',groups[item.id]||'');
  if(name===null)return;
  const label=name.trim().slice(0,40);
  if(label && !isInWatchlist(item.id))toggleWatchlist(item,true);
  if(label && !isInWatchlist(item.id))return;
  if(label)groups[item.id]=label;
  else delete groups[item.id];
  writeProfileMap('collection',groups,120);
  renderDetailOverlay();
  showToast(label?'Guardado en '+label:'Quitado de la lista personalizada');
}

function savedCollections(saved:MediaItem[]){
  const labels=collectionNames();
  const grouped=new Map<string,MediaItem[]>();
  for(const item of saved){
    const label=labels[item.id];
    if(!label||typeof label!=='string')continue;
    if(!grouped.has(label))grouped.set(label,[]);
    grouped.get(label)!.push(item);
  }
  return [...grouped].map(([label,items])=>renderRailHtml(label,items)).join('');
}

function profileSummary(){
  const log=Object.entries(readProfileMap<number>('watch_time')).filter(([,v])=>Number.isFinite(v)&&v>0);
  const seconds=log.reduce((sum,[,n])=>n+Number(n),0);
  return `<div class="profile-summary"><span>Tiempo visto <b>${fmtTime(seconds)}</b></span><span>Días con actividad <b>${log.length}</b></span><span>Me gusta <b>${Object.values(opinions).filter(v=>v==='like').length}</b></span>
    <button class="vesper-pill" id="reset-opinions">Restablecer gustos</button></div>`;
}
let unflushedSeconds=0;
let watchDay='';
const watchDateFormat = new Intl.DateTimeFormat('sv-SE');
function flushWatchTime(){
  if(unflushedSeconds<1 || !watchDay)return;
  const map=readProfileMap<number>('watch_time');
  map[watchDay]=(Number(map[watchDay])||0)+Math.floor(unflushedSeconds);
  writeProfileMap('watch_time',map,365);
  unflushedSeconds%=1;
}
function accountPlayback(st:PlayerStatus,previous?:number){
  if(previous==null||!st.playing||st.stalled||st.buffering||!frameReady()||state.playerIsLive)return;
  const delta=(st.position-previous)/(state.playerSpeed || 1);
  if(!(delta>0 && delta<2))return;
  const day=watchDateFormat.format();
  if(day!==watchDay){flushWatchTime();watchDay=day;}
  unflushedSeconds+=delta;
  if(unflushedSeconds>=30)flushWatchTime();
}

function renderHero() {
  const slot = document.getElementById('hero-slot');
  const snap = state.snapshot;
  if (!slot || !snap) return;
  const hero = state.section==='home'?homeSelection(visibleHeroItems(snap)):visibleHeroItems(snap);
  const heroItem = hero[state.heroIndex] || hero[0];
  const resume=heroItem&&state.section==='home'?state.watchProgress.find(w=>w.item_id===heroItem.id):null;
  if (heroItem && heroItem.tmdb_id && !state.heroLogos.has(heroItem.id)) {
    state.heroLogos.set(heroItem.id, '');
    invoke<string | null>('get_hero_logo', { tmdbId: heroItem.tmdb_id, kind: heroItem.kind })
      .then((u) => {
        if (u) {
          state.heroLogos.set(heroItem.id, u);
          const title = slot.querySelector('.hero-title');
          if (title && slot.dataset.heroId === heroItem.id) {
            const logo = document.createElement('img');
            logo.className = 'hero-logo';
            logo.src = cachedImg(u,440);
            logo.alt = heroItem.title;
            title.replaceWith(logo);
          }
        }
      })
      .catch(() => {});
  }

  let html = '';

  // 1. VesperHero
  if (heroItem) {
    const kind = heroItem.kind === 'series' ? 'SERIE' : 'PELÍCULA';
    const inList = isInWatchlist(heroItem.id);
    const heroLogo = state.heroLogos.get(heroItem.id) || '';
    // Cross-fade: keep the previous backdrop on top for a moment while the new one zooms in.
    const prevBg = slot.dataset.heroId && slot.dataset.heroId !== heroItem.id
      ? slot.querySelector<HTMLElement>('.hero-bg:not(.hero-bg-prev)')?.style.backgroundImage || '' : '';
    const upNext = hero.length > 1
      ? [1, 2, 3].map(k => (state.heroIndex + k) % hero.length).filter((v, i, a) => v !== state.heroIndex && a.indexOf(v) === i)
      : [];
    html += `
      <section class="vesper-hero hero-cinematic${preferences.energy ? ' hero-still' : ''}" style="--title-hue:${nameHue(heroItem.title)}">
        <div class="hero-bg hero-bg-enter" style="background-image:url('${backgroundUrl(heroItem.backdrop_url || heroItem.poster_url || '')}')"></div>
        ${prevBg ? `<div class="hero-bg hero-bg-prev" aria-hidden="true" style="background-image:${esc(prevBg)}"></div>` : ''}
        <div class="hero-vignette" aria-hidden="true"></div>
        <div class="hero-scrim-h"></div>
        <div class="hero-scrim-v"></div>
        <div class="hero-content">
          <div class="hero-chip-row">
            <span class="hero-service-chip">${ico('server', 12)} ${esc(heroItem.source_name)}</span>
            <span class="hero-on-supertv" id="hero-listing">${isTmdbMovie(heroItem) ? 'Ficha de TMDB' : 'En Super TV'}</span>
          </div>
          <div class="hero-eyebrow">${kind} · DESTACADO</div>
          ${heroLogo ? `<img src="${esc(cachedImg(heroLogo,440))}" alt="${esc(heroItem.title)}" class="hero-logo">` : `<h1 class="hero-title">${esc(heroItem.title)}</h1>`}
          <div class="hero-meta">
            ${heroItem.year ? `<span>${esc(heroItem.year)}</span>` : ''}
            ${heroItem.rating ? `<span class="hero-rating"><span>★</span> ${esc(heroItem.rating)}</span>` : ''}
            ${heroItem.group ? `<span>${esc(heroItem.group)}</span>` : ''}
          </div>
          ${heroItem.description ? `<p class="hero-desc">${esc(heroItem.description)}</p>` : ''}
          ${resume?`<div class="hero-resume"><progress aria-label="Progreso" max="${resume.duration_sec}" value="${resume.position_sec}"></progress> ${resume.episode?'T'+resume.season+' E'+resume.episode+' · ':''}${fmtTime(resume.position_sec)} / ${fmtTime(resume.duration_sec)}</div>`:''}
          <div class="hero-actions">
            <button class="btn-vesper-primary" id="hero-play">${ico('play', 16)} ${resume?'Continuar':'Reproducir'}</button>
            <button class="btn-vesper-outline" id="hero-info">${ico('info', 16)} Más información</button>
            <button class="btn-vesper-outline ${inList ? 'active' : ''}" id="hero-watchlist" data-list-id="${esc(heroItem.id)}" aria-pressed="${inList}">${ico(inList ? 'bookmark_fill' : 'bookmark', 15)} ${inList ? 'En Mi Lista' : 'Mi Lista'}</button>
          </div>
        </div>
        ${upNext.length ? `<div class="hero-upnext" role="group" aria-label="A continuación">
          <span class="hero-upnext-label">A continuación</span>
          ${upNext.map(i => { const it = hero[i]; const art = it.backdrop_url || it.poster_url || ''; return `<button type="button" class="hero-upnext-card" data-hero-idx="${i}" aria-label="Ver ${esc(it.title)}">${art ? `<img src="${esc(cachedImg(art, 300))}" alt="" loading="lazy" decoding="async">` : ''}<span>${esc(it.title)}</span></button>`; }).join('')}
        </div>` : ''}
        <div class="hero-dots">
          ${hero
            .map((_, i) => `<button type="button" aria-label="Destacado ${i + 1}" aria-pressed="${i === state.heroIndex}" class="hero-dot ${i === state.heroIndex ? 'active' : ''}" data-hero-idx="${i}"></button>`)
            .join('')}
        </div>
      </section>
    `;
  }

  slot.dataset.heroId = heroItem?.id || '';
  slot.innerHTML = html;
  // Bind Hero actions
  if (heroItem) {
    if (!resume && isTmdbMovie(heroItem)) {
      const label = document.getElementById('hero-listing');
      const play = document.getElementById('hero-play');
      void movieListing(heroItem).then(result => {
        if (!label || !play || slot.dataset.heroId !== heroItem.id) return;
        if (result === false || result === null) {
          label.textContent = result === false ? 'Solo en TMDB · Sin coincidencias en tus listas' : 'Sin listas de películas cargadas';
          label.classList.add('listing-notice');
          play.innerHTML = ico('search', 16) + ' Buscar vídeo';
        } else if (result === true) label.textContent = 'En tus listas';
      });
    }
    document.getElementById('hero-play')?.addEventListener('click', () => {
      const card=resume&&Array.from(document.querySelectorAll<HTMLElement>('[data-resume-id]')).find(c=>c.dataset.resumeId===resume.item_id);
      if(card)card.click();
      else void playMediaItem(heroItem);
    });
    document.getElementById('hero-info')?.addEventListener('click', () => openDetail(heroItem));
    document.getElementById('hero-watchlist')?.addEventListener('click', () => toggleWatchlist(heroItem, true));
  }
  slot.querySelectorAll<HTMLElement>('[data-hero-idx]').forEach((dot) => {
    dot.addEventListener('click', () => {
      state.heroIndex = Number(dot.dataset.heroIdx || 0);
      const focused = document.activeElement === dot;
      renderHero();
      if (focused) slot.querySelector<HTMLElement>('.hero-dot.active')?.focus({ preventScroll: true });
    });
  });

}

function renderStage() {
  const stage = document.getElementById('stage');
  if (!stage) return;
  gridObserver?.disconnect();
  gridObserver = null;
  posterObservers.get(stage)?.disconnect();

  if (state.loading) {
    stage.innerHTML = `
      <div style="height:100%;display:flex;align-items:center;justify-content:center;">
        <div class="vesper-glass" style="padding:28px 40px;border-radius:24px;text-align:center;">
          <div class="spinner"></div>
          <div style="font-size:18px;font-weight:800;margin-bottom:6px;">Cargando tu catálogo...</div>
          <div style="font-size:13px;color:var(--muted);">Conectando StarLatino, Magis TV, TMDB y TV en vivo con motor Rust nativo.</div>
        </div>
      </div>`;
    return;
  }

  if (state.section === 'live') {
    renderLiveTvStage(stage);
    return;
  }

  if (state.section === 'history') {
    const items = state.history.filter(allowedForProfile);
    const saved = state.watchlist.filter(allowedForProfile);
    stage.innerHTML = `
      <div style="padding:24px 44px;">
        <div style="display:flex;justify-content:space-between;align-items:flex-end;gap:18px;margin-bottom:20px;">
          <div>
            <div style="font-size:10px;font-weight:800;letter-spacing:2px;color:var(--accent);margin-bottom:6px;">CONTINUAR VIENDO</div>
            <div style="font-size:32px;font-weight:800;">Historial y Mi Lista</div>
          </div>
          <button class="rail-clear-btn" id="clear-history-btn" ${items.length ? '' : 'disabled'}>${ico('trash', 14)} Borrar historial</button>
        </div>
        ${profileSummary()}
        ${items.length ? renderRailHtml('Visto recientemente', items, { historyDelete: true }) : '<div class="rail-empty-note">Todavía no hay títulos en el historial.</div>'}
        ${savedCollections(saved)}
        ${saved.length ? renderRailHtml('Mi Lista', saved) : '<div class="rail-empty-note">Mi Lista está vacía. Usa el marcador de una película o serie para guardarla aquí.</div>'}
      </div>`;
    bindRailClicks(stage, [...items, ...saved]);
    bindHistoryRemoveButtons(stage);
    document.getElementById('reset-opinions')?.addEventListener('click',()=>{
      opinions={};writeProfileMap('opinions',opinions);void loadRecommendations();renderStage();
    });
    document.getElementById('clear-history-btn')?.addEventListener('click', clearHistory);
    return;
  }

  const snap = state.snapshot;
  if (!snap || catalogErrorSection === state.section) {
    stage.innerHTML = `<section class="catalog-retry" role="status">
      <h2>No se pudo cargar esta sección</h2>
      <p>Comprueba la conexión o prueba con otra fuente.</p>
      <button class="btn-vesper-primary" id="catalog-retry">Reintentar</button>
    </section>`;
    document.getElementById('catalog-retry')?.addEventListener('click', () => {
      showStageSkeleton();
      if (!snap) void reloadInitialCatalog();
      else void refreshCatalogView();
    });
    return;
  }

  const bgEl = document.getElementById('global-backdrop');
  if (bgEl) bgEl.style.backgroundImage = state.customWallpaper ? `url('${state.customWallpaper}')` : '';
  let html = '<div id="hero-slot"></div>';

  // 2.5 "Seguir viendo" (SQLite per-profile exact resume row!)
  if (state.section === 'home' && state.watchProgress.length > 0) {
    html += `
      <section class="vesper-rail resume-rail">
        <div class="rail-header">
          <h2 class="rail-title">Seguir viendo</h2>
          <button class="rail-clear-btn" id="clear-watch-progress-btn">${ico('trash', 14)} Borrar todo</button>
        </div>
        <div class="rail-scroller">
          ${state.watchProgress
            .map((wp) => {
              const pct = wp.duration_sec > 0 ? Math.min(100, Math.round((wp.position_sec / wp.duration_sec) * 100)) : 0;
              const epBadge = wp.season > 0 && wp.episode > 0 ? `T${wp.season}E${wp.episode} · ` : '';
              return `
                <div class="vesper-card" data-resume-id="${esc(wp.item_id)}">
                  <div class="card-poster-box" tabindex="0" role="button" aria-label="Continuar ${esc(wp.title)}">
                    ${wp.poster_url ? `<img src="${esc(cachedImg(wp.poster_url))}" alt="${esc(wp.title)}" loading="lazy" data-image-fallback="hide">` : `<div style="height:100%;display:flex;align-items:center;justify-content:center;color:rgba(255,255,255,0.22);">${ico('movie', 32)}</div>`}
                    <span class="card-kind-pill">${epBadge}${fmtTime(wp.position_sec)}</span>
                    <div class="resume-bar-wrap"><div class="resume-bar-fill" style="width:${pct}%;"></div></div>
                  </div>
                  <button type="button" class="card-remove-btn" data-watch-remove="${esc(wp.item_id)}" title="Quitar de Seguir viendo" aria-label="Quitar ${esc(wp.title)} de Seguir viendo">${ico('close', 13)}</button>
                  <div class="card-title">${esc(wp.title)}</div>
                  <div class="card-sub">Continuar en ${fmtTime(wp.position_sec)}</div>
                </div>`;
            })
            .join('')}
        </div>
      </section>`;
  }

  // 2. VesperServiceRail (exact frosted glass brand cards)
  html += `
    <div class="service-rail-wrap">
      <div class="service-rail">
        ${SERVICE_SLOTS.map(
          (s) => `
          <button class="service-card ${s.id === 'all' ? 'is-all' : ''} ${state.serviceFilter === s.id ? 'active' : ''}" data-service="${s.id}" title="${esc(s.label)}">
            ${
              s.logo
                ? `<img src="${s.logo}" alt="${esc(s.label)}" loading="lazy" data-image-fallback="brand"><span class="brand-fallback" style="display:none;color:${s.color}">${esc(s.label)}</span>`
                : `<span class="brand-fallback" style="color:${s.color}">⊞ Todo</span>`
            }
          </button>`
        ).join('')}
      </div>
      <button class="vesper-circle-btn" id="btn-open-hub-rail" title="Configurar servicios">${ico('tune', 15)}</button>
    </div>
  `;

  if (state.serviceFilter !== 'all') {
    const svc = SERVICE_SLOTS.find((s) => s.id === state.serviceFilter);
    if (svc) {
      html += `
        <div class="active-platform-banner" style="margin:12px 32px 6px;padding:12px 18px;border-radius:14px;background:rgba(255,255,255,0.05);border:1px solid ${svc.color}55;display:flex;align-items:center;justify-content:space-between;gap:14px;">
          <div style="display:flex;align-items:center;gap:14px;">
            ${svc.logo ? `<img src="${svc.logo}" alt="${esc(svc.label)}" style="height:26px;object-fit:contain;">` : `<span style="font-size:18px;font-weight:900;color:${svc.color};">${esc(svc.label)}</span>`}
            <div>
              <div style="font-size:15px;font-weight:800;">Catálogo de ${esc(svc.label)}</div>
              <div style="font-size:11.5px;color:var(--muted);">Mostrando películas y series disponibles en ${esc(svc.label)}</div>
            </div>
          </div>
          <button class="vesper-pill" id="btn-clear-service" style="height:32px;font-size:12px;">← Ver todas las plataformas</button>
        </div>`;
    }
  }

  const filterable = state.section === 'movies' || state.section === 'series';
  if (filterable) {
    html += catalogFilterBarHtml(snap.rows);
    lastCatalogItems = snap.rows.flatMap(r => r.items);
  }

  // El historial tiene su propia sección. En Inicio solo se reanuda desde el progreso guardado.
  const allItems: MediaItem[] = [];
  if (state.section === 'home') {
    const fresh = newEpisodeItems();
    if (fresh.length) {
      html += renderRailHtml('Nuevos episodios', fresh);
      allItems.push(...fresh);
    }
  }
  if(state.section==='home'){
    const top=ratingList(homeSelection(snap.rows.flatMap(row=>row.items)));
    if(top.length>=10){
      html+=renderRailHtml('Top 10 por puntuación',top,{ranked:true});
      allItems.push(...top);
    }
  }
  if (state.section === 'home' && recoProfile === state.activeProfileId) {
    for (const row of recoRows) {
      html += renderRailHtml(`Porque viste ${row.seed_title}`, homeSelection(row.items));
      allItems.push(...row.items);
    }
  }
  const isMegaGrid = state.section === 'anime' || state.section === 'kids';
  if (isMegaGrid) {
    const secHeading = state.section === 'anime' ? 'Catálogo Completo de Anime' : 'Catálogo Completo Kids';
    const remaining = Math.max(0, state.gridTotal - state.gridItems.length);
    html += `
      <section class="mega-grid-section">
        <div class="rail-header" style="padding-left:0;padding-right:0;margin-bottom:10px;">
          <div class="rail-title">${secHeading}</div>
          <div id="mega-grid-count" style="font-size:11.5px;font-weight:700;color:var(--muted);">Mostrando ${state.gridItems.length} de ${state.gridTotal} títulos</div>
        </div>
        <div class="catalog-mega-grid" id="mega-grid-cards">
          ${state.gridItems.map((it) => renderGridCardHtml(it)).join('')}
        </div>
        <div class="mega-grid-more-wrap" id="mega-grid-more-wrap">
          ${
            remaining > 0
              ? `<button class="btn-vesper-primary" id="grid-load-more" style="height:40px;padding:0 26px;font-size:13px;">Ver más (+100) · quedan ${remaining}</button>`
              : `<div style="font-size:12px;color:var(--muted);">Mostrando todos los ${state.gridTotal} títulos disponibles</div>`
          }
        </div>
      </section>`;
    allItems.push(...state.gridItems);
  } else {
    if (state.section === 'home' && state.stremioRows.length > 0) {
      for (const srow of state.stremioRows) {
        html += renderRailHtml(srow.title, srow.items);
        allItems.push(...srow.items);
      }
    }
    const filtered = filterable && catalogFilterActive() ? filteredCatalog(snap.rows) : null;
    if (filtered) {
      html += `
      <section class="mega-grid-section cf-results">
        <div class="rail-header" style="padding-left:0;padding-right:0;margin-bottom:10px;">
          <div class="rail-title">Resultados</div>
          <div style="font-size:11.5px;font-weight:700;color:var(--muted);">${filtered.length} ${filtered.length === 1 ? 'título' : 'títulos'}</div>
        </div>
        ${filtered.length
          ? `<div class="catalog-mega-grid">${filtered.map((it) => renderGridCardHtml(it)).join('')}</div>`
          : '<div class="rail-empty-note">Ningún título coincide con estos filtros. Prueba a quitar alguno.</div>'}
      </section>`;
      allItems.push(...filtered);
    } else {
      for (const row of snap.rows) {
        html += renderRailHtml(row.title, state.section==='home'?homeSelection(row.items):row.items);
        allItems.push(...row.items);
      }
    }
  }

  stage.innerHTML = html;
  renderHero();

  // Bind "Seguir viendo" SQLite resume cards (instant direct open OR fresh episode/movie resolve with native libmpv startSec!)
  stage.querySelectorAll<HTMLElement>('[data-resume-id]').forEach((card) => {
    card.addEventListener('click', async () => {
      const id = card.dataset.resumeId || '';
      const wp = state.watchProgress.find((w) => w.item_id === id);
      if (!wp) return;
      try {
        const parsed = JSON.parse(wp.item_json) as MediaItem & {
          _lastServer?: StreamServer | null;
          _lastEpisode?: SeriesEpisode | null;
          _lastTitle?: string;
          _lastSubtitle?: string;
        };
        if (!isSavedTitle(parsed) || !allowedForProfile(parsed)) {
          showToast('Este título no está disponible en el perfil actual.');
          return;
        }
        const srvUrl = parsed._lastServer?.stream_url || '';
        const isLiveDirect =
          srvUrl.startsWith('http') && !srvUrl.includes('127.0.0.1') && !srvUrl.includes('localhost');
        if (isLiveDirect && parsed._lastServer) {
          requestId++;
          state.playerCurrentItem = parsed;
          state.playerCurrentEpisode = parsed._lastEpisode || null;
          state.playerSeries = state.playerCurrentEpisode ? parsed : null;
          state.playerEpisodeList = [];
          state.autoNextCountdown = 0;
          state.autoNextCancelled = false;
          showToast(`Reanudando ${wp.title} en ${fmtTime(resumePosition(wp.position_sec))}...`);
          const opening = openFullscreenPlayer({
            title: parsed._lastTitle || wp.title,
            subtitle: parsed._lastSubtitle || parsed.source_name,
            servers: [parsed._lastServer],
            isLive: false,
            startSec: resumePosition(wp.position_sec),
          });
          void hydratePlayerEpisodes();
          await opening;
          return;
        }
        // If it's a series episode whose previous URL was ephemeral localhost, re-resolve the exact episode!
        if (parsed._lastEpisode) {
          await playEpisode(parsed, parsed._lastEpisode, resumePosition(wp.position_sec));
          return;
        }
        // If it's a series without _lastEpisode saved (legacy row), open its detail so user picks the episode
        if (parsed.kind === 'series') {
          openDetail(parsed);
          return;
        }
        playMediaItem(parsed, resumePosition(wp.position_sec));
      } catch {
        showToast('No se pudo leer el progreso. Abre el título desde el catálogo.');
      }
    });
  });
  stage.querySelectorAll<HTMLElement>('[data-watch-remove]').forEach((btn) => {
    btn.addEventListener('mousedown', (e) => e.stopPropagation());
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.watchRemove || '';
      if (id) void deleteWatchProgressItem(id);
    });
  });
  document.getElementById('clear-watch-progress-btn')?.addEventListener('click', () => {
    void clearAllWatchProgress();
  });

  // Bind Service Rail
  stage.querySelectorAll<HTMLElement>('[data-service]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.serviceFilter = btn.dataset.service || 'all';
      refreshCatalogView();
    });
  });
  bindCatalogFilters(stage);
  document.getElementById('btn-clear-service')?.addEventListener('click', () => {
    state.serviceFilter = 'all';
    refreshCatalogView();
  });
  document.getElementById('btn-open-hub-rail')?.addEventListener('click', () => {
    state.modal = 'services_hub';
    loadServiceHubPreview(state.serviceHubIdx);
    renderModal();
  });

  bindRailClicks(stage, allItems);

  const loadMoreBtn = document.getElementById('grid-load-more');
  if (loadMoreBtn) {
    loadMoreBtn.addEventListener('click', () => void loadMoreSectionGrid());
    if (typeof IntersectionObserver === 'undefined') return;
    gridObserver = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          void loadMoreSectionGrid();
        }
      },
      { root: stage, rootMargin: '280px' }
    );
    gridObserver.observe(loadMoreBtn);
  }
}

interface CatalogFilter { cat: string; decade: string; rating: number; working: boolean }
const catalogFilters: Record<string, CatalogFilter> = {};
const healthTiers = new Map<string, number>();
let healthLoading = false;

function currentCatalogFilter(): CatalogFilter {
  return (catalogFilters[state.section] ??= { cat: '', decade: '', rating: 0, working: false });
}

function catalogFilterActive(): boolean {
  const f = currentCatalogFilter();
  return !!(f.cat || f.decade || f.rating || f.working);
}

function itemYearNum(item: MediaItem): number {
  const y = Number(String(item.year || '').slice(0, 4));
  return Number.isFinite(y) && y > 1800 ? y : 0;
}

function decadeMatches(year: number, decade: string): boolean {
  if (!decade) return true;
  if (!year) return false;
  if (decade === 'old') return year < 2000;
  const start = Number(decade);
  return year >= start && year < start + 10;
}

/** Items of the section that pass the filters, without duplicates; working titles first. */
function filteredCatalog(rows: { title: string; items: MediaItem[] }[]): MediaItem[] {
  const f = currentCatalogFilter();
  const seen = new Set<string>();
  const out: MediaItem[] = [];
  for (const row of rows) {
    if (f.cat && row.title !== f.cat) continue;
    for (const item of row.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      if (!decadeMatches(itemYearNum(item), f.decade)) continue;
      if (f.rating && !(parseFloat(item.rating || '') >= f.rating)) continue;
      if (f.working && healthTiers.get(item.id) === 2) continue;
      out.push(item);
    }
  }
  if (f.working) out.sort((a, b) => Number(healthTiers.get(b.id) === 1) - Number(healthTiers.get(a.id) === 1));
  return out;
}

function catalogFilterBarHtml(rows: { title: string }[]): string {
  const f = currentCatalogFilter();
  const opt = (value: string, label: string, current: string) =>
    `<option value="${esc(value)}"${value === current ? ' selected' : ''}>${esc(label)}</option>`;
  const cats = [...new Set(rows.map(r => r.title))];
  const decades: [string, string][] = [['', 'Cualquier año'], ['2020', '2020s'], ['2010', '2010s'], ['2000', '2000s'], ['old', 'Antes de 2000']];
  const ratings: [string, string][] = [['0', 'Cualquier nota'], ['6', '6 o más'], ['7', '7 o más'], ['8', '8 o más']];
  return `
    <div class="catalog-filters" role="group" aria-label="Filtros">
      <select class="cf-select" data-cf="cat" aria-label="Categoría">${opt('', 'Todas las categorías', f.cat)}${cats.map(c => opt(c, c, f.cat)).join('')}</select>
      <select class="cf-select" data-cf="decade" aria-label="Año">${decades.map(([v, l]) => opt(v, l, f.decade)).join('')}</select>
      <select class="cf-select" data-cf="rating" aria-label="Valoración">${ratings.map(([v, l]) => opt(v, l, String(f.rating))).join('')}</select>
      <button type="button" class="off-chip cf-working ${f.working ? 'active' : ''}" data-cf="working" aria-pressed="${f.working}" title="Oculta los títulos cuya fuente falló hace poco y muestra primero los comprobados">Solo que funcionan</button>
      ${catalogFilterActive() ? '<button type="button" class="vesper-pill cf-clear" data-cf="clear">Quitar filtros</button>' : ''}
    </div>`;
}

/** Asks the backend which titles have working or failing sources, then re-renders once. */
async function loadHealthTiers(items: MediaItem[]) {
  const missing = items.filter(i => !healthTiers.has(i.id)).slice(0, 3000);
  if (!missing.length || healthLoading || !IS_TAURI) return;
  healthLoading = true;
  try {
    const tiers = await invoke<number[]>('title_health_tiers', { items: missing });
    missing.forEach((item, i) => healthTiers.set(item.id, tiers[i] ?? 0));
  } catch {
    missing.forEach(item => healthTiers.set(item.id, 0));
  } finally {
    healthLoading = false;
  }
  if (!state.playerOpen && !state.detailItem) renderStage();
}

function bindCatalogFilters(root: HTMLElement) {
  root.querySelectorAll<HTMLSelectElement>('select[data-cf]').forEach((sel) => {
    sel.addEventListener('change', () => {
      const f = currentCatalogFilter();
      if (sel.dataset.cf === 'cat') f.cat = sel.value;
      else if (sel.dataset.cf === 'decade') f.decade = sel.value;
      else if (sel.dataset.cf === 'rating') f.rating = Number(sel.value) || 0;
      renderStage();
    });
  });
  root.querySelectorAll<HTMLElement>('[data-cf="working"]').forEach((el) => el.addEventListener('click', () => {
    const f = currentCatalogFilter();
    f.working = !f.working;
    renderStage();
    if (f.working) void loadHealthTiers(lastCatalogItems);
  }));
  root.querySelectorAll<HTMLElement>('[data-cf="clear"]').forEach((el) => el.addEventListener('click', () => {
    catalogFilters[state.section] = { cat: '', decade: '', rating: 0, working: false };
    renderStage();
  }));
}

let lastCatalogItems: MediaItem[] = [];
function renderRailHtml(title: string, items: MediaItem[], opts: { historyDelete?: boolean; ranked?:boolean } = {}): string {
  if (!items.length) return '';
  return `
    <section class="vesper-rail" data-rail-title="${esc(title)}">
      <div class="rail-header">
        <div class="rail-title">${esc(title)}</div>
        <div class="rail-header-actions">
          <button class="rail-nav-btn" data-rail-scroll="-1" aria-label="Desplazar izquierda" title="Desplazar izquierda">‹</button>
          <button class="rail-nav-btn" data-rail-scroll="1" aria-label="Desplazar derecha" title="Desplazar derecha">›</button>
          <button class="rail-see-more" data-rail-more="${esc(title)}" title="Abrir buscador con toda esta fila">Ver más →</button>
        </div>
      </div>
      <div class="rail-scroller">
        ${items
          .map(
            (it,index) => `
          <div class="vesper-card" data-item-id="${esc(it.id)}">
            <div class="card-art">
              ${opts.ranked?`<span class="top-rank">${index+1}</span>`:''}
              <div class="card-poster-box" ${it.poster_url ? '' : 'data-missing-poster'} tabindex="0" role="button" aria-label="${esc(it.title)} · ${esc(it.source_name)}" data-p-title="${esc(it.title)}" data-p-year="${esc(it.year || '')}" data-p-kind="${esc(it.kind)}">
                ${it.poster_url ? `<img class="poster-img-auto" src="${esc(cachedImg(it.poster_url))}" alt="${esc(it.title)}" loading="lazy" decoding="async">` : `<div class="poster-fallback-box">${ico('movie', 26)}<span>${esc(it.title)}</span></div>`}
                <span class="card-kind-pill ${it.kind === 'live' ? 'live' : ''}">${it.kind === 'series' ? 'SERIE' : it.kind === 'live' ? 'EN VIVO' : 'PELÍCULA'}</span>
                ${!opts.historyDelete && it.rating ? `<span class="card-rating-pill">★ ${esc(it.rating)}</span>` : ''}
              </div>
              ${quickListButton(it)}
            </div>
            ${opts.historyDelete ? `<button type="button" class="card-remove-btn" data-history-remove="${esc(it.id)}" title="Quitar del historial" aria-label="Quitar ${esc(it.title)} del historial">${ico('close', 13)}</button>` : ''}
            <div class="card-title">${esc(it.title)}</div>
            <div class="card-sub-row">
              <span class="card-sub">${it.kind === 'series' ? 'Serie' : it.kind === 'live' ? 'En vivo' : 'Película'}${it.year ? ` · ${esc(it.year)}` : ''}</span>
              <span class="provider-micro-tag">${esc(providerShortLabel(it))}</span>
            </div>
          </div>`
          )
          .join('')}
      </div>
    </section>
  `;
}

function bindHistoryRemoveButtons(root: HTMLElement) {
  root.querySelectorAll<HTMLElement>('[data-history-remove]').forEach((btn) => {
    btn.addEventListener('mousedown', (e) => e.stopPropagation());
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.historyRemove || '';
      if (id) removeFromHistory(id);
    });
  });
}

const posterRecoveryCache = new Map<string, {url: string | null; expires: number}>();
const posterObservers = new WeakMap<HTMLElement, IntersectionObserver>();
const pendingPosters = new Map<string, Set<HTMLElement>>();
const posterQueue: HTMLElement[] = [];
let posterRecoveryInFlight = 0;

async function triggerPosterRecovery(box: HTMLElement) {
  if (box.dataset.pRecovered === '1') return;
  box.dataset.pRecovered = '1';
  const title = box.dataset.pTitle || '';
  const year = box.dataset.pYear || null;
  const kind = box.dataset.pKind || 'movie';
  if (!title) return;
  const key = JSON.stringify([kind, year, title.toLowerCase()]);
  const applyUrl = (box: HTMLElement, u: string | null) => {
    if (!box.isConnected) return;
    if (u) {
      let img = box.querySelector('img');
      if (!img) {
        box.querySelector('.poster-fallback-box')?.remove();
        img = document.createElement('img');
        img.alt = title;
        box.prepend(img);
      }
      img.style.display = '';
      img.src = cachedImg(u);
    } else if (!box.querySelector('.poster-fallback-box')) {
      box.querySelector('img')?.remove();
      const fb = document.createElement('div');
      fb.className = 'poster-fallback-box';
      fb.innerHTML = `${ico('movie', 26)}<span>${esc(title)}</span>`;
      box.prepend(fb);
    }
  };
  const cached = posterRecoveryCache.get(key);
  if (cached && cached.expires > Date.now()) return applyUrl(box, cached.url);
  const pending = pendingPosters.get(key);
  if (pending) {
    pending.add(box);
    return;
  }
  if (posterRecoveryInFlight >= 4) {
    posterQueue.push(box);
    return;
  }
  const boxes = new Set([box]);
  pendingPosters.set(key, boxes);
  posterRecoveryInFlight++;
  try {
    const url = await invoke<string | null>('recover_missing_poster', { title, year, kind });
    if (posterRecoveryCache.size >= 512) posterRecoveryCache.delete(posterRecoveryCache.keys().next().value!);
    posterRecoveryCache.set(key, {url, expires: url ? Infinity : Date.now() + 60000});
    for (const target of boxes) applyUrl(target, url);
  } catch {
    for (const target of boxes) applyUrl(target, null);
  } finally {
    pendingPosters.delete(key);
    posterRecoveryInFlight--;
    while (posterRecoveryInFlight < 4 && posterQueue.length) {
      const next = posterQueue.shift()!;
      if (!next.isConnected) continue;
      delete next.dataset.pRecovered;
      void triggerPosterRecovery(next);
    }
  }
}

/**
 * Lazy loading only fetches posters near the viewport, so cards to the right of a rail
 * pop in while scrolling. When the app is idle, ask for the next posters of every rail
 * in small batches (the native cache dedupes and stores them) so they are ready first.
 */
let posterWarmGen = 0;
function warmRailPosters(root: HTMLElement | DocumentFragment) {
  if (preferences.energy || typeof window.requestIdleCallback !== 'function') return;
  const gen = ++posterWarmGen;
  const queue: HTMLImageElement[] = [];
  root.querySelectorAll<HTMLElement>('.rail-scroller').forEach((rail) => {
    const imgs = rail.querySelectorAll<HTMLImageElement>('img.poster-img-auto[loading="lazy"]');
    for (let i = 0; i < Math.min(imgs.length, 18); i++) queue.push(imgs[i]);
  });
  const MAX = 180;
  queue.splice(MAX);
  const step = (deadline: IdleDeadline) => {
    if (gen !== posterWarmGen) return; // a newer render took over
    let n = 0;
    while (queue.length && n < 12 && (deadline.timeRemaining() > 2 || deadline.didTimeout)) {
      const img = queue.shift()!;
      if (img.isConnected && !img.complete) img.loading = 'eager';
      n++;
    }
    if (queue.length) window.requestIdleCallback(step, { timeout: 1500 });
  };
  window.requestIdleCallback(step, { timeout: 1500 });
}

function bindRailClicks(root: HTMLElement | DocumentFragment, pool: MediaItem[]) {
  const missing = root.querySelectorAll<HTMLElement>('[data-missing-poster]');
  if (missing.length && typeof IntersectionObserver !== 'undefined') {
    const owner = root.nodeType === 11 ? document.getElementById('stage') : root as HTMLElement;
    const observer = (owner && posterObservers.get(owner)) || new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        if (entry.target.isConnected) void triggerPosterRecovery(entry.target as HTMLElement);
      }
    }, {rootMargin: '240px'});
    if (owner) posterObservers.set(owner, observer);
    missing.forEach(box => observer.observe(box));
  } else {
    missing.forEach(box => void triggerPosterRecovery(box));
  }
  root.querySelectorAll<HTMLImageElement>('.card-poster-box img.poster-img-auto').forEach((img) => {
    img.addEventListener('error', () => {
      const box = img.closest<HTMLElement>('.card-poster-box');
      if (box?.isConnected) void triggerPosterRecovery(box);
    }, { once: true });
  });
  warmRailPosters(root);
  const byId = new Map(pool.map((i) => [i.id, i]));
  let draggedRecently = false;

  // Touch-like click-and-drag horizontal scrolling (zero visible horizontal scrollbar!)
  root.querySelectorAll<HTMLElement>('.rail-scroller, .service-rail').forEach((scroller) => {
    scroller.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return;
      const startX = event.pageX;
      const startScroll = scroller.scrollLeft;
      let moved = false;
      const move = (e: MouseEvent) => {
        const dx = e.pageX - startX;
        if (Math.abs(dx) > 6) moved = true;
        if (!moved) return;
        scroller.classList.add('dragging');
        scroller.scrollLeft = startScroll - dx;
      };
      const finish = () => {
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', finish);
        window.removeEventListener('blur', finish);
        scroller.classList.remove('dragging');
        if (moved) {
          draggedRecently = true;
          setTimeout(() => { draggedRecently = false; }, 60);
        }
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', finish);
      window.addEventListener('blur', finish);
    });
  });

  root.querySelectorAll<HTMLElement>('[data-rail-scroll]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const rail = btn.closest('.vesper-rail');
      const scroller = rail?.querySelector<HTMLElement>('.rail-scroller');
      if (!scroller) return;
      const dir = Number(btn.dataset.railScroll || 1);
      scroller.scrollBy({ left: dir * Math.max(360, scroller.clientWidth * 0.78), behavior: 'smooth' });
    });
  });

  root.querySelectorAll<HTMLElement>('[data-rail-more]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const rowTitle = btn.dataset.railMore || '';
      if (!rowTitle) return;
      const rail = btn.closest('.vesper-rail');
      const cardIds = Array.from(rail?.querySelectorAll<HTMLElement>('[data-item-id]') || [])
        .map((c) => byId.get(c.dataset.itemId || ''))
        .filter((x): x is MediaItem => Boolean(x));
      openRowExplorer(rowTitle, cardIds);
    });
  });

  root.querySelectorAll<HTMLElement>('[data-item-id]').forEach((card) => {
    card.addEventListener('click', (event) => {
      if (draggedRecently) return;
      const it = byId.get(card.dataset.itemId || '');
      if (!it) return;
      if ((event?.target as Element | null)?.closest('[data-quick-list]')) {
        event.stopPropagation();
        toggleWatchlist(it, true);
        return;
      }
      openDetail(it);
    });
  });
}

const LIVE_PAGE_SIZE = 60;
function renderChannelRows(channels: MediaItem[], start: number, end: number) {
  const active = state.liveActiveChannel;
  return channels.slice(start, end).map((ch, offset) => {
    const idx = start + offset;
    const isCur = active?.id === ch.id && active?.title === ch.title;
    const isFav = state.liveFavorites.has(ch.id);
    const isAlive = state.liveAliveIds.has(ch.id);
    const isDead = state.liveDeadIds.has(ch.id);
    const dot = isAlive
      ? '<span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:#4ADE80;margin-right:5px;" title="Activo"></span>'
      : isDead
      ? '<span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:#F87171;margin-right:5px;" title="Caído"></span>'
      : '';
    const epgRow = state.liveEpg[ch.title];
    const subLine = epgRow ? `${epgRow.now_start} · ${epgRow.now_title}` : ch.group || 'TV en vivo';
    return `
      <div class="live-row ${isCur ? 'active' : ''}" data-ch-idx="${idx}">
        <div class="live-row-num">${(idx + 1).toString().padStart(3, '0')}</div>
        <div class="live-ch-logo">${ch.poster_url ? `<img src="${esc(cachedImg(ch.poster_url))}" loading="lazy" data-image-fallback="hide">` : channelBadge(ch.title)}</div>
        <div class="live-row-info" role="button" tabindex="0">
          <div class="live-row-name">${dot}${isCur ? '▶ ' : ''}${esc(ch.title)}</div>
          <div class="live-row-group">${esc(subLine)}</div>
          ${epgRow && liveGuide?`<div class="program-pair"><span>${esc(epgRow.now_start)} – ${esc(epgRow.now_end)}${programBar(epgRow)}</span><span>${esc(epgRow.next_start||'')} ${esc(epgRow.next_title||'Sin datos')}</span></div>`:''}
        </div>
        <button class="live-fav-btn" aria-label="Favorito · ${esc(ch.title)}" aria-pressed="${isFav}" data-fav-id="${esc(ch.id)}">${isFav ? '★' : '☆'}</button>
      </div>`;
  }).join('');
}

function renderLiveTvStage(stage: HTMLElement) {
  const previousList = stage.querySelector<HTMLElement>('.live-list');
  const filter = JSON.stringify([state.liveCatId, state.liveShowCats, state.liveGroupFilter,
    state.liveSearch, state.liveOnlyFavs, state.liveHideDead]);
  const prevScrollTop = previousList?.dataset.filter === filter ? previousList.scrollTop : 0;
  const cats = state.snapshot?.live_categories || [];
  const filtered = getFilteredLiveChannels();
  // Preserve enough rows for the current viewport after a tune or guide update.
  const rowHeight = previousList?.querySelector<HTMLElement>('.live-row')?.offsetHeight || 66;
  let rendered = Math.min(filtered.length, LIVE_PAGE_SIZE + Math.ceil(prevScrollTop / rowHeight));
  const active = state.liveActiveChannel;

  const listMessage = categoryLoading ? 'Cargando canales…' : categoryError ||
    (!cats.length && !state.liveChannels.length ? 'No hay listas de canales disponibles.' :
     !state.liveChannels.length ? 'Esta lista no tiene canales.' :
     !filtered.length ? 'Sin canales para estos filtros.' : '');
  const statusHtml = state.liveError
    ? `<div class="player-center-card" style="position:absolute;">
        <div style="color:var(--danger);font-weight:800;margin-bottom:8px;">⚠ ${esc(state.liveError)}</div>
        <button class="btn-vesper-primary" id="live-retry-btn" style="height:36px;padding:0 16px;font-size:12px;">Reintentar</button>
      </div>`
    : state.liveResolving && active
    ? `<div class="player-center-card" style="position:absolute;">
        <div class="spinner" style="margin:0 auto 10px;"></div>
        <div style="font-size:14px;font-weight:700;">Conectando ${esc(active.title)}...</div>
      </div>`
    : !active
    ? `<div class="player-center-card" style="position:absolute;">
        <div style="font-size:15px;font-weight:700;">${esc(listMessage || 'Selecciona un canal a la derecha')}</div>
      </div>`
    : '';

  const sidebarHtml = `
        <div id="live-history">${liveHistoryHtml()}</div>
        <div class="live-toolbar">
          <button class="live-tool-btn ${state.liveShowSearch ? 'active' : ''}" id="lt-search" title="Buscar canal">${ico('search', 16)}</button>
          <button class="live-tool-btn ${state.liveOnlyFavs ? 'active' : ''}" id="lt-fav" title="Solo favoritos">${ico('star', 16)}</button>
          <button class="live-tool-btn" id="lt-add" title="Agregar lista M3U">${ico('plus_circle', 16)}</button>
          <button class="live-tool-btn ${state.liveShowCats ? 'active' : ''}" id="lt-cats" title="Categorías y grupos">${ico('tune', 16)}</button>
          <button class="live-tool-btn ${state.liveScanning ? 'active' : ''}" id="lt-scan" title="${state.liveScanning ? 'Detener escaneo' : 'Verificar qué canales funcionan'}">${ico('shield', 16)}</button>
          <button class="live-tool-btn ${state.liveHideDead ? 'active' : ''}" id="lt-hidedead" title="${state.liveHideDead ? 'Ocultando caídos (toca para mostrar todos)' : 'Mostrando todos (toca para ocultar caídos)'}">${ico('eye', 16)}</button>
          <button class="live-tool-btn ${state.showNerdStats ? 'active' : ''}" id="lt-stats" title="Estadísticas técnicas: primer frame, zapping, resolución y caché (I)">${ico('stats', 16)}</button>
        </div>

        ${
          state.liveScanning || state.liveScanBanner
            ? `<div style="margin-top:10px;padding:8px 10px;border-radius:10px;background:rgba(255,255,255,0.06);border:1px solid var(--line-soft);">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                  <div style="font-size:11px;color:rgba(255,255,255,0.84);line-height:1.35;">${esc(state.liveScanBanner)}</div>
                  ${!state.liveScanning && state.liveScanDead > 0 && !state.liveHideDead ? `<button class="vesper-pill" id="lt-quick-hide" style="height:24px;padding:0 9px;font-size:10px;">Ocultar caídos</button>` : ''}
                </div>
                ${
                  state.liveScanning
                    ? `<div style="height:4px;border-radius:4px;background:rgba(255,255,255,0.12);overflow:hidden;margin-top:6px;">
                        <div style="height:100%;background:#4ADE80;width:${state.liveScanTotal > 0 ? Math.round((state.liveScanDone / state.liveScanTotal) * 100) : 0}%;"></div>
                      </div>`
                    : ''
                }
              </div>`
            : ''
        }

        ${
          state.liveShowSearch
            ? `<input class="live-search-input" id="live-search-box" aria-label="Buscar canal o programa" placeholder="Buscar canal o programa en vivo (EPG)..." value="${esc(state.liveSearch)}">
               ${
                 guideMessage ? `<div role="status" class="epg-hits-box">${esc(guideMessage)}</div>` : state.liveEpgHits.length > 0
                   ? `<div class="epg-hits-box">
                        <div style="font-size:10px;font-weight:800;color:var(--accent);margin-bottom:4px;">PROGRAMAS EN VIVO / GUÍA EPG</div>
                        ${state.liveEpgHits
                          .slice(0, 6)
                          .map(
                            (h, i) => `<div class="epg-hit-row"><button type="button" class="epg-hit-chip" data-epg-ch="${esc(h.channel_key)}">
                              <span style="font-weight:700;">${h.is_live_now ? '● ' : ''}${esc(h.title)}</span>
                              <span style="opacity:0.65;font-size:10px;">${esc(h.channel_key)}${h.is_live_now ? '' : ` · ${esc(fmtEpgClock(h.start_ts))}`}</span>
                            </button>${h.is_live_now ? '' : reminderButtonHtml(h, `data-epg-remind="${i}"`, `data-epg-record="${i}"`)}</div>`
                          )
                          .join('')}
                      </div>`
                   : ''
               }`
            : ''
        }

        ${
          active
            ? (() => {
                const epg = state.liveEpg[active.title];
                return `<div class="live-active-card">
                <div class="live-ch-logo">${active.poster_url ? `<img src="${esc(cachedImg(active.poster_url))}" data-image-fallback="tv">` : channelBadge(active.title)}</div>
                <div style="min-width:0;flex:1;">
                  <div style="font-size:13.5px;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(active.title)}</div>
                  ${
                    epg
                      ? `<div style="font-size:11px;color:rgba(255,255,255,0.88);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px;">${esc(epg.now_start)}–${esc(epg.now_end)} · ${esc(epg.now_title)}</div>
                         <div class="live-epg-bar"><div class="live-epg-fill" style="width:${epg.progress_pct}%;"></div></div>
                         ${epg.next_title ? `<div style="font-size:10px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px;">Luego ${esc(epg.next_start || '')}: ${esc(epg.next_title)}</div>` : ''}`
                      : `<div style="font-size:11px;color:var(--muted);">Sin guía EPG para este canal</div>`
                  }
                </div>
              </div>
              ${IS_TAURI ? renderTimeshiftBar() : ''}`;
              })()
            : ''
        }

        <div class="live-list">
          ${!state.liveShowCats && listMessage ? `<div role="status" style="padding:16px">${esc(listMessage)}
            ${!categoryLoading && state.liveCatId && !state.liveChannels.length ? '<button class="vesper-pill" id="reload-channels">Reintentar</button>' : ''}</div>` : ''}
          ${
            state.liveShowCats
              ? `
                <div class="live-cat-row ${!state.liveGroupFilter ? 'active' : ''}" data-live-grp="">
                  <span>Todos los grupos</span>
                </div>
                ${cats
                  .map(
                    (c) => `<div class="live-cat-row ${!state.liveGroupFilter && state.liveCatId === c.id ? 'active' : ''}" data-live-cat="${esc(c.id)}">
                      <span>${esc(c.name)}</span>
                      ${c.count > 0 ? `<span style="font-size:11px;opacity:0.6;">${c.count}</span>` : ''}
                    </div>`
                  )
                  .join('')}
                ${state.liveGroups
                  .map(
                    (g) => `<div class="live-cat-row ${state.liveGroupFilter === g ? 'active' : ''}" data-live-grp="${esc(g)}">
                      <span>${esc(g)}</span>
                    </div>`
                  )
                  .join('')}
              `
              : renderChannelRows(filtered, 0, rendered)
          }
        </div>
  `;

  // Preserve #live-video-hole when already mounted so scrolling/browsing NEVER blacks out the video!
  const searchField = document.getElementById('live-search-box') as HTMLInputElement | null;
  const selection = searchField && document.activeElement === searchField
    ? [searchField.selectionStart, searchField.selectionEnd] : null;
  const existingShell = stage.querySelector('.live-shell');
  if (existingShell) {
    const statusSlot = document.getElementById('live-video-status-slot');
    if (statusSlot) statusSlot.innerHTML = statusHtml;
    const titleEl = document.getElementById('live-ch-title-el');
    if (titleEl) titleEl.textContent = active?.title || 'TV en vivo';
    const sidebarEl = existingShell.querySelector('.live-sidebar');
    if (sidebarEl) sidebarEl.innerHTML = sidebarHtml;
    const newList = existingShell.querySelector('.live-list');
    if (newList && prevScrollTop > 0) newList.scrollTop = prevScrollTop;
  } else {
    stage.innerHTML = `
      <div class="live-shell">
        <div class="live-video-frame" id="live-video-frame">
          <div class="live-video-stage" id="live-video-hole">
            <div id="live-video-status-slot" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:none;">
              ${statusHtml}
            </div>
            <div class="live-overlay-bottom">
              <div>
                <span class="live-badge-red">EN VIVO</span>
                <div class="live-ch-title" id="live-ch-title-el">${esc(active?.title || 'TV en vivo')}</div>
              </div>
              <div class="live-mini-controls">
                <button class="live-mini-btn" id="live-prev" title="Canal anterior">${ico('chev_up', 16)}</button>
                <button class="live-mini-btn" id="live-next" title="Siguiente canal">${ico('chev_down', 16)}</button>
                <button class="live-mini-btn" id="live-cast" title="Transmitir canal a Smart TV">${ico('cast', 15)}</button>
                <button class="live-mini-btn ${state.liveDualMode ? 'active' : ''}" id="live-dual" title="Ver 2 canales a la vez (Vista Doble)" style="font-size:11px;font-weight:800;">2x</button>
                <button class="live-mini-btn" id="live-pip" title="Modo ventana flotante (PiP)" style="font-size:11px;font-weight:800;">PiP</button>
                <button class="live-mini-btn" id="live-full" title="Pantalla completa">${ico('fullscreen', 15)}</button>
              </div>
            </div>
          </div>
        </div>
        <aside class="live-sidebar">${sidebarHtml}</aside>
      </div>
    `;
  }
  const slotCard = document.querySelector<HTMLElement>('#live-video-status-slot .player-center-card');
  if (slotCard) slotCard.style.pointerEvents = 'auto';

  document.getElementById('reload-channels')?.addEventListener('click', () => loadLiveCategory(state.liveCatId));
  const retryBtn = document.getElementById('live-retry-btn');
  if (retryBtn) retryBtn.onclick = () => { if (active) tuneLiveChannel(active); };
  const prevBtn = document.getElementById('live-prev');
  if (prevBtn) prevBtn.onclick = () => {
    const curList = getFilteredLiveChannels();
    if (!curList.length) return;
    const idx = curList.findIndex((c) => c.id === state.liveActiveChannel?.id);
    const prev = curList[((idx < 0 ? 0 : idx) - 1 + curList.length) % curList.length];
    if (prev) tuneLiveChannel(prev);
  };
  const nextBtn = document.getElementById('live-next');
  if (nextBtn) nextBtn.onclick = () => {
    const curList = getFilteredLiveChannels();
    if (!curList.length) return;
    const idx = curList.findIndex((c) => c.id === state.liveActiveChannel?.id);
    const next = curList[(idx + 1) % curList.length];
    if (next) tuneLiveChannel(next);
  };
  const dualBtn = document.getElementById('live-dual');
  if (dualBtn) dualBtn.onclick = async () => {
    if (state.liveDualMode) {
      exitDualView();
    } else {
      state.liveDualMode = true;
      state.liveDualTargetSlot = 2;
      state.liveDualAudioSlot = 1;
      const frame = document.getElementById('live-video-frame');
      const hole = document.getElementById('live-video-hole');
      if (frame && hole) {
        hole.classList.add('is-dual-primary');
        const hole2 = document.createElement('div');
        hole2.id = 'live-video-hole-2';
        hole2.className = 'live-video-stage is-dual-secondary';
        hole2.innerHTML = `<div class="player-center-card" style="position:absolute;font-size:12px;">Elige el 2° canal en la lista</div>`;
        frame.appendChild(hole2);
        const bar = document.createElement('div');
        bar.id = 'live-dual-bar';
        bar.className = 'live-dual-bar';
        bar.innerHTML = `
          <button class="vesper-pill" id="dual-slot-1" style="height:26px;font-size:11px;">Sintonizar Canal 1</button>
          <button class="vesper-pill active" id="dual-slot-2" style="height:26px;font-size:11px;">Sintonizar Canal 2</button>
          <button class="vesper-pill" id="dual-audio-toggle" style="height:26px;font-size:11px;">🔊 Audio: Canal 1</button>
          <button class="vesper-pill" id="dual-mosaic" style="height:26px;font-size:11px;" title="Ver 4 canales a la vez">⊞ 4 canales</button>
          <button class="vesper-pill" id="dual-exit" style="height:26px;font-size:11px;color:var(--danger);">✕ Salir</button>
        `;
        frame.appendChild(bar);
        document.getElementById('dual-mosaic')?.addEventListener('click', () => toggleMosaic());
        document.getElementById('dual-exit')?.addEventListener('click', () => dualBtn.click());
        document.getElementById('dual-slot-1')?.addEventListener('click', () => selectDualSlot(1));
        document.getElementById('dual-slot-2')?.addEventListener('click', () => selectDualSlot(2));
        document.getElementById('dual-audio-toggle')?.addEventListener('click', () => cycleDualAudio());
      }
      showToast('Vista Doble activa: elige el 2° canal en la lista derecha');
    }
    dualBtn.classList.toggle('active', state.liveDualMode);
    setTimeout(() => syncMpvRectNow(), 60);
  };
  const pipBtn = document.getElementById('live-pip');
  if (pipBtn) pipBtn.onclick = () => togglePipMode();
  const liveCastBtn = document.getElementById('live-cast');
  if (liveCastBtn) liveCastBtn.onclick = () => {
    if (state.liveActiveChannel) void openCastModal(state.liveActiveChannel);
  };
  const fullBtn = document.getElementById('live-full');
  if (fullBtn) fullBtn.onclick = async () => {
    const cur = state.liveActiveChannel;
    if (!cur || !frameReady()) return;
    await openFullscreenPlayer({
      title: cur.title,
      subtitle: cur.group || 'TV en vivo',
      servers: [{ id: cur.id, label: cur.source_name, language: 'Latino', stream_url: cur.stream_url || '', http_headers: cur.http_headers, verified: true }],
      isLive: true,
      seamlessHandoff: true,
    });
  };

  bindLiveHistory();
  document.getElementById('lt-search')?.addEventListener('click', () => {
    if (state.liveShowSearch) clearLiveSearch();
    else state.liveShowSearch = true;
    renderAll();
    document.getElementById(state.liveShowSearch ? 'live-search-box' : 'lt-search')?.focus();
  });
  document.getElementById('lt-fav')?.addEventListener('click', () => {
    state.liveOnlyFavs = !state.liveOnlyFavs;
    renderAll();
  });
  document.getElementById('lt-add')?.addEventListener('click', () => {
    state.modal = 'add_m3u';
    renderModal();
  });
  document.getElementById('lt-cats')?.addEventListener('click', () => {
    state.liveShowCats = !state.liveShowCats;
    renderAll();
  });
  document.getElementById('lt-scan')?.addEventListener('click', () => {
    runLiveChannelScan();
  });
  document.getElementById('lt-hidedead')?.addEventListener('click', () => {
    state.liveHideDead = !state.liveHideDead;
    showToast(state.liveHideDead ? 'Ocultando canales caídos' : 'Mostrando todos los canales');
    renderAll();
  });
  document.getElementById('lt-stats')?.addEventListener('click', () => {
    state.showNerdStats = !state.showNerdStats;
    updateNerdStatsOverlay();
    renderAll();
  });
  bindTimeshiftBar();
  document.getElementById('lt-quick-hide')?.addEventListener('click', () => {
    state.liveHideDead = true;
    showToast('Ocultando canales caídos');
    renderAll();
  });
  const input = document.getElementById('live-search-box') as HTMLInputElement | null;
  if (input && selection) {
    input.focus({preventScroll: true});
    input.setSelectionRange(selection[0], selection[1]);
  }
  input?.addEventListener('input', () => {
    state.liveSearch = input.value;
    const q = input.value.trim();
    const revision = ++guideSearch;
    window.clearTimeout(guideTimer);
    state.liveEpgHits = [];
    guideMessage = q.length >= 3 ? 'Buscando programas…' : '';
    if (q.length >= 3) {
      const current = () => revision === guideSearch && state.section === 'live' && state.liveShowSearch;
      guideTimer = window.setTimeout(async () => {
        if (!current()) return;
        try {
          const hits = await resolveWithDeadline(invoke<EpgSearchHit[]>('search_epg_live', { query: q }));
          if (!current()) return;
          state.liveEpgHits = hits || [];
          guideMessage = hits?.length ? '' : 'Sin programas para esta búsqueda.';
        } catch {
          if (!current()) return;
          guideMessage = 'No se pudo consultar la guía.';
        }
        renderLiveTvStage(stage);
      }, 220);
    }
    renderLiveTvStage(stage);
  });
  stage.querySelectorAll<HTMLElement>('[data-epg-ch]').forEach((chip) => {
    chip.addEventListener('click', () => void tuneByEpgKey(chip.dataset.epgCh || ''));
  });
  stage.querySelectorAll<HTMLElement>('[data-epg-remind]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const hit = state.liveEpgHits[Number(btn.dataset.epgRemind)];
      if (hit) toggleEpgReminder(hit);
      renderLiveTvStage(stage);
    });
  });
  stage.querySelectorAll<HTMLElement>('[data-epg-record]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const hit = state.liveEpgHits[Number(btn.dataset.epgRecord)];
      if (hit) toggleEpgReminder(hit, true);
      renderLiveTvStage(stage);
    });
  });

  stage.querySelectorAll<HTMLElement>('[data-live-cat]').forEach((el) => {
    el.addEventListener('click', () => loadLiveCategory(el.dataset.liveCat || ''));
  });
  stage.querySelectorAll<HTMLElement>('[data-live-grp]').forEach((el) => {
    el.addEventListener('click', () => {
      state.liveGroupFilter = el.dataset.liveGrp || '';
      state.liveShowCats = false;
      renderAll();
    });
  });
  const list = stage.querySelector<HTMLElement>('.live-list');
  if (!list) return;
  list.dataset.filter = filter;
  if (state.liveShowCats) return;
  const appendRows = () => {
    if (rendered >= filtered.length) return;
    const end = Math.min(rendered + LIVE_PAGE_SIZE, filtered.length);
    list.insertAdjacentHTML('beforeend', renderChannelRows(filtered, rendered, end));
    rendered = end;
  };
  list.addEventListener('scroll', () => {
    if (rendered < filtered.length && list.scrollTop + list.clientHeight >= list.scrollHeight - 600) appendRows();
  }, { passive: true });
  list.addEventListener('focusin', (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>('[data-ch-idx]');
    if (row && Number(row.dataset.chIdx) >= rendered - 2) appendRows();
  });
  list.addEventListener('click', (event) => {
    const target = event.target as HTMLElement;
    const btn = target.closest<HTMLElement>('[data-fav-id]');
    if (btn) {
      event.stopPropagation();
      const id = btn.dataset.favId || '';
      if (state.liveFavorites.has(id)) state.liveFavorites.delete(id);
      else state.liveFavorites.add(id);
      try { localStorage.setItem('supertv_live_favs_' + state.activeProfileId, JSON.stringify([...state.liveFavorites])); }
      catch {
        state.liveFavorites = new Set(readStrings('supertv_live_favs_' + state.activeProfileId));
        showToast('No se pudieron guardar los favoritos.');
      }
      renderLiveTvStage(stage);
      return;
    }
    const row = target.closest<HTMLElement>('[data-ch-idx]');
    if (!row) return;
    const ch = filtered[Number(row.dataset.chIdx)];
    if (!ch) return;
    if (state.liveDualMode && state.liveDualTargetSlot === 2) void tuneSecondLiveChannel(ch);
    else if (state.liveDualMode && (state.liveDualTargetSlot === 3 || state.liveDualTargetSlot === 4)) void tuneMosaicChannel(state.liveDualTargetSlot, ch);
    else void tuneLiveChannel(ch);
  });
}

function applyDockClasses() {
  document.body.classList.remove('dock-style-liquid', 'dock-style-duotone', 'dock-style-sidebar', 'dock-autohide');
  document.body.classList.add(`dock-style-${state.dockStyle}`);
  if (state.dockAutoHide && state.dockStyle!=='sidebar') {
    document.body.classList.add('dock-autohide');
  }
}

function renderDock() {
  applyDockClasses();
  const el = document.getElementById('vesper-dock');
  if (!el) return;
  const brandLogoHtml = `
    <div class="dock-brand-logo" title="Super TV">
      <svg class="supertv-anim-logo" viewBox="0 0 36 36" fill="none">
        <defs>
          <linearGradient id="stvGrad" x1="0" y1="0" x2="36" y2="36" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="var(--accent)"/>
            <stop offset="100%" stop-color="#a855f7"/>
          </linearGradient>
        </defs>
        <rect x="3" y="3" width="30" height="30" rx="9" fill="url(#stvGrad)" fill-opacity="0.18" stroke="url(#stvGrad)" stroke-width="1.8"/>
        <polygon class="logo-play" points="14,11.5 25.5,18 14,24.5" fill="url(#stvGrad)"/>
        <circle class="logo-pulse" cx="27" cy="9" r="3" fill="#4ADE80"/>
      </svg>
      <span class="dock-brand-text">Super TV</span>
    </div>
  `;
  el.innerHTML = `
    <div class="dock-hover-sensor" id="dock-hover-sensor"></div>
    <nav class="vesper-dock">
      ${brandLogoHtml}
      ${visibleDockItems().map(
        (d) => `
        <button class="dock-tile ${state.section === d.id ? 'active' : ''}" data-dock="${d.id}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d.icon}</svg>
          <span>${d.label}</span>
        </button>`
      ).join('')}
      <div class="dock-divider"></div>
      <button class="dock-tile" id="dock-offline" title="Biblioteca Sin Internet (Descargas)">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
        <span>Offline</span>
      </button>
      <button class="dock-tile" id="dock-more">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>
        <span>Más</span>
      </button>
      <button class="dock-pin-btn ${state.dockAutoHide ? 'is-autohide' : ''}" id="dock-pin-btn" title="${state.dockAutoHide ? 'Dock auto-ocultable (clic para dejarlo fijo visible)' : 'Dock fijo visible (clic para auto-ocultar al ver portadas)'}">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${state.dockAutoHide ? '<path d="M18 15l-6-6-6 6"/>' : '<path d="M6 9l6 6 6-6"/>'}</svg>
      </button>
    </nav>
  `;

  el.querySelectorAll<HTMLElement>('[data-dock]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const next = btn.dataset.dock || 'home';
      const leavingFullView = (state.section === 'live' || state.section === 'history') && next !== state.section;
      requestId++;
      returnToSearch = null;
      if (state.section === 'live' && next !== 'live') {
        clearLiveSearch();
        exitDualView();
        invoke('set_now_playing_os', { title: '', subtitle: '', coverUrl: null, playing: false }).catch(() => {});
        categoryRequest++;
        categoryLoading = false;
        state.liveActiveChannel = null;
        state.liveResolving = false;
        state.liveError = null;
        resetPlayback();
        invoke('mpv_stop').catch(() => {});
      }
      catalogViewSeq++;
      state.gridLoadingMore = false;
      window.clearTimeout(skeletonTimer);
      state.section = next;
      state.detailItem = null;
      updateNerdStatsOverlay();
      if (next === 'live') {
        renderAll();
        if (state.liveCatId && state.liveChannels.length === 0) {
          await loadLiveCategory(state.liveCatId);
        } else if (!state.liveActiveChannel && state.liveChannels.length) {
          await tuneLiveChannel(state.liveChannels[0]);
        } else {
          syncMpvRectNow();
        }
      } else if (next === 'history') {
        renderAll();
      } else {
        // Live TV and History do not use the catalog layout: replace them at once.
        // Elsewhere show the skeleton only if the catalog is slow, to avoid a flash.
        if (leavingFullView) showStageSkeleton();
        const timer = leavingFullView ? 0 : window.setTimeout(showStageSkeleton, 180);
        skeletonTimer = timer;
        await refreshCatalogView();
        window.clearTimeout(timer);
      }
    });
  });

  document.getElementById('dock-pin-btn')?.addEventListener('click', () => {
    state.dockAutoHide = !state.dockAutoHide;
    localStorage.setItem('supertv_dock_autohide', state.dockAutoHide ? '1' : '0');
    renderDock();
    showToast(state.dockAutoHide ? 'Dock en modo auto-ocultable (acerca el mouse abajo)' : 'Dock fijado siempre visible');
  });

  document.getElementById('dock-offline')?.addEventListener('click', async () => {
    await openOfflineLibraryModal();
  });

  document.getElementById('dock-more')?.addEventListener('click', () => {
    state.modal = 'services_hub';
    loadServiceHubPreview(state.serviceHubIdx);
    renderModal();
  });
}

function syncOverlayFocus() {
  const shell = document.getElementById('shell');
  const detail = document.getElementById('detail-root');
  const hud = document.getElementById('player-hud');
  if (shell) shell.inert = !!(state.modal || state.detailItem || state.playerOpen);
  if (detail) detail.inert = !!(state.modal || state.playerOpen);
  if (hud) hud.inert = !!state.modal;
}

// Cola de sesión. Los enlaces se resuelven al iniciar cada episodio.
type EpisodeJob = {restored?:boolean; id:string; series:MediaItem; ep:SeriesEpisode; title:string};
const episodeJobs:EpisodeJob[]=[];
let runningEpisode:EpisodeJob | undefined;
let queueBusy=false, queuePaused=false, queueTimer=0, queueStatus='';
const episodeFileId=(series:MediaItem,ep:SeriesEpisode)=>series.id+'_ep_'+ep.id;
const queueKey=()=> 'supertv_queue_v1_'+state.activeProfileId;
let queueSignature='';
function persistQueue(){
  if(!IS_TAURI||isKidsProfile())return;
  const key=queueKey();
  const jobs=runningEpisode?[runningEpisode,...episodeJobs]:episodeJobs;
  const signature=key+JSON.stringify(jobs.map(j=>j.id));
  if(signature===queueSignature)return;
  try{
    // No guardar enlaces, cabeceras ni objetos completos del proveedor.
    const data=jobs.map(({series:s,ep})=>({
      series:{id:s.id,title:s.title,original_title:s.original_title,tmdb_id:s.tmdb_id,kind:'series',year:s.year,source_id:s.source_id,
        xtream_series_id:s.xtream_series_id,backend_content_id:s.backend_content_id},
      ep:{id:ep.id,season:ep.season,episode:ep.episode}
    }));
    const encoded=JSON.stringify(data);
    if(/https?:\/\//i.test(encoded)){
      localStorage.removeItem(key);
      queueSignature=signature;
      showToast('Esta cola contiene identificadores privados y solo durará esta sesión.');
      return;
    }
    if(data.length)localStorage.setItem(key,encoded);
    else localStorage.removeItem(key);
    queueSignature=signature;
  }catch{showToast('No se pudo guardar la cola. Mantén la aplicación abierta.');}
}
function restoreEpisodeQueue(){
  queueSignature='';
  if(!IS_TAURI||isKidsProfile()||episodeJobs.length||runningEpisode)return;
  try{
    const rows=JSON.parse(localStorage.getItem(queueKey())||'[]');
    if(!Array.isArray(rows))return;
    const ids=new Set<string>();
    for(const row of rows){
      const s=row?.series,e=row?.ep;
      if(!s||!e||typeof s.id!=='string'||typeof s.title!=='string'||typeof e.id!=='string'||
        !Number.isInteger(e.season)||!Number.isInteger(e.episode))continue;
      const id=episodeFileId(s,e);
      if(ids.has(id))continue;
      ids.add(id);
      episodeJobs.push({id,series:{...s,kind:'series'},ep:e,title:s.title+' · T'+e.season+'E'+e.episode,restored:true});
    }
    if(episodeJobs.length){
      queuePaused=true;
      queueStatus='Cola recuperada. Pulsa Continuar cola.';
      paintQueue();
    }
  }catch{showToast('No se pudo recuperar la cola guardada.');}
}
async function refreshQueuedEpisodes(job:EpisodeJob){
  const list=await fetchSeriesEpisodes(job.series);
  if(episodeJobs[0]!==job)return;
  const byId=new Map(list.map(ep=>[ep.id,ep]));
  for(const other of episodeJobs){
    if(!other.restored||other.series.id!==job.series.id)continue;
    const ep=byId.get(other.ep.id);
    if(ep&&ep.season===other.ep.season&&ep.episode===other.ep.episode){
      other.ep=ep;
      other.restored=false;
    }
  }
  if(job.restored)throw Error('Episodio no encontrado');
}
function editQueue(panel:HTMLElement){
  const list=panel.querySelector<HTMLElement>('[data-queue-list]');
  if(!list)return;
  const stamp=JSON.stringify(episodeJobs.map(j=>j.id));
  if(list.dataset.stamp===stamp)return;
  list.dataset.stamp=stamp;
  list.innerHTML=episodeJobs.map((j,i)=>`<div class="queue-item"><span>${i+1}. ${esc(j.title)}</span>
    ${i?`<button data-first="${i}" aria-label="Priorizar ${esc(j.title)}">↑ Primero</button>`:''}
    <button data-drop="${i}" aria-label="Quitar ${esc(j.title)}">Quitar</button></div>`).join('');
  list.querySelectorAll<HTMLButtonElement>('button').forEach(b=>b.onclick=()=>{
    const [job]=episodeJobs.splice(Number(b.dataset.first??b.dataset.drop),1);
    if(job&&b.dataset.first!==undefined)episodeJobs.unshift(job);
    if(!episodeJobs.length)clearEpisodeQueue();
    else paintQueue();
  });
}
function paintQueue(){
  persistQueue();
  const pending=new Set(episodeJobs.map(j=>j.id));
  document.querySelectorAll<HTMLButtonElement>('[data-queue-ep]').forEach(b=>{
    const current=runningEpisode?.id===b.dataset.queueEp;
    const waiting=pending.has(b.dataset.queueEp!);
    const action=current?'Descargando':waiting?'Quitar de la cola':'Descargar';
    b.disabled=current;
    b.title=action;
    b.setAttribute('aria-label',action+' · '+b.dataset.label);
    b.classList.toggle('queued',waiting||current);
    const label=current?'…':waiting?'×':'↓';
    if(b.textContent!==label)b.textContent=label;
  });
  document.querySelectorAll<HTMLElement>('[data-queue-panel]').forEach(panel=>{
    panel.hidden=!runningEpisode&&!episodeJobs.length;
    editQueue(panel);
    const status=panel.querySelector('span')!;
    status.textContent=[runningEpisode?.title,queueStatus,episodeJobs.length+' en cola'].filter(Boolean).join(' · ');
    panel.querySelector<HTMLButtonElement>('[data-queue-stop]')!.hidden=!runningEpisode;
    const pause=panel.querySelector<HTMLButtonElement>('[data-queue-hold]')!;
    pause.textContent=queuePaused?'Continuar cola':'Pausar cola';
    pause.hidden=!episodeJobs.length;
    panel.querySelector<HTMLButtonElement>('[data-queue-clear]')!.hidden=!episodeJobs.length;
  });
}
function queuePanel(manager=false){
  return '<div class="episode-tools" data-queue-panel hidden><span></span><button data-queue-stop>Pausar archivo</button><button data-queue-hold></button><button data-queue-clear>Vaciar pendientes</button>'+ (manager?'<div data-queue-list></div>':'')+'</div>';
}
function clearEpisodeQueue(){
  episodeJobs.length=0;
  queuePaused=false;
  if(!runningEpisode)queueStatus='';
  paintQueue();
}
function bindQueue(root:HTMLElement){
  root.querySelectorAll<HTMLButtonElement>('[data-queue-stop]').forEach(b=>b.onclick=async()=>{
    if(!runningEpisode||queueBusy)return;
    try{
      await invoke('pause_offline_download');
      queuePaused=episodeJobs.length>0;
      showToast('Pausa solicitada. Reanuda el archivo desde Offline.');
      paintQueue();
    }catch{showToast('No se pudo pausar el archivo.');}
  });
  root.querySelectorAll<HTMLButtonElement>('[data-queue-clear]').forEach(b=>b.onclick=clearEpisodeQueue);
  root.querySelectorAll<HTMLButtonElement>('[data-queue-hold]').forEach(b=>b.onclick=()=>{
    queuePaused=!queuePaused;
    paintQueue();
    if(!queuePaused)void pumpEpisodes();
    else showToast('Se terminará el archivo activo antes de pausar la cola.');
  });
  paintQueue();
}
/** Prefers a direct video file; otherwise an HLS (m3u8) playlist, which the app saves segment by segment. */
function pickDownloadSource(sources:StreamServer[]):StreamServer|undefined{
  const remote=sources.filter(s=>/^https?:\/\//i.test(s.stream_url)&&!/127\.0\.0\.1|localhost/i.test(s.stream_url));
  const isStream=(u:string)=>/\.(m3u8?|mpd)([?#/]|$)/i.test(u);
  return remote.find(s=>!isStream(s.stream_url))
    ?? remote.find(s=>/\.m3u8?([?#/]|$)/i.test(s.stream_url));
}

function enqueueEpisodes(series:MediaItem,episodes:SeriesEpisode[]){
  if(!IS_TAURI||isKidsProfile())return;
  const known=new Set(episodeJobs.map(j=>j.id));
  const before=episodeJobs.length;
  for(const ep of episodes){
    const id=episodeFileId(series,ep);
    if(!ep.id||known.has(id)||id===runningEpisode?.id)continue;
    known.add(id);
    episodeJobs.push({id,series,ep,title:series.title+' · T'+ep.season+'E'+ep.episode});
  }
  if(!before&&!runningEpisode)queuePaused=false;
  if(episodeJobs.length>before)showToast('En cola · '+(episodeJobs.length-before)+' episodio(s)');
  paintQueue();
  void pumpEpisodes();
}
async function pumpEpisodes(){
  if(queueBusy)return;
  window.clearTimeout(queueTimer);
  if(!runningEpisode&&(!episodeJobs.length||queuePaused))return;
  queueBusy=true;
  const owner=state.activeProfileId;
  try{
    const dp=await invoke<{active:boolean;percent:number;total_mb:number;status:string}>('get_download_progress');
    if(owner!==state.activeProfileId)return;
    if(!runningEpisode&&!episodeJobs.length)return;
    if(dp.active){
      queueStatus=runningEpisode?(dp.status||'Descargando…'):'Esperando otra descarga';
      return;
    }
    const files=await invoke<OfflineDownloadRow[]>('list_offline_downloads');
    if(owner!==state.activeProfileId)return;
    if(!Array.isArray(files))throw Error();
    if(runningEpisode){
      const finished=files.find(f=>f.id===runningEpisode?.id);
      if(finished?.status==='paused')queuePaused=episodeJobs.length>0;
      showToast(runningEpisode.title+' · '+(finished?.status==='completed'?'Disponible sin conexión':finished?.status==='paused'?'Pausado':'Descarga fallida'));
      runningEpisode=undefined;
      if(document.getElementById('off-backdrop'))void openOfflineLibraryModal(true);
    }
    queueStatus='';
    if(queuePaused||isKidsProfile())return;
    const known=new Map(files.map(f=>[f.id,f.status]));
    let skipped=0;
    while(episodeJobs.length&&known.has(episodeJobs[0].id)){
      episodeJobs.shift();
      skipped++;
    }
    if(skipped)showToast('Ya en la biblioteca · '+skipped+'. Revisa Offline para reanudar archivos pendientes.');
    const job=episodeJobs[0];
    if(!job)return;
    queueStatus='Buscando fuente para '+job.title;
    paintQueue();
    const valid=()=>episodeJobs[0]===job&&!queuePaused&&!isKidsProfile();
    try{
      if(job.restored)await refreshQueuedEpisodes(job);
      if(!valid())return;
      const sources=await resolveVod(job.series,job.ep);
      if(!valid())return;
      const srv=pickDownloadSource(sources);
      if(!srv){
        episodeJobs.shift();
        showToast(job.title+' · No se encontró una fuente descargable.');
        return;
      }
      episodeJobs.shift();
      runningEpisode=job;
      queueStatus='Iniciando…';
      paintQueue();
      await invoke('start_resumable_download',{id:job.id,title:job.title,posterUrl:job.series.poster_url||null,url:srv.stream_url,httpHeaders:srv.http_headers||{}});
    }catch{
      if(runningEpisode===job){
        runningEpisode=undefined;
        episodeJobs.unshift(job);
      }
      if(valid()){
        queuePaused=true;
        queueStatus='No se pudo iniciar '+job.title+'. Reintenta con Continuar cola.';
        showToast(queueStatus);
      }
    }
  }catch{
    if(owner!==state.activeProfileId)return;
    queuePaused=true;
    queueStatus='No se pudo consultar la biblioteca.';
    showToast(queueStatus);
    runningEpisode=undefined;
  }finally{
    queueBusy=false;
    if(!episodeJobs.length&&!runningEpisode){queuePaused=false;queueStatus='';}
    paintQueue();
    if(runningEpisode||(episodeJobs.length&&!queuePaused))queueTimer=window.setTimeout(pumpEpisodes,1500);
  }
}

function episodeWatchKey(item:MediaItem,ep:SeriesEpisode){
  return item.id+'#'+ep.season+'x'+ep.episode;
}
function markEpisodePlayed(item:MediaItem,ep:SeriesEpisode,watched:boolean){
  markEpisodesPlayed(item,[ep],watched);
}
function markEpisodesPlayed(item:MediaItem,eps:SeriesEpisode[],watched:boolean){
  const map=readProfileMap<boolean>('seen_episodes');
  const part=readProfileMap<number>('ep_progress');
  for(const ep of eps){
    const key=episodeWatchKey(item,ep);
    if(watched)map[key]=true;
    else delete map[key];
    delete part[key];
  }
  writeProfileMap('seen_episodes',map,4000);
  writeProfileMap('ep_progress',part,1500);
}
/** How far an unfinished episode got (0–1), shown as a thin bar on its row. */
function saveEpisodeFraction(item:MediaItem,ep:SeriesEpisode,fraction:number){
  if(!Number.isFinite(fraction)||fraction<0.02)return;
  const part=readProfileMap<number>('ep_progress');
  const key=episodeWatchKey(item,ep);
  delete part[key];
  part[key]=Math.round(Math.min(fraction,0.99)*100)/100;
  writeProfileMap('ep_progress',part,1500);
}
/** Seen count per season, for the season tabs. */
function seasonSeenCounts(item:MediaItem,episodes:SeriesEpisode[],watched:Record<string,boolean>){
  const out=new Map<number,{seen:number;total:number}>();
  for(const ep of episodes){
    const c=out.get(ep.season)||{seen:0,total:0};
    c.total++;
    if(watched[episodeWatchKey(item,ep)])c.seen++;
    out.set(ep.season,c);
  }
  return out;
}
/** First episode not seen yet, in season/episode order. */
function nextUnseenEpisode(item:MediaItem,episodes:SeriesEpisode[],watched:Record<string,boolean>){
  return [...episodes].sort((a,b)=>a.season-b.season||a.episode-b.episode).find(ep=>!watched[episodeWatchKey(item,ep)]);
}
function renderDetailOverlay() {
  syncOverlayFocus();
  const container = document.getElementById('detail-root');
  if (!container) return;
  const item = state.detailItem;
  if (!item || state.playerOpen) {
    container.innerHTML = '';
    return;
  }

  const meta = state.detailMeta;
  const backdrop = meta?.backdrop_url || item.backdrop_url || item.poster_url || '';
  const overview = meta?.overview || item.description || 'Sin sinopsis disponible.';
  const rating = meta?.rating || item.rating;
  const year = meta?.year || item.year;
  const inList = isInWatchlist(item.id);
  const seasons = [...new Set(state.detailEpisodes.map((e) => e.season))].sort((a, b) => a - b);
  const seasonEps = state.detailEpisodes.filter((e) => e.season === state.detailSeason);
  const watched=state.detailEpisodes.length?readProfileMap<boolean>('seen_episodes'):{};
  const partial=state.detailEpisodes.length?readProfileMap<number>('ep_progress'):{};
  const seenCount=seasonEps.filter(ep=>watched[episodeWatchKey(item,ep)]).length;
  const perSeason=seasonSeenCounts(item,state.detailEpisodes,watched);
  const nextEp=seenCount||[...perSeason.values()].some(c=>c.seen)?nextUnseenEpisode(item,state.detailEpisodes,watched):undefined;
  const canDownloadEpisodes = IS_TAURI && !isKidsProfile() && seasonEps.length>0;
  const noEpisodes = item.kind === 'series' && !episodesLoading && state.detailEpisodes.length === 0;

  const emptyLabel = episodesFailed ? 'No se pudieron cargar los episodios' : 'Sin episodios disponibles';
  const previewReady = state.detailPreviewPlaying && frameReady();
  const checking = previewLoading || (state.detailPreviewPlaying && !previewReady);
  const failure = !checking && !previewReady ? vodFailures.get(previewEpisode ?? item) : undefined;
  const missingVideo = item.kind === 'movie' && !previewLoading && !state.detailPreviewServers.length;
  const availabilityNotice = missingVideo ? movieNotice(item, detailListing)
    : failure ? (detailListing === false ? 'Sin coincidencias en tus listas. ' : '') + failure.message : '';
  const disabledPlay = noEpisodes || episodesLoading ? 'disabled' : '';
  const playBtnLabel = episodesLoading ? 'Cargando episodios…' :
    noEpisodes ? emptyLabel :
    failure ? 'Reintentar' :
    item.kind === 'series' && seasonEps.length > 0
      ? `Reproducir T${seasonEps[0].season}E${seasonEps[0].episode}`
      : missingVideo ? 'Reintentar' : 'Reproducir ahora';
  const detailAvailability = item.kind === 'series'
    ? episodesLoading ? 'Cargando episodios…' : noEpisodes ? emptyLabel : `${state.detailEpisodes.length} episodios`
    : previewLoading ? 'Buscando vídeo…' : checking ? 'Comprobando reproducción…' : previewReady ? 'Vista previa activa' : 'Vista previa inactiva';

  container.innerHTML = `
    <div class="detail-overlay">
      <div class="detail-backdrop" style="background-image:url('${backgroundUrl(backdrop)}')"></div>
      <div class="detail-topbar" style="background:transparent;border-bottom:none;">
        <div style="display:flex;align-items:center;gap:10px;">
          <button class="vesper-circle-btn" id="det-back" title="Volver">${ico('back', 17)}</button>
          <span class="vesper-pill" style="cursor:default;"><span class="pill-icon">${ico('server', 14)}</span> ${esc(item.source_name)}</span>
        </div>
        <div style="font-size:11px;font-weight:800;letter-spacing:2px;color:rgba(255,255,255,0.62);">${item.kind === 'series' ? 'SERIE' : 'PELÍCULA'}</div>
      </div>

      <div class="detail-grid" style="padding-top:6px;">
        <div class="detail-left-sheet"${item.poster_url ? ` style="--detail-art:url('${backgroundUrl(cachedImg(item.poster_url, 260))}')"` : ''}>
          <div class="detail-hero-row">
            ${item.poster_url ? `<img class="detail-poster" src="${esc(cachedImg(item.poster_url, 320))}" alt="${esc(item.title)}" decoding="async">` : ''}
            <div style="flex:1;min-width:0;">
              <div class="hero-eyebrow" style="margin-bottom:6px;">${esc((item.group || item.source_name).toUpperCase())} · DESTACADO</div>
              ${meta?.logo_url ? `<img class="detail-logo-img" src="${esc(cachedImg(meta.logo_url, 400))}" alt="${esc(item.title)}" decoding="async">` : `<h2 class="detail-title">${esc(item.title)}</h2>`}
              <div class="detail-meta-row">
                <span class="detail-chip-pill">${item.kind === 'series' ? 'SERIE' : 'PELÍCULA'}</span>
                <span class="detail-chip-pill">${esc(year || '—')}</span>
                ${rating ? `<span class="detail-chip-pill" style="color:var(--accent);">${ico('star_fill', 11)} ${esc(rating)}</span>` : ''}
                ${meta?.author ? `<span style="font-size:12px;color:var(--muted);">Dir: ${esc(meta.author)}</span>` : ''}
              </div>
              <p class="detail-overview">${esc(overview)}</p>
              <div class="hero-actions">
                <button class="btn-vesper-primary" id="det-play-now" ${disabledPlay}>${ico('play', 15)} ${playBtnLabel}</button>
                <button class="btn-vesper-outline ${inList ? 'active' : ''}" id="det-watchlist">${ico(inList ? 'bookmark_fill' : 'bookmark', 15)} ${inList ? 'En Mi Lista' : 'Mi Lista'}</button>
              </div>
              <div class="extra-line opinion-row">
                <button data-opinion="like" aria-pressed="${opinions[contentKey(item)]==='like'}">Me gusta</button>
                <button data-opinion="skip" aria-pressed="${opinions[contentKey(item)]==='skip'}">No me interesa</button>
                <button id="custom-collection">${esc(isInWatchlist(item.id)&&collectionNames()[item.id]||'+ Lista personalizada')}</button>
              </div>
              <div class="detail-provider-note">
                <span class="provider-micro-tag">${esc(providerShortLabel(item))}</span>
                ${sourceHealthHtml(state.detailPreviewServers)}
              </div>
            </div>
          </div>

          <div class="detail-info-strip" role="status">
            ${availabilityNotice
              ? `<span class="listing-notice">${ico('info', 16)} ${availabilityNotice}</span>`
              : `<span>Reproducción con libmpv GPU</span><strong>${detailAvailability}</strong>`}
          </div>

          ${
            noEpisodes
              ? `
              <div class="detail-empty-episodes">
                <span style="color:var(--danger);">${ico('info', 18)}</span>
                <div>
                  <div style="font-size:13px;font-weight:800;">${emptyLabel}</div>
                  <div style="font-size:12px;color:var(--muted);margin-top:4px;">${episodesFailed ? 'Vuelve a abrir la ficha para reintentar.' : 'El proveedor no devolvió episodios para esta serie. Prueba con otra ficha o título.'}</div>
                </div>
              </div>`
              : ''
          }

          ${
            seasons.length > 0
              ? `
              <div style="margin-top:20px;">
                <div style="display:flex;justify-content:space-between;align-items:center;">
                  <div class="rail-title">EPISODIOS</div>
                  <span style="font-size:11px;color:var(--muted);">${seenCount} de ${seasonEps.length} vistos</span>
                </div>
                <div class="season-tabs">
                  ${seasons
                    .map((s) => {
                      const c = perSeason.get(s) || {seen:0,total:0};
                      const done = c.total > 0 && c.seen === c.total;
                      return `<button class="season-tab ${s === state.detailSeason ? 'active' : ''} ${done ? 'season-done' : ''}" data-season="${s}" style="--season-pct:${c.total ? Math.round(c.seen / c.total * 100) : 0}%" aria-label="Temporada ${s} · ${c.seen} de ${c.total} vistos">${done ? '✓ ' : ''}T${s}${c.seen && !done ? ` <small>${c.seen}/${c.total}</small>` : ''}</button>`;
                    })
                    .join('')}
                </div>
                <progress class="season-progress" max="${seasonEps.length}" value="${seenCount}" aria-label="Episodios vistos"></progress>
                <div class="season-actions">
                  ${nextEp ? `<button class="btn-vesper-primary" id="ep-continue" style="height:32px;padding:0 14px;font-size:12px;">${ico('play', 13)} Continuar · T${nextEp.season}E${nextEp.episode}</button>` : ''}
                  <button class="vesper-pill" id="season-mark" style="height:32px;font-size:12px;">${seenCount === seasonEps.length ? 'Desmarcar temporada' : 'Marcar temporada como vista'}</button>
                </div>
                ${canDownloadEpisodes?`<details class="season-download">
                  <summary>${ico('download',15)} Descargar temporada ${state.detailSeason}</summary>
                  <p>Se añadirán hasta ${seasonEps.length} episodios, uno por uno. Se omiten los que ya están en Offline. Los pendientes se guardan en este perfil. Al volver, continúa la cola desde Offline.</p>
                  <button class="vesper-pill" id="queue-season">Añadir temporada a la cola</button>
                  ${seenCount&&seenCount<seasonEps.length?`<button class="vesper-pill" id="queue-unseen">Solo sin ver · ${seasonEps.length-seenCount}</button>`:''}
                </details>${queuePanel()}`:''}
                <div>
                  ${seasonEps
                    .map(
                      (ep) => `
                    <div class="episode-entry ${watched[episodeWatchKey(item,ep)] ? 'is-seen' : ''}" style="${partial[episodeWatchKey(item,ep)] ? `--ep-pct:${Math.round(partial[episodeWatchKey(item,ep)] * 100)}%` : ''}"><div class="episode-row" role="button" tabindex="0" data-ep-id="${esc(ep.id)}">
                      <span style="width:24px;text-align:center;font-weight:800;font-size:12px;color:var(--muted);">${ep.episode}</span>
                      ${ep.still_url ? `<img class="episode-thumb" src="${esc(cachedImg(ep.still_url, 260))}" loading="lazy" decoding="async">` : ''}
                      <div style="flex:1;min-width:0;">
                        <div style="font-size:13.5px;font-weight:800;">${esc(ep.title)}</div>
                        ${ep.overview ? `<div style="font-size:11.5px;color:var(--muted);margin-top:2px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;">${esc(ep.overview)}</div>` : ''}
                      </div>
                      <span style="color:var(--accent);">${ico('play', 14)}</span>
                    </div>
                    <button type="button" class="episode-seen" data-seen-id="${esc(ep.id)}" aria-pressed="${!!watched[episodeWatchKey(item,ep)]}" aria-label="Visto · T${ep.season}E${ep.episode}" title="${watched[episodeWatchKey(item,ep)]?'Marcar como pendiente':'Marcar como visto'}">✓</button>
                    ${canDownloadEpisodes?`<button type="button" class="episode-save" data-queue-ep="${esc(episodeFileId(item,ep))}" data-label="T${ep.season}E${ep.episode}" data-save-id="${esc(ep.id)}">↓</button>`:''}
                    </div>`
                    )
                    .join('')}
                </div>
              </div>`
              : ''
          }

          ${
            meta && meta.people.length > 0
              ? `
              <div style="margin-top:22px;">
                <div class="rail-title" style="margin-bottom:10px;">Elenco y Dirección</div>
                <div class="detail-cast-rail">
                  ${meta.people
                    .map(
                      (p) => `
                    <div class="cast-card" data-person-id="${p.id}" style="cursor:pointer;" title="Ver biografía y filmografía de ${esc(p.name)}">
                      ${p.profile_url ? `<img class="cast-avatar" src="${esc(cachedImg(p.profile_url, 160))}" loading="lazy" decoding="async">` : `<div class="cast-avatar initials-avatar" style="--av-hue:${nameHue(p.name)}" aria-hidden="true">${esc(initials(p.name))}</div>`}
                      <div class="cast-name">${esc(p.name)}</div>
                      <div class="cast-role">${esc(p.role)}</div>
                    </div>`
                    )
                    .join('')}
                </div>
              </div>`
              : ''
          }

          ${
            meta && meta.similar.length > 0
              ? `
              <div style="margin-top:22px;">
                <div class="rail-title" style="margin-bottom:10px;">Más como esto</div>
                <div style="display:flex;gap:12px;overflow-x:auto;padding-bottom:8px;">
                  ${meta.similar
                    .map(
                      (s) => `
                    <div class="vesper-card" style="width:120px;" role="button" tabindex="0" data-sim-id="${esc(s.id)}">
                      <div class="card-poster-box" style="width:120px;height:176px;">
                        ${s.poster_url ? `<img src="${esc(cachedImg(s.poster_url, 260))}" loading="lazy" decoding="async">` : ''}
                      </div>
                      <div class="card-title" style="font-size:11.5px;">${esc(s.title)}</div>
                    </div>`
                    )
                    .join('')}
                </div>
              </div>`
              : ''
          }
        </div>

        <div class="detail-right-col" style="justify-content:center;position:relative;">
          <div class="detail-preview-card" id="detail-preview-hole">
            ${
              !previewReady
                ? `<div class="detail-preview-fallback" style="background-image:linear-gradient(180deg,rgba(7,8,11,0.22),rgba(7,8,11,0.68)),url('${backgroundUrl(backdrop)}')">
                    <div class="detail-loading-pill">${checking
                      ? '<span class="spinner" style="width:12px;height:12px;border-width:2px;margin:0;"></span> Cargando vista previa…'
                      : noEpisodes ? emptyLabel : missingVideo ? 'Sin vídeo disponible' : failure ? 'No se pudo reproducir' : 'Vista previa inactiva'}</div>
                  </div>`
                : ''
            }
            <div class="detail-preview-controls">
              <div style="display:flex;gap:8px;">
                ${previewReady ? `<button class="live-mini-btn" id="prev-play-toggle" title="Pausar/Reanudar">${ico('pause', 14)}</button><button class="live-mini-btn" id="prev-mute-toggle" title="Silenciar/Activar sonido">${ico(state.detailPreviewMuted ? 'vol_mute' : 'vol', 15)}</button>` : '<div></div>'}
              </div>
              <button class="btn-vesper-primary" id="prev-fullscreen" ${missingVideo ? 'disabled' : disabledPlay} style="height:36px;padding:0 16px;font-size:12px;">${ico('fullscreen', 14)} Pantalla completa</button>
            </div>
          </div>

          <div style="position:absolute;right:6px;bottom:4px;text-align:right;z-index:10;pointer-events:none;">
            <div style="font-size:11px;font-weight:800;letter-spacing:1.4px;color:rgba(255,255,255,0.86);">${isTmdbMovie(item) ? 'FICHA DE TMDB' : 'EN SUPER TV'}</div>
            <div style="font-size:10px;font-weight:700;letter-spacing:1px;color:var(--muted);margin-top:2px;">${esc(item.source_name.toUpperCase())}</div>
            ${item.group ? `<div style="font-size:10px;color:rgba(255,255,255,0.45);margin-top:1px;">${esc(item.group)}</div>` : ''}
          </div>
        </div>
      </div>
    </div>
  `;

  document.getElementById('det-back')?.addEventListener('click', closeDetail);
  document.getElementById('custom-collection')?.addEventListener('click',()=>addToCollection(item));
  container.querySelectorAll<HTMLElement>('[data-opinion]').forEach(btn=>btn.onclick=()=>{
    const key=contentKey(item);
    const vote=btn.dataset.opinion as Opinion;
    if(opinions[key]===vote)delete opinions[key];else opinions[key]=vote;
    writeProfileMap('opinions',opinions);
    renderDetailOverlay();
    void loadRecommendations();
  });
  document.getElementById('det-watchlist')?.addEventListener('click', () => toggleWatchlist(item));
  const playSelection = async () => {
    if (episodesLoading || noEpisodes || state.playerOpen) return;
    if (item.kind === 'series') return playEpisode(item, seasonEps[0]);
    await playMediaItem(item);
  };
  document.getElementById('det-play-now')?.addEventListener('click', playSelection);
  document.getElementById('prev-fullscreen')?.addEventListener('click', playSelection);

  document.getElementById('prev-play-toggle')?.addEventListener('click', () => {
    invoke('mpv_toggle_pause').catch(() => {});
  });
  document.getElementById('prev-mute-toggle')?.addEventListener('click', () => {
    state.detailPreviewMuted = !state.detailPreviewMuted;
    invoke('mpv_set_mute', { muted: state.detailPreviewMuted }).catch(() => {});
    renderDetailOverlay();
  });
  container.querySelectorAll<HTMLElement>('[data-season]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const season = Number(btn.dataset.season || 1);
      if (season === state.detailSeason) return;
      requestId++;
      state.detailSeason = season;
      if (state.detailPreviewPlaying) {
        state.detailPreviewPlaying = false;
        resetPlayback();
        invoke('mpv_stop').catch(() => {});
      }
      void preparePreview(item, state.detailEpisodes.find(ep => ep.season === season));
    });
  });

  const epMap = new Map(seasonEps.map((e) => [e.id, e]));
  container.querySelectorAll<HTMLButtonElement>('[data-seen-id]').forEach((b,i)=>b.onclick=()=>{
    const ep=epMap.get(b.dataset.seenId!);
    if(!ep)return;
    markEpisodePlayed(item,ep,!watched[episodeWatchKey(item,ep)]);
    const scroll=b.closest('.detail-left-sheet')?.scrollTop;
    renderDetailOverlay();
    const next=container.querySelectorAll<HTMLButtonElement>('[data-seen-id]')[i];
    const panel=next?.closest('.detail-left-sheet');
    if(panel&&scroll!=null)panel.scrollTop=scroll;
    next?.focus();
  });
  document.getElementById('ep-continue')?.addEventListener('click',()=>{
    if(!nextEp)return;
    const row=state.watchProgress.find(r=>r.item_id===item.id&&r.season===nextEp.season&&r.episode===nextEp.episode);
    void playEpisode(item,nextEp,row&&row.position_sec>15?row.position_sec:undefined);
  });
  document.getElementById('season-mark')?.addEventListener('click',()=>{
    const all=seenCount===seasonEps.length;
    markEpisodesPlayed(item,seasonEps,!all);
    showToast(all?`Temporada ${state.detailSeason} marcada como pendiente`:`Temporada ${state.detailSeason} marcada como vista`);
    const scroll=container.querySelector('.detail-left-sheet')?.scrollTop;
    renderDetailOverlay();
    const panel=container.querySelector('.detail-left-sheet');
    if(panel&&scroll!=null)panel.scrollTop=scroll;
  });
  if(canDownloadEpisodes){
    bindQueue(container);
    document.getElementById('queue-unseen')?.addEventListener('click',()=>enqueueEpisodes(item,seasonEps.filter(ep=>!watched[episodeWatchKey(item,ep)])));
    document.getElementById('queue-season')?.addEventListener('click',()=>enqueueEpisodes(item,seasonEps));
    container.querySelectorAll<HTMLButtonElement>('[data-queue-ep]').forEach(b=>b.onclick=()=>{
      const idx=episodeJobs.findIndex(j=>j.id===b.dataset.queueEp);
      if(idx>=0){
        episodeJobs.splice(idx,1);
        if(!episodeJobs.length)clearEpisodeQueue();
        else paintQueue();
        return;
      }
      const ep=epMap.get(b.dataset.saveId!);
      if(ep)enqueueEpisodes(item,[ep]);
    });
  }
  container.querySelectorAll<HTMLElement>('[data-ep-id]').forEach((row) => {
    row.addEventListener('click', () => {
      const ep = epMap.get(row.dataset.epId || '');
      if (ep) playEpisode(item, ep);
    });
  });

  const simMap = new Map((meta?.similar || []).map((s) => [s.id, s]));
  container.querySelectorAll<HTMLElement>('[data-sim-id]').forEach((card) => {
    card.addEventListener('click', () => {
      const sim = simMap.get(card.dataset.simId || '');
      if (sim) openDetail(sim);
    });
  });

  container.querySelectorAll<HTMLElement>('[data-person-id]').forEach((card) => {
    card.addEventListener('click', () => {
      const pid = Number(card.dataset.personId || 0);
      if (pid > 0) openPersonModal(pid);
    });
  });
}

async function playEpisode(series: MediaItem, ep: SeriesEpisode, resumeAtSec?: number) {
  if (!allowedForProfile(series)) return showToast('Este título no está disponible en el perfil actual.');
  clearNewEpisode(series.id);
  const request = ++requestId;
  showToast(`Cargando T${ep.season}E${ep.episode} · ${ep.title}...`);
  try {
    const samePreview = !state.playerOpen && series === state.detailItem && ep === previewEpisode && !resumeAtSec;
    const servers = samePreview && state.detailPreviewPlaying ? state.detailPreviewServers
      : await ((samePreview && previewRequest) || resolveVod(series, ep, samePreview && !!state.detailPreviewServers.length));
    if (request !== requestId) return;
    if (!servers.length) {
      if (!await tryVideoApi(request, series, ep, resumeAtSec)) showMissingSource(request);
      return;
    }
    const sameSeries = state.playerOpen && state.playerSeries === series;
    if (sameSeries) void saveCurrentWatchProgress(true);
    state.playerCurrentItem = series;
    state.playerSeries = series;
    if (!sameSeries) state.playerEpisodeList = state.detailItem === series ? state.detailEpisodes.slice() : [];
    state.playerCurrentEpisode = ep;
    state.autoNextCountdown = 0;
    state.autoNextCancelled = false;
    const opening = openFullscreenPlayer({
      title: `${series.title} · T${ep.season}E${ep.episode}`,
      subtitle: ep.title,
      servers: samePreview && state.detailPreviewPlaying ? servers : preferUntried(ep, servers),
      seamlessHandoff: samePreview && state.detailPreviewPlaying && servers === state.detailPreviewServers,
      startSec: resumeAtSec && resumeAtSec > 5 ? resumeAtSec : undefined,
    });
    void hydratePlayerEpisodes();
    await opening;
    if (preferences.energy || request !== requestId || !state.playerOpen || !state.autoNextEnabled) return;
    // Fast Stream Engine: silently pre-resolve the next episode in background!
    const nextEp = getNextEpisode();
    if (nextEp) {
      invoke('prefetch_episode_servers', { episode: nextEp, seriesTitle: series.title }).catch(() => {});
    }
  } catch (e: any) {
    if (request !== requestId) return;
    if (!state.playerOpen && await tryVideoApi(request, series, ep, resumeAtSec)) return;
    if (request === requestId) showToast(e instanceof Error && !(e instanceof TypeError) ? e.message : friendlyError(e, 'No se pudo cargar este episodio. Vuelve a intentarlo.'));
  }
  renderPlayerHud();
  if (state.modal === 'audio') renderModal();
}

/* Seek-bar thumbnails: a small muted <video> of the same source jumps to the hovered
   time. It lives outside the HUD so re-renders keep it loaded. Only direct files the
   WebView can decode (not HLS/DASH, not local paths); a source that refuses is
   remembered and the bar falls back to the time label. */
let thumbVideo: HTMLVideoElement | null = null;
let thumbWanted = -1;
let thumbIdle = 0;
const thumbRefused = new Set<string>();
function thumbSourceUrl(): string | null {
  if (state.playerIsLive || state.castSession || chromecastActive) return null;
  const url = state.playerServers[state.playerServerIdx]?.stream_url || '';
  if (!/^https?:\/\//i.test(url) || /\.(m3u8|mpd)([?#]|$)/i.test(url) || /127\.0\.0\.1|localhost/i.test(url)) return null;
  return thumbRefused.has(url) ? null : url;
}
function showSeekThumb(ratio: number, position: number) {
  const box = document.getElementById('seek-thumb');
  const url = thumbSourceUrl();
  if (!box || !url || typeof document.createElement !== 'function') return;
  window.clearTimeout(thumbIdle);
  if (!thumbVideo) {
    thumbVideo = document.createElement('video');
    thumbVideo.muted = true;
    thumbVideo.preload = 'metadata';
    thumbVideo.playsInline = true;
    thumbVideo.disablePictureInPicture = true;
    thumbVideo.addEventListener('error', () => {
      const failed = thumbVideo?.dataset.src;
      if (failed) thumbRefused.add(failed);
      document.getElementById('seek-thumb')?.setAttribute('hidden', '');
    });
    thumbVideo.addEventListener('seeked', () => {
      document.getElementById('seek-thumb')?.classList.add('ready');
      if (thumbWanted >= 0 && thumbVideo && Math.abs(thumbVideo.currentTime - thumbWanted) > 1.5) thumbVideo.currentTime = thumbWanted;
    });
    thumbVideo.addEventListener('loadedmetadata', () => {
      if (thumbVideo && thumbWanted >= 0) thumbVideo.currentTime = thumbWanted;
    });
  }
  if (thumbVideo.dataset.src !== url) {
    thumbVideo.dataset.src = url;
    thumbVideo.src = url;
    box.classList.remove('ready');
  }
  if (thumbVideo.parentElement !== box) box.appendChild(thumbVideo);
  box.hidden = false;
  box.style.left = `clamp(84px, ${ratio * 100}%, calc(100% - 84px))`;
  thumbWanted = position;
  // Seek to the latest hovered time once the previous seek finished.
  if (thumbVideo.readyState >= 1 && !thumbVideo.seeking) thumbVideo.currentTime = position;
}
function hideSeekThumb() {
  thumbWanted = -1;
  document.getElementById('seek-thumb')?.setAttribute('hidden', '');
  // Free the extra connection if the pointer does not come back soon.
  window.clearTimeout(thumbIdle);
  thumbIdle = window.setTimeout(releaseSeekThumb, 20000);
}
function releaseSeekThumb() {
  if (!thumbVideo) return;
  thumbVideo.removeAttribute('src');
  delete thumbVideo.dataset.src;
  thumbVideo.load();
  thumbVideo.remove();
}

/* ─────────────────────────── FULLSCREEN PLAYER HUD ─────────────────────────── */
const rates = [0.25,0.5,0.75,1,1.25,1.5,1.75,2,2.5,3];
let sleepHandle = 0;
let sleepUntil = 0;
let controlsLocked = false;
let appliedAudio = -1, appliedSubs = -1;
let mobileLink = '', mobileTimer = 0, mobileVersion = 0, mobilePending = false;
let mobileQr = '';

function setSleep(minutes: number) {
  window.clearTimeout(sleepHandle);
  sleepUntil = 0;
  if (!state.playerOpen || state.playerIsLive || ![15,30,60,90].includes(minutes)) return;
  sleepUntil = Date.now() + minutes * 60000;
  sleepHandle = window.setTimeout(() => {
    sleepUntil = 0;
    if (!state.playerOpen || state.playerIsLive) return;
    void closeFullscreenPlayer();
    showToast('Temporizador finalizado. Reproducción detenida.');
  }, minutes * 60000);
}

function sceneKey() {
  return currentEpisodeKey() || state.playerCurrentItem?.id || '';
}
function sceneMarks(): number[] {
  const marks = readProfileMap<number[]>('scenes')[sceneKey()];
  return Array.isArray(marks) ? marks.filter(t=>Number.isFinite(t) && t>=0).slice(0,40) : [];
}
function changeScene(remove?: number) {
  const id = sceneKey();
  if (!id || state.playerIsLive || !state.playerOpen) return;
  const markers = sceneMarks();
  if (remove === undefined && (!frameReady() || markers.length >= 40)) {
    return showToast(markers.length >= 40 ? 'Máximo de 40 marcas por vídeo.' : 'Espera a que empiece el vídeo.');
  }
  const pos = Math.floor(state.playerStatus?.position || 0);
  const next = remove === undefined ? [...new Set([...markers,pos])].sort((a,b)=>a-b) : markers.filter(t=>t!==remove);
  writeProfileMap('scenes', {...readProfileMap<number[]>('scenes'), [id]:next});
  if (state.modal === 'player_settings') renderModal();
  else showToast('Escena marcada en ' + fmtTime(pos));
}

function toggleControlLock() {
  controlsLocked = !controlsLocked;
  const hud = document.getElementById('player-hud');
  hud?.classList.toggle('locked',controlsLocked);
  resetHideControlsTimer();
  document.getElementById('p-unlock')?.focus();
}

function languageDefaults(st: PlayerStatus) {
  if (!IS_TAURI || !frameReady() || state.playerIsLive) return;
  const tracks = (kind:'audio'|'sub', list:TrackInfo[]) => {
    if (!list?.length || (kind==='audio' ? appliedAudio : appliedSubs) === playbackEpoch) return;
    if (kind==='audio') appliedAudio = playbackEpoch;
    else appliedSubs = playbackEpoch;
    const saved = savedTrackChoice(kind, list);
    if (saved != null) {
      const cur = list.find(t => t.selected)?.id ?? 0;
      if (saved !== cur) void invoke('mpv_set_'+kind,{id:saved}).catch(()=>{});
      return;
    }
    const lang = preferences[kind];
    if (!lang) return;
    const match = list.find(t => languageCodes[lang]?.includes((t.lang||'').toLowerCase().split(/[-_]/)[0]));
    if (kind==='sub' && lang==='off') void invoke('mpv_set_sub',{id:0}).catch(()=>{});
    else if (match && !match.selected) void invoke('mpv_set_'+kind,{id:match.id}).catch(()=>{});
  };
  tracks('audio',st.audio_tracks);
  tracks('sub',st.sub_tracks);
}

// Serialize native lifecycle calls so a late bind cannot survive cancellation.
let mobileQueue: Promise<void> = Promise.resolve();
function startMobileSession(version:number) {
  const pending=mobileQueue.then(()=>version===mobileVersion ? invoke<string>('mobile_start') : '');
  mobileQueue=pending.then(()=>{},()=>{});
  return pending;
}
function stopMobile() {
  mobileVersion++;
  window.clearTimeout(mobileTimer);
  if (mobileLink || mobilePending) mobileQueue=mobileQueue.then(()=>invoke<void>('mobile_stop')).catch(()=>{});
  mobilePending=false;
  mobileLink=mobileQr='';
}
function mobileAction(cmd:string) {
  if (!state.playerOpen || state.playerIsLive || controlsLocked || state.modal || !frameReady()) return;
  const volume=state.playerStatus?.volume ?? 100;
  switch (cmd) {
    case 'play': document.getElementById('p-play')?.click(); break;
    case 'back': case 'forward': void invoke('mpv_seek',{seconds:cmd==='back'?-10:10,relative:true}).catch(()=>{}); break;
    case 'mute': togglePlayerMute(); break;
    case 'up': case 'down': setPlayerVolume(volume+(cmd==='up'?5:-5)); break;
    case 'next': {
      const next=getNextEpisode();
      if (next && state.playerSeries) startNextEpisode(next);
      break;
    }
  }
}
async function toggleMobile() {
  if (mobileLink || mobilePending) {stopMobile();renderModal();return;}
  if (!IS_TAURI || !state.playerOpen || state.playerIsLive || isKidsProfile()) return;
  const version=++mobileVersion;
  mobilePending=true;
  renderModal();
  try {
    const makeQr=(await import('qrcode-generator')).default;
    if(version!==mobileVersion)return;
    const link=await startMobileSession(version);
    if(version!==mobileVersion)return;
    mobileLink=link;
    const qr=makeQr(0,'M');
    qr.addData(link);
    qr.make();
    mobileQr=qr.createSvgTag(4,16);
    mobilePending=false;
    const poll=async()=>{
      if(version!==mobileVersion)return;
      const st=state.playerStatus;
      const status=controlsLocked?'Controles bloqueados':state.modal?'Cierra el menú del PC':
        (st?.playing?'Reproduciendo':'En pausa')+' · '+fmtTime(st?.position||0)+' / '+fmtTime(st?.duration||0);
      const commands=await invoke<string[]|null>('mobile_sync',{status}).catch(()=>null);
      if(version!==mobileVersion)return;
      if (!commands) {stopMobile();if(state.modal==='player_settings')renderModal();return;}
      commands.forEach(mobileAction);
      mobileTimer=window.setTimeout(poll,350);
    };
    void poll();
  } catch {
    if(version!==mobileVersion)return;
    stopMobile();
    showToast('No se pudo activar el mando. Comprueba la red local.');
  }
  if (state.modal==='player_settings') renderModal();
}

let plannedDownload: {timer:number; title:string; at:number} | null=null;
function cancelPlannedDownload(){
  if(plannedDownload)window.clearTimeout(plannedDownload.timer);
  plannedDownload=null;
}
function scheduleDownload(at:number) {
  const server=state.playerServers[state.playerServerIdx];
  const item=state.playerCurrentItem;
  if(!server || !item || !IS_TAURI || state.playerIsLive || isKidsProfile() || !/^https?:\/\//i.test(server.stream_url))return;
  const delay=at-Date.now();
  if(!Number.isFinite(delay)|| delay<1000 || delay>86400000)return showToast('Elige una hora dentro de las próximas 24 horas.');
  const title=state.playerTitle;
  const profileId=state.activeProfileId;
  const args={id:state.playerCurrentEpisode?item.id+'_ep_'+state.playerCurrentEpisode.id:item.id,
    title,posterUrl:item.poster_url||null,url:server.stream_url,httpHeaders:server.http_headers||{}};
  cancelPlannedDownload();
  const timer=window.setTimeout(async()=>{
    plannedDownload=null;
    if(profileId!==state.activeProfileId||isKidsProfile())return;
    try{
      await invoke('start_resumable_download',args);
      if(profileId!==state.activeProfileId)return;
      state.playerDownloading=true;
      showToast('Descarga programada iniciada. Consulta Offline.');
    }catch{if(profileId===state.activeProfileId)showToast('No se pudo iniciar la descarga. Comprueba el enlace y las descargas activas.');}
  },delay);
  plannedDownload={timer,title,at};
  showToast('Descarga programada para '+new Date(at).toLocaleTimeString('es'));
  if(state.modal==='player_settings')renderModal();
}
function downloadPlanHtml(){
  if(plannedDownload)return `<small>${esc(plannedDownload.title)} · ${esc(new Date(plannedDownload.at).toLocaleString('es'))}</small><button id="unplan-download">Cancelar descarga programada</button>`;
  if(!IS_TAURI || !state.playerOpen || state.playerIsLive || !state.playerCurrentItem || isKidsProfile() ||
      !/^https?:\/\//i.test(state.playerServers[state.playerServerIdx]?.stream_url||''))return '';
  return `<label>Descargar en las próximas 24 h <input id="plan-time" type="time"></label><button id="plan-download">Programar descarga</button><small>Deja Super TV abierto en este perfil. El enlace podría caducar.</small>`;
}
function bindPlan(){
  document.getElementById('plan-download')?.addEventListener('click',()=>{
    const time=(document.getElementById('plan-time') as HTMLInputElement)?.value;
    if(!time)return showToast('Selecciona la hora de descarga.');
    const [h,m]=time.split(':').map(Number);
    const at=new Date();
    at.setHours(h,m,0,0);
    if(at.getTime()<=Date.now())at.setDate(at.getDate()+1);
    scheduleDownload(at.getTime());
  });
  document.getElementById('unplan-download')?.addEventListener('click',()=>{
    cancelPlannedDownload();
    if(document.getElementById('off-backdrop'))void openOfflineLibraryModal(true);
    else renderModal();
  });
}


function playerExtrasHtml(view:string) {
  if(view==='tools') return `<button class="va-settings-subhead" id="va-back-main">← Herramientas</button>
    <div class="extra-pane">
      <strong>Detener reproducción</strong>
      <div class="extra-line">${[15,30,60,90].map(m=>`<button data-sleep="${m}">${m} min</button>`).join('')}</div>
      ${sleepUntil?`<button data-sleep="0">Cancelar · quedan ${Math.ceil((sleepUntil-Date.now())/60000)} min</button>`:''}
      ${sceneKey()?`<button id="mark-now">＋ Marcar escena (B)</button>
      ${sceneMarks().map(t=>`<div class="extra-line"><button data-jump="${t}">▶ ${fmtTime(t)}</button><button data-forget="${t}" aria-label="Quitar marca ${fmtTime(t)}">×</button></div>`).join('')}`:''}
      ${downloadPlanHtml()}
      <button id="lock-controls">Bloquear controles</button>
      ${IS_TAURI && !isKidsProfile()?`<button id="mobile-toggle">${mobileLink?'Desconectar mando':mobilePending?'Cancelar vinculación':'Vincular móvil por QR'}</button>
      ${mobileQr?`<div class="pair-code">${mobileQr}</div><small>Escanea en 2 min y cierra este menú. Un dispositivo durante 2 h. Red local de confianza, sin cifrado. Solo controles y tiempo de reproducción.</small>`:'<small>Solo en tu red privada de confianza. Se desconecta al salir del vídeo.</small>'}`:''}
    </div>`;
  return '';
}

function bindPlayerExtras(root: HTMLElement) {
  bindPlan();
  document.getElementById('va-tools')?.addEventListener('click',()=>{state.playerSettingsView='tools';renderModal();});
  document.getElementById('va-audio-effects')?.addEventListener('click',()=>{state.modal='audio';renderModal();});
  document.getElementById('mobile-toggle')?.addEventListener('click',toggleMobile);
  document.getElementById('mark-now')?.addEventListener('click',()=>changeScene());
  document.getElementById('lock-controls')?.addEventListener('click',()=>{
    state.modal=null;renderModal();toggleControlLock();
  });
  root.querySelectorAll<HTMLElement>('[data-sleep]').forEach(b=>b.onclick=()=>{setSleep(Number(b.dataset.sleep));renderModal();});
  root.querySelectorAll<HTMLElement>('[data-jump]').forEach(b=>b.onclick=()=>{
    void invoke('mpv_seek',{seconds:Number(b.dataset.jump),relative:false}).catch(()=>{});
    state.modal=null;renderModal();resetHideControlsTimer();
  });
  root.querySelectorAll<HTMLElement>('[data-forget]').forEach(b=>b.onclick=()=>changeScene(Number(b.dataset.forget)));
}

function togglePlayerMute() {
  const st = state.playerStatus;
  if (!st) return;
  // Keep the user's gain. Zero on the slider is independent of the mute switch.
  const muted = !st.muted;
  void invoke('mpv_set_mute', { muted }).catch(() => showToast('No se pudo cambiar el sonido.'));
}

function setPlayerVolume(volume: number) {
  const v = Math.max(0, Math.min(IS_TAURI ? 200 : 100, volume));
  void invoke('mpv_set_volume', { volume: v }).catch(() => showToast('No se pudo cambiar el volumen.'));
  if (v > 0 && state.playerStatus?.muted) {
    void invoke('mpv_set_mute', { muted: false }).catch(() => showToast('No se pudo activar el sonido.'));
  }
}

function renderPlayerHud() {
  const hud = document.getElementById('player-hud');
  if (!hud) return;
  if (!state.playerOpen) {
    hud.innerHTML = '';
    return;
  }

  const st = state.playerStatus;
  const fitLabel = state.playerFitMode === 1 ? 'Estirar 16:9' : state.playerFitMode === 2 ? 'Zoom' : 'Ajustar';
  const hdLabel = state.scaling.enabled
    ? `${state.scaling.scaling_type}${state.scaling.frame_gen !== 'OFF' ? ` · ${state.scaling.target_fps} FPS` : ''}`
    : 'OFF';
  const audioPresetName = audioPresetInfo(state.playerAudioPreset).name;

  hud.innerHTML = `
    <button id="p-unlock" class="vesper-pill">Desbloquear · Esc</button>
    <div class="player-top">
      <button class="ctrl-icon-btn" id="p-back" title="Volver (Esc)">${ico('back', 19)}</button>
      <div class="player-title-box">
        <div class="player-title">${esc(state.playerTitle)}</div>
        <div class="player-subtitle">${esc(!state.playerIsLive && !state.playerCurrentEpisode
          ? state.playerServers[state.playerServerIdx]?.label || state.playerSubtitle : state.playerSubtitle)}</div>
      </div>
      <div class="mpv-gpu-pill" id="p-gpu-pill">⚡ libmpv GPU</div>
      ${state.playerServers.length > 1 ? `<button class="player-top-btn bordered" id="p-servers">${ico('server', 14)} Servidores (${state.playerServers.length})</button>` : ''}
      ${!state.playerIsLive && /^https?:\/\//i.test(state.playerServers[state.playerServerIdx]?.stream_url||'') ? `<button class="player-top-btn" id="p-download">${ico('download', 15)} ${state.playerDownloading ? 'Descargando...' : 'Descargar'}</button>` : ''}
      <button class="player-top-btn" id="p-cast" title="Transmitir a Smart TV (PIN, Wi-Fi DLNA o Bluetooth)">${ico('cast', 15)} Transmitir</button>
      <button class="player-top-btn" id="p-repair">${ico('wrench', 14)} Reparar</button>
      <button class="player-top-btn ${state.scaling.enabled ? 'active' : ''}" id="p-hd">${ico('hd', 15)} Mejora HD: ${esc(hdLabel)}</button>
      <button class="player-top-btn" id="p-fit">${ico('aspect', 15)} ${fitLabel}</button>
      <button class="player-top-btn ${state.showNerdStats ? 'active' : ''}" id="p-stats" title="Estadísticas técnicas (I)">Stats</button>
      <button class="player-top-btn" id="p-pip" title="Ventana flotante (PiP)">PiP</button>
      <button class="ctrl-icon-btn" id="p-full-top" title="Pantalla completa (F)">${ico('fullscreen', 17)}</button>
    </div>

    ${state.scaling.enabled && state.scaling.draw_fps ? `<div class="player-fps-badge" id="p-fps-badge">GPU ${state.scaling.target_fps} FPS</div>` : ''}

    <div id="p-center-slot">
      ${
        state.playerError
          ? `<div class="player-center-card" style="border-color:var(--danger);">
              <div style="color:var(--danger);font-weight:800;margin-bottom:10px;">${esc(state.playerError)}</div>
              <button class="btn-vesper-primary" id="p-retry" style="height:36px;padding:0 16px;font-size:12px;">Reintentar</button>
            </div>`
          : !frameReady() || st?.buffering
          ? `<div class="player-center-card"><div class="spinner"></div><div>Conectando con libmpv GPU...</div></div>`
          : ''
      }
    </div>

    <div class="player-bottom">
      ${
        !state.playerIsLive
          ? `<div class="seek-row">
              <span id="p-pos">${fmtTime(st?.position || 0)}</span>
              <div class="seek-track-wrap">
                <div class="seek-buffer-bg">
                  <div class="seek-buffer-fill" id="p-buf-fill"></div>
                  <div class="seek-progress-fill" id="p-prog-fill"></div>
                </div>
                <div class="seek-thumb" id="seek-thumb" hidden aria-hidden="true"></div>
                <output id="seek-time" hidden></output>
                <input type="range" class="seek-slider" id="p-seek" aria-label="Posición de reproducción" min="0" max="${Math.max(st?.duration || 1, 1)}" step="0.5" value="${st?.position || 0}">
              </div>
              <span id="p-dur">${fmtTime(st?.duration || 0)}</span>
            </div>`
          : ''
      }
      <div class="controls-row">
        <button class="player-play-circle" id="p-play" aria-label="Reproducir o pausar">${ico(st?.playing ? 'pause' : 'play', 16)}</button>
        ${
          !state.playerIsLive
            ? `<button class="ctrl-icon-btn" id="p-rew" title="-10s">${ico('replay10', 18)}</button>
               <button class="ctrl-icon-btn" id="p-fwd" title="+10s">${ico('fwd10', 18)}</button>`
            : `<span class="live-badge-red" style="margin:0 8px;">EN VIVO</span>`
        }
        <button class="ctrl-icon-btn" id="p-mute" aria-label="Silenciar" aria-pressed="${!!st?.muted}" title="${st?.muted ? 'Activar sonido (M)' : 'Silenciar (M)'}">${ico(st?.muted || (st?.volume ?? 100) === 0 ? 'vol_mute' : 'vol', 18)}</button>
        <input type="range" class="vol-slider" id="p-vol" aria-label="Volumen" min="0" max="${IS_TAURI ? 200 : 100}" value="${Math.round(st?.volume ?? 100)}">
        <span id="p-vol-lbl" style="font-size:11.5px;color:rgba(255,255,255,0.75);min-width:36px;">${Math.round(st?.volume ?? 100)}%</span>
        <div style="flex:1;"></div>
        ${!state.playerIsLive && state.playerSeries && state.playerCurrentEpisode
          ? `<button class="player-top-btn" id="p-episodes" aria-label="Episodios" title="Episodios (E)">${ico('grid', 16)} Episodios</button>` : ''}
        <button class="player-top-btn ${state.modal === 'subs' ? 'active' : ''}" id="p-subs" title="Subtítulos (CC)">${ico('cc', 17)}</button>
        <button class="ctrl-icon-btn ${state.modal === 'player_settings' || state.modal === 'quality' || state.modal === 'audio' || state.modal === 'speed' ? 'va-active' : ''}" id="p-settings-menu" title="Ajustes (Calidad, Idioma, Velocidad)">${ico('tune', 18)}</button>
        <button class="ctrl-icon-btn" id="p-cast-bot" title="Transmitir a Smart TV">${ico('cast', 17)}</button>
        <button class="ctrl-icon-btn" id="p-full-bot" title="Pantalla completa (F)">${ico('fullscreen', 17)}</button>
      </div>
    </div>
  `;

  document.getElementById('p-unlock')?.addEventListener('click',toggleControlLock);
  hud.onmousemove = () => resetHideControlsTimer();
  hud.ondblclick = (e) => {
    if (controlsLocked || (e.target as HTMLElement).closest('button, input')) return;
    const fraction = e.clientX / window.innerWidth;
    if (!state.playerIsLive && (fraction < 0.3 || fraction > 0.7)) {
      void invoke('mpv_seek',{seconds:fraction<0.3?-10:10,relative:true}).catch(()=>{});
      showToast(fraction<0.3?'−10 s':'+10 s');
      return;
    }
    invoke('mpv_toggle_pause').catch(() => {});
  };

  document.getElementById('p-back')?.addEventListener('click', closeFullscreenPlayer);
  document.getElementById('p-play')?.addEventListener('click', () => {
    const nextPaused = Boolean(state.playerStatus?.playing);
    invoke('mpv_toggle_pause').catch(() => {});
    if (state.castSession) {
      invoke('tv_cast_sync_state', { paused: nextPaused, seekSec: null }).catch(() => {});
    }
    if (chromecastActive) {
      invoke('chromecast_control', { action: nextPaused ? 'pause' : 'play', seekSec: null }).catch(() => {});
    }
  });
  document.getElementById('p-rew')?.addEventListener('click', () => invoke('mpv_seek', { seconds: -10, relative: true }).catch(() => {}));
  document.getElementById('p-fwd')?.addEventListener('click', () => invoke('mpv_seek', { seconds: 10, relative: true }).catch(() => {}));
  document.getElementById('p-mute')?.addEventListener('click', togglePlayerMute);
  document.getElementById('p-vol')?.addEventListener('input', (e) => {
    const v = Number((e.target as HTMLInputElement).value);
    const lbl = document.getElementById('p-vol-lbl');
    if (lbl) lbl.textContent = `${v}%`;
    setPlayerVolume(v);
  });
  const slider=document.getElementById('p-seek') as HTMLInputElement|null;
  const hint=document.getElementById('seek-time');
  if(slider&&hint){
    const marks=sceneMarks();
    slider.onpointermove=(e)=>{
      const rect=slider.getBoundingClientRect();
      const ratio=Math.min(1,Math.max(0,(e.clientX-rect.left)/Math.max(1,rect.width)));
      const position=ratio*Number(slider.max);
      const marked=marks.find(m=>Math.abs(m-position)<3);
      hint.hidden=false;
      hint.style.left='clamp(56px,'+ratio*100+'%,calc(100% - 56px))';
      hint.textContent=fmtTime(position)+(marked===undefined?'':' · ★');
      showSeekThumb(ratio,position);
    };
    slider.onpointerleave=()=>{hint.hidden=true;hideSeekThumb();};
  }
  document.getElementById('p-seek')?.addEventListener('change', (e) => {
    const v = Number((e.target as HTMLInputElement).value);
    invoke('mpv_seek', { seconds: v, relative: false }).catch(() => {});
    if (state.castSession) {
      invoke('tv_cast_sync_state', { paused: null, seekSec: v }).catch(() => {});
    }
    if (chromecastActive) {
      invoke('chromecast_control', { action: 'seek', seekSec: v }).catch(() => {});
    }
  });

  document.getElementById('p-servers')?.addEventListener('click', () => {
    state.modal = 'servers';
    renderModal();
  });
  document.getElementById('p-cast')?.addEventListener('click', () => {
    void openCastModal(null);
  });
  document.getElementById('p-cast-bot')?.addEventListener('click', () => {
    void openCastModal(null);
  });
  document.getElementById('p-episodes')?.addEventListener('click', openEpisodePicker);
  document.getElementById('p-settings-menu')?.addEventListener('click', () => {
    if (state.modal === 'player_settings') {
      state.modal = null;
    } else {
      state.playerSettingsView = 'main';
      state.modal = 'player_settings';
    }
    renderModal();
  });
  document.getElementById('p-quality')?.addEventListener('click', () => {
    state.modal = 'quality';
    renderModal();
  });
  document.getElementById('p-hd')?.addEventListener('click', () => {
    state.modal = 'scaling';
    renderModal();
  });
  document.getElementById('p-audio-preset')?.addEventListener('click', () => {
    state.modal = 'audio';
    renderModal();
  });
  document.getElementById('p-audio')?.addEventListener('click', () => {
    state.modal = 'audio';
    renderModal();
  });
  document.getElementById('p-subs')?.addEventListener('click', () => {
    state.modal = 'subs';
    renderModal();
  });
  document.getElementById('p-speed')?.addEventListener('click', () => {
    state.modal = 'speed';
    renderModal();
  });
  document.getElementById('p-fit')?.addEventListener('click', () => {
    state.playerFitMode = (state.playerFitMode + 1) % 3;
    invoke('mpv_set_fit_mode', { mode: state.playerFitMode }).catch(() => {});
    renderPlayerHud();
  });
  document.getElementById('p-repair')?.addEventListener('click', () => {
    void retryCurrentServer();
  });
  document.getElementById('p-download')?.addEventListener('click', async () => {
    if (state.playerDownloading) {
      await invoke('pause_offline_download').catch(() => {});
      state.playerDownloading = false;
      state.playerDownloadStatus = '';
      showToast('Descarga pausada (puedes reanudarla desde Offline)');
      renderPlayerHud();
      return;
    }
    const srv = state.playerServers[state.playerServerIdx];
    if (!srv) return;
    state.playerDownloading = true;
    state.playerDownloadStatus = 'Conectando...';
    renderPlayerHud();
    showToast('Descargando en Biblioteca Offline (toca de nuevo para pausar)');
    try {
      await invoke<string>('start_resumable_download', {
        id: state.playerCurrentEpisode
          ? `${state.playerCurrentItem?.id}_ep_${state.playerCurrentEpisode.id}`
          : state.playerCurrentItem?.id || `dl_${Date.now()}`,
        title: state.playerTitle,
        posterUrl: state.playerCurrentItem?.poster_url || null,
        url: srv.stream_url,
        httpHeaders: srv.http_headers || {},
      });
    } catch (e: any) {
      state.playerDownloading = false;
      showToast(`Error descargando: ${e}`);
      renderPlayerHud();
    }
  });

  const doFull = async () => {
    state.playerFullscreen = await invoke<boolean>('toggle_fullscreen').catch(() => !state.playerFullscreen);
    scheduleMpvRectSync();
  };
  document.getElementById('p-stats')?.addEventListener('click', () => {
    state.showNerdStats = !state.showNerdStats;
    updateNerdStatsOverlay();
    renderPlayerHud();
  });
  document.getElementById('p-pip')?.addEventListener('click', () => togglePipMode());
  document.getElementById('p-full-top')?.addEventListener('click', doFull);
  document.getElementById('p-full-bot')?.addEventListener('click', doFull);
  document.getElementById('p-retry')?.addEventListener('click', () => {
    void retryCurrentServer();
  });
}

function updatePlayerHudLive(st: PlayerStatus) {
  const posEl = document.getElementById('p-pos');
  const durEl = document.getElementById('p-dur');
  const seekEl = document.getElementById('p-seek') as HTMLInputElement | null;
  const bufFill = document.getElementById('p-buf-fill');
  const progFill = document.getElementById('p-prog-fill');
  const playBtn = document.getElementById('p-play');
  const pill = document.getElementById('p-gpu-pill');
  const fpsBadge = document.getElementById('p-fps-badge');
  const center = document.getElementById('p-center-slot');

  const mute = document.getElementById('p-mute');
  const volume = document.getElementById('p-vol') as HTMLInputElement | null;
  const label = document.getElementById('p-vol-lbl');
  if (volume && !volume.matches(':active')) {
    const value = String(Math.round(st.volume));
    if (volume.value !== value) volume.value = value;
    if (label && label.textContent !== value + '%') label.textContent = value + '%';
  }
  const silent = st.muted || st.volume === 0;
  if (mute && mute.dataset.sound !== String(st.muted) + silent) {
    mute.dataset.sound = String(st.muted) + silent;
    mute.setAttribute('aria-pressed', String(st.muted));
    mute.title = st.muted ? 'Activar sonido (M)' : 'Silenciar (M)';
    mute.innerHTML = ico(silent ? 'vol_mute' : 'vol', 18);
  }
  if (posEl) posEl.textContent = fmtTime(st.position);
  if (durEl) durEl.textContent = fmtTime(st.duration);
  if (seekEl && st.duration > 0) {
    seekEl.max = String(st.duration);
    if (!seekEl.matches(':active')) seekEl.value = String(st.position);
    seekEl.setAttribute('aria-valuetext', fmtTime(st.position));
  }
  if (bufFill && st.duration > 0) {
    const pct = Math.min(100, ((st.position + st.buffer_secs) / st.duration) * 100);
    bufFill.style.width = `${pct.toFixed(1)}%`;
  }
  if (progFill && st.duration > 0) {
    const pct = Math.min(100, (st.position / st.duration) * 100);
    progFill.style.width = `${pct.toFixed(2)}%`;
  }
  if (playBtn && playBtn.dataset.playing !== String(st.playing)) {
    playBtn.dataset.playing = String(st.playing);
    playBtn.setAttribute('aria-label', st.playing ? 'Pausar' : 'Reproducir');
    playBtn.innerHTML = ico(st.playing ? 'pause' : 'play', 16);
  }
  if (pill) {
    const buf = st.buffer_secs > 0 ? ` • Buffer +${Math.round(st.buffer_secs)}s` : '';
    pill.textContent = `⚡ libmpv GPU${buf}`;
  }
  if (fpsBadge) {
    fpsBadge.textContent =
      st.source_fps > 0
        ? `${Math.round(st.source_fps)} / ${Math.round(st.fps || st.source_fps)} FPS · ${state.scaling.scaling_type}`
        : `GPU ${state.scaling.target_fps} FPS`;
  }
  if (center && !state.playerError) {
    const waiting = !frameReady() || st.buffering;
    if (center.dataset.waiting === String(waiting)) return;
    center.dataset.waiting = String(waiting);
    center.innerHTML = waiting
      ? `<div class="player-center-card"><div class="spinner"></div><div>Conectando con libmpv GPU...</div></div>`
      : '';
  }
}

/* ─────────────────────────── MODALS (SCALING 3.1, SETTINGS, PROFILES, SERVICES HUB, SEARCH) ─────────────────────────── */
let serviceRequest = 0;
let serviceStatus: 'loading' | 'ready' | 'error' = 'ready';
async function loadServiceHubPreview(idx: number) {
  const request = ++serviceRequest;
  state.serviceHubIdx = idx;
  state.serviceHubRows = [];
  const service = SERVICE_SLOTS[idx];
  serviceStatus = service?.tmdbId ? 'loading' : 'ready';
  if (!service?.tmdbId) return;
  try {
    const rows = await resolveWithDeadline(invoke<CatalogRow[]>('get_service_sections', {
      providerId: service.tmdbId,
      serviceLabel: service.label,
    }));
    if (request !== serviceRequest) return;
    state.serviceHubRows = rows.filter(row => row.items.length);
    serviceStatus = 'ready';
  } catch {
    if (request !== serviceRequest) return;
    serviceStatus = 'error';
  }
  if (state.modal === 'services_hub') renderModal();
}

let searchVersion = 0;
const blankFilters = () => ({year:'',source:'',rating:'',group:'',played:''});
let facets = blankFilters();
let expandedSources = new Set<string>();
const normalizedTitle = (text:string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim().replace(/\s+/g,' ');
function contentKey(item:MediaItem) {
  const key = item.tmdb_id ? 'tmdb:'+item.tmdb_id : item.imdb_id ? 'imdb:'+item.imdb_id :
    item.year && item.title ? normalizedTitle(item.title)+'|'+item.year : 'id:'+item.id;
  return item.kind+'|'+key;
}
function groupTitles(items:MediaItem[]) {
  const groups = new Map<string,MediaItem[]>();
  for (const item of items) {
    const key=contentKey(item);
    const group=groups.get(key);
    if(group) group.push(item);
    else groups.set(key,[item]);
  }
  return [...groups.values()];
}
const scoreOf=(item:MediaItem)=>Number.parseFloat(String(item.rating||'0').replace(',','.'))||0;
function matchesFacets(item:MediaItem, played:Record<string,number>) {
  return (searchKind==='all'||item.kind===searchKind)
    && (!facets.year||String(item.year)===facets.year)
    && (!facets.group||item.group===facets.group)
    && (!facets.source||item.source_name===facets.source)
    && (!facets.rating||scoreOf(item)>=Number(facets.rating))
    && (!facets.played||Date.now()-played[item.id]<7*86400000);
}
function searchControls(items:MediaItem[]) {
  const control=(key:keyof typeof facets,label:string,choices:(string|null|undefined)[])=>{
    const values=[...new Set(choices.filter(Boolean) as string[])].sort();
    if(key==='year') values.reverse();
    if(facets[key]&&!values.includes(facets[key])) values.unshift(facets[key]);
    if(!values.length)return '';
    return `<select aria-label="${label}" data-facet="${key}"><option value="">${label}</option>${values.map(value=>`<option value="${esc(value)}" ${facets[key]===value?'selected':''}>${esc(value)}${key==='rating'?' ★ o más':''}</option>`).join('')}</select>`;
  };
  return `<div class="discover-tools">
    ${control('year','Año',items.map(i=>i.year))}
    ${control('source','Fuente',items.map(i=>i.source_name))}
    ${control('group','Categoría',items.map(i=>i.group))}
    ${control('rating','Puntuación',['6','7','8','9'])}
    <button id="recent-ok" aria-pressed="${!!facets.played}" title="Mostraron imagen en este perfil en los últimos 7 días">Con reproducción reciente</button>
    ${Object.values(facets).some(Boolean)?'<button id="reset-facets">Limpiar filtros</button>':''}
  </div>`;
}
function recentQueries() {
  return preferences.remember && !isKidsProfile()?readStrings('supertv_search_'+state.activeProfileId).slice(0,8):[];
}
function rememberSearch(){
  const q=state.searchQuery.trim().slice(0,80);
  if (!preferences.remember || isKidsProfile() || q.length<2) return;
  try {localStorage.setItem('supertv_search_'+state.activeProfileId,JSON.stringify([q,...recentQueries().filter(t=>t!==q)].slice(0,8)));} catch {}
}
function bindDiscovery(root:HTMLElement, visible:MediaItem[]) {
  const refresh = () => {
    const grid=document.querySelector('.search-grid-5');
    if(grid) grid.scrollTop=0;
    refreshSearchView();
  };
  root.querySelectorAll<HTMLSelectElement>('[data-facet]').forEach(select=>select.onchange=()=>{
    const key=select.dataset.facet as keyof typeof facets;
    if(!Object.hasOwn(facets,key))return;
    facets[key]=select.value;
    refresh();
    root.querySelector<HTMLSelectElement>('[data-facet="'+key+'"]')?.focus();
  });
  document.getElementById('recent-ok')?.addEventListener('click',()=>{
    facets.played=facets.played?'':'yes';refresh();document.getElementById('recent-ok')?.focus();
  });
  document.getElementById('reset-facets')?.addEventListener('click',()=>{facets=blankFilters();refresh();});
  root.querySelectorAll<HTMLElement>('[data-sources]').forEach(btn=>btn.onclick=()=>{
    const id=btn.dataset.sources!;
    if(expandedSources.has(id))expandedSources.delete(id);else expandedSources.add(id);
    refreshSearchView();
    Array.from(root.querySelectorAll<HTMLElement>('[data-sources]')).find(b=>b.dataset.sources===id)?.focus();
  });
  document.getElementById('surprise')?.addEventListener('click',()=>{
    const pick = visible[Math.floor(Math.random()*visible.length)];
    if(!pick)return;
    Array.from(root.querySelectorAll<HTMLElement>('[data-search-id]')).find(b=>b.dataset.searchId===pick.id)?.click();
  });
  root.querySelectorAll<HTMLElement>('[data-query]').forEach(btn=>btn.onclick=()=>void runSearch(btn.dataset.query||''));
  document.getElementById('forget-search')?.addEventListener('click',()=>{
    localStorage.removeItem('supertv_search_'+state.activeProfileId);refresh();
  });
}

let searchKind = 'all';
let rowRevision = 0;
function resetSearchContext() {
  rowRevision++;
  searchVersion++;
  window.clearTimeout(searchTimer);
  searchKind = 'all';
  facets=blankFilters();
  expandedSources.clear();
  state.searchRowItems = [];
  state.searchModalTitle = '';
  state.searchProblem = '';
  state.searchPending = false;
  searchLiveChannels = [];
  searchLiveHits = [];
}
let searchTimer = 0;
// Universal search: live channels (loaded lists) and EPG programmes shown above VOD results.
let searchLiveChannels: MediaItem[] = [];
let searchLiveHits: EpgSearchHit[] = [];

async function openCastModal(liveOverride?: MediaItem | null) {
  let streamUrl = '';
  let headers: Record<string, string> = {};
  let title = state.playerTitle || 'Super TV';
  let isLive = state.playerIsLive;
  let posSec = state.playerStatus?.position || 0;

  if (liveOverride) {
    title = liveOverride.title;
    isLive = true;
    posSec = 0;
    try {
      const srv = await invoke<StreamServer>('resolve_live_channel', { channel: liveOverride, isRetry: false });
      streamUrl = srv.stream_url;
      headers = srv.http_headers || {};
    } catch {
      streamUrl = liveOverride.stream_url || '';
      headers = liveOverride.http_headers || {};
    }
  } else {
    const srv = state.playerServers[state.playerServerIdx];
    if (srv) {
      streamUrl = srv.stream_url;
      headers = srv.http_headers || {};
    }
  }

  if (!streamUrl) {
    showToast('Inicia una película o canal primero para transmitir al TV.');
    return;
  }

  state.modal = 'cast';
  state.dlnaScanning = true;
  castSourceUrl = streamUrl;
  castIsLive = isLive;
  castPosition = posSec;
  renderModal();
  void scanChromecasts();

  try {
    state.castSession = await invoke<CastSessionInfo>('tv_cast_start_session', {
      title,
      streamUrl,
      httpHeaders: headers,
      isLive,
      positionSec: posSec,
    });
    if (state.modal === 'cast') renderModal();
  } catch (e: any) {
    showToast(`Error iniciando transmisión: ${e}`);
  }

  invoke<DlnaDevice[]>('tv_cast_scan_dlna')
    .then((devs) => {
      state.dlnaDevices = devs || [];
      state.dlnaScanning = false;
      if (state.modal === 'cast') renderModal();
    })
    .catch(() => {
      state.dlnaScanning = false;
      if (state.modal === 'cast') renderModal();
    });
}

async function openRowExplorer(rowTitle: string, fallbackItems: MediaItem[]) {
  resetSearchContext();
  const revision = rowRevision;
  state.searchModalTitle = rowTitle;
  state.searchQuery = '';
  state.searchResults = [];
  state.searchRowItems = fallbackItems.filter(allowedForProfile);
  state.modal = 'search';
  renderModal();
  if (state.section === 'history'||rowTitle==='Top 10 por puntuación') return;
  try {
    const full = await invoke<MediaItem[]>('get_row_items_full', {
      rowTitle,
      section: state.section === 'history' || state.section === 'live' ? 'home' : state.section,
      sourceFilter: state.sourceFilter,
      serviceFilter: state.serviceFilter,
    });
    if (revision === rowRevision && Array.isArray(full) && full.length > 0 && state.modal === 'search' && state.searchModalTitle === rowTitle) {
      state.searchRowItems = full.filter(allowedForProfile);
      refreshSearchView();
    }
  } catch {}
}

async function setAudioPreset(preset: string) {
  const prev = state.playerAudioPreset;
  state.playerAudioPreset = preset;
  try {
    const applied = await invoke<string>('mpv_set_audio_preset', { preset });
    state.playerAudioPreset = applied;
    showToast(applied === 'off' ? 'Audio original restaurado' : `Filtro de audio CAM: ${audioPresetInfo(applied).name}`);
  } catch (e: any) {
    state.playerAudioPreset = prev;
    showToast(`No se pudo cambiar el filtro de audio: ${e}`);
  }
  renderPlayerHud();
  if (state.modal === 'audio') renderModal();
}

function openSearch() {
  if (state.playerOpen || state.detailItem || (state.modal && state.modal !== 'search')) return;
  resetSearchContext();
  state.modal = 'search';
  if (state.searchQuery.trim()) {
    void runSearch(state.searchQuery);
    document.getElementById('global-search-input')?.focus();
    return;
  }
  renderModal();
  document.getElementById('global-search-input')?.focus();
  if (state.searchQuery || state.popularItems.length) return;
  void invoke<MediaItem[]>('get_popular_items').then(items => {
    if (!Array.isArray(items)) return;
    state.popularItems = items;
    if (state.modal === 'search' && !state.searchQuery) refreshSearchView();
  }).catch(() => {});
}

function refreshSearchView() {
  const input = document.getElementById('global-search-input') as HTMLInputElement | null;
  const focused = document.activeElement as HTMLElement | null;
  const selectedId = focused?.dataset?.searchId;
  const selectedKind = focused?.dataset?.searchKind;
  const selectedMark = focused?.dataset?.quickList;
  const restore = !focused || focused === input || focused.classList?.contains('kbd-btn');
  const caret = input?.value === state.searchQuery ? input.selectionStart : state.searchQuery.length;
  const scroll = document.querySelector('.search-grid-5')?.scrollTop ?? 0;
  renderModal();
  const grid = document.querySelector('.search-grid-5');
  if (grid) grid.scrollTop = scroll;
  if (selectedKind || selectedMark) {
    const selector = selectedKind ? '[data-search-kind]' : '.search-grid-5 [data-quick-list]';
    Array.from(document.querySelectorAll<HTMLElement>(selector)).find(node => selectedKind
      ? node.dataset.searchKind === selectedKind : node.dataset.quickList === selectedMark)?.focus({preventScroll:true});
  }
  if (selectedId) {
    const card = Array.from(document.querySelectorAll<HTMLElement>('[data-search-id]'))
      .find(node => node.dataset.searchId === selectedId);
    card?.focus({preventScroll: true});
  }
  if (restore) {
    const next = document.getElementById('global-search-input') as HTMLInputElement | null;
    next?.focus();
    next?.setSelectionRange(caret, caret);
  }
}

async function runSearch(q: string, resume = false) {
  window.clearTimeout(searchTimer);
  const version = ++searchVersion;
  const query = q.trim();
  const current = () => version === searchVersion && state.modal === 'search' && state.searchQuery === q;
  state.searchQuery = q;
  if (!resume) {
    state.searchResults = [];
    const grid = document.querySelector('.search-grid-5');
    if (grid) grid.scrollTop = 0;
  }
  state.searchProblem = '';
  state.searchPending = query.length >= 2;
  const lowered = query.toLowerCase();
  searchLiveChannels = query.length >= 2 && !isKidsProfile()
    ? state.liveChannels.filter((c) => c.title.toLowerCase().includes(lowered)).slice(0, 8)
    : [];
  searchLiveHits = [];
  refreshSearchView();
  if (!state.searchPending) return;
  if (IS_TAURI && query.length >= 3 && !isKidsProfile()) {
    void resolveWithDeadline(invoke<EpgSearchHit[]>('search_epg_live', { query }))
      .then((hits) => {
        if (!current() || !Array.isArray(hits) || !hits.length) return;
        searchLiveHits = hits.slice(0, 8);
        refreshSearchView();
      })
      .catch(() => {});
  }
  const commands = IS_TAURI ? ['search_catalog', 'search_remote_catalog'] : ['search_catalog'];
  const batches: MediaItem[][] = commands.map(() => []);
  const previous = resume ? state.searchResults : [];
  let pending = commands.length;
  await Promise.all(commands.map(async (cmd, index) => {
    try {
      const results = await resolveWithDeadline(invoke<MediaItem[]>(cmd, {query}));
      if (!Array.isArray(results)) throw new Error('Respuesta inválida');
      batches[index] = results;
    } catch {
      if (current()) state.searchProblem = 'No se pudieron consultar todas las fuentes.';
    }
    if (!current()) return;
    state.searchPending = --pending > 0;
    const seen = new Set<string>();
    state.searchResults = [...batches.flat(), ...(pending || state.searchProblem ? previous : [])].filter(item => {
      if (seen.has(item.id) || !allowedForProfile(item)) return false;
      seen.add(item.id);
      return true;
    }).slice(0, 150);
    refreshSearchView();
  }));
}

function renderModal() {
  syncOverlayFocus();
  if (state.modal !== 'search') {
    window.clearTimeout(searchTimer);
    searchVersion++;
    state.searchPending = false;
    state.searchProblem = '';
  }
  const root = document.getElementById('modal-root');
  if (!root) return;
  posterObservers.get(root)?.disconnect();
  if (!state.modal) {
    root.innerHTML = '';
    return;
  }

  let body = '';

  if (state.modal === 'agenda') {
    body=agendaHtml();
  } else if (state.modal === 'source_picker') {
    const snap = state.snapshot;
    const primaryCount =
      (snap?.starlatino_count || 0) +
      (snap?.magis_count || 0) +
      (snap?.videoapi_count || 0) +
      (snap?.tmdb_count || 0);
    const sources = [
      { id: 'primary', icon: 'shield', title: 'Catálogo Principal (Magis + VideoAPI + StarLatino)', sub: `${primaryCount} títulos activos · Estrenos, Tendencias y Populares` },
      { id: 'starlatino', icon: 'star_fill', title: 'StarLatino (Catálogo Viejo · 10.500+)', sub: `${snap?.starlatino_count || 0} películas y series activas` },
      { id: 'videoapi', icon: 'bolt', title: 'Servidor VideoAPI (Estrenos y Tendencias)', sub: `${snap?.videoapi_count || 0} películas, series, anime y novelas actualizadas` },
      { id: 'lamovie', icon: 'film', title: 'Servidor LaMovie', sub: `${snap?.lamovie_count || 0} títulos (separado del principal)` },
      { id: 'magis', icon: 'server', title: 'Servidor 2 (Magis TV / Motor Local)', sub: `${snap?.magis_count || 0} títulos · ${snap?.magis_ready ? 'Conectado' : 'Sin detectar'}` },
      { id: 'tmdb', icon: 'hub', title: 'Catálogo Tercero (TMDB)', sub: `${snap?.tmdb_count || 0} estrenos y tendencias` },
    ];
    body = `
      <div class="modal-card" style="width:540px;">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:16px;">
          <div>
            <div style="display:flex;align-items:center;gap:10px;">
              <span style="color:var(--accent);">${ico('server', 20)}</span>
              <h3 style="font-size:19px;font-weight:800;">Fuentes y servidores</h3>
            </div>
            <div style="font-size:12px;color:var(--muted);margin-top:4px;">Elige qué catálogo alimenta Inicio y las secciones.</div>
          </div>
          <button class="ctrl-icon-btn" id="m-close">${ico('close', 18)}</button>
        </div>
        <div style="display:flex;flex-direction:column;gap:9px;">
          ${sources
            .map(
              (s) => `
            <div class="source-card-row ${state.sourceFilter === s.id ? 'active' : ''}" data-pick-src="${s.id}">
              <span style="color:${state.sourceFilter === s.id ? 'var(--accent)' : 'rgba(255,255,255,0.68)'};">${ico(s.icon, 18)}</span>
              <div style="flex:1;min-width:0;">
                <div style="font-weight:800;font-size:13.5px;color:${state.sourceFilter === s.id ? 'var(--accent)' : '#fff'};">${s.title}</div>
                <div style="font-size:11px;color:var(--muted);margin-top:2px;">${s.sub}</div>
              </div>
              ${state.sourceFilter === s.id ? '<span class="palette-check">✓</span>' : ''}
            </div>`
            )
            .join('')}
        </div>
      </div>`;
  } else if (state.modal === 'search') {
    const hasQ = state.searchQuery.trim().length > 0;
    const inRowMode = !!state.searchModalTitle;
    const query = normalizedTitle(state.searchQuery);
    const pool = inRowMode ? state.searchRowItems.filter(it => normalizedTitle(it.title).includes(query)) : [];
    if (hasQ) pool.push(...state.searchResults);
    else if (!inRowMode) pool.push(...state.popularItems);
    const seen = new Set<string>();
    const results = pool.filter(it => {
      if (seen.has(it.id) || !allowedForProfile(it)) return false;
      seen.add(it.id);
      return true;
    });
    const played = readProfileMap<number>('played');
    const matching=results.filter(it=>matchesFacets(it,played));
    const groups=groupTitles(matching);
    const grouped=new Map(groups.map(group=>[group[0].id,group]));
    const displayList=groups.flatMap(group=>expandedSources.has(group[0].id)?group:[group[0]]);
    const recent=!hasQ && !inRowMode?recentQueries():[];
    const showLive = hasQ && searchKind === 'all' && !isKidsProfile() && !Object.values(facets).some(Boolean);
    const hasLive = showLive && (searchLiveChannels.length || searchLiveHits.length);
    const filters = [['all','Todo'],['movie','Películas'],['series','Series']];
    const headerTitle = hasQ
      ? inRowMode
        ? `${state.searchModalTitle} · "${state.searchQuery.trim()}"`
        : `Resultados para "${state.searchQuery.trim()}"`
      : inRowMode
      ? state.searchModalTitle
      : 'Búsqueda popular';
    const bgUrl = displayList[0]?.backdrop_url || displayList[0]?.poster_url || '';
    const alphaRows = [
      ['A', 'Á', 'B', 'C', 'D', 'E', 'É'],
      ['F', 'G', 'H', 'I', 'Í', 'J', 'K'],
      ['L', 'M', 'N', 'Ñ', 'O', 'Ó', 'P'],
      ['Q', 'R', 'S', 'T', 'U', 'Ú', 'Ü'],
      ['V', 'W', 'X', 'Y', 'Z'],
    ];
    const numRows = [
      ['1', '2', '3', '4', '5', '6', '7'],
      ['8', '9', '0', '-', ':', '.', '&'],
    ];
    const rows = state.searchNumbersMode ? numRows : alphaRows;

    root.innerHTML = `
      <div class="search-fullscreen" role="dialog" aria-modal="true" aria-label="Buscar títulos">
        <div class="search-bg" style="background-image:url('${backgroundUrl(bgUrl)}')"></div>
        <aside class="search-left">
          <div>
            <button class="vesper-pill" id="m-close" style="height:36px;">${ico('back', 15)} Volver</button>
          </div>
          <input id="global-search-input" class="live-search-input" style="margin:0;height:44px;font-size:14px;" aria-label="Buscar películas y series" placeholder="Buscar películas y series…" value="${esc(state.searchQuery)}">
          ${hasQ && displayList.length ? `<div class="query-hints">${displayList.filter(i=>normalizedTitle(i.title).startsWith(query)&&normalizedTitle(i.title)!==query).slice(0,3).map(i=>`<button data-query="${esc(i.title)}">${esc(i.title)}</button>`).join('')}</div>`:''}
          <div class="search-kbd-actions">
            <button class="kbd-btn" id="kbd-mode" aria-label="Alternar letras y números">${state.searchNumbersMode ? 'ABC' : '123'}</button>
            <button class="kbd-btn" id="kbd-clear" aria-label="Limpiar búsqueda" title="Limpiar">⊗</button>
            <button class="kbd-btn" id="kbd-bs" aria-label="Borrar carácter" title="Borrar">⌫</button>
            <button class="kbd-btn primary" id="kbd-go">Buscar</button>
          </div>
          <div class="kbd-grid">
            ${rows
              .map(
                (r, ri) => `
              <div class="kbd-row">
                ${r.map((k) => `<button class="kbd-btn" data-key="${k.toLowerCase()}">${k}</button>`).join('')}
                ${!state.searchNumbersMode && ri === rows.length - 1 ? `<button class="kbd-btn" data-key=" " style="grid-column:span 2;font-size:12px;">Espacio</button>` : ''}
              </div>`
              )
              .join('')}
          </div>
        </aside>

        <section class="search-right">
          <div class="search-header">
            <div style="display:flex;align-items:center;gap:10px;min-width:0;">
              <div class="search-title-bar">${esc(headerTitle)}</div>
              ${inRowMode ? `<button class="vesper-pill" id="search-clear-row" style="height:28px;font-size:11px;padding:0 11px;">Ver todo el catálogo</button>` : ''}
            </div>
            <div style="font-size:12.5px;font-weight:800;color:var(--accent);">${groups.length} títulos</div>
          </div>
          <div class="search-filters" role="group" aria-label="Tipo de contenido">
            ${filters.map(([kind,label]) => `<button type="button" data-search-kind="${kind}" aria-pressed="${searchKind === kind}">${label}</button>`).join('')}
            ${groups.length?'<button id="surprise">Sorpréndeme</button>':''}
          </div>
          ${searchControls(results)}
          ${recent.length?`<div class="discover-tools"><strong>Recientes</strong>${recent.map(q=>`<button data-query="${esc(q)}">${esc(q)}</button>`).join('')}<button id="forget-search">Borrar</button></div>`:''}
          <div class="search-feedback" role="status">${state.searchPending ? 'Buscando…' :
            state.searchProblem || (hasQ && state.searchQuery.trim().length < 2 ? 'Escribe al menos dos caracteres.' :
            !displayList.length && !hasLive && (searchKind !== 'all' || Object.values(facets).some(Boolean)) ? 'Sin coincidencias en este filtro. Prueba a quitar filtros.' :
            hasQ && !displayList.length && !hasLive ? 'No hay resultados. Prueba otro título.' : '')}</div>
          ${showLive ? renderSearchLiveStrip() : ''}
          <div class="search-grid-5">
            ${displayList
              .map(
                (it) => `
              <article class="search-result"><div class="search-card" role="button" tabindex="0" data-search-id="${esc(it.id)}">
                <div class="search-card-poster">
                  <div class="search-placeholder" aria-hidden="true">${esc(initials(it.title))}</div>
                  ${it.poster_url ? `<img src="${esc(cachedImg(it.poster_url))}" alt="" loading="lazy" decoding="async" data-image-fallback="hide">` : ''}
                  <span class="card-kind-pill">${it.kind === 'series' ? 'SERIE' : it.kind === 'live' ? 'EN VIVO' : 'PELÍCULA'}</span>
                  ${it.rating ? `<span class="card-rating-pill" style="color:#FACC15;border-color:rgba(250,204,21,0.45);">★ ${esc(it.rating)}</span>` : ''}
                </div>
                <div class="card-title" style="margin-top:8px;">${esc(it.title)}</div>
                <div class="card-sub">${esc(it.source_name || it.source_id)}${it.year ? ` · ${esc(it.year)}` : ''}</div>
                ${it.description ? `<div class="search-card-desc">${esc(it.description)}</div>` : ''}
              </div>${quickListButton(it)}
              ${(grouped.get(it.id)?.length||0)>1?`<button class="group-toggle" data-sources="${esc(it.id)}" aria-expanded="${expandedSources.has(it.id)}">${expandedSources.has(it.id)?'Agrupar':'Ver '+grouped.get(it.id)!.length+' versiones'}</button>`:''}
              </article>`
              )
              .join('')}
          </div>
        </section>
      </div>`;

    root.querySelectorAll<HTMLElement>('[data-search-kind]').forEach(button => {
      button.addEventListener('click', () => {
        const kind = button.dataset.searchKind;
        if (!kind || kind === searchKind) return;
        searchKind = kind;
        renderModal();
        Array.from(root.querySelectorAll<HTMLElement>('[data-search-kind]'))
          .find(node => node.dataset.searchKind === kind)?.focus({preventScroll:true});
      });
    });
    const close = () => {
      state.modal = null;
      state.searchModalTitle = '';
      state.searchRowItems = [];
      renderModal();
    };
    document.getElementById('search-clear-row')?.addEventListener('click', () => {
      state.searchModalTitle = '';
      state.searchRowItems = [];
      renderModal();
    });
    document.getElementById('m-close')?.addEventListener('click', close);
    document.getElementById('kbd-mode')?.addEventListener('click', () => {
      state.searchNumbersMode = !state.searchNumbersMode;
      renderModal();
    });
    document.getElementById('kbd-clear')?.addEventListener('click', () => runSearch(''));
    document.getElementById('kbd-bs')?.addEventListener('click', () => runSearch(state.searchQuery.slice(0, -1)));
    document.getElementById('kbd-go')?.addEventListener('click', () => runSearch(state.searchQuery));
    root.querySelectorAll<HTMLElement>('[data-key]').forEach((btn) => {
      btn.addEventListener('click', () => runSearch(state.searchQuery + (btn.dataset.key || '')));
    });

    const sInput = document.getElementById('global-search-input') as HTMLInputElement | null;
    if (sInput) {
      sInput.onkeydown=(e)=>{
        if(e.key!=='Enter'||e.isComposing)return;
        e.preventDefault();rememberSearch();void runSearch(sInput.value);
      };
      sInput.addEventListener('input', () => {
        searchVersion++;
        const q = state.searchQuery = sInput.value;
        window.clearTimeout(searchTimer);
        searchTimer = window.setTimeout(() => {
          if (state.modal === 'search' && state.searchQuery === q) void runSearch(q);
        }, 220);
      });
    }

    root.querySelectorAll<HTMLElement>('[data-search-live-ch]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const ch = searchLiveChannels[Number(btn.dataset.searchLiveCh)];
        if (!ch) return;
        close();
        state.section = 'live';
        state.detailItem = null;
        renderAll();
        void tuneLiveChannel(ch);
      });
    });
    root.querySelectorAll<HTMLElement>('[data-search-epg]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const hit = searchLiveHits[Number(btn.dataset.searchEpg)];
        if (!hit) return;
        close();
        state.section = 'live';
        state.detailItem = null;
        renderAll();
        void tuneByEpgKey(hit.channel_key);
      });
    });
    root.querySelectorAll<HTMLElement>('[data-search-remind]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const hit = searchLiveHits[Number(btn.dataset.searchRemind)];
        if (hit) toggleEpgReminder(hit);
        refreshSearchView();
      });
    });
    root.querySelectorAll<HTMLElement>('[data-search-record]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const hit = searchLiveHits[Number(btn.dataset.searchRecord)];
        if (hit) toggleEpgReminder(hit, true);
        refreshSearchView();
      });
    });

    bindDiscovery(root,displayList);
    const searchMap = new Map(displayList.map((i) => [i.id, i]));
    root.querySelectorAll<HTMLElement>('[data-quick-list]').forEach(button => {
      button.addEventListener('click', () => {
        const item = searchMap.get(button.dataset.quickList || '');
        if (item) toggleWatchlist(item, true);
      });
    });
    root.querySelectorAll<HTMLElement>('[data-search-id]').forEach((card) => {
      card.addEventListener('click', () => {
        const it = searchMap.get(card.dataset.searchId || '');
        if (it) {
          rememberSearch();
          returnToSearch = it.kind === 'live' ? null : {
            id: it.id, scroll: document.querySelector('.search-grid-5')?.scrollTop ?? 0,
            pending: state.searchPending, problem: state.searchProblem,
          };
          state.modal = null;
          renderModal();
          openDetail(it);
        }
      });
    });
    return;
  } else if (state.modal === 'scaling') {
    const sc = state.scaling;
    const ex = state.scalingExtra;
    const sw = (id: string, label: string, checked: boolean) => `
      <div class="ls-row">
        <span>${label}</span>
        <label class="fluent-switch">
          <span style="font-size:11px;color:${checked ? '#38BDF8' : 'rgba(255,255,255,0.48)'};">${checked ? 'On' : 'Off'}</span>
          <input type="checkbox" id="${id}" ${checked ? 'checked' : ''}>
        </label>
      </div>`;

    const shaderPresets = [
      { id: 'cas_sharpen.glsl', title: 'CAS HD+', desc: 'AMD FidelityFX CAS — nitidez y contraste para películas/series', intensity: 0.35 },
      { id: 'fsr1_easu_rcas.glsl', title: 'FSR 1.0', desc: 'AMD FidelityFX FSR 1.0 — reescalado + nitidez 480p/720p a monitor', intensity: 0.45 },
      { id: 'adaptive_sharpen.glsl', title: 'Adaptive', desc: 'Adaptive Sharpen — limpia borrosidad sin exagerar ruido', intensity: 0.50 },
      { id: 'anime4k_fast.glsl', title: 'Anime4K', desc: 'Anime4K Fast (Mode A) — reconstruye líneas en anime y animación', intensity: 0.55 },
    ];

    body = `
      <div class="modal-card ls-panel">
        <div style="display:flex;justify-content:space-between;align-items:center;padding-bottom:13px;border-bottom:1px solid rgba(255,255,255,0.10);gap:12px;">
          <div style="display:flex;align-items:center;gap:12px;">
            <span style="color:#38BDF8;">${ico('hd', 20)}</span>
            <h3 style="font-size:16px;font-weight:800;white-space:nowrap;">Super TV Scaling · Motor GPU Integrado</h3>
            <div style="display:flex;gap:6px;margin-left:8px;">
              <button class="player-top-btn bordered ${state.scalingTab === 0 ? 'active' : ''}" id="ls-tab-0" style="border-radius:10px;${state.scalingTab === 0 ? 'border-color:rgba(255,255,255,0.38);color:#fff;background:rgba(255,255,255,0.12);' : ''}">Escalado &amp; FPS</button>
              <button class="player-top-btn bordered ${state.scalingTab === 1 ? 'active' : ''}" id="ls-tab-1" style="border-radius:10px;${state.scalingTab === 1 ? 'border-color:rgba(255,255,255,0.38);color:#fff;background:rgba(255,255,255,0.12);' : ''}">Shaders GPU (libmpv)</button>
            </div>
          </div>
          <div style="display:flex;gap:10px;align-items:center;">
            ${
              state.scalingTab === 0
                ? `<button class="btn-vesper-primary" id="ls-apply" style="height:34px;padding:0 18px;font-size:12.5px;border-radius:10px;background:${sc.enabled ? '#EF4444' : '#0078D4'};color:#fff;">${sc.enabled ? 'Detener' : 'Escalar'}</button>`
                : `<button class="player-top-btn" id="ls-clear-shaders" style="color:rgba(255,255,255,0.75);">Apagar shaders</button>`
            }
            <button class="ctrl-icon-btn" id="m-close">${ico('close', 18)}</button>
          </div>
        </div>

        ${
          state.scalingTab === 1
            ? `
            <div style="margin-top:16px;">
              <div style="font-size:12px;color:var(--muted);margin-bottom:12px;">Shaders GLSL nativos de libmpv en tiempo real (0 procesos externos):</div>
              <div style="display:flex;flex-direction:column;gap:10px;">
                ${shaderPresets
                  .map((sp) => {
                    const checked = state.customShaders.has(sp.id);
                    return `
                      <label class="source-card-row ${checked ? 'active' : ''}" style="justify-content:space-between;">
                        <div>
                          <div style="font-weight:800;font-size:13.5px;color:#fff;">${sp.title}</div>
                          <div style="font-size:11.5px;color:var(--muted);margin-top:2px;">${sp.desc}</div>
                        </div>
                        <input type="checkbox" data-shader-file="${sp.id}" data-shader-int="${sp.intensity}" ${checked ? 'checked' : ''} style="width:18px;height:18px;accent-color:#0078D4;cursor:pointer;">
                      </label>`;
                  })
                  .join('')}
              </div>
            </div>`
            : `
            <div class="ls-grid">
              <div>
                <div class="ls-section">
                  <h4>Generación de Fotogramas</h4>
                  <div class="ls-row">
                    <span>Tipo</span>
                    <select id="ls-fg">
                      ${[
                        ['OFF', 'Apagado'],
                        ['LSFG3', 'LSFG 3.1'],
                        ['LSFG2', 'LSFG 2.3'],
                        ['LSFG1', 'LSFG 1.1'],
                      ]
                        .map(([v, l]) => `<option value="${v}" ${sc.frame_gen === v ? 'selected' : ''}>${l}</option>`)
                        .join('')}
                    </select>
                  </div>
                  ${
                    sc.frame_gen === 'LSFG3'
                      ? `
                      <div class="ls-row">
                        <span>Modo</span>
                        <select id="ls-fg-mode">
                          <option value="ADAPTIVE" ${ex.lsfg3Mode === 'ADAPTIVE' ? 'selected' : ''}>Adaptativo</option>
                          <option value="FIXED" ${ex.lsfg3Mode === 'FIXED' ? 'selected' : ''}>Fijo</option>
                        </select>
                      </div>
                      ${
                        ex.lsfg3Mode === 'ADAPTIVE'
                          ? `<div class="ls-row">
                              <span>Objetivo</span>
                              <select id="ls-fps">
                                ${[48, 60, 75, 90, 120, 144].map((v) => `<option value="${v}" ${sc.target_fps === v ? 'selected' : ''}>${v} FPS</option>`).join('')}
                              </select>
                            </div>`
                          : `<div class="ls-row">
                              <span>Multiplicador</span>
                              <select id="ls-mult">
                                ${[2, 3, 4].map((v) => `<option value="${v}" ${ex.lsfg3Mult === v ? 'selected' : ''}>X${v}</option>`).join('')}
                              </select>
                            </div>`
                      }
                      <div class="ls-row">
                        <span>Escala de flujo</span>
                        <div style="display:flex;align-items:center;gap:8px;">
                          <input type="range" class="vol-slider" id="ls-flow" min="25" max="100" step="5" value="${ex.flowScale}" style="width:110px;accent-color:#0078D4;">
                          <span style="font-size:11.5px;min-width:34px;">${ex.flowScale}%</span>
                        </div>
                      </div>
                      ${sw('ls-perf', 'Rendimiento', ex.perfMode)}`
                      : ''
                  }
                </div>

                <div class="ls-section">
                  <h4>Captura</h4>
                  <div class="ls-row">
                    <span>API de Captura</span>
                    <select id="ls-cap">
                      ${['DXGI', 'WGC', 'GDI'].map((v) => `<option value="${v}" ${ex.captureApi === v ? 'selected' : ''}>${v}</option>`).join('')}
                    </select>
                  </div>
                  <div class="ls-row">
                    <span>Objetivo de la cola</span>
                    <select id="ls-queue">
                      ${[0, 1, 2].map((v) => `<option value="${v}" ${ex.queueTarget === v ? 'selected' : ''}>${v}</option>`).join('')}
                    </select>
                  </div>
                </div>

                <div class="ls-section">
                  <h4>Opciones del Cursor</h4>
                  ${sw('ls-clip-cur', 'Cursor exclusivo', ex.clipCursor)}
                  ${sw('ls-scale-cur', 'Escalar cursor', ex.scaleCursor)}
                </div>
              </div>

              <div>
                <div class="ls-section">
                  <h4>Escalado</h4>
                  <div class="ls-row">
                    <span>Tipo</span>
                    <select id="ls-type">
                      ${[
                        ['OFF', 'Apagado'],
                        ['LS1', 'LS1'],
                        ['FSR', 'AMD FSR'],
                        ['NIS', 'NVIDIA NIS'],
                        ['Anime4K', 'Anime4K'],
                        ['SGSR', 'SGSR'],
                        ['BCAS', 'Bicubic CAS'],
                        ['SharpBilinear', 'Sharp Bilinear'],
                        ['Integer', 'Integer'],
                        ['XBR', 'xBR'],
                      ]
                        .map(([v, l]) => `<option value="${v}" ${sc.scaling_type === v ? 'selected' : ''}>${l}</option>`)
                        .join('')}
                    </select>
                  </div>
                  ${
                    sc.scaling_type === 'Anime4K'
                      ? `<div class="ls-row">
                          <span>Tamaño</span>
                          <select id="ls-a4k">
                            ${[
                              ['S', 'Pequeño'],
                              ['M', 'Mediano'],
                              ['L', 'Grande'],
                              ['VL', 'Muy grande'],
                              ['UL', 'Ultra'],
                            ]
                              .map(([v, l]) => `<option value="${v}" ${sc.anime4k_size === v ? 'selected' : ''}>${l}</option>`)
                              .join('')}
                          </select>
                        </div>`
                      : ''
                  }
                  ${
                    sc.scaling_type !== 'OFF'
                      ? `<div class="ls-row">
                          <span>Nitidez</span>
                          <div style="display:flex;align-items:center;gap:8px;">
                            <input type="range" class="vol-slider" id="ls-sharp" min="0" max="10" value="${sc.sharpness}" style="width:110px;accent-color:#0078D4;">
                            <span style="font-size:11.5px;min-width:18px;">${sc.sharpness}</span>
                          </div>
                        </div>`
                      : ''
                  }
                  <div class="ls-row">
                    <span>Modo</span>
                    <select id="ls-smode">
                      <option value="Auto" ${ex.scalingMode === 'Auto' ? 'selected' : ''}>Automático</option>
                      <option value="Custom" ${ex.scalingMode === 'Custom' ? 'selected' : ''}>Personalizado</option>
                    </select>
                  </div>
                  <div class="ls-row">
                    <span>Ajuste</span>
                    <select id="ls-sfit">
                      <option value="AspectRatio" ${ex.fitMode === 'AspectRatio' ? 'selected' : ''}>Relación de aspecto</option>
                      <option value="Fullscreen" ${ex.fitMode === 'Fullscreen' ? 'selected' : ''}>Pantalla completa</option>
                    </select>
                  </div>
                </div>

                <div class="ls-section">
                  <h4>Opciones de Renderizado</h4>
                  <div class="ls-row">
                    <span>Modo de sincronización</span>
                    <select id="ls-sync">
                      <option value="DEFAULT" ${ex.syncMode === 'DEFAULT' ? 'selected' : ''}>Por defecto</option>
                      <option value="OFF" ${ex.syncMode === 'OFF' ? 'selected' : ''}>Desactivado</option>
                      <option value="VSYNC" ${ex.syncMode === 'VSYNC' ? 'selected' : ''}>VSync</option>
                      <option value="VSYNC_HALF" ${ex.syncMode === 'VSYNC_HALF' ? 'selected' : ''}>VSync 1/2</option>
                    </select>
                  </div>
                  <div class="ls-row">
                    <span>Latencia máxima de fotogramas</span>
                    <select id="ls-lat">
                      ${[1, 2, 3, 4, 5].map((v) => `<option value="${v}" ${ex.maxLatency === v ? 'selected' : ''}>${v}</option>`).join('')}
                    </select>
                  </div>
                  ${sw('ls-hdr', 'Soporte HDR', sc.hdr_support)}
                  ${sw('ls-gsync', 'Soporte de G-Sync', ex.gsync)}
                  ${sw('ls-drawfps', 'Mostrar FPS', sc.draw_fps)}
                </div>

                <div class="ls-section">
                  <h4>GPU / Pantalla</h4>
                  ${sw('ls-multi', 'Modo Multi-monitor', ex.multiMonitor)}
                </div>
              </div>
            </div>`
        }
      </div>`;
  } else if (state.modal === 'servers') {
    body = `
      <div class="modal-card" style="width:480px;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">
          <h3 style="font-size:17px;font-weight:800;">Servidores disponibles</h3>
          <button class="ctrl-icon-btn" id="m-close">✕</button>
        </div>
        <div style="display:flex;flex-direction:column;gap:8px;">
          ${state.playerServers
            .map(
              (s, i) => `
            <div class="live-cat-row ${i === state.playerServerIdx ? 'active' : ''}" data-srv-idx="${i}">
              <span>${esc(s.label)} (${esc(s.language)})</span>
              <span>${i === state.playerServerIdx ? 'Activo' : 'Usar'}</span>
            </div>`
            )
            .join('')}
        </div>
      </div>`;
  } else if (state.modal === 'episodes') {
    body = episodePickerHtml();
  } else if (state.modal === 'player_settings') {
    const vtracks = state.playerStatus?.video_tracks || [];
    const activeVt = vtracks.find((v) => v.selected) || vtracks[0];
    const resBadge = activeVt && activeVt.height > 0 ? `${activeVt.height}P` : state.playerQualityLabel.toUpperCase();
    const activeSrv = state.playerServers[state.playerServerIdx];
    const langShort = state.playerStatus?.audio_tracks?.find(t=>t.selected)?.lang || activeSrv?.language || 'Original';
    const spdStr = Math.abs(state.playerSpeed - 1) < 0.01 ? '1x' : `${state.playerSpeed.toFixed(2).replace(/\.?0+$/, '')}x`;
    const view = state.playerSettingsView || 'main';

    let innerHtml = '';
    if (view === 'main') {
      innerHtml = `
        ${!state.playerIsLive ? `<button class="va-settings-row" id="va-tools"><span class="va-settings-label">Herramientas</span><span class="va-settings-val">${sleepUntil?'Temporizador activo':mobileLink?'Mando activo':'Escenas y mando'} ›</span></button>` : ''}
        ${IS_TAURI ? '<button class="va-settings-row" id="va-audio-effects"><span class="va-settings-label">Sonido y diálogos</span><span class="va-settings-val">›</span></button>' : ''}
        <button class="va-settings-row" id="va-open-quality">
          <span class="va-settings-label">Calidad</span>
          <span class="va-settings-val">Auto <span class="va-res-badge">${esc(resBadge)}</span> <span class="va-chev">›</span></span>
        </button>
        <button class="va-settings-row" id="va-open-audio">
          <span class="va-settings-label">Idioma</span>
          <span class="va-settings-val">${esc(langShort)} <span class="va-chev">›</span></span>
        </button>
        ${
          !state.playerIsLive
            ? `<button class="va-settings-row" id="va-open-speed">
                 <span class="va-settings-label">Velocidad</span>
                 <span class="va-settings-val">${esc(spdStr)} <span class="va-chev">›</span></span>
               </button>`
            : ''
        }`;
    } else if (view === 'tools') {
      innerHtml = playerExtrasHtml(view);
    } else if (view === 'speed') {
      const speeds = rates;
      innerHtml = `
        <button class="va-settings-subhead" id="va-back-main">← <span>VELOCIDAD</span></button>
        <div class="va-radio-list">
          ${speeds
            .map((s) => {
              const active = Math.abs(state.playerSpeed - s) < 0.01;
              const lbl = s === 1.0 ? 'Normal' : `${s}x`;
              return `<button class="va-radio-row ${active ? 'active' : ''}" data-va-spd="${s}">
                <span class="va-radio-dot"></span>
                <span>${lbl}</span>
              </button>`;
            })
            .join('')}
        </div>`;
    } else if (view === 'audio') {
      const tracks = state.playerStatus?.audio_tracks || [];
      const activeLangLow = (activeSrv?.language || '').toLowerCase();
      const quickLangs = [
        { id: 'latino', label: 'Español', active: activeLangLow.includes('latino') || activeLangLow.includes('castellano') || (!activeLangLow.includes('sub') && !activeLangLow.includes('ing')) },
        { id: 'original', label: 'Inglés', active: activeLangLow.includes('sub') || activeLangLow.includes('ing') || activeLangLow.includes('orig') },
      ];
      innerHtml = `
        <button class="va-settings-subhead" id="va-back-main">← <span>IDIOMA</span></button>
        <div class="va-radio-list">
          ${
            tracks.length > 1
              ? tracks
                  .map(
                    (t) => `<button class="va-radio-row ${t.selected ? 'active' : ''}" data-va-aid="${t.id}">
                      <span class="va-radio-dot"></span>
                      <span>${esc(formatLangLabel(t.lang, t.title, `Pista ${t.id}`))}</span>
                    </button>`
                  )
                  .join('')
              : quickLangs
                  .map(
                    (ql) => `<button class="va-radio-row ${ql.active ? 'active' : ''}" data-va-qlang="${ql.id}">
                      <span class="va-radio-dot"></span>
                      <span>${ql.label}</span>
                    </button>`
                  )
                  .join('')
          }
        </div>`;
    } else if (view === 'quality') {
      const curQ = state.playerQualityLabel.toLowerCase();
      const qOpts = vtracks.length > 1
        ? vtracks.map((vt) => ({
            kind: 'vid' as const,
            val: String(vt.id),
            label: vt.height > 0 ? `${vt.height}p` : `Video #${vt.id}`,
            badge: '',
            active: vt.selected,
          }))
        : [
            { kind: 'auto' as const, val: 'auto', label: 'Auto', badge: resBadge, active: curQ.includes('auto') },
            { kind: 'magis' as const, val: '1080', label: '1080p', badge: '', active: curQ === '1080p' },
            { kind: 'magis' as const, val: '720', label: '720p', badge: '', active: curQ === '720p' },
            { kind: 'magis' as const, val: '480', label: '480p', badge: '', active: curQ === '480p' },
          ];
      innerHtml = `
        <button class="va-settings-subhead" id="va-back-main">← <span>CALIDAD</span></button>
        <div class="va-radio-list">
          ${qOpts
            .map(
              (o) => `<button class="va-radio-row ${o.active ? 'active' : ''}" data-va-qkind="${o.kind}" data-va-qval="${o.val}">
                <span class="va-radio-dot"></span>
                <span style="flex:1;text-align:left;">${esc(o.label)}</span>
                ${o.badge ? `<span class="va-res-badge">${esc(o.badge)}</span>` : ''}
              </button>`
            )
            .join('')}
        </div>`;
    }

    body = `
      <div class="va-settings-popup">
        <div class="va-settings-header">
          <span>Ajustes</span>
          <button class="va-settings-close" id="m-close" title="Cerrar">✕</button>
        </div>
        ${innerHtml}
      </div>`;
  } else if (state.modal === 'quality') {
    const vtracks = state.playerStatus?.video_tracks || [];
    const activeVt = vtracks.find((v) => v.selected) || vtracks[0];
    const curRes = activeVt && activeVt.height > 0 ? `${activeVt.width}×${activeVt.height} (${activeVt.height}p)` : state.playerQualityLabel;
    const isVod = !state.playerIsLive && Boolean(state.playerCurrentItem);
    const hdPresets = [
      { id: 'spline', name: 'Estándar Nítido (Spline36 + Deband)', desc: 'Reescalado limpio de GPU sin pixelado en pantalla completa', enabled: false, type: 'OFF', sharp: 0 },
      { id: 'cas', name: 'HD Nitidez (CAS · Recomendado)', desc: 'Mantiene textura HD al agrandar de PiP a pantalla completa', enabled: true, type: 'BCAS', sharp: 4 },
      { id: 'fsr', name: 'Ultra Reescalado (AMD FSR)', desc: 'Máxima definición para películas 720p/1080p en monitor grande', enabled: true, type: 'FSR', sharp: 6 },
      { id: 'anime4k', name: 'Anime4K HD', desc: 'Líneas súper nítidas para anime y animación', enabled: true, type: 'Anime4K', sharp: 5 },
    ];
    body = `
      <div class="modal-card" style="width:520px;max-height:84vh;overflow-y:auto;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">
          <div>
            <h3 style="font-size:17px;font-weight:800;">Calidad de Video y Nitidez HD</h3>
            <div style="font-size:11.5px;color:var(--muted);margin-top:2px;">Actual: ${esc(curRes)}</div>
          </div>
          <button class="ctrl-icon-btn" id="m-close">✕</button>
        </div>

        ${
          vtracks.length > 1
            ? `<div style="margin-bottom:14px;">
                <div style="font-size:11px;font-weight:800;letter-spacing:1.2px;color:var(--accent);margin-bottom:8px;">RESOLUCIONES DEL STREAM (HLS / M3U8)</div>
                <div style="display:flex;flex-direction:column;gap:7px;">
                  ${vtracks
                    .map((vt) => {
                      const lbl = vt.height > 0 ? `${vt.height}p (${vt.width}×${vt.height})` : `Video #${vt.id}`;
                      const br = vt.bitrate > 0 ? ` · ${(vt.bitrate / 1000000).toFixed(1)} Mbps` : '';
                      return `<div class="live-cat-row ${vt.selected ? 'active' : ''}" data-vid="${vt.id}">
                        <span><b>${esc(lbl)}</b>${esc(br)} ${vt.codec ? `· ${esc(vt.codec.toUpperCase())}` : ''}</span>
                        <span>${vt.selected ? '✓ Activa' : 'Elegir'}</span>
                      </div>`;
                    })
                    .join('')}
                </div>
              </div>`
            : ''
        }

        ${
          isVod
            ? `<div style="margin-bottom:14px;">
                <div style="font-size:11px;font-weight:800;letter-spacing:1.2px;color:var(--accent);margin-bottom:8px;">RESOLUCIÓN DEL SERVIDOR (MAGIS)</div>
                <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;">
                  ${[
                    { q: '1080', label: '1080p Full HD' },
                    { q: '720', label: '720p HD' },
                    { q: '480', label: '480p Ligero' },
                  ]
                    .map(
                      (opt) => `<button class="season-tab" data-magis-q="${opt.q}" style="padding:10px 8px;text-align:center;">${opt.label}</button>`
                    )
                    .join('')}
                </div>
              </div>`
            : ''
        }

        ${
          state.playerServers.length > 1
            ? `<div style="margin-bottom:14px;">
                <div style="font-size:11px;font-weight:800;letter-spacing:1.2px;color:var(--muted);margin-bottom:8px;">CAMBIAR SERVIDOR / FUENTE</div>
                <div style="display:flex;flex-direction:column;gap:6px;">
                  ${state.playerServers
                    .map(
                      (s, i) => `<div class="live-cat-row ${i === state.playerServerIdx ? 'active' : ''}" data-srv-idx="${i}">
                        <span>${esc(s.label)} (${esc(s.language)})</span>
                        <span>${i === state.playerServerIdx ? '✓ Activo' : 'Usar'}</span>
                      </div>`
                    )
                    .join('')}
                </div>
              </div>`
            : ''
        }

        <div>
          <div style="font-size:11px;font-weight:800;letter-spacing:1.2px;color:var(--accent);margin-bottom:8px;">MEJORA HD ANTI-PIXELADO (PANTALLA COMPLETA)</div>
          <div style="display:flex;flex-direction:column;gap:7px;">
            ${hdPresets
              .map((hp) => {
                const isActive =
                  (!hp.enabled && !state.scaling.enabled) ||
                  (hp.enabled && state.scaling.enabled && state.scaling.scaling_type === hp.type);
                return `<div class="live-cat-row ${isActive ? 'active' : ''}" data-hd-preset="${hp.id}">
                  <div>
                    <div style="font-weight:800;font-size:13px;">${esc(hp.name)}</div>
                    <div style="font-size:11px;color:var(--muted);">${esc(hp.desc)}</div>
                  </div>
                  <span>${isActive ? '✓' : ''}</span>
                </div>`;
              })
              .join('')}
          </div>
        </div>
      </div>`;
  } else if (state.modal === 'cast') {
    const cs = state.castSession;
    body = `
      <div class="modal-card" style="width:540px;max-height:86vh;overflow-y:auto;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">
          <div style="display:flex;align-items:center;gap:10px;">
            <span style="color:var(--accent);">${ico('cast', 20)}</span>
            <div>
              <h3 style="font-size:17px;font-weight:800;">Transmitir a Smart TV</h3>
              <div style="font-size:11.5px;color:var(--muted);">Por código PIN en navegador, Wi-Fi (DLNA) o Pantalla inalámbrica / Bluetooth</div>
            </div>
          </div>
          <button class="ctrl-icon-btn" id="m-close">✕</button>
        </div>

        ${
          cs
            ? `<div class="cast-pin-card">
                <div style="font-size:11px;font-weight:800;letter-spacing:1.4px;color:var(--accent);text-transform:uppercase;">1. CONECTAR POR CÓDIGO EN TU SMART TV (WIFI / INTERNET LOCAL)</div>
                <div class="cast-pin-number">${esc(cs.pin_code)}</div>
                <div style="font-size:12.5px;color:rgba(255,255,255,0.85);margin-bottom:10px;">
                  Abre el navegador de tu Smart TV, celular o Google TV y entra a:
                </div>
                <div style="display:flex;gap:8px;align-items:center;">
                  <div class="cast-url-box">${esc(cs.tv_url)}</div>
                  <button class="btn-vesper-primary" id="cast-copy-url" style="height:36px;padding:0 14px;font-size:12px;">Copiar</button>
                </div>
                <div style="font-size:11px;color:var(--muted);margin-top:8px;">
                  Enlace directo sin escribir PIN: <span style="color:var(--accent);">${esc(cs.direct_tv_url)}</span>
                </div>
              </div>`
            : `<div style="padding:20px;text-align:center;"><div class="spinner"></div>Iniciando servidor de transmisión LAN...</div>`
        }

        <div style="margin-top:16px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
            <div style="font-size:11px;font-weight:800;letter-spacing:1.2px;color:var(--accent);">2. SMART TVS DETECTADOS EN TU WI-FI (DLNA / UPNP)</div>
            <button class="vesper-pill" id="cast-rescan" style="height:26px;font-size:11px;padding:0 10px;">${state.dlnaScanning ? 'Buscando...' : 'Re-escanear'}</button>
          </div>
          <div style="display:flex;flex-direction:column;gap:7px;">
            ${
              state.dlnaScanning
                ? `<div style="font-size:12px;color:var(--muted);padding:10px;">Buscando televisores Samsung, LG, Sony, TCL, Google TV en la red local...</div>`
                : state.dlnaDevices.length > 0
                ? state.dlnaDevices
                    .map(
                      (d, idx) => `<div class="live-cat-row" data-dlna-idx="${idx}">
                        <div>
                          <div style="font-weight:800;font-size:13px;">📺 ${esc(d.name)}</div>
                          <div style="font-size:10.5px;color:var(--muted);">${esc(d.location)}</div>
                        </div>
                        <span style="color:var(--accent);font-weight:800;">Transmitir →</span>
                      </div>`
                    )
                    .join('')
                : `<div style="font-size:12px;color:var(--muted);padding:10px;border-radius:12px;background:rgba(255,255,255,0.04);">No se detectaron TVs DLNA automáticamente. Puedes usar el <b>código PIN</b> arriba en cualquier Smart TV o conectar vía Windows inalámbrico abajo.</div>`
            }
          </div>
        </div>

        ${renderChromecastSection()}

        <div style="margin-top:16px;">
          <div style="font-size:11px;font-weight:800;letter-spacing:1.2px;color:var(--muted);margin-bottom:8px;">4. PANTALLA INALÁMBRICA (MIRACAST) Y BLUETOOTH</div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
            <button class="vesper-pill" id="cast-win-miracast" style="height:38px;justify-content:center;">📡 Pantalla inalámbrica</button>
            <button class="vesper-pill" id="cast-win-bt" style="height:38px;justify-content:center;">🔵 Conectar Bluetooth</button>
          </div>
        </div>
      </div>`;
  } else if (state.modal === 'audio') {
    const tracks = state.playerStatus?.audio_tracks || [];
    const activeSrv = state.playerServers[state.playerServerIdx];
    const activeLangLow = (activeSrv?.language || '').toLowerCase();
    const hasCastellano = state.playerServers.some((s) => /castellano|españa|espana/i.test(`${s.language} ${s.label}`)) || tracks.some((t) => /cas|es-es|castellano/i.test(`${t.lang} ${t.title}`));
    const hasLatino = state.playerServers.some((s) => /latino/i.test(`${s.language} ${s.label}`)) || tracks.some((t) => /lat|es-419|spa|es/i.test(`${t.lang} ${t.title}`));
    const hasSubOrig = state.playerServers.some((s) => /sub|ing|orig/i.test(`${s.language} ${s.label}`)) || tracks.some((t) => /eng|en|jpn|ja|orig/i.test(`${t.lang} ${t.title}`));
    body = `
      <div class="modal-card" style="width:490px;max-height:85vh;overflow-y:auto;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">
          <h3 style="font-size:17px;font-weight:800;">Audio, Idioma y Sincronización</h3>
          <button class="ctrl-icon-btn" id="m-close">✕</button>
        </div>

        <div style="margin-bottom:14px;">
          <div style="font-size:11px;font-weight:800;letter-spacing:1.2px;color:var(--accent);margin-bottom:8px;">IDIOMA RÁPIDO (ESPAÑOL LATINO / ESPAÑOL / ORIGINAL)</div>
          <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;">
            <button class="season-tab ${activeLangLow.includes('latino') ? 'active' : ''}" data-quick-lang="latino" style="padding:9px 6px;text-align:center;">🌎 Español Latino${hasLatino ? '' : ''}</button>
            <button class="season-tab ${activeLangLow.includes('castellano') ? 'active' : ''}" data-quick-lang="castellano" style="padding:9px 6px;text-align:center;">🇪🇸 Español${hasCastellano ? '' : ''}</button>
            <button class="season-tab ${activeLangLow.includes('sub') || activeLangLow.includes('ing') ? 'active' : ''}" data-quick-lang="original" style="padding:9px 6px;text-align:center;">🎬 Original${hasSubOrig ? '' : ''}</button>
          </div>
        </div>

        <div class="ls-row" style="margin-bottom:14px;">
          <span>Desfase de audio</span>
          <div style="display:flex;gap:6px;align-items:center;">
            <button class="player-top-btn" id="ad-minus">-0.1s</button>
            <strong style="min-width:52px;text-align:center;">${state.playerAudioDelay >= 0 ? '+' : ''}${state.playerAudioDelay.toFixed(1)}s</strong>
            <button class="player-top-btn" id="ad-plus">+0.1s</button>
            <button class="player-top-btn" id="ad-reset">0.0s</button>
          </div>
        </div>
        <div style="margin-bottom:14px;">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;margin-bottom:8px;">
            <div>
              <div style="font-weight:800;font-size:13.5px;">Filtro de audio CAM</div>
              <div style="font-size:11.5px;color:var(--muted);margin-top:2px;">Elegí el perfil que mejor se escuche en la película</div>
            </div>
            <span class="audio-preset-current ${state.playerAudioPreset !== 'off' ? 'active' : ''}">${esc(audioPresetInfo(state.playerAudioPreset).name)}</span>
          </div>
          <div class="audio-preset-grid">
            ${AUDIO_PRESETS.map(
              (p) => `
              <button class="audio-preset-option ${state.playerAudioPreset === p.id ? 'active' : ''}" data-audio-preset="${p.id}">
                <span class="audio-preset-name">${state.playerAudioPreset === p.id ? '✓ ' : ''}${esc(p.name)}</span>
                <span class="audio-preset-desc">${esc(p.desc)}</span>
              </button>`
            ).join('')}
          </div>
        </div>
        <div style="display:flex;flex-direction:column;gap:7px;">
          ${
            tracks.length
              ? tracks
                  .map(
                    (t) => `<div class="live-cat-row ${t.selected ? 'active' : ''}" data-aid="${t.id}">
                      <span>${esc(formatLangLabel(t.lang, t.title, `Pista ${t.id}`))}</span>
                      ${t.selected ? '✓' : ''}
                    </div>`
                  )
                  .join('')
              : `<div style="color:var(--muted);font-size:13px;">Este stream tiene una sola pista de audio integrada.</div>`
          }
        </div>
      </div>`;
  } else if (state.modal === 'subs') {
    const tracks = state.playerStatus?.sub_tracks || [];
    body = `
      <div class="modal-card" style="width:480px;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">
          <h3 style="font-size:17px;font-weight:800;">Subtítulos (CC)</h3>
          <button class="ctrl-icon-btn" id="m-close">✕</button>
        </div>
        <div class="ls-row" style="margin-bottom:12px;">
          <span>Tamaño de subtítulos</span>
          <div style="display:flex;gap:6px;align-items:center;">
            ${[
              { s: 0.8, l: 'Chico' },
              { s: 1.0, l: 'Normal' },
              { s: 1.3, l: 'Grande' },
              { s: 1.6, l: 'XL' },
            ]
              .map(
                (opt) => `<button class="player-top-btn ${Math.abs(state.playerSubScale - opt.s) < 0.05 ? 'active' : ''}" data-sub-scale="${opt.s}">${opt.l}</button>`
              )
              .join('')}
          </div>
        </div>
        <div class="ls-row" style="margin-bottom:14px;">
          <span>Sincronizar subtítulos</span>
          <div style="display:flex;gap:6px;align-items:center;">
            <button class="player-top-btn" id="sd-minus">-0.5s</button>
            <strong style="min-width:52px;text-align:center;">${state.playerSubDelay >= 0 ? '+' : ''}${state.playerSubDelay.toFixed(1)}s</strong>
            <button class="player-top-btn" id="sd-plus">+0.5s</button>
          </div>
        </div>
        <div style="font-size:11px;color:var(--muted);margin:-8px 0 12px;">El ajuste se recuerda para este título en tu perfil.</div>
        <div style="display:flex;flex-direction:column;gap:7px;margin-bottom:14px;">
          <div class="live-cat-row" data-sid="0"><span>Desactivados</span></div>
          ${tracks
            .map(
              (t) => `<div class="live-cat-row ${t.selected ? 'active' : ''}" data-sid="${t.id}">
                <span>${esc(formatLangLabel(t.lang, t.title, `Subtítulo ${t.id}`))}</span>
                ${t.selected ? '✓' : ''}
              </div>`
            )
            .join('')}
        </div>
        <div style="display:flex;gap:8px;">
          <input id="ext-sub-url" class="live-search-input" style="margin:0;" placeholder="Cargar URL .SRT o .VTT externa...">
          <button class="btn-vesper-primary" id="ext-sub-load" style="height:38px;padding:0 16px;font-size:12px;">Cargar</button>
        </div>
        ${IS_TAURI ? renderOnlineSubsSection() : ''}
      </div>`;
  } else if (state.modal === 'speed') {
    body = `
      <div class="modal-card" style="padding:18px 22px;border-radius:22px;">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;justify-content:center;">
          ${rates
            .map((s) => {
              const active = Math.abs(state.playerSpeed - s) < 0.01;
              return `<button class="season-tab ${active ? 'active' : ''}" data-spd="${s}" style="padding:8px 16px;">${active ? '✓ ' : ''}${s.toFixed(s % 1 === 0 ? 1 : 2).replace(/0$/, '')}x</button>`;
            })
            .join('')}
        </div>
      </div>`;
  } else if (state.modal === 'add_m3u') {
    body = `
      <div class="modal-card" style="width:480px;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">
          <h3 style="font-size:18px;font-weight:800;">Agregar lista M3U personalizada</h3>
          <button class="ctrl-icon-btn" id="m-close">✕</button>
        </div>
        <input id="m3u-name" class="live-search-input" placeholder="Nombre del canal o lista (ej: Deportes Latino)">
        <input id="m3u-url" class="live-search-input" placeholder="https://... (URL de la lista M3U)">
        <div style="display:flex;justify-content:flex-end;gap:10px;margin-top:16px;">
          <button class="btn-vesper-outline" id="m-close-2" style="height:38px;">Cancelar</button>
          <button class="btn-vesper-primary" id="m3u-save" style="height:38px;">Agregar lista</button>
        </div>
      </div>`;
  } else if (state.modal === 'person' && state.personDetail) {
    const pd = state.personDetail;
    body = `
      <div class="modal-card" style="width:min(940px,94vw);max-height:88vh;display:flex;flex-direction:column;">
        <div style="display:flex;gap:20px;align-items:flex-start;margin-bottom:20px;">
          ${pd.profile_url ? `<img src="${esc(cachedImg(pd.profile_url, 220))}" decoding="async" style="width:110px;height:146px;border-radius:16px;object-fit:cover;flex-shrink:0;border:1px solid var(--line);">` : ''}
          <div style="flex:1;min-width:0;">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;">
              <div>
                <div class="hero-eyebrow" style="margin-bottom:4px;">ELENCO Y DIRECCIÓN</div>
                <h2 style="font-size:26px;font-weight:800;">${esc(pd.name)}</h2>
                <div style="font-size:12px;color:var(--muted);margin-top:3px;">${[pd.birthday, pd.place_of_birth].filter(Boolean).map(esc).join(' · ')}</div>
              </div>
              <button class="ctrl-icon-btn" id="m-close">${ico('close', 18)}</button>
            </div>
            <p style="font-size:13px;line-height:1.5;color:rgba(255,255,255,0.82);margin-top:10px;max-height:110px;overflow-y:auto;">${esc(pd.biography || 'Sin biografía disponible en español.')}</p>
          </div>
        </div>
        <div class="rail-title" style="margin-bottom:12px;">Filmografía (${pd.credits.length})</div>
        <div style="flex:1;overflow-y:auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:14px;">
          ${pd.credits
            .map(
              (c) => `
            <div class="vesper-card" style="width:100%;" role="button" tabindex="0" data-person-credit="${esc(c.id)}">
              <div class="card-poster-box" style="width:100%;height:192px;">
                ${c.poster_url ? `<img src="${esc(cachedImg(c.poster_url, 260))}" loading="lazy" decoding="async">` : ''}
                ${c.rating ? `<span class="card-rating-pill">★ ${esc(c.rating)}</span>` : ''}
              </div>
              <div class="card-title" style="font-size:12px;">${esc(c.title)}</div>
              <div class="card-sub">${esc(c.year || '')}</div>
            </div>`
            )
            .join('')}
        </div>
      </div>`;
  } else if (state.modal === 'profiles') {
    body = `
      <div class="modal-card" style="width:min(760px,94vw);text-align:center;padding:36px;">
        <div style="display:flex;justify-content:flex-end;"><button class="ctrl-icon-btn" id="m-close">✕</button></div>
        <h2 style="font-size:32px;font-weight:800;letter-spacing:-0.8px;">¿Quién está viendo?</h2>
        <p style="font-size:13.5px;color:var(--muted);margin-top:6px;">Mi Lista, Historial y tema Vesper cambian con tu perfil</p>
        <div class="profile-grid">
          ${state.profiles
            .map((p) => {
              const g = PROFILE_COLORS[p.colorIndex % PROFILE_COLORS.length];
              return `
                <div class="profile-tile ${p.id === state.activeProfileId ? 'active' : ''}" role="button" tabindex="0" data-prof-id="${esc(p.id)}">
                  <div class="profile-big-avatar" style="background:linear-gradient(135deg,${g[0]},${g[1]})">${esc(p.avatar)}</div>
                  <div style="font-weight:800;font-size:15px;">${esc(p.name)}</div>
                  ${p.pinHash || p.kids ? `<div class="profile-badges">${p.pinHash ? '<span title="Protegido con PIN">🔒</span>' : ''}${p.kids ? '<span>Infantil</span>' : ''}</div>` : ''}
                </div>`;
            })
            .join('')}
          ${
            state.profiles.length < 6
              ? `<div class="profile-tile" id="add-profile-btn">
                  <div class="profile-big-avatar" style="background:rgba(255,255,255,0.06);border-style:dashed;">＋</div>
                  <div style="font-weight:700;font-size:14px;color:var(--muted);">Agregar perfil</div>
                </div>`
              : ''
          }
        </div>
      </div>`;
  } else if (state.modal === 'services_hub') {
    const activeSlot = SERVICE_SLOTS[state.serviceHubIdx] || SERVICE_SLOTS[1];
    body = `
      <div class="modal-card" style="width:min(1120px,95vw);height:min(740px,90vh);display:flex;flex-direction:column;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">
          <div>
            <div style="font-size:10px;font-weight:800;letter-spacing:2px;color:var(--accent);">VESPER STREAMING HUB</div>
            <h2 style="font-size:24px;font-weight:800;">Explorar por plataforma</h2>
          </div>
          <button class="ctrl-icon-btn" id="m-close">✕</button>
        </div>
        <div class="service-rail" style="margin-bottom:16px;flex-shrink:0;">
          ${SERVICE_SLOTS.filter((s) => s.id !== 'all')
            .map((s, idx) => {
              const realIdx = idx + 1;
              return `
                <button class="service-card ${state.serviceHubIdx === realIdx ? 'active' : ''}" data-hub-idx="${realIdx}">
                  ${s.logo ? `<img src="${s.logo}" alt="${esc(s.label)}">` : `<span style="color:${s.color};font-weight:800;">${esc(s.label)}</span>`}
                </button>`;
            })
            .join('')}
        </div>
        <div style="flex:1;overflow-y:auto;">
          <div style="font-size:13px;color:var(--muted);margin-bottom:10px;">Catálogo destacado en ${esc(activeSlot.label)}</div>
          ${
            state.serviceHubRows.length
              ? state.serviceHubRows.map((r) => renderRailHtml(r.title, r.items)).join('')
              : `<div class="rail-empty-note" role="status">${serviceStatus === 'loading'
                  ? '<div class="spinner"></div> Cargando catálogo…'
                  : serviceStatus === 'error' ? 'No se pudo cargar el servicio. Selecciónalo de nuevo para reintentar.'
                  : 'No se encontraron títulos en este servicio.'}</div>`
          }
        </div>
      </div>`;
  } else if (state.modal === 'settings') {
    const profile = getActiveProfile();
    const grad = PROFILE_COLORS[profile.colorIndex % PROFILE_COLORS.length];
    const activePal = VESPER_PALETTES.find((p) => p.id === state.themeId) || VESPER_PALETTES[4];
    const activeAtmo = ATMOSPHERES.find((a) => a.id === state.atmosphere) || ATMOSPHERES[0];

    const navGroups = [
      {
        label: 'PARA TI',
        items: [
          { idx: 0, icon: 'palette', title: 'Look & theme', sub: 'Tema, atmósfera e Inicio' },
          { idx: 1, icon: 'grid', title: 'Servicios', sub: 'Netflix, Apple TV+ y más' },
        ],
      },
      {
        label: 'BIBLIOTECA',
        items: [
          { idx: 2, icon: 'user', title: 'Mi cuenta', sub: 'Tu perfil en este equipo' },
          { idx: 3, icon: 'bookmark', title: 'Mi lista', sub: 'Historial y favoritos' },
          { idx: 4, icon: 'puzzle', title: 'Addons', sub: 'Xtream, M3U y Stremio' },
        ],
      },
      {
        label: 'SISTEMA',
        items: [
          { idx: 5, icon: 'tune', title: 'Configuración global', sub: 'GPU, TMDB e Identidad' },
          { idx: 6, icon: 'shield', title: 'Diagnóstico', sub: 'Motor Magis y estado' },
        ],
      },
    ];

    const atmoIcons: Record<string, string> = {
      cinema: 'film',
      none: 'ban',
      snow: 'snow',
      rain: 'rain',
      embers: 'flame',
      bloom: 'star',
      autumn: 'hub',
      christmas: 'star_fill',
    };

    let panelHtml = '';
    if (state.settingsTab === 0) {
      panelHtml = `
        <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:22px;">
          <div>
            <div class="hero-eyebrow" style="margin-bottom:6px;">LOOK & THEME</div>
            <h2 style="font-size:28px;font-weight:800;letter-spacing:-0.6px;margin-bottom:5px;">Mira y siente</h2>
            <p style="font-size:13px;color:var(--muted);">El tema tiñe el cristal, el foco y los servicios de Inicio.</p>
          </div>
          <button class="ctrl-icon-btn" id="m-close-panel">${ico('close', 18)}</button>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <div style="font-size:10.5px;font-weight:800;letter-spacing:1.8px;color:var(--muted);">TEMA</div>
          <div style="font-size:12px;font-weight:800;color:var(--accent);">${activePal.name}</div>
        </div>
        <div class="palette-grid">
          ${VESPER_PALETTES.map(
            (p) => `
            <div class="palette-card ${state.themeId === p.id ? 'active' : ''}" data-pal="${p.id}">
              <div class="palette-swatch" style="background:radial-gradient(circle at 35% 35%, #fff, ${p.accent} 45%, ${p.deep});box-shadow:0 0 18px rgba(${p.rgb},0.55);"></div>
              <div style="font-weight:800;font-size:13.5px;color:${state.themeId === p.id ? 'var(--accent)' : '#fff'};">${p.name}</div>
              ${state.themeId === p.id ? '<span class="palette-check">✓</span>' : ''}
            </div>`
          ).join('')}
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-top:6px;">
          <div style="font-size:10.5px;font-weight:800;letter-spacing:1.8px;color:var(--muted);">ATMÓSFERA</div>
          <div style="font-size:12px;font-weight:800;color:var(--accent);">${activeAtmo.label}</div>
        </div>
        <div class="atmo-grid">
          ${ATMOSPHERES.map(
            (a) => `<button class="atmo-pill ${state.atmosphere === a.id ? 'active' : ''}" data-atmo="${a.id}">${ico(atmoIcons[a.id] || 'film', 15)} ${a.label}</button>`
          ).join('')}
        </div>
        <div style="margin-top:24px;">
          <div style="font-size:10.5px;font-weight:800;letter-spacing:1.8px;color:var(--muted);margin-bottom:8px;">ESTILO DE BARRA DE NAVEGACIÓN (DOCK)</div>
          <div style="display:grid;grid-template-columns:repeat(2,1fr);gap:10px;margin-bottom:14px;">
            ${[
              { id: 'liquid', name: 'Liquid Glass', desc: 'Flotante + micro-animaciones' },
              { id: 'sidebar', name: 'Lateral', desc: 'Se expande al navegar' },
              { id: 'duotone', name: 'Logo + Duotono', desc: 'Logo animado e íconos color' },
            ]
              .map(
                (ds) => `
              <div class="source-card-row ${state.dockStyle === ds.id ? 'active' : ''}" data-dock-style="${ds.id}" style="flex-direction:column;align-items:flex-start;gap:3px;padding:12px;">
                <div style="font-weight:800;font-size:13px;color:${state.dockStyle === ds.id ? 'var(--accent)' : '#fff'};">${ds.name} ${state.dockStyle === ds.id ? '✓' : ''}</div>
                <div style="font-size:11px;color:var(--muted);">${ds.desc}</div>
              </div>`
              )
              .join('')}
          </div>
          <div class="source-card-row" id="set-dock-autohide-row" style="justify-content:space-between;cursor:pointer;">
            <div>
              <div style="font-weight:800;font-size:13px;">Auto-ocultar Dock inferior (Modo Cine)</div>
              <div style="font-size:11px;color:var(--muted);margin-top:2px;">También puedes cambiarlo rápido desde el botoncito al final del Dock</div>
            </div>
            <span class="vesper-pill ${state.dockAutoHide ? 'active' : ''}" style="height:28px;font-size:11px;pointer-events:none;">${state.dockAutoHide ? 'Auto-ocultable' : 'Siempre visible'}</span>
          </div>
          ${preferenceControls()}
          ${autoNextSwitch()}
          <div class="source-card-row" id="set-auto-skip-intro-row" role="button" tabindex="0" style="justify-content:space-between;cursor:pointer;">
            <div>
              <div style="font-weight:800;font-size:13px;">Saltar intros automáticamente</div>
              <div style="font-size:11px;color:var(--muted);margin-top:2px;">Después de pulsar «Saltar intro» una vez en una serie, los siguientes episodios la saltan solos</div>
            </div>
            <span class="vesper-pill ${autoSkipIntroEnabled() ? 'active' : ''}" style="height:28px;font-size:11px;pointer-events:none;">${autoSkipIntroEnabled() ? 'Activado' : 'Desactivado'}</span>
          </div>
        </div>
        <div style="margin-top:24px;">
          <div style="font-size:10.5px;font-weight:800;letter-spacing:1.8px;color:var(--muted);margin-bottom:8px;">FONDO PERSONALIZADO (VESPER v1.5)</div>
          <div style="display:flex;gap:8px;">
            <input id="set-wallpaper-url" class="live-search-input" style="margin:0;flex:1;" placeholder="Pegá una URL de imagen para fondo personalizado (vacío = automático)" value="${esc(state.customWallpaper)}">
            <button class="btn-vesper-primary" id="set-wallpaper-save" style="height:38px;padding:0 16px;font-size:12px;">Guardar</button>
          </div>
        </div>`;
    } else if (state.settingsTab === 1) {
      panelHtml = `
        <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:20px;">
          <div>
            <div class="hero-eyebrow" style="margin-bottom:6px;">SERVICIOS</div>
            <h2 style="font-size:26px;font-weight:800;">Plataformas de Inicio</h2>
          </div>
          <button class="ctrl-icon-btn" id="m-close-panel">${ico('close', 18)}</button>
        </div>
        <p style="font-size:13px;color:var(--muted);margin-bottom:18px;">Elegí qué plataforma explorar directamente desde Super TV.</p>
        <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px;">
          ${SERVICE_SLOTS.filter((s) => s.id !== 'all')
            .map(
              (s, idx) => `
            <button class="service-card" style="width:100%;height:78px;" data-set-hub="${idx + 1}">
              ${s.logo ? `<img src="${s.logo}" alt="${esc(s.label)}">` : `<span style="color:${s.color};font-weight:800;">${esc(s.label)}</span>`}
            </button>`
            )
            .join('')}
        </div>`;
    } else if (state.settingsTab === 2) {
      panelHtml = `
        <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:20px;">
          <div>
            <div class="hero-eyebrow" style="margin-bottom:6px;">MI CUENTA</div>
            <h2 style="font-size:26px;font-weight:800;">Tu perfil en este equipo</h2>
          </div>
          <button class="ctrl-icon-btn" id="m-close-panel">${ico('close', 18)}</button>
        </div>
        <div class="ls-section">
          <div class="ls-row"><span>Perfil activo</span><strong>${esc(profile.name)}</strong></div>
          <div class="ls-row"><span>Tema personal</span><strong>${activePal.name}</strong></div>
          <div class="ls-row"><span>Títulos en Mi Lista</span><strong>${state.watchlist.filter(allowedForProfile).length}</strong></div>
          <div class="ls-row"><span>Vistos recientemente</span><strong>${state.history.filter(allowedForProfile).length}</strong></div>
        </div>
        <div class="ls-section">
          <div class="ls-row">
            <span>PIN de este perfil<br><small style="color:var(--muted);">Se pide al cambiar a este perfil y al abrir la app</small></span>
            <span style="display:flex;gap:6px;">
              <button class="vesper-pill" id="prof-set-pin">${profile.pinHash ? 'Cambiar PIN' : 'Definir PIN'}</button>
              ${profile.pinHash ? '<button class="vesper-pill" id="prof-clear-pin">Quitar</button>' : ''}
            </span>
          </div>
          <div class="ls-row">
            <span>Perfil infantil<br><small style="color:var(--muted);">Solo títulos para niños, sin TV en vivo</small></span>
            <button class="vesper-pill ${profile.kids ? 'active' : ''}" id="prof-toggle-kids" aria-pressed="${!!profile.kids}">${profile.kids ? 'Activado' : 'Desactivado'}</button>
          </div>
          <div class="ls-row">
            <span>PIN parental<br><small style="color:var(--muted);">Necesario para salir de un perfil infantil o desactivarlo</small></span>
            <span style="display:flex;gap:6px;">
              <button class="vesper-pill" id="prof-set-parental">${parentalPinHash() ? 'Cambiar' : 'Definir'}</button>
              ${parentalPinHash() ? '<button class="vesper-pill" id="prof-clear-parental">Quitar</button>' : ''}
            </span>
          </div>
          <p class="backup-notice" style="margin-top:6px;">Los PIN protegen el uso diario en este equipo. No cifran los datos guardados.</p>
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          <button class="btn-vesper-primary" id="set-open-profiles">Cambiar o administrar perfiles</button>
          <p class="backup-notice">La copia JSON incluye perfiles, enlaces, complementos y las listas e historial del perfil activo. Al exportar puedes protegerla con una contraseña (AES-256-GCM); si la dejas vacía se guarda sin cifrar. No la compartas y restaura solo copias de confianza.</p>
          <button class="btn-vesper-outline" id="set-export-backup">Exportar copia de seguridad (.json)</button>
          <button class="btn-vesper-outline" id="set-import-backup">Restaurar copia (.json)</button>
        </div>`;
    } else if (state.settingsTab === 3) {
      panelHtml = `
        <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:16px;">
          <div>
            <div class="hero-eyebrow" style="margin-bottom:6px;">MI LISTA</div>
            <h2 style="font-size:26px;font-weight:800;">Guardados (${state.watchlist.filter(allowedForProfile).length})</h2>
          </div>
          <button class="ctrl-icon-btn" id="m-close-panel">${ico('close', 18)}</button>
        </div>
        <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(135px,1fr));gap:14px;">
          ${state.watchlist.filter(allowedForProfile)
            .map(
              (it) => `
            <div class="vesper-card" style="width:100%;" role="button" tabindex="0" data-wl-id="${esc(it.id)}">
              <div class="card-poster-box" style="width:100%;height:195px;">${it.poster_url ? `<img src="${esc(cachedImg(it.poster_url))}" alt="" loading="lazy" decoding="async">` : ''}</div>
              <div class="card-title">${esc(it.title)}</div>
            </div>`
            )
            .join('')}
        </div>`;
    } else if (state.settingsTab === 4) {
      panelHtml = `
        <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:18px;">
          <div>
            <div class="hero-eyebrow" style="margin-bottom:6px;">ADDONS Y FUENTES</div>
            <h2 style="font-size:26px;font-weight:800;">Xtream, M3U y TV en vivo</h2>
          </div>
          <button class="ctrl-icon-btn" id="m-close-panel">${ico('close', 18)}</button>
        </div>
        <button class="btn-vesper-primary" id="set-add-m3u">${ico('plus_circle', 15)} Agregar nueva lista M3U</button>
        <div style="margin-top:22px;">
          <div style="font-size:10.5px;font-weight:800;letter-spacing:1.8px;color:var(--muted);margin-bottom:8px;">COMPLEMENTOS DE LISTAS DE STREMIO (MDBList, Trakt, AIOLists · máx. 6)</div>
          <div style="display:flex;gap:8px;margin-bottom:10px;">
            <input id="set-stremio-url" class="live-search-input" style="margin:0;flex:1;" placeholder="https://.../manifest.json">
            <button class="btn-vesper-primary" id="set-stremio-add" style="height:38px;padding:0 16px;font-size:12px;">Agregar</button>
          </div>
          ${state.stremioAddons
            .map(
              (u, i) => `<div class="source-card-row" style="margin-bottom:6px;padding:10px 14px;">
                <span style="color:var(--accent);">${ico('puzzle', 15)}</span>
                <div style="flex:1;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(u)}</div>
                <button class="player-top-btn" data-del-stremio="${i}" style="color:var(--danger);">Quitar</button>
              </div>`
            )
            .join('')}
        </div>
        <div style="margin-top:18px;display:flex;flex-direction:column;gap:8px;">
          ${(state.snapshot?.live_categories || [])
            .map((c) => `<div class="source-card-row"><span>${ico('tv', 16)}</span><div style="flex:1;font-weight:700;">${esc(c.name)}</div><span style="font-size:12px;color:var(--muted);">${c.count > 0 ? `${c.count} canales` : 'Motor Magis'}</span></div>`)
            .join('')}
        </div>`;
    } else if (state.settingsTab === 5) {
      const gpus = [
        { id: 'auto', name: 'Automático (Recomendado)', desc: 'Detecta NVIDIA, AMD o Intel (hwdec=auto-safe)' },
        { id: 'nvdec', name: 'NVIDIA GPU (NVDEC / CUDA)', desc: 'Ideal para GeForce GT 1030, GTX y RTX' },
        { id: 'd3d11', name: 'Direct3D 11 (Universal Windows)', desc: 'Compatible con cualquier tarjeta gráfica moderna o integrada' },
        { id: 'dxva2', name: 'DXVA2 (Gráficas antiguas)', desc: 'Para GPUs clásicas Intel HD / Radeon / GeForce antiguas' },
        { id: 'cpu', name: 'Solo Procesador (CPU)', desc: 'Decodificación por software si tu GPU tiene drivers viejos' },
      ];
      panelHtml = `
        <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:18px;">
          <div>
            <div class="hero-eyebrow" style="margin-bottom:6px;">CONFIGURACIÓN GLOBAL</div>
            <h2 style="font-size:26px;font-weight:800;">Tarjeta Gráfica (GPU) y Motor</h2>
          </div>
          <button class="ctrl-icon-btn" id="m-close-panel">${ico('close', 18)}</button>
        </div>
        <div style="display:flex;flex-direction:column;gap:10px;">
          ${
            state.detectedGpu
              ? `<div class="source-card-row" style="border-color:var(--accent);background:rgba(56,189,248,0.08);">
                  <div style="flex:1;">
                    <div style="font-size:11px;font-weight:800;color:var(--accent);text-transform:uppercase;letter-spacing:0.6px;">GPU detectada automáticamente</div>
                    <div style="font-weight:800;font-size:14px;margin-top:2px;">${esc(state.detectedGpu.name)}</div>
                    <div style="font-size:11.5px;color:var(--muted);margin-top:2px;">${esc(state.detectedGpu.vendor)} · Perfil sugerido: ${esc(state.detectedGpu.tier)} (${esc(state.detectedGpu.recommended_hwdec)})</div>
                  </div>
                </div>`
              : ''
          }
          ${gpus
            .map(
              (g) => `
            <div class="source-card-row ${state.gpuMode === g.id ? 'active' : ''}" data-gpu="${g.id}">
              <div style="flex:1;">
                <div style="font-weight:800;font-size:13.5px;color:${state.gpuMode === g.id ? 'var(--accent)' : '#fff'};">${g.name}</div>
                <div style="font-size:11.5px;color:var(--muted);margin-top:2px;">${g.desc}</div>
              </div>
              ${state.gpuMode === g.id ? '<span class="palette-check">✓</span>' : ''}
            </div>`
            )
            .join('')}
        <div style="margin-top:22px;">
          <div style="font-size:10.5px;font-weight:800;letter-spacing:1.8px;color:var(--muted);margin-bottom:8px;">MODO DE INICIO RÁPIDO / BÚFER (FAST STREAM ENGINE)</div>
          <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;">
            ${[
              { id: 'instant', name: 'Instantáneo', desc: 'Arranca lo antes posible (menor espera)' },
              { id: 'balanced', name: 'Equilibrado', desc: 'Balance entre inicio y estabilidad' },
              { id: 'stable', name: 'Estable', desc: 'Mayor reserva para redes inestables' },
            ]
              .map(
                (bp) => `
              <div class="source-card-row ${state.bufferProfile === bp.id ? 'active' : ''}" data-buf-profile="${bp.id}" style="flex-direction:column;align-items:flex-start;gap:3px;padding:12px;">
                <div style="font-weight:800;font-size:13px;color:${state.bufferProfile === bp.id ? 'var(--accent)' : '#fff'};">${bp.name} ${state.bufferProfile === bp.id ? '✓' : ''}</div>
                <div style="font-size:11px;color:var(--muted);">${bp.desc}</div>
              </div>`
              )
              .join('')}
          </div>
        </div>
        </div>`;
    } else {
      const snap = state.snapshot;
      panelHtml = `
        <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:18px;">
          <div>
            <div class="hero-eyebrow" style="margin-bottom:6px;">DIAGNÓSTICO</div>
            <h2 style="font-size:26px;font-weight:800;">Estado del sistema y Magis</h2>
          </div>
          <button class="ctrl-icon-btn" id="m-close-panel">${ico('close', 18)}</button>
        </div>
        <div class="ls-section">
          <div class="ls-row"><span>Motor Magis local (XuperTV)</span><strong>${snap?.magis_ready ? 'Conectado' : 'No detectado'}</strong></div>
          <div class="ls-row"><span>Películas StarLatino + TMDB + Magis</span><strong>${snap?.total_movies || 0}</strong></div>
          <div class="ls-row"><span>Series totales</span><strong>${snap?.total_series || 0}</strong></div>
          <div class="ls-row"><span>Canales TV en vivo cargados</span><strong>${snap?.total_live || 0}</strong></div>
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:16px;">
          <button class="btn-vesper-primary" id="diag-identity">${ico('shield', 15)} Nueva identidad Magis</button>
          <button class="btn-vesper-outline" id="diag-reload">Recargar todos los catálogos</button>
          <button class="btn-vesper-outline" id="diag-copy">${ico('wrench', 15)} Copiar informe</button>
        </div>
        <div style="font-size:11.5px;color:var(--muted);margin-top:10px;">El informe incluye versión, GPU, recuentos y el último estado del reproductor. No incluye enlaces, claves ni datos de cuenta.</div>`;
    }

    body = `
      <div class="settings-shell">
        <div class="settings-rail">
          <div style="display:flex;align-items:center;gap:8px;">
            <button class="ctrl-icon-btn" id="m-close">${ico('back', 18)}</button>
            <span style="font-size:11.5px;font-weight:800;letter-spacing:2px;color:rgba(255,255,255,0.72);">VESPER SETTINGS</span>
          </div>
          <div class="settings-profile-card">
            <div class="avatar-circle" style="width:42px;height:42px;background:linear-gradient(135deg,${grad[0]},${grad[1]});cursor:default;">${esc(profile.avatar)}</div>
            <div style="flex:1;min-width:0;">
              <div style="font-size:13.5px;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(profile.name)}</div>
              <div style="font-size:10.5px;color:var(--muted);">Activo · ${activePal.name}</div>
            </div>
            <button class="vesper-pill" id="rail-switch-profile" style="height:28px;padding:0 11px;font-size:11px;">Cambiar</button>
          </div>
          ${navGroups
            .map(
              (grp) => `
            <div class="settings-group-lbl">${grp.label}</div>
            ${grp.items
              .map(
                (it) => `
              <button class="settings-nav-btn ${state.settingsTab === it.idx ? 'active' : ''}" data-stab="${it.idx}">
                <span>${ico(it.icon, 17)}</span>
                <div>
                  <div class="settings-nav-title">${it.title}</div>
                  <div class="settings-nav-sub">${it.sub}</div>
                </div>
              </button>`
              )
              .join('')}`
            )
            .join('')}
        </div>
        <div class="settings-body">${panelHtml}</div>
      </div>`;
  }

  const isBottomSheet =
    state.modal === 'speed' ||
    state.modal === 'audio' ||
    state.modal === 'subs' ||
    state.modal === 'servers' ||
    state.modal === 'quality' ||
    state.modal === 'episodes' ||
    state.modal === 'player_settings';
  root.innerHTML = `<div class="modal-backdrop ${isBottomSheet ? 'bottom-sheet' : ''}" id="modal-bg">${body}</div>`;

  const close = () => {
    if (state.modal === 'episodes') return finishEpisodePicker();
    state.modal = null;
    renderModal();
  };
  document.getElementById('modal-bg')?.addEventListener('click', (e) => {
    if (e.target === e.currentTarget) close();
  });
  document.getElementById('m-close')?.addEventListener('click', close);
  document.getElementById('m-close-2')?.addEventListener('click', close);
  document.getElementById('m-close-panel')?.addEventListener('click', close);
  document.getElementById('rail-switch-profile')?.addEventListener('click', () => {
    state.modal = 'profiles';
    renderModal();
  });
  document.getElementById('set-open-profiles')?.addEventListener('click', () => {
    state.modal = 'profiles';
    renderModal();
  });
  root.querySelectorAll<HTMLElement>('[data-set-hub]').forEach((el) => {
    el.addEventListener('click', () => {
      state.modal = 'services_hub';
      loadServiceHubPreview(Number(el.dataset.setHub || 1));
      renderModal();
    });
  });

  // Source picker events
  root.querySelectorAll<HTMLElement>('[data-pick-src]').forEach((el) => {
    el.addEventListener('click', () => {
      state.sourceFilter = el.dataset.pickSrc || 'primary';
      close();
      refreshCatalogView();
    });
  });

  // Lossless Scaling 3.1 (2-tab) events
  const collectScaling = (forceEnable?: boolean) => {
    const fgEl = document.getElementById('ls-fg') as HTMLSelectElement | null;
    const fpsEl = document.getElementById('ls-fps') as HTMLSelectElement | null;
    const typeEl = document.getElementById('ls-type') as HTMLSelectElement | null;
    const a4kEl = document.getElementById('ls-a4k') as HTMLSelectElement | null;
    const sharpEl = document.getElementById('ls-sharp') as HTMLInputElement | null;
    const hdrEl = document.getElementById('ls-hdr') as HTMLInputElement | null;
    const drawEl = document.getElementById('ls-drawfps') as HTMLInputElement | null;

    state.scaling = {
      enabled: forceEnable !== undefined ? forceEnable : state.scaling.enabled,
      frame_gen: fgEl ? fgEl.value : state.scaling.frame_gen,
      target_fps: fpsEl ? Number(fpsEl.value) : state.scaling.target_fps,
      scaling_type: typeEl ? typeEl.value : state.scaling.scaling_type,
      anime4k_size: a4kEl ? a4kEl.value : state.scaling.anime4k_size,
      sharpness: sharpEl ? Number(sharpEl.value) : state.scaling.sharpness,
      hdr_support: hdrEl ? hdrEl.checked : state.scaling.hdr_support,
      draw_fps: drawEl ? drawEl.checked : state.scaling.draw_fps,
    };
    const fgModeEl = document.getElementById('ls-fg-mode') as HTMLSelectElement | null;
    const multEl = document.getElementById('ls-mult') as HTMLSelectElement | null;
    const flowEl = document.getElementById('ls-flow') as HTMLInputElement | null;
    const perfEl = document.getElementById('ls-perf') as HTMLInputElement | null;
    const capEl = document.getElementById('ls-cap') as HTMLSelectElement | null;
    const qEl = document.getElementById('ls-queue') as HTMLSelectElement | null;
    const clipEl = document.getElementById('ls-clip-cur') as HTMLInputElement | null;
    const scaleCurEl = document.getElementById('ls-scale-cur') as HTMLInputElement | null;
    const smodeEl = document.getElementById('ls-smode') as HTMLSelectElement | null;
    const sfitEl = document.getElementById('ls-sfit') as HTMLSelectElement | null;
    const syncEl = document.getElementById('ls-sync') as HTMLSelectElement | null;
    const latEl = document.getElementById('ls-lat') as HTMLSelectElement | null;
    const gsyncEl = document.getElementById('ls-gsync') as HTMLInputElement | null;
    const multiEl = document.getElementById('ls-multi') as HTMLInputElement | null;

    state.scalingExtra = {
      lsfg3Mode: fgModeEl ? fgModeEl.value : state.scalingExtra.lsfg3Mode,
      lsfg3Mult: multEl ? Number(multEl.value) : state.scalingExtra.lsfg3Mult,
      flowScale: flowEl ? Number(flowEl.value) : state.scalingExtra.flowScale,
      perfMode: perfEl ? perfEl.checked : state.scalingExtra.perfMode,
      captureApi: capEl ? capEl.value : state.scalingExtra.captureApi,
      queueTarget: qEl ? Number(qEl.value) : state.scalingExtra.queueTarget,
      clipCursor: clipEl ? clipEl.checked : state.scalingExtra.clipCursor,
      scaleCursor: scaleCurEl ? scaleCurEl.checked : state.scalingExtra.scaleCursor,
      scalingMode: smodeEl ? smodeEl.value : state.scalingExtra.scalingMode,
      fitMode: sfitEl ? sfitEl.value : state.scalingExtra.fitMode,
      syncMode: syncEl ? syncEl.value : state.scalingExtra.syncMode,
      maxLatency: latEl ? Number(latEl.value) : state.scalingExtra.maxLatency,
      gsync: gsyncEl ? gsyncEl.checked : state.scalingExtra.gsync,
      multiMonitor: multiEl ? multiEl.checked : state.scalingExtra.multiMonitor,
    };
    localStorage.setItem('supertv_scaling', JSON.stringify(state.scaling));
  };

  document.getElementById('ls-tab-0')?.addEventListener('click', () => {
    state.scalingTab = 0;
    renderModal();
  });
  document.getElementById('ls-tab-1')?.addEventListener('click', () => {
    state.scalingTab = 1;
    renderModal();
  });
  ['ls-fg', 'ls-fg-mode', 'ls-type', 'ls-flow', 'ls-sharp', 'ls-perf', 'ls-hdr', 'ls-gsync', 'ls-drawfps', 'ls-clip-cur', 'ls-scale-cur', 'ls-multi'].forEach((id) => {
    document.getElementById(id)?.addEventListener('change', () => {
      collectScaling();
      renderModal();
    });
  });

  document.getElementById('ls-apply')?.addEventListener('click', async () => {
    const nextEnabled = !state.scaling.enabled;
    collectScaling(nextEnabled);
    try {
      const msg = await invoke<string>('mpv_apply_scaling', { opts: state.scaling });
      showToast(msg);
      renderModal();
      renderPlayerHud();
    } catch (e: any) {
      showToast(`${e}`);
    }
  });

  root.querySelectorAll<HTMLInputElement>('[data-shader-file]').forEach((cb) => {
    cb.addEventListener('change', async () => {
      const f = cb.dataset.shaderFile || '';
      if (cb.checked) state.customShaders.add(f);
      else state.customShaders.delete(f);
      const items: [string, number][] = [];
      root.querySelectorAll<HTMLInputElement>('[data-shader-file]').forEach((el) => {
        if (el.checked) items.push([el.dataset.shaderFile || '', Number(el.dataset.shaderInt || 0.45)]);
      });
      try {
        const msg = await invoke<string>('mpv_apply_custom_shaders', { items });
        showToast(msg);
        renderModal();
      } catch (e: any) {
        showToast(`${e}`);
      }
    });
  });

  document.getElementById('ls-clear-shaders')?.addEventListener('click', async () => {
    state.customShaders.clear();
    try {
      const msg = await invoke<string>('mpv_apply_custom_shaders', { items: [] });
      showToast(msg);
      renderModal();
    } catch {}
  });

  document.getElementById('episode-autoplay')?.addEventListener('click', toggleAutoNext);
  document.getElementById('episode-season')?.addEventListener('change', (event) => {
    episodeSeason = Number((event.target as HTMLSelectElement).value);
    renderModal();
    document.getElementById('episode-season')?.focus();
  });
  document.getElementById('episode-retry')?.addEventListener('click', openEpisodePicker);
  if (state.modal === 'episodes') {
    root.querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView({block:'nearest'});
    root.querySelectorAll<HTMLElement>('[data-player-episode]').forEach(button => {
      button.addEventListener('click', () => {
        const ep = state.playerEpisodeList[Number(button.dataset.playerEpisode)];
        const current = state.playerCurrentEpisode;
        if (!ep || !current || !state.playerSeries || !state.playerOpen) return;
        close();
        if (ep.season === current.season && ep.episode === current.episode) return;
        state.autoNextCancelled = false;
        startNextEpisode(ep);
      });
    });
  }
  if (state.modal==='player_settings') bindPlayerExtras(root);
  if (state.modal==='settings') bindPreferences(root);
  if(state.modal==='agenda')bindAgenda(root);
  document.getElementById('va-open-quality')?.addEventListener('click', () => {
    state.playerSettingsView = 'quality';
    renderModal();
  });
  document.getElementById('va-open-audio')?.addEventListener('click', () => {
    state.playerSettingsView = 'audio';
    renderModal();
  });
  document.getElementById('va-open-speed')?.addEventListener('click', () => {
    state.playerSettingsView = 'speed';
    renderModal();
  });
  document.getElementById('va-back-main')?.addEventListener('click', () => {
    state.playerSettingsView = 'main';
    renderModal();
  });
  root.querySelectorAll<HTMLElement>('[data-va-spd]').forEach((el) => {
    el.addEventListener('click', () => {
      state.playerSpeed = Number(el.dataset.vaSpd || 1);
      invoke('mpv_set_speed', { rate: state.playerSpeed }).catch(() => {});
      renderModal();
    });
  });
  root.querySelectorAll<HTMLElement>('[data-va-aid]').forEach((el) => {
    el.addEventListener('click', () => {
      invoke('mpv_set_audio', { id: Number(el.dataset.vaAid) }).catch(() => {});
      rememberTrackChoice('audio', Number(el.dataset.vaAid));
      showToast('Idioma actualizado');
      renderModal();
    });
  });
  root.querySelectorAll<HTMLElement>('[data-va-qlang]').forEach((el) => {
    el.addEventListener('click', async () => {
      const want = el.dataset.vaQlang || 'latino';
      const matchSrv = (s: StreamServer) => {
        const txt = `${s.language} ${s.label}`.toLowerCase();
        if (want === 'latino') return txt.includes('latino') || txt.includes('castellano') || txt.includes('esp');
        return txt.includes('sub') || txt.includes('ing') || txt.includes('orig');
      };
      const srvIdx = state.playerServers.findIndex(matchSrv);
      if (srvIdx >= 0 && srvIdx !== state.playerServerIdx) {
        const srv = state.playerServers[srvIdx];
        const resumePos = !state.playerIsLive ? state.playerStatus?.position || 0 : 0;
        state.playerServerIdx = srvIdx;
        showToast(`Cambiando idioma a ${srv.language}...`);
        await openServer(srvIdx, resumePos > 5 ? resumePos : undefined);
      } else {
        showToast(want === 'latino' ? 'Audio en Español activo' : 'Este servidor solo tiene pista en Español');
      }
      renderModal();
    });
  });
  root.querySelectorAll<HTMLElement>('[data-va-qkind]').forEach((el) => {
    el.addEventListener('click', async () => {
      const kind = el.dataset.vaQkind || 'auto';
      const val = el.dataset.vaQval || 'auto';
      if (kind === 'vid') {
        invoke('mpv_set_video_track', { id: Number(val) }).catch(() => {});
        showToast('Calidad actualizada');
        renderModal();
      } else if (kind === 'auto') {
        state.playerQualityLabel = 'Auto HD';
        state.scaling = { ...state.scaling, enabled: true, scaling_type: 'BCAS', sharpness: 4, frame_gen: 'OFF', draw_fps: false };
        localStorage.setItem('supertv_scaling', JSON.stringify(state.scaling));
        invoke('mpv_apply_scaling', { opts: state.scaling }).catch(() => {});
        showToast('Calidad automática HD activada');
        renderModal();
      } else if (kind === 'magis' && state.playerCurrentItem) {
        const resumePos = state.playerStatus?.position || 0;
        showToast(`Cambiando a ${val}p...`);
        try {
          const epoch = playbackEpoch;
          const request = ++requestId;
          const srv = await resolveWithDeadline(invoke<StreamServer>('resolve_magis_quality', { item: state.playerCurrentItem, quality: val }));
          if (!state.playerOpen || epoch !== playbackEpoch || request !== requestId) return;
          state.playerQualityLabel = `${val}p`;
          state.playerServers = [srv, ...state.playerServers.filter((s) => s.stream_url !== srv.stream_url)];
          state.playerServerIdx = 0;
          await openServer(0, resumePos > 5 ? resumePos : undefined);
        } catch (e: any) {
          showToast(`${e}`);
        }
        renderModal();
      }
    });
  });

  // Servers switch (preserves current playback position!)
  root.querySelectorAll<HTMLElement>('[data-srv-idx]').forEach((el) => {
    el.addEventListener('click', async () => {
      const idx = Number(el.dataset.srvIdx || 0);
      close();
      const curPos = state.playerStatus?.position;
      await openServer(idx, curPos && curPos > 5 ? curPos : lastRequestedStartSec);
    });
  });

  // Quality modal: HLS/M3U8 video track switch
  root.querySelectorAll<HTMLElement>('[data-vid]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = Number(el.dataset.vid || 0);
      invoke('mpv_set_video_track', { id }).catch(() => {});
      showToast('Resolución de video actualizada');
      close();
    });
  });

  // Quality modal: Magis quality switcher (1080p / 720p / 480p) preserving position
  root.querySelectorAll<HTMLElement>('[data-magis-q]').forEach((el) => {
    el.addEventListener('click', async () => {
      const q = el.dataset.magisQ || '1080';
      const item = state.playerCurrentItem;
      if (!item) return;
      const resumePos = state.playerStatus?.position || 0;
      showToast(`Solicitando calidad ${q}p en Magis...`);
      try {
        const epoch = playbackEpoch;
        const request = ++requestId;
        const srv = await resolveWithDeadline(invoke<StreamServer>('resolve_magis_quality', { item, quality: q }));
        if (!state.playerOpen || epoch !== playbackEpoch || request !== requestId) return;
        state.playerQualityLabel = `${q}p`;
        state.playerServers = [srv, ...state.playerServers.filter((s) => s.stream_url !== srv.stream_url)];
        state.playerServerIdx = 0;
        close();
        await openServer(0, resumePos > 5 ? resumePos : undefined);
      } catch (e: any) {
        showToast(`${e}`);
      }
    });
  });

  // Quality modal: 1-click HD anti-pixelation GPU presets
  root.querySelectorAll<HTMLElement>('[data-hd-preset]').forEach((el) => {
    el.addEventListener('click', async () => {
      const id = el.dataset.hdPreset || 'cas';
      if (id === 'spline') {
        state.scaling = { ...state.scaling, enabled: false, scaling_type: 'OFF', sharpness: 0 };
      } else if (id === 'cas') {
        state.scaling = { ...state.scaling, enabled: true, scaling_type: 'BCAS', sharpness: 4, frame_gen: 'OFF', draw_fps: false };
      } else if (id === 'fsr') {
        state.scaling = { ...state.scaling, enabled: true, scaling_type: 'FSR', sharpness: 6, frame_gen: 'OFF', draw_fps: false };
      } else if (id === 'anime4k') {
        state.scaling = { ...state.scaling, enabled: true, scaling_type: 'Anime4K', sharpness: 5, frame_gen: 'OFF', draw_fps: false };
      }
      localStorage.setItem('supertv_scaling', JSON.stringify(state.scaling));
      try {
        const msg = await invoke<string>('mpv_apply_scaling', { opts: state.scaling });
        showToast(msg);
      } catch (e: any) {
        showToast(`${e}`);
      }
      renderPlayerHud();
      renderModal();
    });
  });

  // Cast modal actions
  document.getElementById('cast-copy-url')?.addEventListener('click', async () => {
    const url = state.castSession?.tv_url || '';
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      showToast(`Enlace copiado: ${url}`);
    } catch {
      showToast(`Abre en tu TV: ${url}`);
    }
  });
  document.getElementById('cast-rescan')?.addEventListener('click', () => {
    state.dlnaScanning = true;
    renderModal();
    invoke<DlnaDevice[]>('tv_cast_scan_dlna')
      .then((devs) => {
        state.dlnaDevices = devs || [];
        state.dlnaScanning = false;
        if (state.modal === 'cast') renderModal();
      })
      .catch(() => {
        state.dlnaScanning = false;
        if (state.modal === 'cast') renderModal();
      });
  });
  root.querySelectorAll<HTMLElement>('[data-dlna-idx]').forEach((el) => {
    el.addEventListener('click', async () => {
      const idx = Number(el.dataset.dlnaIdx || 0);
      const dev = state.dlnaDevices[idx];
      const cs = state.castSession;
      if (!dev || !cs) return;
      showToast(`Enviando a ${dev.name}...`);
      try {
        const msg = await invoke<string>('tv_cast_send_dlna', {
          controlUrl: dev.control_url,
          streamLanUrl: cs.stream_url,
          title: cs.title,
        });
        showToast(msg);
      } catch (e: any) {
        showToast(`${e}`);
      }
    });
  });
  bindChromecastSection();
  document.getElementById('cast-win-miracast')?.addEventListener('click', () => {
    invoke<string>('tv_cast_open_wireless', { mode: 'miracast' })
      .then((m) => showToast(m))
      .catch((e) => showToast(`${e}`));
  });
  document.getElementById('cast-win-bt')?.addEventListener('click', () => {
    invoke<string>('tv_cast_open_wireless', { mode: 'bluetooth' })
      .then((m) => showToast(m))
      .catch((e) => showToast(`${e}`));
  });

  // Audio quick language switcher (Español Latino / Español Castellano / Original)
  root.querySelectorAll<HTMLElement>('[data-quick-lang]').forEach((el) => {
    el.addEventListener('click', async () => {
      const want = el.dataset.quickLang || 'latino';
      const matchSrv = (s: StreamServer) => {
        const txt = `${s.language} ${s.label}`.toLowerCase();
        if (want === 'latino') return txt.includes('latino') || txt.includes('lat');
        if (want === 'castellano') return txt.includes('castellano') || txt.includes('españa') || txt.includes('espana');
        return txt.includes('sub') || txt.includes('ing') || txt.includes('orig');
      };
      const srvIdx = state.playerServers.findIndex(matchSrv);
      if (srvIdx >= 0 && srvIdx !== state.playerServerIdx) {
        const srv = state.playerServers[srvIdx];
        const resumePos = !state.playerIsLive ? state.playerStatus?.position || 0 : 0;
        state.playerServerIdx = srvIdx;
        close();
        showToast(`Cambiando audio a ${srv.language}...`);
        await openServer(srvIdx, resumePos > 5 ? resumePos : undefined);
        return;
      }
      const tracks = state.playerStatus?.audio_tracks || [];
      const matchTrack = tracks.find((t) => {
        const txt = `${t.lang} ${t.title}`.toLowerCase();
        if (want === 'latino') return txt.includes('lat') || txt.includes('419') || txt.includes('spa') || txt === 'es';
        if (want === 'castellano') return txt.includes('cas') || txt.includes('es-es') || txt.includes('spa') || txt === 'es';
        return txt.includes('eng') || txt === 'en' || txt.includes('jpn') || txt.includes('orig');
      });
      if (matchTrack) {
        invoke('mpv_set_audio', { id: matchTrack.id }).catch(() => {});
        showToast(`Audio cambiado a ${formatLangLabel(matchTrack.lang, matchTrack.title)}`);
        close();
      } else {
        showToast(`Este stream ya está en ${want === 'latino' ? 'Español Latino' : want === 'castellano' ? 'Español' : 'su pista única'}`);
      }
    });
  });

  // Subs size selector
  root.querySelectorAll<HTMLElement>('[data-sub-scale]').forEach((el) => {
    el.addEventListener('click', () => {
      const sc = Number(el.dataset.subScale || 1.0);
      state.playerSubScale = sc;
      invoke('mpv_set_sub_scale', { scale: sc }).catch(() => {});
      showToast(`Tamaño de subtítulos: ${Math.round(sc * 100)}%`);
      renderModal();
    });
  });

  // Audio / Sync
  document.getElementById('ad-minus')?.addEventListener('click', () => {
    state.playerAudioDelay = Math.max(-5, state.playerAudioDelay - 0.1);
    invoke('mpv_set_audio_delay', { sec: state.playerAudioDelay }).catch(() => {});
    renderModal();
  });
  document.getElementById('ad-plus')?.addEventListener('click', () => {
    state.playerAudioDelay = Math.min(5, state.playerAudioDelay + 0.1);
    invoke('mpv_set_audio_delay', { sec: state.playerAudioDelay }).catch(() => {});
    renderModal();
  });
  document.getElementById('ad-reset')?.addEventListener('click', () => {
    state.playerAudioDelay = 0;
    invoke('mpv_set_audio_delay', { sec: 0 }).catch(() => {});
    renderModal();
  });
  root.querySelectorAll<HTMLElement>('[data-audio-preset]').forEach((el) => {
    el.addEventListener('click', () => {
      const preset = el.dataset.audioPreset || 'off';
      if (preset !== state.playerAudioPreset) void setAudioPreset(preset);
    });
  });
  root.querySelectorAll<HTMLElement>('[data-aid]').forEach((el) => {
    el.addEventListener('click', () => {
      invoke('mpv_set_audio', { id: Number(el.dataset.aid) }).catch(() => {});
      rememberTrackChoice('audio', Number(el.dataset.aid));
      close();
    });
  });

  // Subs
  document.getElementById('sd-minus')?.addEventListener('click', () => {
    state.playerSubDelay = Math.max(-15, state.playerSubDelay - 0.5);
    invoke('mpv_set_sub_delay', { sec: state.playerSubDelay }).catch(() => {});
    rememberSubDelay();
    renderModal();
  });
  document.getElementById('sd-plus')?.addEventListener('click', () => {
    state.playerSubDelay = Math.min(15, state.playerSubDelay + 0.5);
    invoke('mpv_set_sub_delay', { sec: state.playerSubDelay }).catch(() => {});
    rememberSubDelay();
    renderModal();
  });
  root.querySelectorAll<HTMLElement>('[data-sid]').forEach((el) => {
    el.addEventListener('click', () => {
      invoke('mpv_set_sub', { id: Number(el.dataset.sid) }).catch(() => {});
      rememberTrackChoice('sub', Number(el.dataset.sid));
      close();
    });
  });
  document.getElementById('ext-sub-load')?.addEventListener('click', () => {
    const url = (document.getElementById('ext-sub-url') as HTMLInputElement)?.value.trim();
    if (url) {
      invoke('mpv_add_sub_url', { url }).catch(() => {});
      showToast('Subtítulo externo cargado');
      close();
    }
  });
  bindOnlineSubsSection();

  // Speed
  root.querySelectorAll<HTMLElement>('[data-spd]').forEach((el) => {
    el.addEventListener('click', () => {
      state.playerSpeed = Number(el.dataset.spd || 1);
      invoke('mpv_set_speed', { rate: state.playerSpeed }).catch(() => {});
      close();
      renderPlayerHud();
    });
  });

  // Add M3U
  document.getElementById('m3u-save')?.addEventListener('click', async () => {
    const name = (document.getElementById('m3u-name') as HTMLInputElement)?.value.trim();
    const url = (document.getElementById('m3u-url') as HTMLInputElement)?.value.trim();
    try {
      const cat = await invoke<LiveCategory>('add_custom_m3u', { name, url });
      if (state.snapshot) state.snapshot.live_categories.push(cat);
      showToast(`Lista agregada: ${cat.name} (${cat.count} canales)`);
      close();
      state.section = 'live';
      await loadLiveCategory(cat.id);
    } catch (e: any) {
      showToast(`${e}`);
    }
  });

  // Profiles
  root.querySelectorAll<HTMLElement>('[data-prof-id]').forEach((el) => {
    el.addEventListener('click', async () => {
      const id = el.dataset.profId || 'p1';
      if (!(await unlockProfileSwitch(id))) return;
      selectProfile(id);
      const p = getActiveProfile();
      applyTheme(p.themeId);
      close();
      await applyKidsMode();
      renderAll();
    });
  });
  document.getElementById('add-profile-btn')?.addEventListener('click', () => {
    const name = window.prompt('Nombre del nuevo perfil:', `Perfil ${state.profiles.length + 1}`);
    if (!name || !name.trim()) return;
    const p: UserProfile = {
      id: `p_${Date.now()}`,
      name: name.trim(),
      avatar: PROFILE_AVATARS[state.profiles.length % PROFILE_AVATARS.length],
      colorIndex: state.profiles.length % PROFILE_COLORS.length,
      themeId: state.themeId,
    };
    state.profiles.push(p);
    localStorage.setItem('supertv_profiles', JSON.stringify(state.profiles));
    selectProfile(p.id);
    renderAll();
  });

  // Services Hub
  root.querySelectorAll<HTMLElement>('[data-hub-idx]').forEach((el) => {
    el.addEventListener('click', () => {
      void loadServiceHubPreview(Number(el.dataset.hubIdx || 1));
      renderModal();
    });
  });
  if (state.modal === 'services_hub' && state.serviceHubRows.length) {
    bindRailClicks(root, state.serviceHubRows.flatMap((r) => r.items));
  }

  // Settings
  root.querySelectorAll<HTMLElement>('[data-stab]').forEach((el) => {
    el.addEventListener('click', () => {
      state.settingsTab = Number(el.dataset.stab || 0);
      renderModal();
    });
  });
  root.querySelectorAll<HTMLElement>('[data-pal]').forEach((el) => {
    el.addEventListener('click', () => {
      applyTheme(el.dataset.pal || 'glacier');
      renderModal();
    });
  });
  root.querySelectorAll<HTMLElement>('[data-dock-style]').forEach((el) => {
    el.addEventListener('click', () => {
      state.dockStyle = el.dataset.dockStyle === 'sidebar' ? 'sidebar' : el.dataset.dockStyle === 'duotone' ? 'duotone' : 'liquid';
      localStorage.setItem('supertv_dock_style', state.dockStyle);
      renderDock();
      renderModal();
    });
  });
  root.querySelectorAll<HTMLElement>('[data-buf-profile]').forEach((el) => {
    el.addEventListener('click', () => {
      state.bufferProfile = (el.dataset.bufProfile as 'instant' | 'balanced' | 'stable') || 'instant';
      localStorage.setItem('supertv_buf_profile', state.bufferProfile);
      invoke('mpv_set_buffer_profile', { profile: state.bufferProfile }).catch(() => {});
      showToast(`Modo de inicio aplicado: ${state.bufferProfile === 'instant' ? 'Instantáneo' : state.bufferProfile === 'stable' ? 'Estable' : 'Equilibrado'}`);
      renderModal();
    });
  });
  document.getElementById('set-auto-skip-intro-row')?.addEventListener('click', () => {
    try {
      localStorage.setItem('supertv_auto_skip_intro', autoSkipIntroEnabled() ? '0' : '1');
    } catch {}
    renderModal();
  });
  document.getElementById('set-dock-autohide-row')?.addEventListener('click', () => {
    state.dockAutoHide = !state.dockAutoHide;
    localStorage.setItem('supertv_dock_autohide', state.dockAutoHide ? '1' : '0');
    applyDockClasses();
    renderModal();
  });
  root.querySelectorAll<HTMLElement>('[data-atmo]').forEach((el) => {
    el.addEventListener('click', () => {
      state.atmosphere = el.dataset.atmo || 'cinema';
      updateAtmosphere();
      localStorage.setItem('supertv_atmo', state.atmosphere);
      renderModal();
    });
  });
  root.querySelectorAll<HTMLElement>('[data-gpu]').forEach((el) => {
    el.addEventListener('click', () => {
      state.gpuMode = el.dataset.gpu || 'auto';
      localStorage.setItem('supertv_gpu', state.gpuMode);
      invoke('mpv_set_gpu', { mode: state.gpuMode }).catch(() => {});
      showToast(`Modo GPU aplicado: ${state.gpuMode.toUpperCase()}`);
      renderModal();
    });
  });
  document.getElementById('set-add-m3u')?.addEventListener('click', () => {
    state.modal = 'add_m3u';
    renderModal();
  });
  document.getElementById('set-wallpaper-save')?.addEventListener('click', () => {
    const u = (document.getElementById('set-wallpaper-url') as HTMLInputElement)?.value.trim() || '';
    if (u && !validHttpUrl(u)) return showToast('Ingresa una dirección HTTP o HTTPS válida.');
    state.customWallpaper = u;
    localStorage.setItem('supertv_wallpaper', u);
    const bgEl = document.getElementById('global-backdrop');
    if (bgEl) bgEl.style.backgroundImage = u ? `url('${u}')` : '';
    showToast(u ? 'Fondo personalizado guardado' : 'Fondo automático restaurado');
  });
  document.getElementById('set-stremio-add')?.addEventListener('click', async () => {
    const u = (document.getElementById('set-stremio-url') as HTMLInputElement)?.value.trim() || '';
    if (!validHttpUrl(u)) {
      showToast('Ingresa una URL HTTP o HTTPS válida de manifest.json');
      return;
    }
    if (state.stremioAddons.length >= 6) {
      showToast('Máximo 6 complementos Stremio');
      return;
    }
    state.stremioAddons = [...state.stremioAddons, u];
    localStorage.setItem('supertv_stremio_addons', JSON.stringify(state.stremioAddons));
    showToast('Cargando listas del complemento Stremio...');
    await refreshStremioAddons();
    renderModal();
  });
  root.querySelectorAll<HTMLElement>('[data-del-stremio]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.delStremio || 0);
      state.stremioAddons.splice(idx, 1);
      localStorage.setItem('supertv_stremio_addons', JSON.stringify(state.stremioAddons));
      await refreshStremioAddons();
      renderModal();
    });
  });
  bindProfileSecurityButtons();
  document.getElementById('set-export-backup')?.addEventListener('click', async () => {
    const password = await askSecret({
      title: 'Proteger la copia',
      message: 'Escribe una contraseña para cifrar la copia (mínimo 6 caracteres), o déjala vacía para guardarla sin cifrar.',
      placeholder: 'Contraseña (opcional)',
      allowEmpty: true,
      confirmLabel: 'Exportar',
    });
    if (password === null) return;
    if (password && password.length < 6) return showToast('La contraseña debe tener al menos 6 caracteres.');
    const payload = {
      themeId: state.themeId,
      atmosphere: state.atmosphere,
      gpuMode: state.gpuMode,
      customWallpaper: state.customWallpaper,
      profiles: state.profiles,
      activeProfileId: state.activeProfileId,
      liveFavorites: [...state.liveFavorites],
      watchlist: state.watchlist,
      history: state.history,
      stremioAddons: state.stremioAddons,
    };
    let text = JSON.stringify(payload, null, 2);
    if (password) {
      try {
        text = JSON.stringify(await encryptBackup(text, password));
      } catch {
        return showToast('No se pudo cifrar la copia en este equipo.');
      }
    }
    const blob = new Blob([text], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = password ? 'supertv_vesper_backup_cifrada.json' : 'supertv_vesper_backup.json';
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    showToast(password ? 'Copia cifrada descargada' : 'Copia de seguridad descargada (sin cifrar)');
  });
  document.getElementById('set-import-backup')?.addEventListener('click', () => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.json';
    inp.onchange = async () => {
      const f = inp.files?.[0];
      if (!f) return;
      try {
        if (f.size > 10 * 1024 * 1024) return showToast('La copia supera el límite de 10 MB.');
        let data = JSON.parse(await f.text());
        if (isEncryptedBackup(data)) {
          const password = await askSecret({ title: 'Copia cifrada', message: 'Escribe la contraseña de la copia.', placeholder: 'Contraseña', confirmLabel: 'Restaurar' });
          if (!password) return;
          try {
            data = JSON.parse(await decryptBackup(data, password));
          } catch {
            return showToast('Contraseña incorrecta o copia dañada.');
          }
        }
        restoreBackup(data);
        await applyKidsMode();
        showToast('Copia de seguridad restaurada');
        renderAll();
      } catch {
        showToast('No se pudo restaurar la copia. Revisa el archivo y el espacio disponible.');
      }
    };
    inp.click();
  });
  if (state.personDetail) {
    const credMap = new Map(state.personDetail.credits.map((c) => [c.id, c]));
    root.querySelectorAll<HTMLElement>('[data-person-credit]').forEach((card) => {
      card.addEventListener('click', () => {
        const it = credMap.get(card.dataset.personCredit || '');
        if (it) {
          close();
          openDetail(it);
        }
      });
    });
  }
  const wlMap = new Map(state.watchlist.map((w) => [w.id, w]));
  root.querySelectorAll<HTMLElement>('[data-wl-id]').forEach((card) => {
    card.addEventListener('click', () => {
      const it = wlMap.get(card.dataset.wlId || '');
      if (it) {
        close();
        openDetail(it);
      }
    });
  });
  document.getElementById('diag-identity')?.addEventListener('click', async () => {
    showToast('Generando nueva identidad y cargando categorías Magis...');
    try {
      const cats = await invoke<LiveCategory[]>('magis_reset_identity');
      if (state.snapshot) {
        state.snapshot.live_categories = cats;
        state.snapshot.magis_ready = true;
      }
      const magisCount = cats.filter((c) => c.is_magis).length;
      showToast(`Nueva identidad aplicada · ${magisCount} categorías Magis TV cargadas`);
      renderModal();
    } catch (e: any) {
      showToast(`${e}`);
    }
  });
  document.getElementById('diag-copy')?.addEventListener('click', () => void copyDiagnosticReport());
  document.getElementById('diag-reload')?.addEventListener('click', async () => {
    close();
    state.loading = true;
    renderAll();
    try {
      const snapshot = await resolveWithDeadline(invoke<CatalogSnapshot>('load_all_catalogs'), 60000);
      if (state.section === 'home') state.snapshot = snapshot;
      if (state.section !== 'history' && state.section !== 'live') await refreshCatalogView();
      showToast('Catálogos recargados');
    } catch (e) {
      showToast(`No se pudo actualizar el catálogo: ${e}`);
    } finally {
      state.loading = false;
      renderAll();
    }
  });
}

/* ───────── SKIP INTRO · PER-TITLE SUB DELAY · EPG REMINDERS · SHORTCUTS · DIAGNOSTICS ───────── */
const INTRO_DEFAULT_SKIP_SEC = 85;
const INTRO_WINDOW_SEC = 300;
let introHandledFor = '';
let subDelayAppliedSerial = -1;
let appVersionLabel = '';

function readProfileMap<T>(name: string): Record<string, T> {
  try {
    const raw = localStorage.getItem(`supertv_${name}_${state.activeProfileId}`);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeProfileMap(name: string, map: Record<string, unknown>, limit = 300) {
  const keys = Object.keys(map);
  for (const k of keys.slice(0, Math.max(0, keys.length - limit))) delete map[k];
  try {
    localStorage.setItem(`supertv_${name}_${state.activeProfileId}`, JSON.stringify(map));
  } catch {}
}

function currentEpisodeKey(): string {
  const ep = state.playerCurrentEpisode;
  return state.playerSeries && ep ? `${state.playerSeries.id}#${ep.season}x${ep.episode}` : '';
}

function autoSkipIntroEnabled(): boolean {
  try {
    return localStorage.getItem('supertv_auto_skip_intro') === '1';
  } catch {
    return false;
  }
}

function learnedIntroEnd(seriesId: string): number | null {
  const v = readProfileMap<number>('intro_ends')[seriesId];
  return typeof v === 'number' && v > 5 && v <= INTRO_WINDOW_SEC + INTRO_DEFAULT_SKIP_SEC ? v : null;
}

function skipIntro() {
  const st = state.playerStatus;
  const series = state.playerSeries;
  if (!st || !series || state.playerIsLive) return;
  const learned = learnedIntroEnd(series.id);
  const target = learned && learned > st.position + 2
    ? learned
    : Math.min(st.position + INTRO_DEFAULT_SKIP_SEC, Math.max(0, st.duration - 30));
  introHandledFor = currentEpisodeKey();
  document.getElementById('skip-intro-btn')?.remove();
  if (target <= st.position) return;
  const ends = readProfileMap<number>('intro_ends');
  delete ends[series.id];
  ends[series.id] = Math.round(target);
  writeProfileMap('intro_ends', ends);
  invoke('mpv_seek', { seconds: target, relative: false }).catch(() => {});
}

/** Shows "Saltar intro" in the first minutes of an episode; learns where the intro ends per series. */
function updateSkipIntroOverlay(st: PlayerStatus) {
  const key = currentEpisodeKey();
  const series = state.playerSeries;
  const learned = series ? learnedIntroEnd(series.id) : null;
  const limit = learned ?? INTRO_WINDOW_SEC;
  const show = !!key && state.playerOpen && !state.playerIsLive && !state.playerError && frameReady()
    && introHandledFor !== key && st.duration > 600 && st.position >= 3 && st.position < limit - 2;
  let btn = document.getElementById('skip-intro-btn');
  if (!show) {
    btn?.remove();
    return;
  }
  if (learned && autoSkipIntroEnabled()) {
    skipIntro();
    showToast('Intro saltada automáticamente');
    return;
  }
  const hud = document.getElementById('player-hud');
  if (!hud || (btn && btn.parentElement === hud)) return;
  btn?.remove();
  btn = document.createElement('button');
  btn.id = 'skip-intro-btn';
  btn.className = 'skip-intro-btn';
  btn.setAttribute('type', 'button');
  btn.textContent = 'Saltar intro (S)';
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    skipIntro();
  });
  hud.appendChild(btn);
}

/** Track identity that survives between episodes: language code, else the track title. */
function trackIdentity(t: TrackInfo): string {
  const lang = (t.lang || '').toLowerCase().split(/[-_]/)[0];
  return lang ? 'lang:' + lang : 'title:' + (t.title || '').toLowerCase().trim();
}

/** Remembers the audio/subtitle choice for the series (or movie) being played. */
function rememberTrackChoice(kind: 'audio' | 'sub', id: number) {
  const key = state.playerSeries?.id;
  if (!key) return;
  const list = kind === 'audio' ? state.playerStatus?.audio_tracks : state.playerStatus?.sub_tracks;
  const map = readProfileMap<string>('track_' + kind);
  delete map[key];
  if (kind === 'sub' && id === 0) map[key] = 'off';
  else {
    const track = list?.find(t => t.id === id);
    if (!track) return;
    map[key] = trackIdentity(track);
  }
  writeProfileMap('track_' + kind, map);
}

/** Track id to select for this series, 0 = subtitles off, null = no saved choice or no match. */
function savedTrackChoice(kind: 'audio' | 'sub', list: TrackInfo[]): number | null {
  const key = state.playerSeries?.id;
  if (!key) return null;
  const saved = readProfileMap<string>('track_' + kind)[key];
  if (!saved) return null;
  if (saved === 'off') return kind === 'sub' ? 0 : null;
  return list.find(t => trackIdentity(t) === saved)?.id ?? null;
}
function subDelayKey(): string {
  return state.playerSeries?.id || state.playerCurrentItem?.id || '';
}

function rememberSubDelay() {
  const key = subDelayKey();
  if (!key) return;
  const map = readProfileMap<number>('sub_delays');
  delete map[key];
  if (Math.abs(state.playerSubDelay) >= 0.05) map[key] = state.playerSubDelay;
  writeProfileMap('sub_delays', map);
}

/** Applies the subtitle delay saved for this title once per playback session. */
function applyRememberedSubDelay() {
  if (!frameReady() || subDelayAppliedSerial === playbackSerial) return;
  subDelayAppliedSerial = playbackSerial;
  const key = subDelayKey();
  const saved = key ? readProfileMap<number>('sub_delays')[key] : undefined;
  const delay = typeof saved === 'number' && Math.abs(saved) <= 15 ? saved : 0;
  if (delay === state.playerSubDelay) return;
  state.playerSubDelay = delay;
  invoke('mpv_set_sub_delay', { sec: delay }).catch(() => {});
}

/* Loading skeleton for section changes */
let skeletonTimer = 0;
function showStageSkeleton() {
  const stage = document.getElementById('stage');
  if (!stage || state.detailItem || state.playerOpen) return;
  const card = '<div class="skel-card"><div class="skel-poster"></div><div class="skel-line"></div><div class="skel-line short"></div></div>';
  const rail = `<section class="skel-rail"><div class="skel-title"></div><div class="skel-row">${card.repeat(9)}</div></section>`;
  stage.innerHTML = `<div class="stage-skeleton" aria-busy="true" aria-label="Cargando">${rail.repeat(3)}</div>`;
  stage.scrollTop = 0;
}

/* Poster placeholders: shimmer until the image paints, then stop the animation. */
if (typeof document.addEventListener === 'function') {
  const markReady = (e: Event) => {
    const img = e.target as HTMLElement | null;
    if (img?.tagName === 'IMG') img.closest('.card-poster-box')?.classList.add('img-ready');
  };
  document.addEventListener('load', markReady, true);
  document.addEventListener('error', markReady, true);
}

/* Chromecast */
async function scanChromecasts() {
  if (!IS_TAURI || castScanning) return;
  castScanning = true;
  if (state.modal === 'cast') renderModal();
  const found = await invoke<typeof castDevices>('chromecast_scan').catch(() => null);
  castScanning = false;
  castDevices = Array.isArray(found) ? found : [];
  if (state.modal === 'cast') renderModal();
}

function renderChromecastSection(): string {
  if (!IS_TAURI) return '';
  const rows = castDevices
    .map((d, i) => `<div class="live-cat-row" role="button" tabindex="0" data-chromecast="${i}">
        <div>
          <div style="font-weight:800;font-size:13px;">📡 ${esc(d.name)}</div>
          <div style="font-size:10.5px;color:var(--muted);">${esc(d.ip)}</div>
        </div>
        <span style="color:var(--accent);font-weight:800;">Transmitir →</span>
      </div>`)
    .join('');
  return `<div style="margin-top:16px;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
        <div style="font-size:11px;font-weight:800;letter-spacing:1.2px;color:var(--accent);">3. CHROMECAST Y GOOGLE TV</div>
        <span style="display:flex;gap:6px;">
          ${chromecastActive ? '<button class="vesper-pill" id="cc-stop" style="height:26px;font-size:11px;padding:0 10px;color:var(--danger);">Detener</button>' : ''}
          <button class="vesper-pill" id="cc-rescan" style="height:26px;font-size:11px;padding:0 10px;">${castScanning ? 'Buscando...' : 'Buscar'}</button>
        </span>
      </div>
      <div style="display:flex;flex-direction:column;gap:7px;">
        ${castScanning && !rows
          ? '<div style="font-size:12px;color:var(--muted);padding:10px;">Buscando dispositivos Chromecast en la red local...</div>'
          : rows || '<div style="font-size:12px;color:var(--muted);padding:10px;border-radius:12px;background:rgba(255,255,255,0.04);">No se encontraron dispositivos Chromecast. Comprueba que estén en la misma red Wi-Fi.</div>'}
      </div>
    </div>`;
}

function bindChromecastSection() {
  document.getElementById('cc-rescan')?.addEventListener('click', () => void scanChromecasts());
  document.getElementById('cc-stop')?.addEventListener('click', () => {
    chromecastActive = false;
    invoke('chromecast_control', { action: 'stop', seekSec: null }).catch(() => {});
    showToast('Transmisión a Chromecast detenida');
    renderModal();
  });
  document.querySelectorAll<HTMLElement>('[data-chromecast]').forEach((row) => {
    row.addEventListener('click', async () => {
      const dev = castDevices[Number(row.dataset.chromecast)];
      const cs = state.castSession;
      if (!dev || !cs) return showToast('Espera a que se prepare la transmisión.');
      showToast(`Conectando con ${dev.name}...`);
      try {
        const msg = await invoke<string>('chromecast_cast', {
          ip: dev.ip,
          port: dev.port,
          lanUrl: cs.stream_url,
          sourceUrl: castSourceUrl,
          title: cs.title,
          isLive: castIsLive,
          startSec: castPosition,
        });
        chromecastActive = true;
        showToast(msg);
        // The TV takes over the picture: pause the local copy.
        if (state.playerOpen && state.playerStatus?.playing) invoke('mpv_toggle_pause').catch(() => {});
        if (state.modal === 'cast') renderModal();
      } catch (e) {
        showToast(`${e}`);
      }
    });
  });
}

/* Recommendations ("Porque viste X") */
async function loadRecommendations() {
  const profileId = state.activeProfileId;
  const revision = ++recoRevision;
  const liked = [...state.watchlist,...(state.snapshot?.rows || []).flatMap(r=>r.items)].filter(i=>opinions[contentKey(i)]==='like');
  const seeds = groupTitles([...liked,...state.history].filter(i=>i.kind!=='live' && allowedForProfile(i) && opinions[contentKey(i)]!=='skip')).slice(0,3).map(g=>g[0]);
  if (!seeds.length) {
    recoRows = [];
    recoProfile = profileId;
    return;
  }
  const exclude = [...state.history, ...state.watchlist].map((i) => i.id);
  const rows = await invoke<typeof recoRows>('get_recommendations', { seeds, excludeIds: exclude, kidsOnly: isKidsProfile() }).catch(() => null);
  if (revision !== recoRevision || profileId !== state.activeProfileId || !Array.isArray(rows)) return;
  recoRows = rows;
  recoProfile = profileId;
  if (rows.length && !state.playerOpen && !state.detailItem && !state.modal && state.section === 'home') renderStage();
}

/* Profile PINs, kids mode and encrypted backups */
const KIDS_SECTIONS = new Set(['kids', 'history']);

function isKidsProfile(): boolean {
  return !!state.profiles.find((p) => p.id === state.activeProfileId)?.kids;
}

function allowedForProfile(item: MediaItem): boolean {
  return !isKidsProfile() || (item.kind !== 'live' && !!item.is_kids);
}

function visibleDockItems() {
  return isKidsProfile() ? DOCK_ITEMS.filter((d) => KIDS_SECTIONS.has(d.id)) : DOCK_ITEMS;
}

/** Keeps a kids profile inside its allowed sections; leaves live TV when switching into it. */
async function applyKidsMode(refresh = true) {
  if (!isKidsProfile() || KIDS_SECTIONS.has(state.section)) return;
  if (state.section === 'live') {
    exitDualView();
    state.liveActiveChannel = null;
    state.liveResolving = false;
    resetPlayback();
    invoke('mpv_stop').catch(() => {});
  }
  state.section = 'kids';
  state.gridItems = [];
  state.gridTotal = 0;
  state.detailItem = null;
  if (refresh) await refreshCatalogView().catch(() => {});
}

function bytesToHex(bytes: ArrayBuffer | Uint8Array): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function bytesToB64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function b64ToBytes(text: string): Uint8Array<ArrayBuffer> {
  const raw = atob(text);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function hashPin(pin: string, scope: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(`supertv-pin|${scope}`), iterations: 150000 },
    key,
    256,
  );
  return bytesToHex(bits);
}

function parentalPinHash(): string {
  const v = readSetting('supertv_parental_pin');
  return /^[0-9a-f]{64}$/.test(v) ? v : '';
}

/** Small in-app password dialog (window.prompt cannot mask input). Resolves null on cancel. */
function askSecret(opts: {
  title: string;
  message?: string;
  placeholder?: string;
  numeric?: boolean;
  allowEmpty?: boolean;
  confirmLabel?: string;
  cancelLabel?: string;
}): Promise<string | null> {
  return new Promise((resolve) => {
    document.getElementById('secret-dialog')?.remove();
    const wrap = document.createElement('div');
    wrap.id = 'secret-dialog';
    wrap.className = 'modal-backdrop secret-dialog';
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.setAttribute('aria-label', opts.title);
    wrap.innerHTML = `
      <form class="modal-card" style="width:min(400px,92vw);" id="secret-form">
        <h3 style="font-size:18px;font-weight:800;margin-bottom:6px;">${esc(opts.title)}</h3>
        ${opts.message ? `<p style="font-size:12.5px;color:var(--muted);margin-bottom:12px;">${esc(opts.message)}</p>` : ''}
        <input id="secret-input" class="live-search-input" type="password" autocomplete="off"
          ${opts.numeric ? 'inputmode="numeric" pattern="[0-9]*" maxlength="8"' : 'maxlength="128"'}
          placeholder="${esc(opts.placeholder || '')}" aria-label="${esc(opts.placeholder || opts.title)}">
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;">
          <button type="button" class="vesper-pill" id="secret-cancel">${esc(opts.cancelLabel || 'Cancelar')}</button>
          <button type="submit" class="btn-vesper-primary" style="height:36px;padding:0 16px;">${esc(opts.confirmLabel || 'Aceptar')}</button>
        </div>
      </form>`;
    document.body.appendChild(wrap);
    const input = wrap.querySelector<HTMLInputElement>('#secret-input');
    const finish = (value: string | null) => {
      wrap.remove();
      resolve(value);
    };
    wrap.querySelector('#secret-cancel')?.addEventListener('click', () => finish(null));
    wrap.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        finish(null);
      }
    });
    wrap.querySelector('#secret-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const value = input?.value ?? '';
      if (!value && !opts.allowEmpty) return input?.focus();
      finish(value);
    });
    input?.focus();
  });
}

async function verifySecret(hash: string, scope: string, title: string, message?: string, cancelLabel?: string): Promise<boolean | null> {
  const pin = await askSecret({ title, message, placeholder: 'PIN', numeric: true, confirmLabel: 'Desbloquear', cancelLabel });
  if (pin === null) return null;
  try {
    const ok = (await hashPin(pin, scope)) === hash;
    if (!ok) showToast('PIN incorrecto.');
    return ok;
  } catch {
    showToast('No se pudo comprobar el PIN.');
    return false;
  }
}

async function askNewPin(title: string): Promise<string | null> {
  const pin = await askSecret({ title, message: 'Entre 4 y 8 dígitos.', placeholder: 'Nuevo PIN', numeric: true, confirmLabel: 'Siguiente' });
  if (pin === null) return null;
  if (!/^\d{4,8}$/.test(pin)) {
    showToast('El PIN debe tener entre 4 y 8 dígitos.');
    return null;
  }
  const again = await askSecret({ title, placeholder: 'Repite el PIN', numeric: true, confirmLabel: 'Guardar' });
  if (again !== pin) {
    if (again !== null) showToast('Los PIN no coinciden.');
    return null;
  }
  return pin;
}

/** Profile switch rules: target PIN, plus the parental PIN when leaving a kids profile. */
async function unlockProfileSwitch(id: string): Promise<boolean> {
  if (id === state.activeProfileId) return true;
  const target = state.profiles.find((p) => p.id === id);
  if (!target) return false;
  const parental = parentalPinHash();
  if (isKidsProfile() && !target.kids && parental) {
    const ok = await verifySecret(parental, 'parental', 'PIN parental', 'Hace falta para salir del perfil infantil.');
    if (!ok) return false;
  }
  if (target.pinHash) {
    const ok = await verifySecret(target.pinHash, target.id, `Perfil ${target.name}`, 'Escribe el PIN de este perfil.');
    if (!ok) return false;
  }
  return true;
}

/** At launch, a PIN-protected active profile must be unlocked or swapped for an open one. */
async function ensureActiveProfileUnlocked() {
  for (;;) {
    const profile = state.profiles.find((p) => p.id === state.activeProfileId);
    if (!profile?.pinHash) return;
    const open = state.profiles.find((p) => !p.pinHash);
    const ok = await verifySecret(profile.pinHash, profile.id, `Perfil ${profile.name}`, 'Escribe el PIN para continuar.',
      open ? `Usar ${open.name}` : 'Reintentar');
    if (ok) return;
    if (ok === null && open) {
      selectProfile(open.id);
      applyTheme(open.themeId);
      return;
    }
  }
}

function saveProfiles() {
  try {
    localStorage.setItem('supertv_profiles', JSON.stringify(state.profiles));
    return true;
  } catch {
    showToast('No se pudieron guardar los perfiles.');
    return false;
  }
}

function bindProfileSecurityButtons() {
  const profile = () => state.profiles.find((p) => p.id === state.activeProfileId);
  document.getElementById('prof-set-pin')?.addEventListener('click', async () => {
    const p = profile();
    if (!p) return;
    if (p.pinHash && !(await verifySecret(p.pinHash, p.id, 'PIN actual'))) return;
    const pin = await askNewPin(`PIN de ${p.name}`);
    if (!pin) return;
    p.pinHash = await hashPin(pin, p.id);
    if (saveProfiles()) showToast('PIN guardado.');
    renderModal();
  });
  document.getElementById('prof-clear-pin')?.addEventListener('click', async () => {
    const p = profile();
    if (!p?.pinHash || !(await verifySecret(p.pinHash, p.id, 'PIN actual'))) return;
    delete p.pinHash;
    if (saveProfiles()) showToast('PIN quitado.');
    renderModal();
  });
  document.getElementById('prof-toggle-kids')?.addEventListener('click', async () => {
    const p = profile();
    if (!p) return;
    const parental = parentalPinHash();
    if (p.kids && parental && !(await verifySecret(parental, 'parental', 'PIN parental', 'Hace falta para desactivar el perfil infantil.'))) return;
    p.kids = !p.kids;
    if (!p.kids) delete p.kids;
    if (!saveProfiles()) return;
    showToast(p.kids ? 'Perfil infantil activado.' : 'Perfil infantil desactivado.');
    if (p.kids) {
      state.modal = null;
      renderModal();
      await applyKidsMode();
    }
    renderAll();
    if (state.modal) renderModal();
  });
  document.getElementById('prof-set-parental')?.addEventListener('click', async () => {
    const current = parentalPinHash();
    if (current && !(await verifySecret(current, 'parental', 'PIN parental actual'))) return;
    const pin = await askNewPin('PIN parental');
    if (!pin) return;
    writeSetting('supertv_parental_pin', await hashPin(pin, 'parental'));
    showToast('PIN parental guardado.');
    renderModal();
  });
  document.getElementById('prof-clear-parental')?.addEventListener('click', async () => {
    const current = parentalPinHash();
    if (!current || !(await verifySecret(current, 'parental', 'PIN parental actual'))) return;
    writeSetting('supertv_parental_pin', '');
    showToast('PIN parental quitado.');
    renderModal();
  });
}

interface EncryptedBackup {
  format: 'supertv-encrypted-v1';
  kdf: 'PBKDF2-SHA256';
  iterations: number;
  salt: string;
  iv: string;
  data: string;
}

function isEncryptedBackup(value: any): value is EncryptedBackup {
  return value?.format === 'supertv-encrypted-v1' && typeof value.salt === 'string' && typeof value.iv === 'string'
    && typeof value.data === 'string' && Number.isSafeInteger(value.iterations) && value.iterations >= 100000 && value.iterations <= 2000000;
}

async function backupKey(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function encryptBackup(plain: string, password: string): Promise<EncryptedBackup> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const iterations = 250000;
  const key = await backupKey(password, salt, iterations);
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain)));
  return { format: 'supertv-encrypted-v1', kdf: 'PBKDF2-SHA256', iterations, salt: bytesToB64(salt), iv: bytesToB64(iv), data: bytesToB64(data) };
}

async function decryptBackup(box: EncryptedBackup, password: string): Promise<string> {
  const key = await backupKey(password, b64ToBytes(box.salt), box.iterations);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(box.iv) }, key, b64ToBytes(box.data));
  return new TextDecoder().decode(plain);
}

/* Online subtitles (OpenSubtitles, user's own API key) */
interface OnlineSubtitle {
  file_id: number;
  language: string;
  release: string;
  downloads: number;
  hearing_impaired: boolean;
}
let onlineSubs: OnlineSubtitle[] = [];
let onlineSubsStatus = '';
let onlineSubsFor = '';

function readSetting(key: string, fallback = ''): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

function writeSetting(key: string, value: string) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {}
}

function openSubsKey(): string {
  return readSetting('supertv_opensubs_key').trim();
}

function openSubsLangs(): string {
  return readSetting('supertv_opensubs_langs', 'es,en');
}

function onlineSubsTarget() {
  const item = state.playerSeries || state.playerCurrentItem;
  const ep = state.playerCurrentEpisode;
  return {
    key: `${item?.id || ''}#${ep ? `${ep.season}x${ep.episode}` : ''}`,
    query: item?.original_title || item?.title || state.playerTitle,
    imdbId: item?.imdb_id || null,
    tmdbId: item?.tmdb_id || null,
    season: ep?.season ?? null,
    episode: ep?.episode ?? null,
  };
}

function renderOnlineSubsSection(): string {
  const target = onlineSubsTarget();
  if (onlineSubsFor !== target.key) {
    onlineSubs = [];
    onlineSubsStatus = '';
  }
  const hasKey = !!openSubsKey();
  const rows = onlineSubs
    .map((s, i) => `<div class="live-cat-row" data-online-sub="${i}" role="button" tabindex="0">
        <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"><b>${esc(s.language.toUpperCase())}</b> · ${esc(s.release || 'Sin nombre')}${s.hearing_impaired ? ' · CC' : ''}</span>
        <span style="font-size:10.5px;color:var(--muted);flex-shrink:0;">${s.downloads} desc.</span>
      </div>`)
    .join('');
  return `<div class="online-subs">
      <div class="settings-group-lbl" style="margin:16px 0 8px;">BUSCAR EN LÍNEA · OPENSUBTITLES</div>
      ${hasKey
        ? `<div style="display:flex;gap:8px;">
            <input id="os-langs" class="live-search-input" style="margin:0;flex:1;" aria-label="Idiomas" value="${esc(openSubsLangs())}" placeholder="es,en">
            <button class="btn-vesper-primary" id="os-search" style="height:38px;padding:0 16px;font-size:12px;">Buscar</button>
            <button class="vesper-pill" id="os-forget" style="height:38px;font-size:11px;" title="Olvidar la clave guardada">Quitar clave</button>
          </div>`
        : `<div style="font-size:11.5px;color:var(--muted);margin-bottom:8px;">Crea una clave gratuita en opensubtitles.com (Consumers) y pégala aquí. Se guarda solo en este equipo.</div>
          <div style="display:flex;gap:8px;">
            <input id="os-key" class="live-search-input" style="margin:0;flex:1;" type="password" autocomplete="off" aria-label="Clave de API de OpenSubtitles" placeholder="Clave de API">
            <button class="btn-vesper-primary" id="os-save-key" style="height:38px;padding:0 16px;font-size:12px;">Guardar</button>
          </div>`}
      ${onlineSubsStatus ? `<div role="status" style="font-size:12px;color:var(--muted);margin-top:8px;">${esc(onlineSubsStatus)}</div>` : ''}
      ${rows ? `<div style="display:flex;flex-direction:column;gap:6px;margin-top:8px;max-height:220px;overflow-y:auto;">${rows}</div>` : ''}
    </div>`;
}

function bindOnlineSubsSection() {
  document.getElementById('os-save-key')?.addEventListener('click', () => {
    const key = (document.getElementById('os-key') as HTMLInputElement | null)?.value.trim() || '';
    if (!/^[A-Za-z0-9]{8,}$/.test(key)) return showToast('La clave no parece válida.');
    writeSetting('supertv_opensubs_key', key);
    renderModal();
  });
  document.getElementById('os-forget')?.addEventListener('click', () => {
    writeSetting('supertv_opensubs_key', '');
    onlineSubs = [];
    onlineSubsStatus = '';
    renderModal();
  });
  document.getElementById('os-search')?.addEventListener('click', () => {
    const langs = (document.getElementById('os-langs') as HTMLInputElement | null)?.value.trim() || 'es';
    writeSetting('supertv_opensubs_langs', langs);
    void searchOnlineSubs(langs);
  });
  document.querySelectorAll<HTMLElement>('[data-online-sub]').forEach((row) => {
    row.addEventListener('click', () => {
      const sub = onlineSubs[Number(row.dataset.onlineSub)];
      if (sub) void loadOnlineSub(sub);
    });
  });
}

async function searchOnlineSubs(languages: string) {
  const target = onlineSubsTarget();
  onlineSubsFor = target.key;
  onlineSubs = [];
  onlineSubsStatus = 'Buscando subtítulos…';
  if (state.modal === 'subs') renderModal();
  try {
    const rows = await resolveWithDeadline(invoke<OnlineSubtitle[]>('search_online_subtitles', {
      apiKey: openSubsKey(),
      query: target.query,
      imdbId: target.imdbId,
      tmdbId: target.tmdbId,
      season: target.season,
      episode: target.episode,
      languages,
    }));
    if (onlineSubsFor !== target.key) return;
    onlineSubs = Array.isArray(rows) ? rows : [];
    onlineSubsStatus = onlineSubs.length ? '' : 'No se encontraron subtítulos para este título.';
  } catch (e) {
    if (onlineSubsFor !== target.key) return;
    onlineSubsStatus = `${e}`;
  }
  if (state.modal === 'subs') renderModal();
}

async function loadOnlineSub(sub: OnlineSubtitle) {
  onlineSubsStatus = 'Descargando subtítulo…';
  if (state.modal === 'subs') renderModal();
  try {
    const name = await resolveWithDeadline(invoke<string>('load_online_subtitle', { apiKey: openSubsKey(), fileId: sub.file_id }));
    onlineSubsStatus = '';
    showToast(`Subtítulo cargado: ${name}`);
    state.modal = null;
  } catch (e) {
    onlineSubsStatus = `${e}`;
  }
  renderModal();
}

/* Source health: parallel probing of VOD servers */
type ServerProbeRow = { url: string; ok: boolean; ms: number | null };

async function rankServersByProbe(servers: StreamServer[]): Promise<StreamServer[]> {
  if (!IS_TAURI || servers.length < 2 || preferences.energy) return servers;
  if (serverProbes.size>300) serverProbes.clear();
  const probes = await resolveWithDeadline(invoke<ServerProbeRow[]>('probe_vod_servers', { servers })).catch(() => null);
  if (!Array.isArray(probes)) return servers;
  for (const p of probes) serverProbes.set(p.url, { ok: !!p.ok, ms: typeof p.ms === 'number' ? p.ms : null });
  return sortServersByProbe(servers);
}

function sortServersByProbe(servers: StreamServer[]): StreamServer[] {
  const score = (s: StreamServer) => {
    const p = serverProbes.get(s.stream_url);
    if (!p) return 3000; // never probed: keep it after measured ones
    if (!p.ok) return 10_000_000; // did not answer: last
    return p.ms ?? 1500; // local proxy: unknown latency
  };
  return servers
    .map((s, i) => ({ s, i }))
    .sort((a, b) => score(a.s) - score(b.s) || a.i - b.i)
    .map((x) => x.s);
}

function sourceHealthHtml(servers: StreamServer[]): string {
  if (!servers.length) return '';
  const probed = servers.map((s) => serverProbes.get(s.stream_url)).filter(Boolean) as { ok: boolean; ms: number | null }[];
  if (!probed.length) {
    return `<span class="source-health">${servers.length} ${servers.length === 1 ? 'fuente' : 'fuentes'}</span>`;
  }
  const ok = probed.filter((p) => p.ok);
  const best = ok.map((p) => p.ms).filter((m): m is number => m != null).sort((a, b) => a - b)[0];
  const level = !ok.length ? 'bad' : ok.length === probed.length ? 'good' : 'warn';
  return `<span class="source-health ${level}" title="Comprobado en paralelo al abrir la ficha">● ${ok.length}/${probed.length} responden${best != null ? ` · mejor ${best} ms` : ''}</span>`;
}

/* Live timeshift and recording */
function renderTimeshiftBar(): string {
  const behind = liveBehindSec > 2;
  return `<div class="live-timeshift-bar" id="live-timeshift-bar" role="group" aria-label="Control del directo">
      <button type="button" class="live-ts-btn" id="lts-back" title="Retroceder 10 s" aria-label="Retroceder 10 segundos">${ico('replay10', 15)}</button>
      <button type="button" class="live-ts-btn" id="lts-pause" title="${livePaused ? 'Reanudar' : 'Pausar el directo'}" aria-label="${livePaused ? 'Reanudar' : 'Pausar el directo'}">${ico(livePaused ? 'play' : 'pause', 15)}</button>
      <button type="button" class="live-ts-btn ${behind ? '' : 'at-live'}" id="lts-live" title="Volver al directo">${behind ? `−${esc(fmtTime(liveBehindSec))}` : '● EN VIVO'}</button>
      <button type="button" class="live-ts-btn ${liveRecordingPath ? 'recording' : ''}" id="lts-rec" aria-pressed="${!!liveRecordingPath}" title="${liveRecordingPath ? 'Detener grabación' : 'Grabar este canal en disco'}">${liveRecordingPath ? '■ Detener' : '⏺ Grabar'}</button>
    </div>`;
}

function refreshTimeshiftBar() {
  const bar = document.getElementById('live-timeshift-bar');
  if (!bar) return;
  bar.outerHTML = renderTimeshiftBar();
  bindTimeshiftBar();
}

function bindTimeshiftBar() {
  document.getElementById('lts-back')?.addEventListener('click', () => void liveTimeshift('back'));
  document.getElementById('lts-pause')?.addEventListener('click', () => void liveTimeshift(livePaused ? 'resume' : 'pause'));
  document.getElementById('lts-live')?.addEventListener('click', () => void liveTimeshift('live'));
  document.getElementById('lts-rec')?.addEventListener('click', () => {
    if (liveRecordingPath) void stopLiveRecording(true);
    else void startLiveRecording();
  });
}

async function liveTimeshift(action: 'back' | 'forward' | 'pause' | 'resume' | 'live' | 'status') {
  if (!state.liveActiveChannel || !frameReady()) {
    if (action !== 'status') showToast('Espera a que el canal empiece a reproducirse.');
    return;
  }
  try {
    liveBehindSec = await invoke<number>('mpv_timeshift', { action });
    if (action === 'pause') livePaused = true;
    if (action === 'resume' || action === 'live') livePaused = false;
    if (action === 'live') liveBehindSec = 0;
  } catch (e) {
    if (action !== 'status') showToast(`${e}`);
  }
  window.clearInterval(timeshiftTimer);
  if (livePaused || liveBehindSec > 2) {
    timeshiftTimer = window.setInterval(() => void liveTimeshift('status'), 2000);
  }
  refreshTimeshiftBar();
}

async function startLiveRecording(stopAtTs?: number) {
  const ch = state.liveActiveChannel;
  if (!ch || !frameReady()) return showToast('Espera a que el canal empiece a reproducirse.');
  try {
    const path = await invoke<string | null>('mpv_record', { title: ch.title });
    if (!path) return;
    liveRecordingPath = path;
    showToast(`Grabando ${ch.title}`);
    window.clearTimeout(liveRecordStopTimer);
    if (stopAtTs) {
      liveRecordStopTimer = window.setTimeout(() => void stopLiveRecording(true), Math.max(5000, stopAtTs * 1000 - Date.now() + 60000));
    }
  } catch (e) {
    showToast(`No se pudo grabar: ${e}`);
  }
  refreshTimeshiftBar();
}

async function stopLiveRecording(announce: boolean) {
  const path = liveRecordingPath;
  liveRecordingPath = null;
  window.clearTimeout(liveRecordStopTimer);
  if (!path) return;
  await invoke('mpv_record', { title: null }).catch(() => {});
  if (announce) showToast(`Grabación guardada en ${path}`);
  refreshTimeshiftBar();
}

/** Called from resetPlayback: a new stream must never append to the previous recording. */
function resetLiveTimeshift() {
  window.clearInterval(timeshiftTimer);
  livePaused = false;
  liveBehindSec = 0;
  if (liveRecordingPath) void stopLiveRecording(true);
}

/* EPG reminders */
interface EpgReminder {
  channel_key: string;
  title: string;
  start_ts: number;
  end_ts?: number;
  record?: boolean;
  repeatDays?: number;
}

function fmtEpgClock(ts: number): string {
  try {
    return new Date(ts * 1000).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function loadEpgReminders(): EpgReminder[] {
  try {
    const raw = JSON.parse(localStorage.getItem(`supertv_reminders_${state.activeProfileId}`) || '[]');
    return Array.isArray(raw)
      ? raw.filter((r) => r && typeof r.channel_key === 'string' && typeof r.start_ts === 'number').slice(0, 50)
      : [];
  } catch {
    return [];
  }
}

function saveEpgReminders(list: EpgReminder[]) {
  try {
    localStorage.setItem(`supertv_reminders_${state.activeProfileId}`, JSON.stringify(list.slice(0, 50)));
  } catch {
    showToast('No se pudo guardar el recordatorio.');
  }
}

function reminderId(r: { channel_key: string; start_ts: number }) {
  return `${r.channel_key}@${r.start_ts}`;
}

function findEpgReminder(hit: EpgSearchHit): EpgReminder | undefined {
  return loadEpgReminders().find((r) => reminderId(r) === reminderId(hit));
}

function hasEpgReminder(hit: EpgSearchHit): boolean {
  return !!findEpgReminder(hit);
}

function reminderButtonHtml(hit: EpgSearchHit, attr: string, recordAttr = ''): string {
  if (hit.start_ts * 1000 <= Date.now()) return '';
  const entry = findEpgReminder(hit);
  const remind = !!entry && !entry.record;
  const record = !!entry?.record;
  const recBtn = recordAttr && IS_TAURI
    ? `<button type="button" class="epg-remind-btn ${record ? 'active recording' : ''}" ${recordAttr} aria-pressed="${record}" title="${record ? 'Cancelar grabación programada' : 'Grabar automáticamente cuando empiece'}">${record ? '⏺ Programada' : '⏺ Grabar'}</button>`
    : '';
  return `<button type="button" class="epg-remind-btn ${remind ? 'active' : ''}" ${attr} aria-pressed="${remind}" title="${remind ? 'Quitar recordatorio' : 'Avisarme cuando empiece'}">${remind ? '🔔 Recordando' : '🔔 Recordar'}</button>${recBtn}`;
}

function toggleEpgReminder(hit: EpgSearchHit, record = false) {
  const list = loadEpgReminders();
  const id = reminderId(hit);
  const idx = list.findIndex((r) => reminderId(r) === id);
  if (idx >= 0 && !!list[idx].record === record) {
    list.splice(idx, 1);
    saveEpgReminders(list);
    showToast(record ? `Grabación cancelada: ${hit.title}` : `Recordatorio quitado: ${hit.title}`);
    return;
  }
  if (hit.start_ts * 1000 <= Date.now()) return showToast('Ese programa ya empezó.');
  if (idx >= 0) list.splice(idx, 1);
  list.push({ channel_key: hit.channel_key, title: hit.title, start_ts: hit.start_ts, end_ts: hit.end_ts, record });
  list.sort((a, b) => a.start_ts - b.start_ts);
  saveEpgReminders(list);
  showToast(record
    ? `Se grabará a las ${fmtEpgClock(hit.start_ts)}: ${hit.title} (deja Super TV abierto)`
    : `Te avisaré a las ${fmtEpgClock(hit.start_ts)}: ${hit.title}`);
}

/** Tunes the programme's channel and records it until the guide's end time. */
async function runScheduledRecording(r: EpgReminder) {
  const profileId=state.activeProfileId;
  if (state.playerOpen && !state.playerIsLive) {
    // Never interrupt a film; offer the recording instead.
    showReminderCard(r);
    return;
  }
  if (state.detailItem) closeDetail();
  state.modal = null;
  renderModal();
  state.section = 'live';
  renderAll();
  await tuneByEpgKey(r.channel_key);
  for (let i = 0; i < 25 && !frameReady(); i++) await new Promise((ok) => window.setTimeout(ok, 1000));
  if (profileId!==state.activeProfileId||isKidsProfile()||state.section!=='live')return;
  if (!frameReady()) return showToast(`No se pudo iniciar la grabación de ${r.title}.`);
  await startLiveRecording(r.end_ts);
}

function showReminderCard(r: EpgReminder) {
  document.getElementById('epg-reminder-card')?.remove();
  const card = document.createElement('div');
  card.id = 'epg-reminder-card';
  card.className = 'epg-reminder-card';
  card.setAttribute('role', 'status');
  card.innerHTML = `
    <div class="epg-reminder-eyebrow">🔔 Empieza ${r.start_ts * 1000 <= Date.now() ? 'ahora' : `a las ${esc(fmtEpgClock(r.start_ts))}`}</div>
    <div class="epg-reminder-title">${esc(r.title)}</div>
    <div class="epg-reminder-sub">${esc(r.channel_key)}</div>
    <div style="display:flex;gap:8px;margin-top:10px;">
      <button type="button" class="btn-vesper-primary" id="rem-watch" style="height:32px;padding:0 14px;font-size:12px;">${r.record ? 'Ver y grabar' : 'Ver ahora'}</button>
      <button type="button" class="vesper-pill" id="rem-close" style="height:32px;padding:0 12px;font-size:12px;">Cerrar</button>
    </div>`;
  document.body.appendChild(card);
  card.querySelector('#rem-close')?.addEventListener('click', () => card.remove());
  card.querySelector('#rem-watch')?.addEventListener('click', async () => {
    card.remove();
    if (state.playerOpen && !state.playerIsLive) await closeFullscreenPlayer();
    if (state.detailItem) closeDetail();
    state.modal = null;
    renderModal();
    state.section = 'live';
    renderAll();
    await tuneByEpgKey(r.channel_key);
    if (r.record) {
      for (let i = 0; i < 25 && !frameReady(); i++) await new Promise((ok) => window.setTimeout(ok, 1000));
      await startLiveRecording(r.end_ts);
    }
  });
  window.setTimeout(() => card.remove(), 90000);
}

function recurringReminder(r:EpgReminder, now:number) {
  if(!r.record || (r.repeatDays!==1 && r.repeatDays!==7) || !r.end_ts || r.end_ts<=r.start_ts)return null;
  const next=new Date(r.start_ts*1000);
  const days=Math.max(1,Math.ceil((now+60000-r.start_ts*1000)/(86400000*r.repeatDays)));
  next.setDate(next.getDate()+days*r.repeatDays);
  if(next.getTime()<=now+60000) next.setDate(next.getDate()+r.repeatDays);
  const start_ts=Math.floor(next.getTime()/1000);
  return {...r,start_ts,end_ts:start_ts+(r.end_ts-r.start_ts)};
}

function agendaHtml(){
  const events=isKidsProfile()?[]:loadEpgReminders();
  return `<div class="modal-card extra-pane agenda">
    <div class="extra-line"><h2>Agenda y avisos</h2><button id="m-close">Cerrar</button></div>
    ${!events.length?'<p>No hay programas pendientes.</p>':''}
    ${events.map((r,i)=>`<div class="agenda-entry"><b>${esc(r.title)}</b>
      <span>${r.record?'Grabación':'Recordatorio'} · ${esc(new Date(r.start_ts*1000).toLocaleString('es'))} · ${esc(r.channel_key)}</span>
      <div class="extra-line">${r.record && r.end_ts?`<select aria-label="Repetir grabación" data-repeat="${i}">${[0,1,7].map((n,j)=>`<option value="${n}" ${(r.repeatDays||0)===n?'selected':''}>${['Una vez','Cada día','Cada semana'][j]}</option>`).join('')}</select>`:''}
      <button data-unplan="${i}">Cancelar</button></div></div>`).join('')}
    ${events.length?'<small>Deja la app abierta y este perfil activo. La repetición usa la misma hora, canal y duración.</small>':''}
    ${notices.length?`<div class="extra-line"><h3>Esta sesión</h3><button id="clear-notices">Borrar avisos</button></div>${notices.map(n=>`<p>${esc(n)}</p>`).join('')}`:'<p>Sin avisos recientes.</p>'}
  </div>`;
}

function bindAgenda(root:HTMLElement){
  const events=loadEpgReminders();
  root.querySelectorAll<HTMLSelectElement>('[data-repeat]').forEach(el=>el.onchange=()=>{
    const event=events[Number(el.dataset.repeat)];
    if(!event||!event.record)return;
    event.repeatDays=Number(el.value);saveEpgReminders(events);
  });
  root.querySelectorAll<HTMLElement>('[data-unplan]').forEach(btn=>btn.onclick=()=>{
    const event=events[Number(btn.dataset.unplan)];
    if(event)saveEpgReminders(loadEpgReminders().filter(r=>reminderId(r)!==reminderId(event)));
    renderModal();
  });
  document.getElementById('clear-notices')?.addEventListener('click',()=>{notices=[];renderModal();});
}


function checkEpgReminders() {
  if(isKidsProfile())return;
  const list = loadEpgReminders();
  if (!list.length) return;
  const now = Date.now();
  const due = list.filter((r) => r.start_ts * 1000 - now <= 60000);
  if (!due.length) return;
  const upcoming=list.filter(r=>!due.includes(r));
  for(const r of due) {
    const next=recurringReminder(r,now);
    if(next && !upcoming.some(item=>reminderId(item)===reminderId(next)))upcoming.push(next);
  }
  saveEpgReminders(upcoming.sort((a,b)=>a.start_ts-b.start_ts));
  // Only act on programmes that have not already been running for long.
  const fresh = due.filter((r) => now - r.start_ts * 1000 < 10 * 60000);
  if(state.modal==='agenda')renderModal();
  const recording = fresh.filter((r) => r.record && (!r.end_ts || r.end_ts * 1000 > now));
  if (recording.length) {
    void runScheduledRecording(recording[recording.length - 1]);
    return;
  }
  if (fresh.length) showReminderCard(fresh[fresh.length - 1]);
}

function startEpgReminderLoop() {
  checkEpgReminders();
  window.setInterval(checkEpgReminders, 20000);
}

async function tuneByEpgKey(rawKey: string) {
  const key = rawKey.trim();
  if (!key) return;
  const request = ++requestId;
  const match = await invoke<[string, MediaItem] | null>('find_channel_by_epg_key', { channelKey: key }).catch(() => undefined);
  if (request !== requestId || state.section !== 'live') return;
  if (match === undefined) return showToast('Error consultando la guía de canales.');
  if (!match) return showToast(`La guía no tiene un canal asociado en las listas cargadas para "${key}"`);
  const [catId, ch] = match;
  clearLiveSearch();
  showToast(`Sintonizando ${ch.title}...`);
  if (state.liveCatId !== catId) void loadLiveCategory(catId, false);
  await tuneLiveChannel(ch);
}

function renderSearchLiveStrip(): string {
  if (!searchLiveChannels.length && !searchLiveHits.length) return '';
  const channels = searchLiveChannels
    .map((c, i) => `<button type="button" class="search-live-chip" data-search-live-ch="${i}">
        <span class="live-badge-red" style="font-size:9px;padding:2px 6px;">TV</span>
        <span class="search-live-name">${esc(c.title)}</span>
      </button>`)
    .join('');
  const hits = searchLiveHits
    .map((h, i) => `<div class="epg-hit-row">
        <button type="button" class="search-live-chip" data-search-epg="${i}">
          <span class="search-live-name">${h.is_live_now ? '● ' : ''}${esc(h.title)}</span>
          <span class="search-live-meta">${esc(h.channel_key)} · ${h.is_live_now ? 'Ahora' : esc(fmtEpgClock(h.start_ts))}</span>
        </button>${h.is_live_now ? '' : reminderButtonHtml(h, `data-search-remind="${i}"`, `data-search-record="${i}"`)}
      </div>`)
    .join('');
  return `<div class="search-live-strip" aria-label="Resultados en TV en vivo">
      ${channels ? `<div class="search-live-lbl">CANALES</div><div class="search-live-row">${channels}</div>` : ''}
      ${hits ? `<div class="search-live-lbl">PROGRAMAS EN LA GUÍA</div><div class="search-live-row">${hits}</div>` : ''}
    </div>`;
}

/* Keyboard shortcuts help ("?") */
function openShortcutsHelp() {
  if (document.getElementById('shortcuts-help')) return;
  const groups: [string, [string, string][]][] = [
    ['General', [['Ctrl + K', 'Buscar películas, series, canales y programas'], ['?', 'Mostrar u ocultar esta ayuda'], ['Esc', 'Cerrar o volver']]],
    ['Reproductor', [['Espacio / K', 'Reproducir o pausar'], ['← / →', 'Retroceder o avanzar 10 s'], ['↑ / ↓', 'Subir o bajar volumen'], ['M', 'Silenciar'], ['F / F11', 'Pantalla completa'], ['S', 'Saltar intro'], ['B', 'Marcar escena'], ['E', 'Elegir episodio'], ['N', 'Siguiente episodio'], ['I', 'Estadísticas técnicas']]],
    ['TV en vivo', [['I', 'Estadísticas técnicas']]],
  ];
  const panel = document.createElement('div');
  panel.id = 'shortcuts-help';
  panel.className = 'modal-backdrop shortcuts-help';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-label', 'Atajos de teclado');
  panel.innerHTML = `
    <div class="modal-card" style="width:min(560px,92vw);">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">
        <h3 style="font-size:18px;font-weight:800;">Atajos de teclado</h3>
        <button type="button" class="ctrl-icon-btn" id="shortcuts-close" aria-label="Cerrar">${ico('close', 18)}</button>
      </div>
      ${groups.map(([name, rows]) => `
        <div class="settings-group-lbl" style="margin:10px 0 6px;">${name}</div>
        ${rows.map(([k, d]) => `<div class="ls-row"><span>${esc(d)}</span><kbd class="shortcut-kbd">${esc(k)}</kbd></div>`).join('')}
      `).join('')}
    </div>`;
  document.body.appendChild(panel);
  panel.addEventListener('click', (e) => {
    if (e.target === panel) closeShortcutsHelp();
  });
  const closeBtn = panel.querySelector<HTMLElement>('#shortcuts-close');
  closeBtn?.addEventListener('click', closeShortcutsHelp);
  closeBtn?.focus();
}

function closeShortcutsHelp() {
  document.getElementById('shortcuts-help')?.remove();
}

/* Diagnostics report (sanitised: never includes URLs, headers or credentials) */
function sanitizeDiag(value: unknown): string {
  return String(value ?? '—')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]')
    .replace(/\b(token|key|password|pass|user|username|auth)=\S+/gi, '$1=[oculto]')
    .slice(0, 300);
}

function buildDiagnosticReport(): string {
  const snap = state.snapshot;
  const s = state.nerdStats || {};
  const lines = [
    'Super TV · informe de diagnóstico',
    `Fecha: ${new Date().toISOString()}`,
    `Versión: ${sanitizeDiag(appVersionLabel || 'desconocida')}`,
    `Sistema: ${sanitizeDiag(navigator.userAgent)}`,
    `GPU detectada: ${sanitizeDiag(state.detectedGpu?.name || 'Auto')} · modo ${sanitizeDiag(state.gpuMode)}`,
    `Perfil de búfer: ${sanitizeDiag(state.bufferProfile)}`,
    `Motor Magis: ${snap?.magis_ready ? 'conectado' : 'no detectado'}`,
    `Catálogo: ${snap?.total_movies || 0} películas · ${snap?.total_series || 0} series · ${snap?.total_live || 0} canales`,
    `Reproductor: ${state.playerOpen ? (state.playerIsLive ? 'abierto (vivo)' : 'abierto (VOD)') : 'cerrado'}`,
    `Último error: ${sanitizeDiag(state.playerError || 'ninguno')}`,
    `Vídeo: ${s.width && s.height ? `${s.width}x${s.height}` : '—'} · ${sanitizeDiag(s.video_codec)} · hwdec ${sanitizeDiag(s.hwdec)} · VO ${sanitizeDiag(s.effective_vo || s.gpu_mode)}`,
    `Primer frame: ${s.first_frame_ms != null ? `${s.first_frame_ms} ms` : '—'} · respaldo GPU ${sanitizeDiag(s.fallback_level ?? 0)} · drops ${sanitizeDiag(s.dropped_frames ?? 0)}`,
  ];
  return lines.join('\n');
}

async function copyDiagnosticReport() {
  const report = buildDiagnosticReport();
  try {
    await navigator.clipboard.writeText(report);
    showToast('Informe copiado al portapapeles.');
  } catch {
    showToast('No se pudo copiar el informe.');
  }
}

/* ─────────────────────────── GLOBAL KEYBOARD & RESIZE ─────────────────────────── */
window.addEventListener('error', (event) => {
  const img = event.target;
  if (!(img instanceof HTMLImageElement) || !img.dataset.imageFallback) return;
  img.style.display = 'none';
  if (img.dataset.imageFallback === 'brand' && img.nextElementSibling instanceof HTMLElement) {
    img.nextElementSibling.style.display = 'inline';
  } else if (img.dataset.imageFallback === 'tv' && img.parentElement) {
    img.parentElement.innerHTML = ico('tv', 18);
  }
}, true);

let resizeFrame = 0;
window.addEventListener('resize', () => {
  if (resizeFrame || !(state.playerOpen || state.pipMode || state.detailPreviewPlaying || state.liveActiveChannel)) return;
  resizeFrame = requestAnimationFrame(() => {
    resizeFrame = 0;
    void syncMpvRectNow();
  });
});

window.addEventListener('keydown', (e) => {
  if (controlsLocked && state.playerOpen) {
    if (e.key==='Escape') {e.preventDefault();toggleControlLock();}
    return;
  }
  if (e.key==='Escape' && document.getElementById('off-backdrop')) {
    document.getElementById('off-close')?.click();
    return;
  }
  const embedded = document.getElementById('va-embed-overlay');
  if (embedded) {
    if (e.key === 'Escape') embedded.remove();
    return;
  }
  const target = e.target as HTMLElement | null;
  if ((e.key === ' ' || e.key === 'Enter') && target?.matches?.('[role="button"][tabindex="0"]')) {
    e.preventDefault();
    if (!e.repeat) target.click();
    return;
  }
  if (state.playerOpen && e.key === 'Tab') resetHideControlsTimer();
  if (e.key !== 'Escape' && (target?.matches?.('input, textarea, select, [contenteditable="true"]')
    || (e.key === ' ' && target?.matches?.('button')))) return;
  if (document.getElementById('shortcuts-help')) {
    if (e.key === 'Escape' || e.key === '?') {
      e.preventDefault();
      closeShortcutsHelp();
    }
    return;
  }
  if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    openShortcutsHelp();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    openSearch();
    return;
  }
  if (state.modal) {
    if (e.key === 'Escape') {
      if (state.modal === 'episodes') return finishEpisodePicker();
      state.modal = null;
      renderModal();
    }
    return;
  }
  if (!state.playerOpen && !state.detailItem && state.section==='live' && e.key.toLowerCase()==='r' && !e.repeat && !e.ctrlKey && !e.metaKey) {
    document.getElementById('live-previous')?.click();
    return;
  }
  if (!state.playerOpen && state.section === 'live' && e.key.toLowerCase() === 'i') {
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
      state.showNerdStats = !state.showNerdStats;
      updateNerdStatsOverlay();
      renderAll();
    }
    return;
  }
  if (state.playerOpen) {
    resetHideControlsTimer();
    if (e.key === ' ' || e.key.toLowerCase() === 'k') {
      e.preventDefault();
      invoke('mpv_toggle_pause').catch(() => {});
    } else if (e.key === 'ArrowRight') {
      invoke('mpv_seek', { seconds: 10, relative: true }).catch(() => {});
    } else if (e.key === 'ArrowLeft') {
      invoke('mpv_seek', { seconds: -10, relative: true }).catch(() => {});
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setPlayerVolume((state.playerStatus?.volume ?? 100) + 10);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setPlayerVolume((state.playerStatus?.volume ?? 100) - 10);
    } else if (e.key.toLowerCase() === 'i') {
      state.showNerdStats = !state.showNerdStats;
      updateNerdStatsOverlay();
      renderPlayerHud();
    } else if (e.key.toLowerCase() === 'b' && !e.repeat && !e.ctrlKey && !e.altKey && !e.metaKey) {
      changeScene();
    } else if (e.key.toLowerCase() === 's' && document.getElementById('skip-intro-btn')) {
      skipIntro();
    } else if (e.key.toLowerCase() === 'e' && !e.ctrlKey && !e.altKey && !e.metaKey) {
      openEpisodePicker();
    } else if (e.key.toLowerCase() === 'n' && !e.repeat && !state.playerIsLive && state.playerSeries) {
      const next = getNextEpisode();
      if (next) {
        skipCredits();
      } else {
        showToast('No hay un episodio siguiente.');
      }
    } else if (e.key.toLowerCase() === 'm') {
      if (!e.repeat) togglePlayerMute();
    } else if (e.key.toLowerCase() === 'f' || e.key === 'F11') {
      e.preventDefault();
      invoke<boolean>('toggle_fullscreen').then((v) => {
        state.playerFullscreen = v;
        scheduleMpvRectSync();
      });
    } else if (e.key === 'Escape') {
      if (state.playerFullscreen && frameReady()) {
        invoke<boolean>('toggle_fullscreen').then((v) => {
          state.playerFullscreen = v;
          scheduleMpvRectSync();
        });
      } else {
        closeFullscreenPlayer();
      }
    }
    return;
  }
  if (state.detailItem && e.key === 'Escape') {
    closeDetail();
  }
});

/* ───────── DUAL-SCREEN CHANNEL 2, OFFLINE LIBRARY & XBOX/PS JOYSTICK (LIVING MODE) ───────── */
let secondTune = 0;
function exitDualView() {
  if (!state.liveDualMode) return;
  secondTune++;
  state.liveDualMode = false;
  state.liveDualTargetSlot = 1;
  state.liveDualAudioSlot = 1;
  state.liveSecondChannel = null;
  invoke('mpv2_stop').catch(() => {});
  invoke('mpv_set_mute', { muted: false }).catch(() => {});
  stopMosaicSlots();
  document.getElementById('live-dual-bar')?.remove();
  document.getElementById('live-video-hole-2')?.remove();
  document.getElementById('live-video-hole')?.classList.remove('is-dual-primary');
  document.getElementById('live-dual')?.classList.remove('active');
}

async function tuneSecondLiveChannel(ch: MediaItem) {
  const hole = document.getElementById('live-video-hole-2');
  if (!hole || !state.liveDualMode || state.section !== 'live') return;
  const revision = ++secondTune;
  const current = () => revision === secondTune && state.liveDualMode && state.section === 'live'
    && document.getElementById('live-video-hole-2') === hole;
  state.liveSecondChannel = null;
  invoke('mpv2_stop').catch(() => {});
  hole.innerHTML = `<div class="player-center-card">Conectando ${esc(ch.title)}…</div>`;
  try {
    const srv = await resolveWithDeadline(invoke<StreamServer>('resolve_live_channel', { channel: ch, isRetry: false }));
    if (!current()) return;
    if (!srv?.stream_url) throw new Error('Fuente vacía');
    await invoke('mpv2_open', {
      url: srv.stream_url,
      httpHeaders: srv.http_headers || {},
      userAgent: srv.http_headers?.['User-Agent'] || null,
      referer: srv.http_headers?.['Referer'] || null,
      muted: state.liveDualAudioSlot !== 2,
      ...getPhysicalRect(hole),
      fillWindow: false,
    });
    if (!current()) return;
    state.liveSecondChannel = ch;
    hole.innerHTML = `<div class="live-overlay-bottom" style="padding:10px 14px;"><div><span class="live-badge-red">CANAL 2</span><div class="live-ch-title" style="font-size:14px;">${esc(ch.title)}</div></div></div>`;
  } catch {
    if (!current()) return;
    state.liveDualAudioSlot = 1;
    invoke('mpv_set_mute', { muted: false }).catch(() => {});
    const audio = document.getElementById('dual-audio-toggle');
    if (audio) audio.textContent = '🔊 Audio: Canal 1';
    hole.innerHTML = '<div class="player-center-card" role="alert">No se pudo abrir el canal 2. Elige otro o vuelve a intentarlo.</div>';
  }
}

function selectDualSlot(slot: 1 | 2 | 3 | 4) {
  state.liveDualTargetSlot = slot;
  for (const n of [1, 2, 3, 4]) document.getElementById(`dual-slot-${n}`)?.classList.toggle('active', n === slot);
}

function slotHasChannel(slot: number): boolean {
  if (slot === 1) return !!state.liveActiveChannel;
  if (slot === 2) return !!state.liveSecondChannel;
  return !!mosaicChannels[slot - 3];
}

function applyDualAudio() {
  const s = state.liveDualAudioSlot;
  invoke('mpv_set_mute', { muted: s !== 1 }).catch(() => {});
  invoke('mpv2_set_mute', { muted: s !== 2 }).catch(() => {});
  for (const slot of [3, 4]) {
    if (mosaicChannels[slot - 3]) invoke('mpvx_set_mute', { slot, muted: s !== slot }).catch(() => {});
  }
  const b = document.getElementById('dual-audio-toggle');
  if (b) b.textContent = `🔊 Audio: Canal ${s}`;
}

/** Moves the audio to the next slot that is playing a channel. */
function cycleDualAudio() {
  const slots = (mosaicMode ? [1, 2, 3, 4] : [1, 2]).filter(slotHasChannel) as (1 | 2 | 3 | 4)[];
  if (slots.length < 2) return showToast('Espera a que se abra otro canal.');
  const i = slots.indexOf(state.liveDualAudioSlot);
  state.liveDualAudioSlot = slots[(i + 1) % slots.length];
  applyDualAudio();
}

function toggleMosaic() {
  const frame = document.getElementById('live-video-frame');
  const bar = document.getElementById('live-dual-bar');
  if (!frame || !bar || !state.liveDualMode) return;
  mosaicMode = !mosaicMode;
  frame.classList.toggle('is-mosaic', mosaicMode);
  const btn = document.getElementById('dual-mosaic');
  if (btn) btn.textContent = mosaicMode ? '◫ 2 canales' : '⊞ 4 canales';
  if (mosaicMode) {
    for (const slot of [3, 4]) {
      const hole = document.createElement('div');
      hole.id = `live-video-hole-${slot}`;
      hole.className = 'live-video-stage is-dual-secondary is-mosaic-cell';
      hole.innerHTML = `<div class="player-center-card" style="position:absolute;font-size:12px;">Elige el ${slot}° canal en la lista</div>`;
      frame.insertBefore(hole, bar);
      const pick = document.createElement('button');
      pick.id = `dual-slot-${slot}`;
      pick.className = 'vesper-pill';
      pick.setAttribute('style', 'height:26px;font-size:11px;');
      pick.textContent = `Sintonizar Canal ${slot}`;
      pick.addEventListener('click', () => selectDualSlot(slot as 3 | 4));
      bar.insertBefore(pick, document.getElementById('dual-audio-toggle'));
    }
    selectDualSlot(3);
    showToast('Mosaico activo: elige los canales 3 y 4 en la lista');
  } else {
    stopMosaicSlots();
    if (state.liveDualTargetSlot > 2) selectDualSlot(2);
  }
  setTimeout(() => syncMpvRectNow(), 60);
}

function stopMosaicSlots() {
  mosaicMode = false;
  for (const slot of [3, 4]) {
    mosaicTune[slot - 3]++;
    if (mosaicChannels[slot - 3]) invoke('mpvx_stop', { slot }).catch(() => {});
    mosaicChannels[slot - 3] = null;
    document.getElementById(`live-video-hole-${slot}`)?.remove();
    document.getElementById(`dual-slot-${slot}`)?.remove();
  }
  document.getElementById('live-video-frame')?.classList.remove('is-mosaic');
  if (state.liveDualAudioSlot > 2) {
    state.liveDualAudioSlot = 1;
    applyDualAudio();
  }
}

async function tuneMosaicChannel(slot: 3 | 4, ch: MediaItem) {
  const hole = document.getElementById(`live-video-hole-${slot}`);
  if (!hole || !state.liveDualMode || !mosaicMode || state.section !== 'live') return;
  const revision = ++mosaicTune[slot - 3];
  const current = () => revision === mosaicTune[slot - 3] && mosaicMode && state.section === 'live'
    && document.getElementById(`live-video-hole-${slot}`) === hole;
  mosaicChannels[slot - 3] = null;
  invoke('mpvx_stop', { slot }).catch(() => {});
  hole.innerHTML = `<div class="player-center-card">Conectando ${esc(ch.title)}…</div>`;
  try {
    const srv = await resolveWithDeadline(invoke<StreamServer>('resolve_live_channel', { channel: ch, isRetry: false }));
    if (!current()) return;
    if (!srv?.stream_url) throw new Error('Fuente vacía');
    const r = getPhysicalRect(hole);
    await invoke('mpvx_open', {
      slot,
      url: srv.stream_url,
      httpHeaders: srv.http_headers || {},
      userAgent: srv.http_headers?.['User-Agent'] || null,
      referer: srv.http_headers?.['Referer'] || null,
      muted: state.liveDualAudioSlot !== slot,
      x: r.x,
      y: r.y,
      w: r.w,
      h: r.h,
    });
    if (!current()) {
      invoke('mpvx_stop', { slot }).catch(() => {});
      return;
    }
    mosaicChannels[slot - 3] = ch;
    hole.innerHTML = `<div class="live-overlay-bottom" style="padding:10px 14px;"><div><span class="live-badge-red">CANAL ${slot}</span><div class="live-ch-title" style="font-size:14px;">${esc(ch.title)}</div></div></div>`;
  } catch {
    if (!current()) return;
    hole.innerHTML = `<div class="player-center-card" role="alert">No se pudo abrir el canal ${slot}. Elige otro.</div>`;
  }
}

let localVideos:string[]=[];
function addLocalVideos(paths:unknown){
  if(!Array.isArray(paths) || isKidsProfile())return;
  const accepted=paths.filter(path=>typeof path==='string' && /^[A-Za-z]:[\\/][^\x00-\x1f:]+\.(mp4|mkv|webm|avi|mov|m4v|ts)$/i.test(path));
  if(!accepted.length)return showToast('Arrastra un vídeo local compatible, por ejemplo MP4 o MKV.');
  localVideos=[...new Set([...accepted,...localVideos])].slice(0,100);
  void openOfflineLibraryModal();
}

type OfflineBucket='active'|'done'|'pending';
let offlineFilter:OfflineBucket|'all'='all';
const OFFLINE_LABELS={all:'Todas',active:'En curso',pending:'Pausadas o fallidas',done:'Listas'} as const;
const OFFLINE_ORDER:Record<OfflineBucket,number>={active:0,pending:1,done:2};
function offlineBucket(d:OfflineDownloadRow):OfflineBucket{
  return d.status==='completed'?'done':d.status==='downloading'?'active':'pending';
}
function fmtBytes(n:number){
  if(!Number.isFinite(n)||n<=0)return '0 MB';
  return n>=1073741824?`${(n/1073741824).toFixed(1)} GB`:`${(n/1048576).toFixed(n<10485760?1:0)} MB`;
}
/** Live speed / time left on the active row while the downloads screen is open. */
let offlineWatch=0;
function watchOfflineProgress(){
  window.clearTimeout(offlineWatch);
  const tick=async()=>{
    const row=document.querySelector<HTMLElement>('#off-backdrop [data-status="downloading"]');
    if(!row)return;
    const dp=await invoke<{active:boolean;status:string;percent?:number}>('get_download_progress').catch(()=>null);
    if(!row.isConnected)return;
    if(!dp?.active){void openOfflineLibraryModal(true);return;}
    const status=row.querySelector('.off-status');
    if(status&&dp.status&&status.textContent!==dp.status)status.textContent=dp.status;
    const fill=row.querySelector<HTMLElement>('.live-epg-fill');
    if(fill&&typeof dp.percent==="number"&&dp.percent>0)fill.style.width=`${Math.min(100,dp.percent).toFixed(1)}%`;
    offlineWatch=window.setTimeout(tick,1200);
  };
  offlineWatch=window.setTimeout(tick,600);
}

async function openOfflineLibraryModal(refresh=false) {
  if(isKidsProfile())return showToast('La biblioteca local requiere un perfil adulto.');
  const profile=state.activeProfileId;
  const downloads=await invoke<OfflineDownloadRow[]>('list_offline_downloads').catch(() => []);
  if(Array.isArray(downloads)&&downloads.some(d=>d.status==='downloading')){
    const dp=await invoke<{active:boolean}>('get_download_progress').catch(()=>null);
    if(dp?.active===false)for(const d of downloads)if(d.status==='downloading')d.status='paused';
  }
  if(profile!==state.activeProfileId || isKidsProfile() || state.playerOpen)return;
  if(refresh&&!document.getElementById('off-backdrop'))return;
  state.offlineDownloads = Array.isArray(downloads)?downloads:[];
  const overview=await invoke<{free_bytes:number|null;used_bytes:number;files:number}>('downloads_overview').catch(()=>null);
  if(profile!==state.activeProfileId || state.playerOpen)return;
  const root = document.getElementById('modal-root');
  if (!root) return;
  const counts={all:state.offlineDownloads.length,active:0,done:0,pending:0};
  for(const d of state.offlineDownloads)counts[offlineBucket(d)]++;
  if(offlineFilter!=='all'&&!counts[offlineFilter])offlineFilter='all';
  const visible=state.offlineDownloads
    .filter(d=>offlineFilter==='all'||offlineBucket(d)===offlineFilter)
    .sort((a,b)=>OFFLINE_ORDER[offlineBucket(a)]-OFFLINE_ORDER[offlineBucket(b)]||b.updated_at-a.updated_at);
  const filterChips=state.offlineDownloads.length?`<div class="off-filters" role="tablist">${(['all','active','pending','done'] as const)
    .filter(k=>k==='all'||counts[k])
    .map(k=>`<button role="tab" class="off-chip ${offlineFilter===k?'active':''}" aria-selected="${offlineFilter===k}" data-off-filter="${k}">${OFFLINE_LABELS[k]} · ${counts[k]}</button>`).join('')}</div>`:'';
  const diskLine=overview?`<div class="off-disk"><span>Usado por SuperTV: <b>${fmtBytes(overview.used_bytes)}</b></span>${overview.free_bytes!=null?`<span>Libre en disco: <b class="${overview.free_bytes<2*1073741824?'off-low':''}">${fmtBytes(overview.free_bytes)}</b></span>`:''}<button class="vesper-pill" id="off-open-folder" style="height:30px;font-size:12px;">Abrir carpeta</button></div>`:'';
  const rowsHtml = visible.length
    ? visible
        .map((d) => {
          const pct = d.total_bytes > 0 ? Math.min(100, Math.round((d.downloaded_bytes / d.total_bytes) * 100)) : d.status === 'completed' ? 100 : 0;
          const mb = (d.downloaded_bytes / (1024 * 1024)).toFixed(1);
          const totMb = d.total_bytes > 0 ? ` / ${(d.total_bytes / (1024 * 1024)).toFixed(1)} MB` : ' MB';
          const statusLabel = d.status === 'completed' ? 'Listo sin internet' : d.status === 'downloading' ? `Descargando ${pct}%` : d.status==='error'?'Descarga fallida':`Pausado (${pct}%)`;
          return `
            <div class="source-card-row off-row" data-off-row="${esc(d.id)}" data-status="${esc(d.status)}" style="gap:12px;align-items:center;">
              <div style="width:44px;height:62px;border-radius:8px;overflow:hidden;background:rgba(255,255,255,0.08);flex-shrink:0;">
                ${d.poster_url ? `<img src="${esc(cachedImg(d.poster_url))}" style="width:100%;height:100%;object-fit:cover;">` : ''}
              </div>
              <div style="flex:1;min-width:0;">
                <div style="font-weight:800;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(d.title)}</div>
                <div class="off-status" style="font-size:11.5px;color:var(--muted);margin-top:2px;">${statusLabel} · ${mb}${totMb}</div>
                <div class="live-epg-bar" style="margin-top:6px;"><div class="live-epg-fill" style="width:${pct}%;"></div></div>
              </div>
              <div style="display:flex;gap:6px;">
                ${
                  d.status === 'completed'
                    ? `<button class="btn-vesper-primary" data-off-play="${esc(d.id)}" style="height:32px;padding:0 12px;font-size:12px;">Ver Offline</button>`
                    : d.status === 'downloading'
                    ? `<button class="vesper-pill" data-off-pause="${esc(d.id)}" style="height:32px;font-size:12px;">Pausar</button>`
                    : `<button class="btn-vesper-primary" data-off-resume="${esc(d.id)}" style="height:32px;padding:0 12px;font-size:12px;">${d.status==='error'?'Reintentar':'Reanudar'}</button>`
                }
                <button class="vesper-pill" data-off-del="${esc(d.id)}" ${d.status==='downloading'?'disabled':''} style="height:32px;font-size:12px;color:var(--danger);">Borrar</button>
              </div>
            </div>`;
        })
        .join('')
    : `<div style="padding:32px;text-align:center;color:var(--muted);font-size:13.5px;">Todavía no descargaste películas o capítulos.<br>Abre cualquier título y toca <b>Descargar</b> para verlo sin internet (con pausa y reanudación).</div>`;

  root.innerHTML = `
    <div class="modal-backdrop" id="off-backdrop">
      <div class="modal-panel" style="width:min(760px,92vw);max-height:82vh;display:flex;flex-direction:column;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">
          <div>
            <div class="hero-eyebrow" style="margin-bottom:4px;">BIBLIOTECA SIN INTERNET</div>
            <h2 style="font-size:22px;font-weight:800;">Descargas y vídeos locales</h2>
          </div>
          <div style="display:flex;gap:8px;align-items:center;">
            <button class="vesper-pill" id="off-export-db" style="height:34px;font-size:12px;">Copiar base de datos sin cifrar</button>
            <button class="ctrl-icon-btn" id="off-close">${ico('close', 18)}</button>
          </div>
        </div>
        <div style="overflow-y:auto;display:flex;flex-direction:column;gap:10px;padding-right:4px;">
          ${queuePanel(true)}
          ${diskLine}
          <div class="extra-pane local-library">
            ${downloadPlanHtml()}
            <strong>Archivos locales · ${localVideos.length}</strong>
            <span>Arrastra aquí vídeos del equipo. Se conservan en la lista hasta que cambies de perfil o cierres la app.</span>
            ${localVideos.map((path,i)=>`<button data-file-index="${i}">▶ ${esc(path.split(/[\\/]/).pop()||'Vídeo')}</button>`).join('')}
            ${localVideos.length?'<button id="clear-local">Vaciar lista sin borrar archivos</button>':''}
            <small>Descargas · ${(state.offlineDownloads.reduce((n,d)=>n+d.downloaded_bytes,0)/1048576).toFixed(1)} MB</small>
          </div>
          ${filterChips}
          ${rowsHtml}
        </div>
      </div>
    </div>
  `;

  bindPlan();
  root.querySelectorAll<HTMLButtonElement>('[data-off-filter]').forEach(b=>b.onclick=()=>{
    offlineFilter=b.dataset.offFilter as OfflineBucket|'all';
    void openOfflineLibraryModal(true);
  });
  document.getElementById('off-open-folder')?.addEventListener('click',()=>{
    invoke('open_downloads_folder').catch(()=>showToast('No se pudo abrir la carpeta de descargas.'));
  });
  watchOfflineProgress();
  bindQueue(root);
  const closeOff = () => { root.innerHTML = ''; };
  document.getElementById('clear-local')?.addEventListener('click',()=>{localVideos=[];void openOfflineLibraryModal();});
  root.querySelectorAll<HTMLElement>('[data-file-index]').forEach(btn=>btn.onclick=()=>{
    const path=localVideos[Number(btn.dataset.fileIndex)];
    if(!path||isKidsProfile())return;
    closeOff();
    requestId++;
    state.playerCurrentItem=state.playerSeries=state.playerCurrentEpisode=null;
    void openFullscreenPlayer({title:path.split(/[\\/]/).pop()||'Vídeo',subtitle:'Archivo local',
      servers:[{id:'local',label:'Archivo local',language:'',stream_url:path,http_headers:{},verified:true}]});
  });
  document.getElementById('off-close')?.addEventListener('click', closeOff);
  document.getElementById('off-backdrop')?.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).id === 'off-backdrop') closeOff();
  });
  document.getElementById('off-export-db')?.addEventListener('click', async () => {
    try {
      const path = await invoke<string>('export_sqlite_backup');
      showToast(`Base de datos respaldada en: ${path}`);
    } catch (e: any) {
      showToast(`Error exportando DB: ${e}`);
    }
  });
  root.querySelectorAll<HTMLElement>('[data-off-play]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const d = state.offlineDownloads.find((x) => x.id === btn.dataset.offPlay);
      if (!d) return;
      closeOff();
      state.playerCurrentItem = state.playerSeries = state.playerCurrentEpisode = null;
      await openFullscreenPlayer({
        title: d.title,
        subtitle: 'Biblioteca Sin Internet (Local)',
        servers: [{ id: d.id, label: 'Archivo Local Offline', language: 'Latino', stream_url: d.file_path, http_headers: {}, verified: true }],
        isLive: false,
      });
    });
  });
  root.querySelectorAll<HTMLElement>('[data-off-pause]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await invoke('pause_offline_download').catch(() => {});
      state.playerDownloading = false;
      showToast('Descarga pausada');
      setTimeout(() => openOfflineLibraryModal(true), 300);
    });
  });
  root.querySelectorAll<HTMLElement>('[data-off-resume]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const d = state.offlineDownloads.find((x) => x.id === btn.dataset.offResume);
      if (!d) return;
      try {
        await invoke('start_resumable_download', { id: d.id, title: d.title, posterUrl: d.poster_url || null, url: d.stream_url });
        state.playerDownloading = true;
        showToast(`Reanudando "${d.title}"...`);
        setTimeout(() => openOfflineLibraryModal(true), 400);
      } catch (e: any) {
        showToast(`${e}`);
      }
    });
  });
  root.querySelectorAll<HTMLElement>('[data-off-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.offDel || '';
      // Deleting removes the file from disk: ask once on the same button.
      if (btn.dataset.confirm !== '1') {
        btn.dataset.confirm = '1';
        btn.textContent = '¿Borrar archivo?';
        window.setTimeout(() => { if (btn.isConnected) { btn.dataset.confirm = ''; btn.textContent = 'Borrar'; } }, 4000);
        return;
      }
      try { await invoke('delete_offline_download', { id }); }
      catch { return showToast('No se pudo eliminar el archivo. Comprueba si sigue en uso.'); }
      showToast('Descarga eliminada');
      openOfflineLibraryModal();
    });
  });
}

function startGamepadLoop() {
  let lastAction = 0;
  let focusIdx = 0;
  let frame = 0;
  const schedule = () => {
    if (!frame && !document.hidden) frame = requestAnimationFrame(step);
  };
  window.addEventListener('gamepadconnected', (e: any) => {
    schedule();
    showToast(`Mando conectado: ${e.gamepad?.id?.slice(0, 32) || 'Joystick'} · Modo Living activo`);
  });

  const step = () => {
    frame = 0;
    if (document.hidden || !navigator.getGamepads) return;
    const gp = navigator.getGamepads().find(p => p?.connected);
    if (gp) {
      const now = performance.now();
      if (now - lastAction > 180) {
        const axX = gp.axes[0] || 0;
        const axY = gp.axes[1] || 0;
        const up = gp.buttons[12]?.pressed || axY < -0.55;
        const down = gp.buttons[13]?.pressed || axY > 0.55;
        const left = gp.buttons[14]?.pressed || axX < -0.55;
        const right = gp.buttons[15]?.pressed || axX > 0.55;
        const btnA = gp.buttons[0]?.pressed;
        const btnB = gp.buttons[1]?.pressed;
        const btnX = gp.buttons[2]?.pressed;
        const btnLB = gp.buttons[4]?.pressed;
        const btnRB = gp.buttons[5]?.pressed;
        const btnLT = gp.buttons[6]?.pressed;
        const btnRT = gp.buttons[7]?.pressed;

        if (up || down || left || right || btnA || btnB || btnX || btnLB || btnRB || btnLT || btnRT) {
          lastAction = now;
          if (state.playerOpen && controlsLocked) {
            if(btnB)toggleControlLock();
          } else if (state.playerOpen) {
            resetHideControlsTimer();
            if (btnA || btnX) invoke('mpv_toggle_pause').catch(() => {});
            else if (btnB) closeFullscreenPlayer();
            else if (right || btnRT) invoke('mpv_seek', { seconds: 10, relative: true }).catch(() => {});
            else if (left || btnLT) invoke('mpv_seek', { seconds: -10, relative: true }).catch(() => {});
            else if (up) setPlayerVolume((state.playerStatus?.volume ?? 100) + 10);
            else if (down) setPlayerVolume((state.playerStatus?.volume ?? 100) - 10);
          } else {
            if (btnB) {
              if (state.modal) { state.modal = null; renderModal(); }
              else if (state.detailItem) closeDetail();
            } else if (btnLB && state.section === 'live') {
              document.getElementById('live-prev')?.click();
            } else if (btnRB && state.section === 'live') {
              document.getElementById('live-next')?.click();
            } else {
              const focusables = Array.from(
                document.querySelectorAll<HTMLElement>('.vesper-card, .live-row, .live-cat-row, .dock-tile, .btn-vesper-primary')
              ).filter((el) => el.offsetParent !== null);
              if (focusables.length > 0) {
                focusables.forEach((el) => el.classList.remove('gp-focus'));
                if (right || down) focusIdx = (focusIdx + 1) % focusables.length;
                else if (left || up) focusIdx = (focusIdx - 1 + focusables.length) % focusables.length;
                const target = focusables[focusIdx % focusables.length];
                if (target) {
                  target.classList.add('gp-focus');
                  target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
                  if (btnA) target.click();
                }
              }
            }
          }
        }
      }
    }
    if (gp) schedule();
  };
  window.addEventListener('visibilitychange', schedule);
  schedule();
}

function showUpdateBanner(u: {
  current_version: string;
  latest_version: string;
  notes: string;
  download_url?: string | null;
  release_page_url: string;
}) {
  document.getElementById('supertv-update-banner')?.remove();
  const bar = document.createElement('div');
  bar.id = 'supertv-update-banner';
  bar.style.cssText =
    'position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:99999;padding:10px 16px;border-radius:14px;background:rgba(12,18,28,0.94);border:1px solid var(--accent);box-shadow:0 12px 34px rgba(0,0,0,0.65);backdrop-filter:blur(18px);display:flex;align-items:center;gap:12px;max-width:92vw;';
  bar.innerHTML = `
    <div style="font-size:12.5px;">
      <b style="color:var(--accent);">¡Nueva versión v${esc(u.latest_version)} disponible!</b>
      <span style="color:var(--muted);margin-left:6px;">(Tienes v${esc(u.current_version)})</span>
    </div>
    ${
      u.download_url
        ? `<button class="btn-vesper-primary" id="upd-install-now" style="height:30px;padding:0 12px;font-size:11.5px;">Actualizar ahora</button>`
        : `<a href="${esc(u.release_page_url)}" target="_blank" class="btn-vesper-primary" style="height:30px;padding:0 12px;font-size:11.5px;display:inline-flex;align-items:center;text-decoration:none;">Ver descarga</a>`
    }
    <button class="vesper-pill" id="upd-later" style="height:30px;font-size:11.5px;">Después</button>
  `;
  document.body.appendChild(bar);
  document.getElementById('upd-later')?.addEventListener('click', () => bar.remove());
  document.getElementById('upd-install-now')?.addEventListener('click', async () => {
    const btn = document.getElementById('upd-install-now');
    if (btn) btn.textContent = 'Descargando...';
    try {
      const msg = await invoke<string>('install_app_update', { downloadUrl: u.download_url });
      showToast(msg);
    } catch (e: any) {
      showToast(`Error actualizando: ${e}`);
      if (btn) btn.textContent = 'Reintentar';
    }
  });
}

/* ─────────────────────────── MOUNT ─────────────────────────── */
document.getElementById('app')!.innerHTML = `
  <div id="global-backdrop"></div>
  <canvas id="atmosphere-canvas"></canvas>
  <div id="shell">
    <header class="vesper-topbar" id="vesper-topbar"></header>
    <main id="stage"></main>
    <div class="vesper-dock-wrap" id="vesper-dock"></div>
  </div>
  <div id="detail-root"></div>
  <div id="player-hud"></div>
  <div id="modal-root"></div>
  <div id="toast" role="status" aria-live="polite"></div>
`;

// Silky-smooth 60fps mouse-wheel scrolling on #stage (no jerky browser wheel steps!)
(function initSmoothWheelScroll() {
  const stage = document.getElementById('stage');
  if (!stage) return;
  let targetY = 0;
  let animating = false;

  const tick = () => {
    if (!animating) return;
    targetY = Math.min(targetY, Math.max(0, stage.scrollHeight - stage.clientHeight));
    const diff = targetY - stage.scrollTop;
    if (Math.abs(diff) < 0.6) {
      stage.scrollTop = targetY;
      animating = false;
      return;
    }
    const before = stage.scrollTop;
    stage.scrollTop += diff * 0.18;
    if (stage.scrollTop === before) {
      stage.scrollTop = targetY;
      animating = false;
      return;
    }
    requestAnimationFrame(tick);
  };

  stage.addEventListener(
    'wheel',
    (e: WheelEvent) => {
      if (state.modal || state.detailItem || state.playerOpen || state.section === 'live') return;
      if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
      if (e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      const maxY = Math.max(0, stage.scrollHeight - stage.clientHeight);
      if (!animating) targetY = stage.scrollTop;
      const step = e.deltaMode === 1 ? e.deltaY * 34 : e.deltaMode === 2 ? e.deltaY * stage.clientHeight : e.deltaY;
      targetY = Math.max(0, Math.min(maxY, targetY + step));
      if (!animating) {
        animating = true;
        requestAnimationFrame(tick);
      }
    },
    { passive: false }
  );

  stage.addEventListener('pointerdown', () => {
    animating = false;
    targetY = stage.scrollTop;
  });
})();

bootApp();
