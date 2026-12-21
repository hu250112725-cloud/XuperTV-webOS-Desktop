import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';

// Run the actual UI handlers with deterministic timers and a controlled IPC bridge.
const source = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
  .replace(/^import .*;$/gm, '').replace(/bootApp\(\);\s*$/, '');
const { code } = transformSync(source + `
  Object.assign(globalThis, {state, getNextEpisode, hydratePlayerEpisodes, episodePickerHtml, toggleAutoNext, openEpisodePicker, advanceNextEpisode, visibleHeroItems, openRowExplorer, openSearch, updatePlayerHudLive, setPlayerVolume, loadMoreSectionGrid, refreshCatalogView, runFirstLaunchPreflightIfNeeded, tryVideoApi, startGamepadLoop, refreshLiveEpg, clearLiveSearch, tuneSecondLiveChannel, exitDualView, restoreBackup, selectProfile, toggleWatchlist, runSearch, loadServiceHubPreview, saveCurrentWatchProgress, backgroundUrl, openDetail, playMediaItem, playEpisode, openFullscreenPlayer, openServer,
    restoreEpisodeQueue, bindQueue, markEpisodePlayed, episodeWatchKey, enqueueEpisodes, clearEpisodeQueue, episodeJobs, openOfflineLibraryModal, scheduleDownload, planned:()=>plannedDownload, previousLiveChannel, accountPlayback, flushWatchTime, readProfileMap,
    groupTitles, ratingList, facets, matchesFacets, prefs:()=>preferences, recentQueries, rememberSearch,
    changeScene, sceneMarks, setSleep, sleep:()=>sleepUntil, monitorStalls, languageDefaults,
    mobileAction, toggleControlLock, stopMobile, beginPair:()=>{mobilePending=true;return startMobileSession(++mobileVersion);},
    getFilteredLiveChannels, recurringReminder, addLocalVideos, files:()=>localVideos,
    closeFullscreenPlayer, tuneLiveChannel, loadLiveCategory, startDetailPreview, renderModal,
    syncMpvRectNow, closeDetail, loadWatchProgress, renderLiveTvStage, attemptLiveRecovery,
    retryCurrentServer, removeFromHistory, clearHistory, deleteWatchProgressItem,
    clearAllWatchProgress, skipIntro, updateSkipIntroOverlay, rememberSubDelay, applyRememberedSubDelay,
    toggleEpgReminder, checkEpgReminders, sanitizeDiag, buildDiagnosticReport, renderSearchLiveStrip, allowedForProfile, isKidsProfile, visibleDockItems, applyKidsMode, encryptBackup, decryptBackup, isEncryptedBackup, hashPin, sortServersByProbe, sourceHealthHtml, serverProbes, startLiveRecording, loadRecommendations, recoState:()=>({recoRows, recoProfile}), cycleDualAudio, friendlyError, initials, nameHue, renderGridCardHtml, renderRailHtml, renderStage, renderHero, startHeroRotation, bindRailClicks, startAtmosphere, syncAtmosphere:()=>updateAtmosphere(),
    savedTrackChoice, rememberTrackChoice, learnedCreditsLength, learnCreditsLength, filteredCatalog, catalogFilters, healthTiers, newEpisodeItems, checkNewEpisodes, clearNewEpisode});
`, { loader: 'ts' });

const item = { id: 'movie', kind: 'movie', title: 'Ray Gunn', description: 'Sinopsis', source_name: 'TMDB' };
const server = (url) => ({ stream_url: url, label: 'Local', http_headers: {} });
const frame = (serial) => ({ active: true, playing: true, playback_serial: serial, position: 2, first_frame_ms: 120 });
const pending = () => new Promise(() => {});
const flush = () => new Promise(resolve => setImmediate(resolve));

function setup(mock = {}, storage = {}) {
  const timers = new Map(), calls = [], classes = new Set(), keys = {};
  const elements = { app: {}, toast: {style: {}} };
  const body = { style: {setProperty(){}}, classList: { remove(){}, add(){}, toggle(k, yes) { if (yes) classes.add(k); else classes.delete(k); } } };
  let id = 0, serial = 0;
  function timer(fn, ms, repeat = false) { timers.set(++id, {fn, ms, repeat}); return id; }
  const cancel = key => timers.delete(key);
  const context = {
    IS_TAURI: true, navigator: { userAgent: 'Windows' }, performance,
    URL, crypto: globalThis.crypto, TextEncoder, TextDecoder, btoa, atob, localStorage: {getItem: k => storage[k] ?? null, setItem(k,v) {storage[k] = String(v);}, removeItem(k){delete storage[k];}},
    document: {body, documentElement: body, getElementById: id => elements[id], querySelectorAll: () => [],
      createElement: () => ({}), querySelector: () => null},
    clearInterval: cancel, clearTimeout: cancel, setTimeout: timer,
    window: {
      __TAURI__: { event: {}, core: { async invoke(cmd, args) {
        calls.push([cmd, args]);
        if (mock[cmd]) return mock[cmd](args);
        if (cmd === 'mpv_open') return ++serial;
        if (cmd === 'resolve_live_channel') return server(args.channel.title);
        if (cmd === 'resolve_playable') return [server('a')];
      } } },
      devicePixelRatio: 1.5, innerWidth: 800, innerHeight: 480,
      addEventListener(type, fn) { keys[type] = fn; },
      setTimeout: timer, setInterval: (fn, ms) => timer(fn, ms, true),
      clearTimeout: cancel, clearInterval: cancel,
    },
  };
  runInNewContext(code, context);
  const tick = async ms => {
    for (const [key, t] of [...timers]) if (t.ms === ms && timers.has(key)) {
      if (!t.repeat) cancel(key);
      t.fn();
    }
    await flush();
  };
  return Object.assign(context, {tick, classes, keys, elements, calls, opens: () => calls.filter(([c]) => c === 'mpv_open')});
}

test('VOD: recuperación automática recorre cada URL distinta una vez, sin respuesta de estado, y sale al instante', async () => {
  const a = setup({mpv_status: pending, mpv_stop: pending});
  await a.openFullscreenPlayer({title:'T', servers:['a','a','b','c'].map(server)});
  await a.tick(450);
  await a.tick(12000);
  assert.equal(a.opens()[1][1].url, 'b');
  await a.tick(12000);
  assert.equal(a.opens()[2][1].url, 'c');
  await a.tick(12000);
  await a.tick(12000);
  assert.equal(a.opens().length, 3);
  assert.match(a.state.playerError, /12 s/);
  await a.openServer(0);
  assert.equal(a.state.playerError, null);
  a.keys.keydown({key: 'Escape'});
  assert.equal(a.state.playerOpen, false);
  await a.tick(12000);
  assert.equal(a.opens().length, 4);
});

test('rechazar película o episodio no altera historial', async () => {
  const reject = () => Promise.reject('Sin fuente');
  const a = setup({resolve_playable: reject, resolve_episode: reject});
  await a.playMediaItem(item);
  await a.playEpisode(item, {season:1, episode:1});
  assert.equal(a.state.history.length, 0);
  assert.equal(a.opens().length, 0);
});

test('solo el primer frame vigente registra historial y permite transparencia', async () => {
  let status = frame(99);
  const a = setup({mpv_status: () => status});
  await a.playMediaItem(item);
  await a.tick(450);
  assert.equal(a.state.history.length, 0);
  assert(!a.classes.has('video-passthrough'));
  status = frame(1);
  await a.tick(450);
  assert.equal(a.state.history[0].id, item.id);
  assert(a.classes.has('video-passthrough'));
  await a.tick(12000);
  assert.equal(a.state.playerError, null);
  await a.closeFullscreenPlayer();
  assert(!a.classes.has('video-passthrough'));
});

test('clic antes de la preview abre el vídeo una sola vez sin silenciar', async () => {
  const a = setup();
  a.elements['detail-preview-hole'] = {};
  a.state.detailItem = item;
  await a.startDetailPreview(server('a'));
  await a.openFullscreenPlayer({title:'T', servers:[server('a')], seamlessHandoff:true});
  await a.tick(80);
  assert.equal(a.opens().length, 1);
  assert.equal(a.opens()[0][1].muted, false);
});

test('cambio de canal: detiene A, oculta vídeo y descarta el poll tardío', async () => {
  let resolve;
  const a = setup({mpv_status: () => new Promise(r => {resolve = r;})});
  a.state.section = 'live';
  await a.tuneLiveChannel({id:'a',title:'A'});
  await a.tick(80);
  void a.tuneLiveChannel({id:'b',title:'B'}, pending());
  resolve(frame(1));
  await flush();
  assert.equal(a.state.playerStatus, null);
  assert.equal(a.calls.filter(([cmd]) => cmd === 'mpv_stop').length, 2);
  assert(!a.classes.has('video-passthrough'));
  await a.tick(12000);
  assert.match(a.state.liveError, /B/);
  assert.equal(a.state.liveResolving, false);
});

test('estadísticas tardías no contaminan el servidor nuevo', async () => {
  let finish, serial = 1;
  const a = setup({mpv_status: () => frame(serial), mpv_get_stats: () => new Promise(r => {finish = r;})});
  a.elements['nerd-stats-box'] = {};
  a.state.showNerdStats = true;
  await a.openFullscreenPlayer({title:'T', servers:['a','b'].map(server)});
  await a.tick(450);
  await a.openServer(1);
  finish({playback_serial:1, width:100});
  await flush();
  assert.equal(a.state.nerdStats, null);
  serial++;
  await a.tick(450);
  finish({playback_serial:2, width:200, height:100, container_fps:25});
  await flush();
  assert.match(a.elements['nerd-stats-box'].innerHTML, /200×100.*25.0 fps/);
});

test('búsqueda con descripción conserva fuente, consulta y resultados al volver', async () => {
  let click;
  const a = setup({get_detail_meta: pending});
  const card = {dataset:{searchId:item.id}, addEventListener(_, fn){click = fn;}};
  const root = a.elements['modal-root'] = {querySelectorAll: q => q === '[data-search-id]' ? [card] : []};
  Object.assign(a.state,{modal:'search', searchResults:[item], searchQuery:'Ray'});
  a.renderModal();
  assert.match(root.innerHTML, /TMDB/);
  click();
  await a.closeDetail();
  assert.equal(a.state.modal,'search');
  assert.equal(a.state.searchQuery,'Ray');
  assert.match(root.innerHTML, /Ray Gunn/);
});

test('perfil nuevo ignora progreso antiguo y categorías ignoran respuestas obsoletas', async () => {
  let finish;
  const a = setup({get_watch_progress_list: () => new Promise(r => {finish=r;}),
    get_live_channels: ({categoryId}) => categoryId === 'a' ? pending() : [[],[]]});
  void a.loadWatchProgress();
  a.state.activeProfileId = 'p2';
  finish([item]);
  await flush();
  assert.equal(a.state.watchProgress.length,0);
  a.state.section='live';
  void a.loadLiveCategory('a');
  await a.loadLiveCategory('b');
  await a.tick(15000);
  assert.equal(a.state.liveCatId,'b');
  assert.equal(a.opens().length,0);
});

test('fullscreen y PiP envían dimensiones físicas y fillWindow', async () => {
  const a=setup();
  for (const key of ['playerOpen','pipMode']) {
    a.state[key]=true;
    await a.syncMpvRectNow();
    const [cmd, args]=a.calls.at(-1);
    assert.equal(cmd,'mpv_set_rect');
    assert.equal(args.w,1200);
    assert.equal(args.h,720);
    assert.equal(args.fillWindow,true);
    a.state[key]=false;
  }
});

test('rechazo inmediato de libmpv pasa al siguiente servidor y un EOF normal cierra', async () => {
  let st = {active:false, playback_serial:1, error:'No disponible'};
  const a = setup({mpv_status: () => st});
  await a.openFullscreenPlayer({title:'T', servers:['a','b'].map(server)});
  await a.tick(450);
  assert.equal(a.opens().length, 2);
  st = frame(2);
  await a.tick(450);
  await a.tick(12000);
  assert.equal(a.state.playerError, null);
  st = {...st, active:false};
  await a.tick(450);
  assert.equal(a.state.playerOpen, false);
});

test('al cerrar durante mpv_open se descarta la respuesta y no se relanza el reproductor', async () => {
  let finish;
  const a = setup({mpv_open: () => new Promise(r => {finish = r;})});
  const opening = a.openFullscreenPlayer({title:'T',servers:['a','b'].map(server)});
  await a.closeFullscreenPlayer();
  finish(1);
  await opening;
  await a.tick(12000);
  await a.tick(450);
  assert.equal(a.opens().length,1);
  assert(!a.calls.some(([cmd]) => cmd === 'mpv_status'));
  assert.equal(a.state.playerOpen,false);
});

test('TV en vivo no reintenta una pausa y limita las recuperaciones a cuatro', async () => {
  let serial=1;
  const a=setup({mpv_status: () => ({...frame(serial),playing:false,stalled:true})});
  a.state.section='live';
  const ch={id:'c',title:'Canal'};
  await a.tuneLiveChannel(ch);
  await a.tick(80);
  assert.equal(a.state.liveResolving,false);
  assert(a.classes.has('video-passthrough'));
  a.state.liveLastProgressAt=-60000;
  a.state.liveStallSince=-60000;
  await a.tick(450);
  assert.equal(a.opens().length,1);
  for (let i=0; i<4; i++) {
    a.attemptLiveRecovery(ch);
    serial++;
    await flush();
    await a.tick(80);
  }
  a.attemptLiveRecovery(ch);
  await flush();
  assert.equal(a.opens().length,5);
  assert.match(a.state.liveError,/recuperar/);
  assert(!a.classes.has('video-passthrough'));
});

test('la lista vacía y la carga demorada son visibles, sin transparencia', async () => {
  const a = setup({get_live_channels: pending});
  const stage = {querySelector:()=>null, querySelectorAll:()=>[]};
  a.state.section='live';
  a.state.snapshot={live_categories:[{id:'one',name:'Uno'}]};
  void a.loadLiveCategory('one');
  a.renderLiveTvStage(stage);
  assert.match(stage.innerHTML,/Cargando canales/);
  assert(!a.classes.has('video-passthrough'));
  await a.tick(15000);
  a.renderLiveTvStage(stage);
  assert.match(stage.innerHTML,/tardó demasiado/);
  assert.match(stage.innerHTML,/reload-channels/);
  const b=setup({get_live_channels:()=>[[],[]]});
  b.state.section='live';
  b.state.snapshot=a.state.snapshot;
  await b.loadLiveCategory('one');
  b.renderLiveTvStage(stage);
  assert.match(stage.innerHTML,/no tiene canales/);
});

test('resolución vencida no abre vídeo si llega una URL fuera de plazo', async () => {
  let finish;
  const a = setup({resolve_playable: () => new Promise(r => {finish = r;})});
  const playing = a.playMediaItem(item);
  await a.tick(12000);
  await playing;
  assert.match(a.elements.toast.textContent, /12 s/);
  finish([server('late')]);
  await flush();
  assert.equal(a.opens().length,0);
  assert.equal(a.state.history.length,0);
});

test('la recuperación de un canal no se dispara con un estado de otra sesión', async () => {
  let status = frame(1);
  const a = setup({mpv_status: () => status});
  a.state.section='live';
  await a.tuneLiveChannel({id:'a',title:'A'});
  await a.tick(80);
  await a.tuneLiveChannel({id:'b',title:'B'});
  await a.tick(80);
  assert.equal(a.state.liveResolving,true);
  assert(!a.classes.has('video-passthrough'));
  status = frame(2);
  await a.tick(80);
  assert.equal(a.state.liveResolving,false);
  assert(a.classes.has('video-passthrough'));
  assert.equal(a.state.liveActiveChannel.title,'B');
});

test('reanudar conserva el inicio tras el watchdog de 25 s y el reintento', async () => {
  const a = setup();
  await a.openFullscreenPlayer({ title: 'Matrix', servers: [server('a')], startSec: 2090.171 });
  assert.equal(a.opens()[0][1].startSec, 2090.171);
  await a.tick(12000);
  assert.equal(a.state.playerError, null);
  await a.tick(25000);
  assert.match(a.state.playerError, /25 s/);
  assert.equal(a.state.playerStatus, null);
  await a.retryCurrentServer();
  assert.equal(a.opens().length, 2);
  assert.equal(a.opens()[1][1].startSec, 2090.171);
});

test('una serie sin episodios no intenta resolver una fuente directa', async () => {
  const a = setup();
  const series = { id: 's1', kind: 'series', title: 'The Stand', source_name: 'StarLatino' };
  a.state.detailItem = series;
  await a.playMediaItem(series);
  assert.equal(a.calls.filter(([cmd]) => cmd === 'resolve_playable').length, 0);
  assert.match(a.elements.toast.textContent, /no tiene episodios/i);
});

test('historial permite quitar un título y borrar todo en el perfil activo', async () => {
  const a = setup();
  const saved = {};
  a.localStorage.getItem = key => saved[key] ?? null;
  a.localStorage.setItem = (key, value) => { saved[key] = value; };
  a.state.activeProfileId = 'p2';
  a.state.history = [item, { ...item, id: 'movie2', title: 'Otra' }];
  a.removeFromHistory('movie');
  assert.deepEqual(JSON.parse(saved.supertv_history_p2).map(x => x.id), ['movie2']);
  a.removeFromHistory('missing');
  assert.equal(a.state.history.length, 1);
  a.clearHistory();
  assert.equal(a.state.history.length, 0);
  assert.deepEqual(JSON.parse(saved.supertv_history_p2), []);
  const historyHtml = a.renderRailHtml('Visto recientemente', [item], { historyDelete: true });
  assert.match(historyHtml, /data-history-remove="movie"/);
  assert.doesNotMatch(a.renderRailHtml('Otros', [item]), /data-history-remove/);
});

test('Historial conserva el foco al cambiar Mi Lista, quitar títulos y vaciar la sección', () => {
  const a = setup();
  const doc = a.document;
  const baseGet = doc.getElementById;
  let html = '', quick = [], remove = [], clear = null;
  const dock = { dataset: { dock: 'history' }, focus() { doc.activeElement = this; } };
  const make = (dataset, matches) => ({
    dataset, isConnected: true, disabled: false, handlers: {}, innerHTML: '', title: '',
    addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); },
    setAttribute(key, value) { this[key] = value; },
    focus() { doc.activeElement = this; },
    matches,
    closest() { return null; },
  });
  const stage = {
    get innerHTML() { return html; },
    set innerHTML(value) {
      html = String(value);
      quick = [...html.matchAll(/data-quick-list="([^"]+)"/g)].map(m =>
        make({ quickList: m[1] }, s => s === '#stage [data-quick-list]' || s === '[data-quick-list]'));
      remove = [...html.matchAll(/data-history-remove="([^"]+)"/g)].map(m =>
        make({ historyRemove: m[1] }, s => s === '[data-history-remove]' || s === '#stage [data-history-remove]'));
      clear = make({}, s => s === '#clear-history-btn');
      clear.disabled = /id="clear-history-btn"[^>]*\bdisabled\b/.test(html);
    },
    querySelectorAll(selector) {
      return selector === '[data-history-remove]' ? remove : [];
    },
  };
  const findQuick = id => quick.find(el => el.dataset.quickList === id);
  const findRemove = id => remove.find(el => el.dataset.historyRemove === id);
  a.elements.stage = stage;
  doc.getElementById = id => id === 'stage' ? stage : id === 'clear-history-btn' ? clear : baseGet(id);
  doc.querySelectorAll = selector => {
    if (selector === '[data-quick-list]' || selector === '#stage [data-quick-list]') return quick;
    if (selector === '[data-history-remove]' || selector === '#stage [data-history-remove]') return remove;
    if (selector === '#clear-history-btn') return clear ? [clear] : [];
    return [];
  };
  doc.querySelector = selector => selector.includes('#vesper-dock') ? dock : null;
  Object.assign(a.state, { loading: false, section: 'history', history: [item, { ...item, id: 'n2' }, { ...item, id: 'n3' }], watchlist: [], snapshot: null });
  a.renderStage();

  findQuick('movie').focus();
  a.toggleWatchlist(item, true);
  assert.equal(a.state.watchlist[0].id, 'movie');
  assert.equal(doc.activeElement, findQuick('movie'));
  findQuick('movie').focus();
  a.toggleWatchlist(item, true);
  assert.equal(a.state.watchlist.length, 0);
  assert.equal(doc.activeElement, findQuick('movie'));

  findRemove('n2').focus();
  a.removeFromHistory('n2');
  assert.deepEqual(a.state.history.map(x => x.id), ['movie', 'n3']);
  assert.equal(doc.activeElement, findRemove('n3'));
  findRemove('n3').focus();
  a.removeFromHistory('n3');
  assert.equal(doc.activeElement, findRemove('movie'));
  findRemove('movie').focus();
  a.removeFromHistory('movie');
  assert.equal(a.state.history.length, 0);
  assert.equal(doc.activeElement, dock);

  a.state.history = [item];
  a.renderStage();
  clear.focus();
  a.clearHistory();
  assert.equal(a.state.history.length, 0);
  assert.equal(clear.disabled, true);
  assert.equal(doc.activeElement, dock);
});

test('Seguir viendo conserva el foco al quitar y no lo roba si cambió durante la espera', async () => {
  const waiters = [];
  const wait = () => new Promise(resolve => waiters.push(resolve));
  const a = setup({ delete_watch_progress: wait, clear_watch_progress: wait });
  const doc = a.document;
  const baseGet = doc.getElementById;
  const row = itemId => ({ profile_id: 'p2', item_id: itemId, title: itemId, kind: 'movie', poster_url: null,
    season: 0, episode: 0, position_sec: 30, duration_sec: 100, updated_at: 1, item_json: '{}' });
  const rows = list => list.map(row);
  Object.assign(a.state, { loading: false, section: 'home', activeProfileId: 'p2',
    snapshot: { hero: [], rows: [], live_categories: [] }, stremioRows: [], history: [], watchProgress: rows(['one', 'two', 'three']) });
  let html = '', remove = [], services = [], clear = null;
  const make = (dataset, matches) => ({
    dataset, isConnected: true, disabled: false, handlers: {}, innerHTML: '', title: '',
    addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); },
    setAttribute(key, value) { this[key] = value; },
    focus() { doc.activeElement = this; },
    matches,
    closest() { return null; },
  });
  const stage = {
    get innerHTML() { return html; },
    set innerHTML(value) {
      html = String(value);
      remove = [...html.matchAll(/data-watch-remove="([^"]+)"/g)].map(m =>
        make({ watchRemove: m[1] }, s => s === '[data-watch-remove]'));
      services = [...html.matchAll(/data-service="([^"]+)"/g)].map(m =>
        make({ service: m[1] }, s => s === '[data-service]' || s === '#stage [data-service]'));
      clear = html.includes('id="clear-watch-progress-btn"') ? make({}, s => s === '#clear-watch-progress-btn') : null;
      if (clear) {
        clear.id = 'clear-watch-progress-btn';
        clear.disabled = /id="clear-watch-progress-btn"[^>]*\bdisabled\b/.test(html);
      }
    },
    querySelectorAll(selector) {
      if (selector === '[data-watch-remove]') return remove;
      if (selector === '[data-service]') return services;
      return [];
    },
  };
  const findRemove = id => remove.find(el => el.dataset.watchRemove === id);
  a.elements.stage = stage;
  doc.getElementById = id => id === 'stage' ? stage : id === 'clear-watch-progress-btn' ? clear || undefined : baseGet(id);
  doc.querySelectorAll = selector => {
    if (selector === '[data-watch-remove]' || selector === '#stage [data-watch-remove]') return remove;
    if (selector === '#stage [data-service]') return services;
    if (selector === '[data-service]' || selector === '#stage [data-quick-list]' || selector === '#stage [role="button"][tabindex="0"]') return [];
    if (selector === '#clear-watch-progress-btn') return clear ? [clear] : [];
    return [];
  };
  doc.querySelector = () => null;
  const resolveWait = async op => {
    const pending = op();
    const done = waiters.shift();
    assert.ok(done, 'invocación pendiente');
    done();
    await pending;
    await flush();
  };
  a.renderStage();

  findRemove('one').focus();
  const moved = make({}, () => false);
  const pending = a.deleteWatchProgressItem('one');
  moved.focus();
  waiters.shift()();
  await pending;
  assert.equal(doc.activeElement, moved);
  assert.deepEqual(a.state.watchProgress.map(w => w.item_id), ['two', 'three']);

  findRemove('two').focus();
  await resolveWait(() => a.deleteWatchProgressItem('two'));
  assert.equal(doc.activeElement, findRemove('three'));
  findRemove('three').focus();
  await resolveWait(() => a.deleteWatchProgressItem('three'));
  assert.equal(a.state.watchProgress.length, 0);
  assert.equal(doc.activeElement, services[0]);

  a.state.watchProgress = rows(['one', 'two']);
  a.renderStage();
  clear.focus();
  await resolveWait(() => a.clearAllWatchProgress());
  assert.equal(a.state.watchProgress.length, 0);
  assert.equal(doc.activeElement, services[0]);
});

test('Seguir viendo borra una fila o todas las del perfil activo', async () => {
  const a = setup();
  a.state.activeProfileId = 'p2';
  const row = (itemId) => ({ profile_id: 'p2', item_id: itemId, title: itemId, kind: 'movie',
    poster_url: null, season: 0, episode: 0, position_sec: 30, duration_sec: 100,
    updated_at: 1, item_json: '{}' });
  a.state.watchProgress = [row('movie'), row('movie2')];
  await a.deleteWatchProgressItem('movie');
  const del = a.calls.find(([cmd]) => cmd === 'delete_watch_progress')[1];
  assert.equal(del.profileId, 'p2');
  assert.equal(del.itemId, 'movie');
  assert.deepEqual(a.state.watchProgress.map(w => w.item_id), ['movie2']);
  await a.clearAllWatchProgress();
  assert.equal(a.calls.find(([cmd]) => cmd === 'clear_watch_progress')[1].profileId, 'p2');
  assert.equal(a.state.watchProgress.length, 0);
  const failing = setup({ delete_watch_progress: () => Promise.reject('db ocupada') });
  failing.state.watchProgress = [row('movie')];
  await failing.deleteWatchProgressItem('movie');
  assert.equal(failing.state.watchProgress.length, 1);
  assert.match(failing.elements.toast.textContent, /No se pudo quitar/);
});

test('Inicio muestra una sola fila de progreso y reserva el historial para su sección',()=>{
  const a=setup();
  const history=['Black Clover','Rooster Fighter'].map((title,i)=>({...item,kind:'series',id:String(i),title}));
  Object.assign(a.state,{loading:false,section:'home',snapshot:{hero:[],rows:[]},history,
    watchProgress:history.map(it=>({item_id:it.id,title:it.title,season:1,episode:1,position_sec:107,duration_sec:1500}))});
  const stage=a.elements.stage={querySelectorAll:()=>[]};
  a.renderStage();
  assert.equal((stage.innerHTML.match(/data-resume-id=/g)||[]).length,2);
  assert.doesNotMatch(stage.innerHTML,/Continuar viendo|data-history-remove/);
  a.state.watchProgress=[];
  a.renderStage();
  assert.doesNotMatch(stage.innerHTML,/Seguir viendo|Continuar viendo|data-history-remove/);
  a.state.section='history';
  a.renderStage();
  assert.equal((stage.innerHTML.match(/data-history-remove=/g)||[]).length,2);
});

test('Seguir viendo pinta y conecta sus botones de borrado sin abrir la tarjeta', async () => {
  const a = setup();
  a.state.loading = false;
  a.state.section = 'home';
  a.state.snapshot = { hero: [], rows: [], live_categories: [] };
  a.state.stremioRows = [];
  a.state.history = [];
  a.state.watchProgress = ['movie', 'movie2'].map(itemId => ({
    profile_id: 'p2', item_id: itemId, title: `Título ${itemId}`, kind: 'movie',
    poster_url: null, season: 0, episode: 0, position_sec: 125, duration_sec: 1000,
    updated_at: 1, item_json: '{}',
  }));
  a.state.activeProfileId = 'p2';
  let html = '';
  const element = (dataset = {}) => ({
    dataset, handlers: {},
    addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); },
  });
  const stage = {
    _nodes: { resume: [], remove: [] },
    get innerHTML() { return html; },
    set innerHTML(value) {
      html = String(value);
      this._nodes = {
        resume: [...html.matchAll(/data-resume-id="([^"]*)"/g)].map(m => element({ resumeId: m[1] })),
        remove: [...html.matchAll(/data-watch-remove="([^"]*)"/g)].map(m => element({ watchRemove: m[1] })),
      };
    },
    querySelectorAll(selector) {
      if (selector === '[data-resume-id]') return this._nodes.resume;
      if (selector === '[data-watch-remove]') return this._nodes.remove;
      return [];
    },
  };
  const clearButton = element();
  clearButton.addEventListener = function(type, fn) { this.handlers[type] = [fn]; };
  a.elements.stage = stage;
  a.document.getElementById = id => id === 'clear-watch-progress-btn' ? clearButton : a.elements[id];

  a.renderStage();
  assert.match(stage.innerHTML, /id="clear-watch-progress-btn"/);
  assert.equal((stage.innerHTML.match(/data-watch-remove=/g) || []).length, 2);
  assert.match(stage.innerHTML, /aria-label="Quitar Título movie de Seguir viendo"/);

  const removeButton = stage.querySelectorAll('[data-watch-remove]')[0];
  assert.equal(removeButton.handlers.mousedown.length, 1);
  let stopped = false;
  removeButton.handlers.click[0]({ stopPropagation() { stopped = true; } });
  assert.equal(stopped, true);
  await flush();
  await flush();
  assert.deepEqual(a.state.watchProgress.map(w => w.item_id), ['movie2']);
  const deleteArgs = a.calls.find(([cmd]) => cmd === 'delete_watch_progress')[1];
  assert.equal(deleteArgs.profileId, 'p2');
  assert.equal(deleteArgs.itemId, 'movie');
  assert.equal((stage.innerHTML.match(/data-watch-remove=/g) || []).length, 1);

  clearButton.handlers.click[0]();
  await flush();
  await flush();
  assert.equal(a.state.watchProgress.length, 0);
  assert.equal(a.calls.find(([cmd]) => cmd === 'clear_watch_progress')[1].profileId, 'p2');
  assert.doesNotMatch(stage.innerHTML, /Seguir viendo|data-watch-remove/);
  assert.equal(a.calls.filter(([cmd]) => ['mpv_open', 'resolve_playable', 'get_series_episodes'].includes(cmd)).length, 0);
});


const series = {...item, kind:'series', id:'series', title:'12 12 12'};
const eps = [1, 2, 3].map(n => ({id:String(n), title:'E'+n, season:n===3?2:1, episode:n===3?1:n}));
function detail(mock = {}) {
  const a = setup({get_series_episodes:()=>eps, resolve_episode:({episode})=>[server(episode.id)], ...mock});
  const button = dataset => ({dataset, addEventListener(type, fn) { this[type] = fn; }});
  const rows = eps.map(ep => button({epId:ep.id}));
  const season = button({season:'2'});
  a.elements['detail-root'] = {querySelectorAll:sel => sel==='[data-ep-id]'?rows:sel==='[data-season]'?[season]:[]};
  a.elements['detail-preview-hole'] = {getBoundingClientRect:()=>({left:1,top:1,width:200,height:100})};
  for (const id of ['det-play-now','prev-fullscreen']) a.elements[id] = button();
  return Object.assign(a, {rows,season});
}

for (const control of ['prev-fullscreen','det-play-now','row']) {
  test(control+' amplía la previa del episodio sin reiniciar vídeo ni perder la serie', async () => {
    const a = detail({mpv_status:()=>frame(1)});
    await a.openDetail(series);
    await a.tick(80);
    await a.tick(450);
    assert.equal(a.state.history.length,0);
    await (control==='row'?a.rows[0]:a.elements[control]).click();
    await a.tick(12000);
    assert.equal(a.opens().length,1);
    assert.equal(a.opens()[0][1].muted,true);
    assert.equal(a.state.playerCurrentEpisode,eps[0]);
    assert.equal(a.state.playerSeries,series);
    assert.equal(a.state.playerEpisodeList.length,3);
    assert.equal(a.state.playerError,null);
    assert.equal(a.state.history.length,1);
    assert.ok(a.calls.some(([cmd,arg])=>cmd==='mpv_set_mute' && !arg.muted));
  });
}

test('temporada nueva descarta la previa tardía y otra fila usa su propia URL',async()=>{
  let finish;
  const a=detail({resolve_episode:({episode})=>episode===eps[0]?new Promise(r=>finish=r):[server(episode.id)]});
  const opening=a.openDetail(series);
  await flush();
  a.season.click();
  await flush();
  finish([server('old')]);
  await opening;
  await a.elements['prev-fullscreen'].click();
  await a.tick(80);
  assert.equal(a.opens().length,1);
  assert.equal(a.opens()[0][1].url,'3');
  assert.equal(a.state.playerCurrentEpisode,eps[2]);
  const b=detail({mpv_status:()=>frame(1)});
  await b.openDetail(series);
  await b.tick(80);
  await b.tick(450);
  b.rows[1].click();
  await flush();
  assert.equal(b.opens()[1][1].url,'2');
  assert.equal(b.state.playerCurrentEpisode,eps[1]);
});

test('previa agotada, pantalla completa sin imagen se recupera sola con dirección nueva',async()=>{
  let count=0;
  const a=detail({resolve_episode:()=>[server(String(++count))],mpv_status:()=>frame(3)});
  await a.openDetail(series);
  await a.tick(80);
  await a.tick(12000);
  assert.doesNotMatch(a.elements['detail-root'].innerHTML,/Cargando vista previa/i);
  await a.elements['prev-fullscreen'].click();
  assert.equal(a.state.history.length,0);
  await a.tick(12000);
  await flush();
  assert.equal(a.state.playerError,null);
  assert.equal(a.opens()[2][1].url,'3');
  assert(a.calls.some(([cmd,arg])=>cmd==='resolve_episode'&&arg.forceRefresh));
  await a.tick(450);
  assert.equal(a.state.history.length,1);
});

test('reintento de película pendiente queda cancelado al salir',async()=>{
  let finish;
  const a=detail({resolve_playable:({forceRefresh})=>forceRefresh?new Promise(r=>finish=r):[server('old')]});
  await a.openDetail(item);
  await a.elements['prev-fullscreen'].click();
  await a.tick(12000);
  assert(finish, 'la recuperación automática pide enlaces nuevos');
  await a.closeFullscreenPlayer();
  finish([server('new')]);
  await flush();
  assert.equal(a.opens().length,1);
  assert.equal(a.state.playerOpen,false);
});

test('película con previa activa conserva el vídeo y descarta el episodio anterior', async () => {
  const a = detail({mpv_status: () => frame(1)});
  a.state.playerSeries = series;
  a.state.playerCurrentEpisode = eps[1];
  await a.openDetail(item);
  await a.tick(80);
  await a.tick(450);
  await a.elements['prev-fullscreen'].click();
  assert.equal(a.opens().length, 1);
  assert.equal(a.state.playerSeries, null);
  assert.equal(a.state.playerCurrentEpisode, null);
  assert.equal(a.state.playerCurrentItem, item);
  assert.equal(a.state.history.length, 1);
});

test('episodios pendientes o fallidos no se confunden con una lista vacía', async () => {
  const a = detail({get_series_episodes: pending});
  const opening = a.openDetail(series);
  await a.elements['prev-fullscreen'].click();
  assert.match(a.elements['detail-root'].innerHTML, /Cargando episodios/);
  await a.tick(12000);
  await opening;
  assert.match(a.elements['detail-root'].innerHTML, /No se pudieron cargar los episodios/);
  assert.doesNotMatch(a.elements['detail-root'].innerHTML, /Sin episodios disponibles|Cargando vista previa/);
  assert.equal(a.opens().length, 0);
});

test('clic al resolver la previa comparte la petición y abre una sola sesión con sonido', async () => {
  let finish;
  const a = detail({resolve_episode: () => new Promise(r => finish = r)});
  const opening = a.openDetail(series);
  await flush();
  const playing = a.elements['prev-fullscreen'].click();
  finish([server('selected')]);
  await Promise.all([opening,playing]);
  await a.tick(80);
  assert.equal(a.calls.filter(([cmd]) => cmd === 'resolve_episode').length, 1);
  assert.equal(a.opens().length, 1);
  assert.equal(a.opens()[0][1].muted, false);
});


const tmdbMovie = {...item, source_id:'tmdb_tercero', title:'Yo soy Rocky'};
for (const [listed,expected] of [
  [false, /Solo en TMDB/],
  [null, /No hay listas de películas cargadas/],
  [true, /figura en tus listas/],
  [undefined, /No se pudo obtener una fuente/],
]) {
  test('TMDB sin vídeo distingue el estado de las listas ' + listed, async () => {
    const a = detail({
      movie_in_lists: () => listed === undefined ? Promise.reject('IPC') : listed,
      resolve_playable: () => Promise.reject('sin fuente'),
    });
    await a.openDetail(tmdbMovie);
    await flush();
    const html = a.elements['detail-root'].innerHTML;
    assert.match(html, expected);
    assert.match(html, /id="prev-fullscreen" disabled/);
    assert.doesNotMatch(html, /HD Nativo|Fuente encontrada/);
    if (listed !== false) assert.doesNotMatch(html, /Solo en TMDB/);
    await a.playMediaItem(tmdbMovie);
    assert.match(a.elements.toast.textContent, expected);
    assert.equal(a.opens().length, 0);
    if (listed !== undefined) assert.equal(a.calls.filter(([cmd]) => cmd === 'movie_in_lists').length, 1);
  });
}

test('TMDB con vídeo conserva la reproducción aunque el cruce local no encuentre coincidencias', async () => {
  const a = detail({movie_in_lists: () => false});
  await a.openDetail(tmdbMovie);
  assert.doesNotMatch(a.elements['detail-root'].innerHTML, /Solo en TMDB/);
  await a.elements['det-play-now'].click();
  assert.equal(a.opens().length, 1);
  assert.equal(a.state.playerOpen, true);
});

test('rotar destacados conserva las filas, ignora consultas antiguas y pausa en segundo plano', async () => {
  let finish;
  const a = setup({movie_in_lists: () => new Promise(r => finish = r)});
  a.state.snapshot = {hero:[tmdbMovie,{...item,id:'b',title:'Otro'}],rows:[]};
  const slot = a.elements['hero-slot'] = {
    dataset:{}, matches:()=>false, querySelector:()=>null, querySelectorAll:()=>[],
    getBoundingClientRect:()=>({bottom:400}),
  };
  const label = a.elements['hero-listing'] = {textContent:'Nuevo',classList:{add(){}}};
  a.elements['hero-play'] = {addEventListener(){}};
  a.elements.stage = {set innerHTML(_) {assert.fail('no se deben reconstruir los carruseles');}};
  a.renderHero();
  assert.equal(slot.dataset.heroId, tmdbMovie.id);
  assert.ok(!('itemId' in slot.dataset), 'el destacado no debe comportarse como una tarjeta');
  a.startHeroRotation();
  a.document.hidden = true;
  await a.tick(9000);
  assert.match(slot.innerHTML, /Yo soy Rocky/);
  a.document.hidden = false;
  await a.tick(9000);
  assert.match(slot.innerHTML, /Otro/);
  finish(false);
  await flush();
  assert.equal(label.textContent,'Nuevo');
  assert.equal(a.opens().length,0);
  await a.tick(9000);
  assert.match(label.textContent,/Solo en TMDB/);
  assert.match(a.elements['hero-play'].innerHTML,/Buscar vídeo/);
  assert.equal(a.calls.filter(([cmd]) => cmd === 'movie_in_lists').length, 1);
  a.state.snapshot = {...a.state.snapshot};
  a.renderHero();
  assert.equal(a.calls.filter(([cmd]) => cmd === 'movie_in_lists').length, 2);
});

test('arrastrar carruseles solo instala escuchas globales durante el gesto', () => {
  const a = setup();
  const listeners = new Map();
  a.window.addEventListener = (key, fn) => listeners.set(key,fn);
  a.window.removeEventListener = (key, fn) => { if (listeners.get(key) === fn) listeners.delete(key); };
  const rail = {scrollLeft:0, classList:{add(){},remove(){}}, addEventListener(k,fn){this[k]=fn;}};
  const root = {querySelectorAll: s => s.startsWith('.rail-scroller') ? [rail] : []};
  a.bindRailClicks(root,[]);
  assert.equal(listeners.size,0);
  for (const end of ['mouseup','blur']) {
    rail.mousedown({button:0,pageX:160});
    listeners.get('mousemove')({pageX:120});
    listeners.get(end)();
    assert.equal(listeners.size,0);
  }
  assert.equal(rail.scrollLeft,80);
});

test('Cine no agenda animación y cambiar de efecto no duplica el bucle', () => {
  const a = setup();
  let frames = 0, cancellations = 0, clears = 0;
  a.requestAnimationFrame = () => ++frames;
  a.cancelAnimationFrame = () => ++cancellations;
  a.window.removeEventListener = () => {};
  a.elements['atmosphere-canvas'] = {getContext: () => ({clearRect(){clears++;}})};
  a.startAtmosphere();
  assert.equal(frames,0);
  a.state.atmosphere = 'rain';
  a.syncAtmosphere();
  a.state.atmosphere = 'snow';
  a.syncAtmosphere();
  assert.equal(frames,1);
  a.state.atmosphere = 'none';
  a.syncAtmosphere();
  assert.equal(cancellations,1);
  assert.equal(clears,1);
});

test('Socias por accidente: al volver tras error nativo se conserva la causa y el reintento prioriza otra URL', async () => {
  const film = {...tmdbMovie,title:'Socias por accidente'};
  const message = 'No se pudo cargar la fuente (libmpv -13).';
  let sources = [server('A')];
  const a = detail({movie_in_lists:()=>false, resolve_playable:()=>sources,
    mpv_status:()=>({active:false, playback_serial:a.opens().length, error:message})});
  const html = () => a.elements['detail-root'].innerHTML;
  await a.openDetail(film);
  assert.match(html(), /Comprobando reproducción/);
  await a.tick(80);
  await a.tick(450);
  assert.match(html(), /libmpv -13/);
  assert.match(html(), /Sin coincidencias en tus listas/);
  assert.doesNotMatch(html(), /Fuente encontrada|Vista previa activa/);
  await a.elements['det-play-now'].click();
  await a.tick(450);
  assert.equal(a.state.playerError,message);
  await a.closeFullscreenPlayer();
  assert.match(html(), /libmpv -13/);
  assert.match(html(), /Reintentar/);
  sources = [server('A'),server('B')];
  await a.elements['det-play-now'].click();
  assert.equal(a.opens().at(-1)[1].url,'B');
  await a.tick(450);
  assert.equal(a.opens().length,3);
  assert.equal(a.state.history.length,0);
});

test('ampliar mientras llega el primer frame mantiene la apertura y vence si nunca llega',async()=>{
  const a=detail({mpv_status: pending});
  await a.openDetail(item);
  await a.tick(80);
  await a.elements['prev-fullscreen'].click();
  assert.equal(a.opens().length,1);
  assert.ok(a.calls.some(([cmd,args])=>cmd==='mpv_set_mute' && !args.muted));
  assert.equal(a.state.history.length,0);
  await a.tick(12000);
  assert.match(a.state.playerError,/12 s/);
  await a.closeFullscreenPlayer();
  assert.match(a.elements['detail-root'].innerHTML,/12 s/);
  assert.doesNotMatch(a.elements['detail-root'].innerHTML,/Fuente encontrada/);
});

test('el error de la primera previa permite otra URL y se amplía la que reprodujo',async()=>{
  const a=detail({resolve_playable:()=>['A','A','B','C'].map(server),
    mpv_status:()=>a.opens().length===1 ? {active:false,playback_serial:1,error:'libmpv -17'} : frame(2)});
  await a.openDetail(item);
  await a.tick(80);
  await a.tick(450);
  await a.tick(80);
  await a.tick(450);
  assert.match(a.elements['detail-root'].innerHTML,/Vista previa activa/);
  assert.doesNotMatch(a.elements['detail-root'].innerHTML,/libmpv -17/);
  assert.equal(a.state.history.length,0);
  await a.elements['prev-fullscreen'].click();
  await a.tick(12000);
  assert.equal(a.opens().length,2);
  assert.equal(a.opens()[1][1].url,'B');
  assert.equal(a.state.playerServers[0].stream_url,'B');
  assert.equal(a.state.history.length,1);
});

test('la previa prueba como máximo dos direcciones y no arrastra el error a otra ficha',async()=>{
  const a=detail({resolve_playable:()=>['A','B','C'].map(server),mpv_status:pending});
  await a.openDetail(item);
  for (let i=0;i<3;i++) { await a.tick(80); await a.tick(12000); }
  assert.equal(a.opens().length,2);
  assert.match(a.elements['detail-root'].innerHTML,/12 s/);
  await a.openDetail({...item,id:'otro'});
  assert.doesNotMatch(a.elements['detail-root'].innerHTML,/12 s/);
});

test('tras un fallo el reproductor pide enlaces nuevos solo, elige una fuente no probada y no muestra la advertencia',async()=>{
  const a=detail({resolve_playable:({forceRefresh})=>forceRefresh?['A','B'].map(server):[server('A')],
    mpv_status:()=>a.opens().length===1 ? {active:false,playback_serial:1,error:'libmpv -17'} : frame(2)});
  await a.openDetail(item);
  await a.elements['det-play-now'].click();
  await a.tick(450);
  await flush();
  assert.equal(a.opens()[1][1].url,'B');
  await a.tick(450);
  assert.equal(a.state.playerError,null);
  await a.closeFullscreenPlayer();
  assert.doesNotMatch(a.elements['detail-root'].innerHTML,/libmpv -17|Fuente encontrada/);
});


const profile = id => ({id, name:id, avatar:'A', colorIndex:0, themeId:'glacier'});
test('perfiles existentes heredan ambas listas una vez, sin mezclarse con perfiles nuevos', () => {
  const storage = {
    supertv_profiles: JSON.stringify([profile('p1'),profile('p2')]),
    supertv_watchlist:JSON.stringify([item]),
    supertv_live_favs:'["canal"]',
  };
  const a=setup({},storage);
  a.toggleWatchlist(item);
  assert.equal(a.state.watchlist.length,0);
  a.selectProfile('p2');
  assert.equal(a.state.watchlist[0].id,item.id);
  assert.ok(a.state.liveFavorites.has('canal'));
  storage.supertv_live_favs_p2='[]';
  storage.supertv_profiles=JSON.stringify([...a.state.profiles,profile('p3')]);
  const b=setup({},storage);
  assert.equal(b.state.liveFavorites.size,0);
  b.selectProfile('p1');
  assert.equal(b.state.watchlist.length,0);
  assert.ok(b.state.liveFavorites.has('canal'));
  b.selectProfile('p3');
  assert.equal(b.state.watchlist.length+b.state.liveFavorites.size,0);
});

test('preferencias inválidas no impiden el arranque ni borran el original',()=>{
  const storage={supertv_profiles:'[]',supertv_active_profile:'missing',supertv_watchlist:'bad',supertv_scaling:'{',supertv_live_favs:'{}',supertv_stremio_addons:'[null]'};
  const a=setup({},storage);
  assert.equal(a.state.activeProfileId,'p1');
  assert.equal(a.state.profiles.length,1);
  assert.equal(a.state.watchlist.length,0);
  assert.equal(a.state.scaling.enabled,false);
  assert.equal(a.state.stremioAddons.length,0);
  assert.equal(storage.supertv_scaling,'{');
});

test('restauración valida antes de escribir, revierte por falta de espacio y respeta el perfil',()=>{
  const store={};
  const a=setup({},store);
  const valid={profiles:[profile('p1'),profile('p2')],activeProfileId:'p2',watchlist:[item],history:[item],liveFavorites:['cnn']};
  assert.throws(()=>a.restoreBackup({...valid,profiles:[]}));
  assert.throws(()=>a.restoreBackup({...valid,profiles:[profile('p1'),profile('p1')]}));
  assert.throws(()=>a.restoreBackup({...valid,stremioAddons:['file:///a']}));
  const set=a.localStorage.setItem;
  a.localStorage.setItem=(k,v)=>{if(k==='supertv_watchlist_p2')throw Error('quota');set(k,v);};
  assert.throws(()=>a.restoreBackup(valid));
  assert.equal(store.supertv_profiles,undefined);
  a.localStorage.setItem=set;
  a.restoreBackup(valid);
  assert.equal(a.state.activeProfileId,'p2');
  assert.equal(a.state.history[0].id,'movie');
  assert.equal(a.state.watchlist[0].id,'movie');
  assert.ok(a.state.liveFavorites.has('cnn'));
  a.selectProfile('p1');
  assert.equal(a.state.history.length,0);
});

test('búsqueda muestra resultados locales sin esperar la red e ignora respuestas de consultas anteriores',async()=>{
  let finish;
  const a=setup({search_catalog:({query})=>[{...item,title:query}],search_remote_catalog:({query})=>
    query==='uno'?new Promise(r=>finish=r):[item,{...item,id:'remote'}]});
  a.state.modal='search';
  const first=a.runSearch('uno');
  await flush();
  assert.equal(a.state.searchResults[0].title,'uno');
  assert.ok(a.state.searchPending);
  await a.runSearch('dos');
  finish([{...item,id:'tardío'}]);
  await first;
  assert.equal(a.state.searchResults.length,2);
  assert.equal(a.state.searchResults[0].title,'dos');
  assert.equal(a.state.searchPending,false);
});

test('la búsqueda indica fallo, consulta corta y ausencia de coincidencias por separado',async()=>{
  const a=setup({search_catalog:()=>[],search_remote_catalog:({query})=>query==='error'?Promise.reject('offline'):[]});
  const root=a.elements['modal-root']={querySelectorAll:()=>[]};
  a.state.modal='search';
  await a.runSearch('a');
  assert.match(root.innerHTML,/dos caracteres/);
  await a.runSearch('zz');
  assert.match(root.innerHTML,/No hay resultados/);
  await a.runSearch('error');
  assert.match(root.innerHTML,/No se pudieron consultar/);
});

test('Servicios ignora la carga anterior y sale del estado de carga aunque el catálogo esté vacío',async()=>{
  let finish;
  const a=setup({get_service_sections:({providerId})=>providerId===8?new Promise(r=>finish=r):[]});
  a.state.modal='services_hub';
  const root=a.elements['modal-root']={querySelectorAll:()=>[]};
  const old=a.loadServiceHubPreview(1);
  await a.loadServiceHubPreview(2);
  finish([{items:[item]}]);
  await old;
  assert.equal(a.state.serviceHubRows.length,0);
  assert.match(root.innerHTML,/No se encontraron títulos/);
});

test('una lectura de progreso tardía no deshace una eliminación',async()=>{
  let finish;
  const a=setup({get_watch_progress_list:()=>new Promise(r=>finish=r)});
  a.state.watchProgress=[{item_id:'movie',title:'M'}];
  const reading=a.loadWatchProgress();
  await a.deleteWatchProgressItem('movie');
  finish([{item_id:'movie'}]);
  await reading;
  assert.equal(a.state.watchProgress.length,0);
});

test('el guardado periódico evita recargar listas, el cierre sí las actualiza',async()=>{
  const a=setup({mpv_status:()=>({...frame(1),position:42,duration:200}),get_watch_progress_list:()=>[]});
  await a.playMediaItem(item);
  await a.tick(450);
  assert.equal(a.calls.filter(([cmd])=>cmd==='save_watch_progress').length,1);
  assert.equal(a.calls.filter(([cmd])=>cmd==='get_watch_progress_list').length,0);
  await a.closeFullscreenPlayer();
  await flush();
  assert.equal(a.calls.filter(([cmd])=>cmd==='get_watch_progress_list').length,1);
});

test('teclado activa tarjetas y respeta las flechas de los deslizadores',()=>{
  let clicks=0;
  const a=setup();
  a.keys.keydown({key:'Enter',target:{matches:()=>true,click(){clicks++;}}, preventDefault(){}});
  assert.equal(clicks,1);
  a.state.playerOpen=true;
  a.keys.keydown({key:'ArrowRight',target:{matches:()=>true}});
  assert.ok(!a.calls.some(([cmd])=>cmd==='mpv_seek'));
  assert.match(a.renderRailHtml('Mi lista',[item]),/tabindex="0" role="button"/);
  assert.equal(a.backgroundUrl('file:///a'),'');
  assert.ok(!a.backgroundUrl("https://example.org/a'b").includes("'"));
});

test('TV: cerrar el buscador quita el filtro y descarta la respuesta tardía', async () => {
  let resolve, input;
  const a = setup({search_epg_live: () => new Promise(r => resolve = r)});
  const stage = {querySelector:()=>null, querySelectorAll:()=>[]};
  Object.assign(a.state, {section:'live', liveShowSearch:true, liveEpgHits:[{title:'Anterior'}]});
  const field = a.elements['live-search-box'] = {
    value:'CNN', selectionStart:1, selectionEnd:1, focus(){},
    setSelectionRange(x,y){ assert.deepEqual([x,y],[1,1]); },
    addEventListener(_, handler){ input = handler; }
  };
  a.document.activeElement = field;
  a.renderLiveTvStage(stage);
  input();
  field.value = 'CNN HD';
  input();
  assert.equal(a.state.liveEpgHits.length,0);
  await a.tick(220);
  assert.equal(a.calls.filter(([c]) => c === 'search_epg_live').length,1);
  a.clearLiveSearch();
  resolve([{title:'Anterior'}]);
  await flush();
  assert.equal(a.state.liveSearch,'');
  assert.equal(a.state.liveEpgHits.length,0);
});

test('TV: guía vacía retira programas vencidos e incluye al canal activo fuera de los 250', async () => {
  let finish;
  const a = setup({get_epg_now_next: () => new Promise(r => finish=r)});
  a.state.liveChannels = Array.from({length:251}, (_,i)=>({title:String(i)}));
  a.state.liveActiveChannel = a.state.liveChannels[250];
  a.state.liveEpg = {'250':{now_title:'Anterior'}};
  const old = a.refreshLiveEpg();
  const first = finish;
  const fresh = a.refreshLiveEpg();
  assert(a.calls[0][1].titles.includes('250'));
  finish({});
  await fresh;
  first({'250':{now_title:'Viejo'}});
  await old;
  assert.equal(Object.keys(a.state.liveEpg).length,0);
});

test('vista doble: solo abre la última selección y salir invalida solicitudes pendientes', async () => {
  const pending = {};
  const a = setup({resolve_live_channel:({channel})=>new Promise(r=>pending[channel.title]=r)});
  Object.assign(a.state,{section:'live',liveDualMode:true,liveDualAudioSlot:2});
  a.elements['live-video-hole-2'] = {remove(){},getBoundingClientRect:()=>({left:1,top:2,width:300,height:200})};
  const first = a.tuneSecondLiveChannel({title:'AE'});
  const second = a.tuneSecondLiveChannel({title:'AMC'});
  pending.AMC({stream_url:'b'});
  await second;
  pending.AE(server('a'));
  await first;
  assert.equal(a.state.liveSecondChannel.title,'AMC');
  const last = a.tuneSecondLiveChannel({title:'CNN'});
  a.exitDualView();
  pending.CNN(server('c'));
  await last;
  assert.deepEqual(a.calls.filter(([c])=>c==='mpv2_open').map(([,x])=>x.url),['b']);
  assert.equal(a.state.liveSecondChannel,null);
  assert.equal(a.state.liveDualAudioSlot,1);
  assert.equal(a.calls.at(-2)[0],'mpv2_stop');
});

test('vista doble: si la resolución se agota, vuelve el audio principal', async () => {
  const a = setup({resolve_live_channel:pending});
  Object.assign(a.state,{section:'live',liveDualMode:true,liveDualAudioSlot:2});
  const hole = a.elements['live-video-hole-2'] = {};
  const tuning = a.tuneSecondLiveChannel({title:'AE'});
  await a.tick(12000);
  await tuning;
  assert.equal(a.state.liveDualAudioSlot,1);
  assert.match(hole.innerHTML,/No se pudo abrir/);
  assert.equal(a.calls.at(-1)[1].muted,false);
});

test('siguiente episodio: la pausa, la espera y el retroceso no provocan saltos ni aperturas duplicadas', async () => {
  const status = {...frame(1),duration:100,position:85};
  const a = detail({mpv_status:()=>({...status}),resolve_episode:pending});
  Object.assign(a.state,{playerSeries:series,playerCurrentEpisode:eps[0],playerEpisodeList:eps});
  await a.openFullscreenPlayer({title:'E1',servers:[server('one')]});
  await a.tick(450);
  assert.equal(a.state.autoNextCountdown,10);
  status.playing = false;
  for (let i=0;i<22;i++) await a.tick(450);
  assert.equal(a.state.autoNextCountdown,10);
  status.playing = true;
  status.stalled = true;
  await a.tick(450);
  assert.equal(a.state.autoNextCountdown,10);
  status.stalled = false;
  status.position = 50;
  await a.tick(450);
  assert.equal(a.state.autoNextCountdown,0);
  for (const pos of [85,89,94,95,96,97]) {
    status.position = pos;
    await a.tick(450);
  }
  const resolutions = a.calls.filter(([cmd])=>cmd==='resolve_episode');
  assert.equal(resolutions.length,1);
  assert.equal(resolutions[0][1].episode,eps[1]);
});

test('TV: la lista crece con scroll y teclado, la búsqueda alcanza todo el catálogo', async () => {
  const a=setup();
  const list={dataset:{},scrollTop:0,clientHeight:600,scrollHeight:4000,querySelector:()=>null,
    addEventListener(type,handler){this[type]=handler;},
    insertAdjacentHTML(_,html){stage.innerHTML+=html;}};
  const stage={querySelector:s=>s==='.live-list'?list:null,querySelectorAll:()=>[]};
  a.state.section='live';
  a.state.liveChannels=Array.from({length:3000},(_,i)=>({id:String(i),title:'Canal '+i}));
  a.renderLiveTvStage(stage);
  const rows=()=>stage.innerHTML.split('data-ch-idx=').length-1;
  assert.equal(rows(),60);
  list.scrollTop=3300;
  list.scroll();
  assert.equal(rows(),120);
  const target={closest:sel=>sel==='[data-ch-idx]'?{dataset:{chIdx:'119'}}:null};
  list.focusin({target});
  assert.equal(rows(),180);
  list.click({target});
  assert.equal(a.state.liveActiveChannel.title,'Canal 119');
  a.state.liveSearch='Canal 2999';
  a.renderLiveTvStage(stage);
  assert.equal(rows(),1);
  assert.match(stage.innerHTML,/Canal 2999/);
  await flush();
});

test('carteles: solo visibles, sin duplicados, cola de cuatro y claves por tipo',async()=>{
  const pending=[];
  const a=setup({recover_missing_poster:()=>new Promise(r=>pending.push(r))});
  const boxes=['A','A','B','C','D','E','A'].map((title,i)=>({isConnected:true,
    dataset:{pTitle:title,pKind:i===6?'series':'movie'}, querySelector:()=>({})}));
  let visible;
  a.IntersectionObserver=class {constructor(fn){visible=fn;} observe(){} unobserve(){}};
  a.bindRailClicks({querySelectorAll:s=>s==='[data-missing-poster]'?boxes:[]},[]);
  assert.equal(pending.length,0);
  visible(boxes.map(target=>({target,isIntersecting:true})));
  assert.equal(pending.length,4);
  pending[0](null);
  await flush();
  assert.equal(pending.length,5);
  pending[1](null);
  await flush();
  assert.equal(pending.length,6);
  assert.equal(a.calls.at(-1)[1].kind,'series');
  pending.slice(2).forEach(resolve=>resolve(null));
  await flush();
});

test('sin mando no queda sondeo continuo y al conectar se reactiva una sola vez',()=>{
  const a=setup();
  const frames=[];
  a.requestAnimationFrame=fn=>frames.push(fn);
  a.navigator.getGamepads=()=>[];
  a.startGamepadLoop();
  frames.shift()();
  assert.equal(frames.length,0);
  a.navigator.getGamepads=()=>[{connected:true,axes:[],buttons:[]}];
  a.keys.gamepadconnected({});
  a.keys.gamepadconnected({});
  assert.equal(frames.length,1);
  frames.shift()();
  assert.equal(frames.length,1);
  a.navigator.getGamepads=()=>[];
  frames.shift()();
  assert.equal(frames.length,0);
});

test('las partículas se suspenden al reproducir y al ocultar la ventana',()=>{
  const a=setup();
  let frames=0,stops=0;
  a.requestAnimationFrame=()=>++frames;
  a.cancelAnimationFrame=()=>++stops;
  a.window.removeEventListener=()=>{};
  a.elements['atmosphere-canvas']={getContext:()=>({clearRect(){}})};
  a.state.atmosphere='snow';
  a.startAtmosphere();
  a.state.playerOpen=true;
  a.syncAtmosphere();
  assert.equal(stops,1);
  a.state.playerOpen=false;
  a.syncAtmosphere();
  a.document.hidden=true;
  a.keys.visibilitychange();
  assert.equal(frames,2);
  assert.equal(stops,2);
});

test('3.1: una página de Anime tardía no entra en Kids ni bloquea su siguiente lote',async()=>{
  let finish;
  const a=setup({get_section_grid_page:({section})=>section==='anime'
    ?new Promise(r=>finish=r):[[{...item,id:'kids'}],101],get_catalog_view:()=>({hero:[],rows:[]})});
  Object.assign(a.state,{section:'anime',gridTotal:200,gridItems:[item]});
  const old=a.loadMoreSectionGrid();
  a.state.section='kids';
  await a.refreshCatalogView();
  finish([[item],200]);
  await old;
  assert.equal(a.state.gridItems.length,1);
  assert.equal(a.state.gridItems[0].id,'kids');
  assert.equal(a.state.gridTotal,101);
  assert.equal(a.state.gridLoadingMore,false);
});

test('3.1: dos eventos de carga solicitan una sola página y el lote vacío cierra la lista',async()=>{
  const a=setup({get_section_grid_page:()=>[[],500]});
  Object.assign(a.state,{section:'anime',gridTotal:500,gridItems:[item]});
  await Promise.all([a.loadMoreSectionGrid(),a.loadMoreSectionGrid()]);
  await a.loadMoreSectionGrid();
  assert.equal(a.calls.filter(([cmd])=>cmd==='get_section_grid_page').length,1);
  assert.equal(a.state.gridTotal,1);
});

test('3.1: no se repite la verificación nativa cuando ya se completó',async()=>{
  const a=setup({},{supertv_preflight_v1:'1'});
  await a.runFirstLaunchPreflightIfNeeded();
  assert.equal(a.calls.length,0);
});

test('3.1: VideoAPI no abre un episodio después de cerrar la ficha',async()=>{
  let finish;
  const a=setup({resolve_episode:()=>[],check_videoapi_exists:()=>new Promise(r=>finish=r)});
  const target={...series,tmdb_id:123};
  a.state.detailItem=target;
  const play=a.playEpisode(target,eps[0]);
  await flush();
  assert.equal(a.calls.at(-1)[1].episode,1);
  a.closeDetail();
  finish(true);
  await play;
  assert.equal(a.state.playerOpen,false);
  assert.equal(a.opens().length,0);
});

test('fuentes unificadas: si la búsqueda falla se prueba VideoAPI y se informa el resultado',async()=>{
  const a=setup({resolve_playable:()=>Promise.reject('El catálogo no proporcionó una fuente directa'),check_videoapi_exists:()=>false});
  await a.playMediaItem({...item,tmdb_id:77});
  const cmds=a.calls.map(([cmd])=>cmd);
  assert(cmds.includes('check_videoapi_exists'));
  const report=a.calls.find(([cmd])=>cmd==='report_title_health');
  assert(report);
  assert.equal(report[1].ok,false);
});

test('3.1: al cambiar de canal se revoca la transmisión anterior y se conservan cabeceras de la nueva',async()=>{
  const a=setup({resolve_live_channel:()=>({...server('local'),http_headers:{'Accept-Language':'es'}})});
  a.state.section='live';
  a.state.castSession={};
  await a.tuneLiveChannel({...item,kind:'live'});
  assert.equal(a.state.castSession,null);
  assert(a.calls.some(([cmd])=>cmd==='tv_cast_stop_session'));
  assert.equal(a.opens()[0][1].httpHeaders['Accept-Language'],'es');
});

test('3.1: el campo de búsqueda combina catálogo local y remoto sin duplicar el título', async()=>{
  let finish;
  const a=setup({search_catalog:()=>[item],search_remote_catalog:()=>new Promise(r=>finish=r)});
  a.state.modal='search';
  a.elements['modal-root']={querySelectorAll:()=>[]};
  let handle;
  const input=a.elements['global-search-input']={value:'Ray',focus(){},setSelectionRange(){},addEventListener(type,fn){handle=fn;}};
  a.document.activeElement=input;
  a.renderModal();
  handle();
  await a.tick(220);
  assert.equal(a.state.searchPending,true);
  assert.equal(a.state.searchResults.length,1);
  finish([item,{...item,id:'other',source_name:'VideoAPI'}]);
  await flush();
  assert.equal(a.state.searchPending,false);
  assert.equal(a.state.searchResults.length,2);
  assert.match(a.elements['modal-root'].innerHTML,/VideoAPI/);
});

test('Mi Lista desde tarjeta: sincroniza copias y destacado sin abrir ficha ni reconstruir la fila', () => {
  const storage = {};
  const a = setup({}, storage);
  let click;
  const card = {dataset:{itemId:item.id}, addEventListener(type, fn){if(type==='click') click=fn;}};
  const controls = [item.id,item.id,'other'].map(quickList => ({
    dataset:{quickList}, setAttribute(key,value){this[key]=value;}
  }));
  a.document.querySelectorAll = selector => selector==='[data-quick-list]' ? controls : [];
  const hero = a.elements['hero-watchlist'] = {
    dataset:{listId:item.id}, classList:{toggle(){}}, setAttribute(key,value){this[key]=value;}
  };
  a.bindRailClicks({querySelectorAll:s=>s==='[data-item-id]'?[card]:[]},[item]);
  const event = {target:{closest:s=>s==='[data-quick-list]'},stopPropagation(){}};
  click(event);
  assert.equal(a.state.watchlist[0].id,item.id);
  assert.equal(JSON.parse(storage['supertv_watchlist_'+a.state.activeProfileId])[0].id,item.id);
  assert.deepEqual(controls.map(b=>b['aria-pressed']),['true','true',undefined]);
  assert.equal(hero['aria-pressed'],'true');
  assert.match(a.renderGridCardHtml(item),/aria-pressed="true"/);
  click(event);
  assert.equal(a.state.watchlist.length,0);
  assert.equal(hero['aria-pressed'],'false');
  assert.ok(!a.state.detailItem);
  assert.match(a.renderRailHtml('Fila',[item]),/aria-pressed="false"/);
  assert.doesNotMatch(a.renderGridCardHtml({...item,kind:'live'}),/data-quick-list/);
});

test('Mi Lista rápida respeta el límite y revierte si no hay espacio', () => {
  const a = setup();
  a.state.watchlist = Array.from({length:120},(_,i)=>({...item,id:String(i)}));
  a.toggleWatchlist(item,true);
  assert.equal(a.state.watchlist.length,120);
  a.state.watchlist = [];
  a.localStorage.setItem = () => {throw Error('quota');};
  a.toggleWatchlist(item,true);
  assert.equal(a.state.watchlist.length,0);
  assert.match(a.renderGridCardHtml(item),/aria-pressed="false"/);
});

test('Saltar intro: avanza 85 s, aprende el final por serie y lo reutiliza en el siguiente episodio', () => {
  const storage = {};
  const a = setup({}, storage);
  const series = {...item, id: 'serie-1', kind: 'series'};
  a.state.playerOpen = true;
  a.state.playerSeries = series;
  a.state.playerCurrentEpisode = {id: 'e1', title: 'E1', season: 1, episode: 1, stream_url: ''};
  a.state.playerStatus = {...frame(1), position: 20, duration: 1500};
  a.skipIntro();
  const seeks = () => a.calls.filter(([c]) => c === 'mpv_seek').map(([, v]) => ({...v}));
  assert.deepEqual(seeks()[0], {seconds: 105, relative: false});
  assert.equal(JSON.parse(storage['supertv_intro_ends_' + a.state.activeProfileId])['serie-1'], 105);
  a.state.playerCurrentEpisode = {id: 'e2', title: 'E2', season: 1, episode: 2, stream_url: ''};
  a.state.playerStatus = {...frame(2), position: 8, duration: 1500};
  a.skipIntro();
  assert.deepEqual(seeks()[1], {seconds: 105, relative: false});
  a.state.playerIsLive = true;
  a.skipIntro();
  assert.equal(seeks().length, 2);
});

test('Saltar intro: sin reproducción confirmada no muestra ni busca nada', () => {
  const a = setup();
  a.state.playerOpen = true;
  a.state.playerSeries = {...item, kind: 'series'};
  a.state.playerCurrentEpisode = {id: 'e1', title: 'E1', season: 1, episode: 1, stream_url: ''};
  a.updateSkipIntroOverlay({...frame(9), position: 30, duration: 1500});
  assert.equal(a.calls.filter(([c]) => c === 'mpv_seek').length, 0);
});

test('Retardo de subtítulos: se recuerda por título y se borra al volver a cero', () => {
  const storage = {};
  const a = setup({}, storage);
  const key = 'supertv_sub_delays_' + a.state.activeProfileId;
  a.state.playerCurrentItem = item;
  a.state.playerSubDelay = 1.5;
  a.rememberSubDelay();
  assert.equal(JSON.parse(storage[key]).movie, 1.5);
  a.state.playerSubDelay = 0;
  a.rememberSubDelay();
  assert.equal(JSON.parse(storage[key]).movie, undefined);
  a.applyRememberedSubDelay();
  assert.equal(a.calls.filter(([c]) => c === 'mpv_set_sub_delay').length, 0);
});

test('Recordatorios EPG: alternar, ignorar pasados y avisar al empezar', () => {
  const storage = {};
  const a = setup({}, storage);
  const key = 'supertv_reminders_' + a.state.activeProfileId;
  const now = Math.floor(Date.now() / 1000);
  const hit = {channel_key: 'cnn', title: 'Noticias', start_ts: now + 3600, end_ts: now + 7200, is_live_now: false};
  a.toggleEpgReminder(hit);
  assert.equal(JSON.parse(storage[key]).length, 1);
  assert.match(a.renderSearchLiveStrip(), /^$/);
  a.toggleEpgReminder(hit);
  assert.equal(JSON.parse(storage[key]).length, 0);
  a.toggleEpgReminder({...hit, start_ts: now - 60});
  assert.equal(JSON.parse(storage[key]).length, 0);
  const appended = [];
  const fake = () => ({setAttribute(){}, querySelector: () => ({addEventListener(){}}), remove(){}, set innerHTML(v) { this.html = v; }});
  a.document.createElement = fake;
  a.document.body.appendChild = el => appended.push(el);
  storage[key] = JSON.stringify([{channel_key: 'cnn', title: 'Noticias', start_ts: now + 30}, {channel_key: 'hbo', title: 'Película', start_ts: now + 3600}]);
  a.checkEpgReminders();
  assert.equal(appended.length, 1);
  assert.match(appended[0].html, /Noticias/);
  assert.deepEqual(JSON.parse(storage[key]).map(r => r.channel_key), ['hbo']);
});

test('Informe de diagnóstico: oculta enlaces y credenciales', () => {
  const a = setup();
  assert.equal(a.sanitizeDiag('fallo en https://srv.example/live/u/p/1.ts?token=abc'), 'fallo en [url]');
  assert.equal(a.sanitizeDiag('user=juan password=secreto'), 'user=[oculto] password=[oculto]');
  a.state.playerError = 'No abre http://host/x?username=a&password=b';
  const report = a.buildDiagnosticReport();
  assert.doesNotMatch(report, /http|password=b/);
  assert.match(report, /Último error: No abre \[url\]/);
});

test('perfil infantil: solo títulos infantiles, sin TV en vivo y dock reducido', async () => {
  const a = setup();
  Object.assign(a.state, { profiles: [{ id: 'k', name: 'Peques', kids: true }, { id: 'p', name: 'Adulto' }], activeProfileId: 'k' });
  assert.equal(a.isKidsProfile(), true);
  assert.equal(a.allowedForProfile({ ...item, is_kids: true }), true);
  assert.equal(a.allowedForProfile({ ...item, is_kids: false }), false);
  assert.equal(a.allowedForProfile({ ...item, kind: 'live', is_kids: true }), false);
  assert.deepEqual([...a.visibleDockItems().map(d => d.id)].sort(), ['history', 'kids']);
  await a.openDetail({ ...item, is_kids: false });
  assert.equal(a.state.detailItem, null);
  a.state.section = 'movies';
  await a.applyKidsMode(false);
  assert.equal(a.state.section, 'kids');
  a.state.activeProfileId = 'p';
  assert.equal(a.allowedForProfile({ ...item, kind: 'live' }), true);
  assert(a.visibleDockItems().length > 2);
});

test('copia cifrada: ida y vuelta con contraseña y rechazo con la incorrecta', async () => {
  const a = setup();
  const plain = JSON.stringify({ profiles: [{ id: 'p1', name: 'Ana' }], secret: 'token-de-prueba' });
  const box = await a.encryptBackup(plain, 'clave-segura');
  assert.equal(a.isEncryptedBackup(box), true);
  assert(!JSON.stringify(box).includes('token-de-prueba'));
  assert.equal(await a.decryptBackup(box, 'clave-segura'), plain);
  await assert.rejects(a.decryptBackup(box, 'otra-clave'));
  assert.equal(a.isEncryptedBackup({ ...box, iterations: 10 }), false);
  assert.equal(a.isEncryptedBackup({ profiles: [] }), false);
});

test('PIN: hash estable, distinto por perfil y sin guardar el PIN', async () => {
  const a = setup();
  const h1 = await a.hashPin('1234', 'p1');
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.equal(await a.hashPin('1234', 'p1'), h1);
  assert.notEqual(await a.hashPin('1234', 'p2'), h1);
  assert(!h1.includes('1234'));
});

test('fuentes: ordena por latencia medida y resume la salud', () => {
  const a = setup();
  const s = ['lenta', 'caida', 'rapida', 'sin-medir'].map(server);
  a.serverProbes.set('lenta', { ok: true, ms: 900 });
  a.serverProbes.set('caida', { ok: false, ms: null });
  a.serverProbes.set('rapida', { ok: true, ms: 120 });
  assert.deepEqual([...a.sortServersByProbe(s).map(x => x.stream_url)], ['rapida', 'lenta', 'sin-medir', 'caida']);
  const html = a.sourceHealthHtml(s);
  assert.match(html, /source-health warn/);
  assert.match(html, /2\/3 responden · mejor 120 ms/);
});

test('grabación en vivo: un cambio de canal cierra la grabación anterior', async () => {
  const a = setup({ mpv_status: () => frame(1), mpv_record: ({ title }) => (title ? 'C:/v/Grabacion.ts' : null) });
  a.state.section = 'live';
  await a.tuneLiveChannel({ id: 'a', title: 'A' });
  await a.tick(80);
  await a.startLiveRecording();
  assert.deepEqual([...a.calls.filter(([c]) => c === 'mpv_record').map(([, v]) => v.title)], ['A']);
  await a.tuneLiveChannel({ id: 'b', title: 'B' });
  await flush();
  assert.deepEqual([...a.calls.filter(([c]) => c === 'mpv_record').map(([, v]) => v.title)], ['A', null]);
});

test('recomendaciones: se piden con el historial y se descartan si cambia el perfil', async () => {
  let release;
  const rows = [{ seed_id: 'movie', seed_title: 'Ray Gunn', items: [{ ...item, id: 'r1' }] }];
  const a = setup({ get_recommendations: () => new Promise(r => { release = r; }) });
  Object.assign(a.state, { activeProfileId: 'p1', history: [item, { ...item, id: 'live1', kind: 'live' }], watchlist: [{ ...item, id: 'w1' }] });
  const pendingLoad = a.loadRecommendations();
  const [, args] = a.calls.find(([c]) => c === 'get_recommendations');
  assert.deepEqual([...args.seeds.map(s => s.id)], ['movie']);
  assert.deepEqual([...args.excludeIds], ['movie', 'live1', 'w1']);
  a.state.activeProfileId = 'p2';
  release(rows);
  await pendingLoad;
  assert.equal(a.recoState().recoRows.length, 0);
  a.state.activeProfileId = 'p1';
  const second = a.loadRecommendations();
  release(rows);
  await second;
  assert.equal(a.recoState().recoProfile, 'p1');
  assert.equal(a.recoState().recoRows.length, 1);
});

test('errores: los fallos internos se muestran con texto claro y los del servidor se conservan', () => {
  const a = setup();
  assert.equal(a.friendlyError(new TypeError("Cannot read properties of null (reading 'stream_url')"), 'No se pudo abrir.'), 'No se pudo abrir.');
  assert.equal(a.friendlyError("TypeError: x is undefined", 'Falló.'), 'Falló.');
  assert.equal(a.friendlyError('El servidor rechazó la descarga (HTTP 403)', 'Falló.'), 'El servidor rechazó la descarga (HTTP 403)');
  assert.equal(a.friendlyError(null, 'Falló.'), 'Falló.');
  assert(a.friendlyError('x'.repeat(400), 'f').length <= 180);
});

test('iniciales y color estable para canales y personas sin imagen', () => {
  const a = setup();
  assert.equal(a.initials('Canal 5 HD'), 'C5');
  assert.equal(a.initials('ESPN'), 'ES');
  assert.equal(a.initials('Ana Ruiz'), 'AR');
  assert.equal(a.nameHue('Canal 5'), a.nameHue('Canal 5'));
  assert(a.nameHue('Canal 5') >= 0 && a.nameHue('Canal 5') < 360);
});

test('infantil: filtra búsqueda en fila, destacados y listas sin borrar lo que no se muestra', async () => {
  const kids = {...item,id:'k',title:'Ray infantil',is_kids:true};
  const a = setup();
  const root = a.elements['modal-root'] = {querySelectorAll:()=>[]};
  const stage = a.elements.stage = {querySelectorAll:()=>[]};
  Object.assign(a.state, {loading:false, profiles:[{id:'k',kids:true}],activeProfileId:'k',
    section:'history',history:[item,kids],watchlist:[item,kids],modal:'search',
    searchQuery:'Ray',searchRowItems:[item,kids],searchModalTitle:'Fila',searchResults:[item,kids]});
  a.renderModal();
  assert.doesNotMatch(root.innerHTML,/Ray Gunn/);
  assert.equal(root.innerHTML.match(/data-search-id="k"/g).length,1);
  assert.equal(a.visibleHeroItems({hero:[item,kids]})[0].id,'k');
  assert.equal(a.renderGridCardHtml(item),'');
  a.renderStage();
  assert.match(stage.innerHTML,/Ray infantil/);
  assert.doesNotMatch(stage.innerHTML,/Ray Gunn/);
  a.clearHistory();
  assert.deepEqual([...a.state.history].map(i=>i.id),['movie']);
  assert.equal(a.state.watchlist.length,2);
});

test('búsqueda: filtro local, volver a la misma fila y recuperar el foco y scroll',async()=>{
  const a=setup({get_detail_meta:pending});
  let click,filter,focused=false;
  const card={dataset:{searchId:item.id},addEventListener(_,fn){click=fn;},focus(){focused=true;}};
  const movie={dataset:{searchKind:'movie'},addEventListener(_,fn){filter=fn;},focus(){}};
  const grid={scrollTop:325};
  a.document.querySelector=s=>s==='.search-grid-5'?grid:null;
  a.document.querySelectorAll=s=>s==='[data-search-id]'?[card]:[];
  const root=a.elements['modal-root']={querySelectorAll:s=>s==='[data-search-kind]'?[movie]:a.document.querySelectorAll(s)};
  a.state.section='history';
  await a.openRowExplorer('Mi Lista',[item,{...item,id:'tv',title:'Serie oculta',kind:'series'}]);
  filter();
  assert.doesNotMatch(root.innerHTML,/Serie oculta/);
  assert.equal(a.calls.length,0);
  click();
  grid.scrollTop=0;
  await a.closeDetail();
  assert.equal(a.state.searchModalTitle,'Mi Lista');
  assert.equal(grid.scrollTop,325);
  assert.equal(focused,true);
  assert.match(root.innerHTML,/data-search-kind="movie" aria-pressed="true"/);
  assert.doesNotMatch(root.innerHTML,/Serie oculta/);
});

test('búsqueda: una respuesta de otra fila con el mismo nombre se descarta',async()=>{
  let resolveFirst, count=0;
  const a=setup({get_row_items_full:()=>++count===1?new Promise(r=>resolveFirst=r):[item]});
  const first=a.openRowExplorer('Destacados',[]);
  await a.openRowExplorer('Destacados',[]);
  resolveFirst([{...item,id:'anterior'}]);
  await first;
  assert.equal(a.state.searchRowItems[0].id,item.id);
});

test('silencio y teclado respetan la ganancia elegida y sincronizan los controles',()=>{
  const a=setup();
  const muted=a.elements['p-mute']={dataset:{},setAttribute(k,v){this[k]=v;}};
  const vol=a.elements['p-vol']={matches:()=>false};
  const lbl=a.elements['p-vol-lbl']={};
  a.state.playerOpen=true;
  const st=a.state.playerStatus={volume:38,muted:false};
  a.keys.keydown({key:'m'});
  assert.equal(a.calls.at(-1)[0],'mpv_set_mute');
  assert.equal(a.calls.at(-1)[1].muted,true);
  st.muted=true;
  a.updatePlayerHudLive(st);
  assert.equal(muted['aria-pressed'],'true');
  assert.equal(vol.value,'38');
  assert.equal(lbl.textContent,'38%');
  a.keys.keydown({key:'m'});
  assert.equal(a.calls.at(-1)[1].muted,false);
  assert.equal(a.calls.some(([cmd])=>cmd==='mpv_set_volume'),false);
  a.setPlayerVolume(42);
  assert.equal(a.calls.at(-2)[1].volume,42);
  assert.equal(a.calls.at(-1)[1].muted,false);
});

test('catálogo bloqueado: oculta la sección anterior, permite reintentar y libera la paginación',async()=>{
  let blocked=true;
  const a=setup({get_catalog_view:()=>blocked?pending():{hero:[],rows:[]},get_section_grid_page:()=>blocked?pending():[[item],2]});
  const stage=a.elements.stage={querySelectorAll:()=>[]};
  Object.assign(a.state,{section:'anime',loading:false,snapshot:{hero:[],rows:[]},gridItems:[{...item,title:'Anterior'}],gridTotal:5});
  const waiting=a.refreshCatalogView();
  await a.tick(12000);
  await waiting;
  assert.match(stage.innerHTML,/catalog-retry/);
  assert.doesNotMatch(stage.innerHTML,/Anterior/);
  blocked=false;
  await a.refreshCatalogView();
  assert.match(stage.innerHTML,/Ray Gunn/);
  blocked=true;
  const next=a.loadMoreSectionGrid();
  await a.tick(12000);
  await next;
  assert.equal(a.state.gridLoadingMore,false);
  assert.equal(a.state.gridItems.length,1);
});

test('Seguir viendo inicia la URL guardada sin esperar la lista y recupera el episodio siguiente',async()=>{
  let finish,click;
  const a=setup({get_series_episodes:()=>new Promise(r=>finish=r)});
  const saved={...series,_lastEpisode:eps[1],_lastServer:server('https://example.invalid/ep2')};
  Object.assign(a.state,{loading:false,section:'home',snapshot:{hero:[],rows:[]},watchProgress:[{
    item_id:series.id,title:series.title,item_json:JSON.stringify(saved),position_sec:130,duration_sec:3200,
  }]});
  const card={dataset:{resumeId:series.id},addEventListener(type,fn){if(type==='click')click=fn;}};
  a.elements.stage={querySelectorAll:sel=>sel==='[data-resume-id]'?[card]:[]};
  a.renderStage();
  await click();
  assert.equal(a.opens().length,1);
  assert.equal(a.opens()[0][1].startSec,130);
  a.openEpisodePicker();
  assert.match(a.episodePickerHtml(),/Cargando episodios/);
  assert.equal(a.calls.filter(([c])=>c==='get_series_episodes').length,1);
  finish(eps);
  await flush();
  assert.equal(a.getNextEpisode().id,eps[2].id);
  assert.match(a.episodePickerHtml(),/data-player-episode="1" aria-current="true"/);
  assert.equal(a.opens().length,1);
});

test('al reanudar sin URL no se heredan capítulos de una ficha anterior y se conserva la lista al cambiar de temporada',async()=>{
  const a=detail();
  a.state.detailEpisodes=[{...eps[0],title:'Ajeno'}];
  await a.playEpisode(series,eps[1],120);
  await flush();
  assert.equal(a.state.playerEpisodeList.length,3);
  assert.equal(a.getNextEpisode().season,2);
  await a.playEpisode(series,eps[2]);
  assert.equal(a.state.playerCurrentEpisode.season,2);
  assert.equal(a.state.playerEpisodeList[0].title,'E1');
  assert.equal(a.calls.filter(([cmd])=>cmd==='get_series_episodes').length,1);
  assert.equal(a.getNextEpisode(),null);
});

test('lista tardía de una sesión cerrada no contamina otra serie ni interrumpe el vídeo',async()=>{
  let resolve;
  const a=detail({get_series_episodes:()=>new Promise(r=>resolve=r)});
  await a.playEpisode(series,eps[0]);
  await a.closeFullscreenPlayer();
  const other={...series,id:'otro'};
  Object.assign(a.state,{playerOpen:true,playerEpisodeList:[],playerSeries:other});
  resolve(eps);
  await flush();
  assert.equal(a.state.playerEpisodeList.length,0);
  assert.equal(a.opens().length,1);
});

test('si falla la lista, permite reintentar sin reabrir el stream ni insertar HTML del proveedor',async()=>{
  let count=0;
  const a=detail({get_series_episodes:()=>++count===1?Promise.reject('offline'):[{...eps[0],title:'<img src=x>'}]});
  await a.playEpisode(series,eps[0]);
  await flush();
  assert.match(a.episodePickerHtml(),/episode-retry/);
  await a.hydratePlayerEpisodes();
  assert.match(a.episodePickerHtml(),/&lt;img src=x&gt;/);
  assert.equal(a.opens().length,1);
  assert.equal(a.state.playerError,null);
});

test('avance automático por perfil cancela la cuenta atrás y la precarga, pero N sigue disponible',async()=>{
  const a=detail();
  const id=a.state.activeProfileId;
  a.state.profiles.push({id:'segundo',name:'Otro'});
  a.state.autoNextCountdown=8;
  a.toggleAutoNext();
  assert.equal(a.state.autoNextCountdown,0);
  a.selectProfile('segundo');
  assert.equal(a.state.autoNextEnabled,true);
  a.selectProfile(id);
  assert.equal(a.state.autoNextEnabled,false);
  Object.assign(a.state,{detailItem:series,detailEpisodes:eps});
  await a.playEpisode(series,eps[0]);
  assert.ok(!a.calls.some(([cmd])=>cmd==='prefetch_episode_servers'));
  a.advanceNextEpisode({...frame(1),position:90,duration:100},89);
  assert.equal(a.state.autoNextCountdown,0);
  a.keys.keydown({key:'n'});
  await flush();
  assert.equal(a.state.playerCurrentEpisode.id,eps[1].id);
  assert.equal(a.opens().length,2);
});

test('agrupar versiones conserva remakes y tipos, Top 10 cuenta una sola versión',()=>{
  const a=setup();
  const x={...item,year:2025,rating:'7,2'};
  const rows=[x,{...x,id:'b',source_name:'Otra',rating:'9'}, {...x,id:'c',year:2020}, {...x,id:'d',kind:'series'}];
  assert.deepEqual(Array.from(a.groupTitles(rows),g=>g.length),[2,1,1]);
  assert.deepEqual(Array.from(a.ratingList(rows),i=>i.id),['b','c','d']);
});

test('filtros combinados exigen reproducción reciente de la fuente exacta',()=>{
  const a=setup();
  Object.assign(a.facets,{year:'2026',rating:'7',played:'on'});
  const x={...item,year:2026,rating:'7,2'};
  assert.ok(a.matchesFacets(x,{movie:Date.now()}));
  assert.ok(!a.matchesFacets(x,{movie:Date.now()-8*86400000}));
  assert.ok(!a.matchesFacets({...x,id:'b'},{movie:Date.now()}));
  assert.ok(!a.matchesFacets({...x,rating:6},{movie:Date.now()}));
});

test('historial de búsquedas voluntario, limitado y separado por perfil',()=>{
  const a=setup();
  a.state.searchQuery='Ray Gunn';
  a.rememberSearch();
  a.prefs().remember='on';
  assert.equal(a.recentQueries().length,0);
  for(let i=0;i<10;i++){a.state.searchQuery='Título '+i;a.rememberSearch();}
  a.rememberSearch();
  assert.equal(a.recentQueries().length,8);
  assert.equal(a.recentQueries()[0],'Título 9');
  a.state.activeProfileId='otro';
  assert.equal(a.recentQueries().length,0);
});

async function toolsPlayer(mock={}){
  const a=setup({mpv_status:()=>({...frame(1),position:38,duration:300}),...mock});
  a.state.playerCurrentItem=item;
  await a.openFullscreenPlayer({title:'T',servers:['a','b'].map(server)});
  await a.tick(450);
  return a;
}

test('marcas sin duplicados y temporizador cancelado al salir',async()=>{
  const a=await toolsPlayer();
  a.changeScene();a.changeScene();
  assert.deepEqual([...a.sceneMarks()],[38]);
  a.changeScene(38);
  assert.equal(a.sceneMarks().length,0);
  a.setSleep(15);
  assert.ok(a.sleep()>0);
  await a.closeFullscreenPlayer();
  assert.equal(a.sleep(),0);
  await a.openFullscreenPlayer({title:'Otro',servers:[server('c')]});
  await a.tick(900000);
  assert.ok(a.state.playerOpen);
});

test('búfer adaptativo ante corte y servidor alternativo conservando el punto',async()=>{
  const a=await toolsPlayer();
  a.prefs().adaptive='on';
  a.state.bufferProfile='balanced';
  const check=a.monitorStalls(), st={playing:true,stalled:true};
  check(st,1000);check(st,4000);
  assert.ok(a.calls.some(([c,p])=>c==='mpv_set_buffer_profile'&&p.profile==='stable'));
  check(st,17000);await flush();
  assert.equal(a.opens().length,2);
  assert.equal(a.opens()[1][1].startSec,38);
});

test('preferencia de audio por idioma base y subtítulos desactivados una vez',async()=>{
  const a=await toolsPlayer();
  Object.assign(a.prefs(),{audio:'es',sub:'off'});
  const st={audio_tracks:[{lang:'es-MX',id:8}],sub_tracks:[{lang:'eng',id:5}]};
  a.languageDefaults(st);a.languageDefaults(st);
  assert.deepEqual(a.calls.filter(([c])=>c==='mpv_set_audio'||c==='mpv_set_sub').map(([,p])=>p.id),[8,0]);
});

test('el mando ignora órdenes con controles bloqueados o menú abierto',async()=>{
  const a=await toolsPlayer();
  a.toggleControlLock();a.mobileAction('back');a.toggleControlLock();
  a.state.modal='player_settings';a.mobileAction('back');a.state.modal=null;
  a.mobileAction('forward');
  assert.deepEqual(a.calls.filter(([c])=>c==='mpv_seek').map(([,p])=>p.seconds),[10]);
});

test('cancelar durante la vinculación espera al inicio pendiente y cierra el mando',async()=>{
  let finish;
  const a=setup({mobile_start:()=>new Promise(resolve=>finish=resolve)});
  a.beginPair();await flush();
  a.stopMobile();
  assert.equal(a.calls.filter(([c])=>c==='mobile_stop').length,0);
  finish('url');await flush();
  assert.equal(a.calls.filter(([c])=>c==='mobile_stop').length,1);
});

test('TV agrupa por nombre y grupo priorizando canal sano o activo',()=>{
  const a=setup();
  const ch={kind:'live',id:'x',title:'CNN',group:'Noticias'};
  a.state.liveChannels=[ch,{...ch,id:'y'},{...ch,id:'z',group:'Otro'}];
  a.state.liveDeadIds.add('x');a.state.liveHideDead=false;
  a.prefs().duplicate='on';
  assert.deepEqual(Array.from(a.getFilteredLiveChannels(),i=>i.id),['y','z']);
  a.state.liveActiveChannel=ch;
  assert.deepEqual(Array.from(a.getFilteredLiveChannels(),i=>i.id),['x','z']);
});

test('grabación semanal salta semanas perdidas y conserva duración',()=>{
  const a=setup();
  const r={record:true,start_ts:1700000000,end_ts:1700001800,repeatDays:7};
  const now=(r.start_ts+9*86400)*1000;
  const next=a.recurringReminder(r,now);
  assert.ok(next.start_ts*1000>now);
  assert.equal(next.end_ts-next.start_ts,1800);
  assert.equal(new Date(next.start_ts*1000).getDay(),new Date(r.start_ts*1000).getDay());
  assert.equal(a.recurringReminder({...r,record:false},now),null);
});

test('biblioteca local rechaza URL, rutas de red y archivos ajenos',async()=>{
  const a=setup();
  a.addLocalVideos(['C:/clip.MP4','C:/clip.MP4','//share/movie.mp4','https://example.org/t.mp4','D:/test.exe']);
  await flush();
  assert.deepEqual([...a.files()],['C:/clip.MP4']);
});

test('retroceso al reanudar no descarta una posición válida menor a 20 segundos',async()=>{
  const a=setup({get_item_watch_progress:()=>({position_sec:32,duration_sec:500})});
  a.prefs().rewind='20';
  await a.playMediaItem(item);
  assert.equal(a.opens()[0][1].startSec,12);
});

test('canal anterior omite una sintonización que no llegó a presentar vídeo', async()=>{
  const a=setup({mpv_status:()=>frame(1)});
  a.state.section='live';
  await a.tuneLiveChannel({id:'a',title:'A'});
  await a.tick(80);
  await a.tuneLiveChannel({id:'b',title:'B'});
  await a.tick(80);
  await a.tuneLiveChannel({id:'c',title:'C'});
  assert.equal(a.previousLiveChannel()?.id,'a');
});

test('tiempo visto excluye saltos, pausas y esperas de búfer',async()=>{
  const a=await toolsPlayer();
  const st={...frame(1),position:39};
  a.accountPlayback(st,38);
  a.accountPlayback(st,1);
  a.accountPlayback({...st,playing:false},38);
  a.accountPlayback({...st,buffering:true},38);
  a.flushWatchTime();
  assert.deepEqual(Object.values(a.readProfileMap('watch_time')),[1]);
});

test('cambio de perfil descarta descargas futuras, vídeos locales y preferencias ajenas',async()=>{
  const a=detail();
  a.state.profiles.push({id:'segundo',name:'Otro'});
  a.prefs().audio='en';
  a.addLocalVideos(['C:/clip.mp4']);
  Object.assign(a.state,{playerCurrentItem:item,playerServerIdx:0,playerServers:[server('https://example.org/local.mp4')]});
  a.scheduleDownload(Date.now()+30000);
  assert.ok(a.planned());
  a.selectProfile('segundo');
  await flush();
  assert.equal(a.planned(),null);
  assert.equal(a.files().length,0);
  assert.equal(a.prefs().audio,'');
  assert.ok(!a.calls.some(([c])=>c==='start_resumable_download'));
});

test('perfil infantil no conserva búsquedas ni acepta vídeos de disco',async()=>{
  const a=setup();
  a.state.profiles=[{id:a.state.activeProfileId,kids:true}];
  a.prefs().remember='on';
  a.state.searchQuery='Título';
  a.rememberSearch();
  a.addLocalVideos(['C:/clip.mp4']);
  a.state.profiles[0].kids=false;
  assert.equal(a.recentQueries().length,0);
  assert.equal(a.files().length,0);
});

function downloadSession(mock={}){
  const files=[];
  const a=detail({
    get_download_progress:()=>({active:false}),
    list_offline_downloads:()=>files,
    resolve_episode:({episode})=>[server('https://example.invalid/video.m3u8'),
      {...server('https://example.invalid/'+episode.id+'.mp4'),http_headers:{Referer:'https://example.invalid'}}],
    ...mock
  });
  return Object.assign(a,{filesDb:files,starts:()=>a.calls.filter(([c])=>c==='start_resumable_download').map(([,x])=>x)});
}
test('temporada en cola omite duplicados y archivos existentes, respeta el turno y los headers',async()=>{
  let active=false;
  const a=downloadSession({get_download_progress:()=>({active,total_mb:10,percent:31})});
  a.filesDb.push({id:'series_ep_1',status:'completed'});
  a.enqueueEpisodes(series,eps);
  a.enqueueEpisodes(series,eps);
  await flush();
  assert.deepEqual(a.starts().map(x=>x.id),['series_ep_2']);
  assert.equal(a.starts()[0].url,'https://example.invalid/2.mp4');
  assert.equal(a.starts()[0].httpHeaders.Referer,'https://example.invalid');
  active=true;
  await a.tick(1500);
  assert.equal(a.starts().length,1);
  active=false;
  a.filesDb.push({id:'series_ep_2',status:'completed'});
  await a.tick(1500);
  assert.deepEqual(a.starts().map(x=>x.id),['series_ep_2','series_ep_3']);
  assert.equal(a.opens().length,0);
  assert.equal(a.state.history.length,0);
});
test('vaciar la cola mientras se resuelve el episodio impide el inicio tardío',async()=>{
  let release;
  const a=downloadSession({resolve_episode:()=>new Promise(r=>release=r)});
  a.enqueueEpisodes(series,eps);
  await flush();
  a.clearEpisodeQueue();
  release([server('https://example.invalid/1.mp4')]);
  await flush();
  await a.tick(1500);
  assert.equal(a.starts().length,0);
});
test('respeta un archivo en curso, descarta DASH y descarga HLS cuando no hay archivo directo',async()=>{
  let active=true;
  const a=downloadSession({get_download_progress:()=>({active}),resolve_episode:()=>[
    server('https://example.invalid/v.mpd'),server('https://example.invalid/main.M3U8?token=test')]});
  a.enqueueEpisodes(series,[eps[0]]);
  await flush();
  assert.ok(!a.calls.some(([c])=>c==='resolve_episode'));
  active=false;
  await a.tick(1500);
  assert.equal(a.starts().length,1);
  assert.match(a.starts()[0].url,/main\.M3U8/);
  assert.equal(a.episodeJobs.length,0);
});
test('la cola prefiere un archivo directo antes que una lista HLS y no descarga solo DASH',async()=>{
  const a=downloadSession({resolve_episode:()=>[
    server('https://example.invalid/hls/index.m3u8'),server('https://example.invalid/movie.mp4')]});
  a.enqueueEpisodes(series,[eps[0]]);
  await flush();
  await a.tick(1500);
  assert.equal(a.starts()[0].url,'https://example.invalid/movie.mp4');
  const b=downloadSession({resolve_episode:()=>[server('https://example.invalid/v.mpd'),server('http://127.0.0.1:9/x.m3u8')]});
  b.enqueueEpisodes(series,[eps[0]]);
  await flush();
  await b.tick(1500);
  assert.equal(b.starts().length,0);
});
test('pausar el archivo frena el resto de la temporada',async()=>{
  const a=downloadSession();
  a.enqueueEpisodes(series,eps);
  await flush();
  a.filesDb.push({id:'series_ep_1',status:'paused'});
  await a.tick(1500);
  await a.tick(1500);
  assert.equal(a.starts().length,1);
  assert.equal(a.episodeJobs.length,2);
});
test('la ficha muestra descargas solo de la temporada visible y las bloquea para niños',async()=>{
  const a=detail();
  await a.openDetail(series);
  const html=a.elements['detail-root'].innerHTML;
  assert.match(html,/id="queue-season"/);
  assert.equal((html.match(/data-queue-ep=/g)||[]).length,2);
  assert.doesNotMatch(html,/data-queue-ep="series_ep_3"/);
  a.state.profiles=[{id:a.state.activeProfileId,kids:true}];
  a.enqueueEpisodes(series,eps);
  assert.equal(a.episodeJobs.length,0);
});
test('al cambiar de perfil se vacía la cola de episodios en espera',async()=>{
  const a=downloadSession({get_download_progress:()=>({active:true})});
  a.state.profiles.push({id:'otro',name:'Otro'});
  a.enqueueEpisodes(series,eps);
  await flush();
  a.selectProfile('otro');
  await a.tick(1500);
  assert.equal(a.episodeJobs.length,0);
  assert.equal(a.starts().length,0);
});

test('reinicio restaura pendientes por perfil sin URL ni cabeceras y renueva las fuentes al continuar',async()=>{
  const storage={};
  const first=setup({get_download_progress:()=>({active:true})},storage);
  first.enqueueEpisodes({...series,http_headers:{Authorization:'secreto'},stream_url:'https://local.invalid/data'},
    eps.map(ep=>({...ep,stream_url:'https://local.invalid/old'})));
  await flush();
  const key='supertv_queue_v1_'+first.state.activeProfileId;
  assert.equal(JSON.parse(storage[key]).length,3);
  assert.doesNotMatch(storage[key],/secreto|https:|stream_url|http_headers/);
  const a=setup({get_download_progress:()=>({active:false}),list_offline_downloads:()=>[],
    get_series_episodes:()=>eps,resolve_episode:()=>[server('https://example.invalid/new.mp4')]},storage);
  a.restoreEpisodeQueue();
  assert.equal(a.episodeJobs.length,3);
  assert.equal(a.calls.length,0);
  const hold={};
  a.bindQueue({querySelectorAll:s=>s==='[data-queue-hold]'?[hold]:[]});
  hold.onclick();
  await flush();
  assert.equal(a.calls.find(([cmd])=>cmd==='start_resumable_download')[1].url,'https://example.invalid/new.mp4');
  assert.equal(a.calls.filter(([cmd])=>cmd==='get_series_episodes').length,1);
});

test('solo se guardan identificadores sin enlaces y no se restaura la cola de otro perfil',async()=>{
  const storage={};
  const a=setup({get_download_progress:()=>({active:true})},storage);
  a.enqueueEpisodes(series,[{...eps[0],id:'https://example.invalid/secret'}]);
  await flush();
  assert.doesNotMatch(JSON.stringify(storage),/secret/);
  a.enqueueEpisodes(series,eps);
  a.clearEpisodeQueue();
  a.enqueueEpisodes(series,eps);
  await flush();
  const b=setup({},storage);
  b.state.activeProfileId='otro';
  b.restoreEpisodeQueue();
  assert.equal(b.episodeJobs.length,0);
});

test('episodios vistos separados por temporada y perfil, con desmarcado individual',()=>{
  const a=setup();
  a.markEpisodePlayed(series,eps[0],true);
  const key=a.episodeWatchKey(series,eps[0]);
  assert.equal(a.readProfileMap('seen_episodes')[key],true);
  assert.equal(a.readProfileMap('seen_episodes')[a.episodeWatchKey(series,eps[2])],undefined);
  a.markEpisodePlayed(series,eps[0],false);
  assert.equal(a.readProfileMap('seen_episodes')[key],undefined);
  a.markEpisodePlayed(series,eps[0],true);
  a.state.activeProfileId='otro';
  assert.equal(a.readProfileMap('seen_episodes')[key],undefined);
});

test('reloj congelado sin señal de búfer cambia de servidor, pero una pausa no',async()=>{
  const a=await toolsPlayer();
  const check=a.monitorStalls();
  const st={playing:true,position:38,duration:500};
  check(st,1000);
  check({...st,playing:false},17000);
  check(st,19000);
  assert.equal(a.opens().length,1);
  check(st,35000);
  await flush();
  assert.equal(a.opens().length,2);
  assert.equal(a.opens()[1][1].startSec,38);
});

test('mejoras: idioma y subtítulos se recuerdan por serie y vuelven en el siguiente episodio', () => {
  const a = setup();
  a.state.playerSeries = { id: 'serie-1', kind: 'series', title: 'S' };
  a.state.playerStatus = {
    audio_tracks: [{ id: 1, lang: 'spa', title: 'Latino', selected: true }, { id: 2, lang: 'eng', title: 'English', selected: false }],
    sub_tracks: [{ id: 5, lang: 'en', title: 'English', selected: false }],
  };
  a.rememberTrackChoice('audio', 2);
  a.rememberTrackChoice('sub', 0);
  // Next episode: same languages, different track ids.
  const audio = [{ id: 7, lang: 'eng-US', title: '', selected: false }, { id: 8, lang: 'spa', title: '', selected: true }];
  assert.equal(a.savedTrackChoice('audio', audio), 7);
  assert.equal(a.savedTrackChoice('sub', [{ id: 3, lang: 'en', title: '', selected: true }]), 0);
  a.state.playerSeries = { id: 'otra', kind: 'series', title: 'O' };
  assert.equal(a.savedTrackChoice('audio', audio), null);
});

test('mejoras: los créditos se aprenden por serie solo dentro de un margen razonable', () => {
  const a = setup();
  a.state.playerSeries = { id: 'serie-1', kind: 'series', title: 'S' };
  a.state.playerStatus = { duration: 2400, position: 2310 };
  a.learnCreditsLength();
  assert.equal(a.learnedCreditsLength('serie-1'), 90);
  a.state.playerStatus = { duration: 2400, position: 1200 };
  a.learnCreditsLength();
  assert.equal(a.learnedCreditsLength('serie-1'), 90, 'saltar a mitad de episodio no cambia lo aprendido');
});

test('mejoras: filtros por categoría, década, nota y fuentes que funcionan', () => {
  const a = setup();
  a.state.section = 'movies';
  const m = (id, year, rating) => ({ id, kind: 'movie', title: id, year: String(year), rating: String(rating) });
  const rows = [
    { title: 'Acción', items: [m('a', 2021, 7.5), m('b', 2012, 8.1), m('c', 1995, 6.0)] },
    { title: 'Drama', items: [m('d', 2023, 8.4), m('a', 2021, 7.5)] },
  ];
  a.catalogFilters.movies = { cat: '', decade: '2020', rating: 0, working: false };
  assert.deepEqual([...a.filteredCatalog(rows)].map(i => i.id), ['a', 'd']);
  a.catalogFilters.movies = { cat: 'Acción', decade: '', rating: 7, working: false };
  assert.deepEqual([...a.filteredCatalog(rows)].map(i => i.id), ['a', 'b']);
  a.catalogFilters.movies = { cat: '', decade: 'old', rating: 0, working: false };
  assert.deepEqual([...a.filteredCatalog(rows)].map(i => i.id), ['c']);
  a.healthTiers.set('b', 2); a.healthTiers.set('d', 1);
  a.catalogFilters.movies = { cat: '', decade: '', rating: 0, working: true };
  assert.deepEqual([...a.filteredCatalog(rows)].map(i => i.id), ['d', 'a', 'c']);
});

test('mejoras: un episodio nuevo aparece en Inicio y desaparece al verlo', async () => {
  let latest = 3;
  const a = setup({ get_series_episodes: () => Array.from({ length: latest }, (_, i) => ({ id: 'e' + i, title: 'E', season: 1, episode: i + 1, stream_url: '' })) });
  const serie = { id: 'serie-1', kind: 'series', title: 'Serie' };
  a.state.watchlist = [serie];
  a.state.history = [];
  await a.checkNewEpisodes(true);
  assert.equal(a.newEpisodeItems().length, 0, 'la primera comprobación solo memoriza el último episodio');
  latest = 4;
  await a.checkNewEpisodes(true);
  const fresh = a.newEpisodeItems();
  assert.equal(fresh.length, 1);
  assert.match(fresh[0].group, /T1E4/);
  a.clearNewEpisode('serie-1');
  assert.equal(a.newEpisodeItems().length, 0);
});