# Auditoría local de Super TV v3 · fix/v3-issues

Consulta la [auditoría del 20 de diciembre](#auditoría-del-20-de-diciembre-de-2026) y el [traspaso](CONTINUAR-IA.md) para el estado más reciente.

## Cierre histórico (19 dic 2026)

Esta sección resume las correcciones finales y sus pruebas; actualiza los recuentos de la auditoría anterior.

- Cross-match de catálogo: se descartan candidatos de categorías adultas antes de puntuar y se exige base de título normalizada exacta más año compatible (o TMDB ID coincidente). En ejecución real, «Hermanastras» (`tmdb_movie_1595124`) resolvió solo `sl_match_sl_vod_569287`; el candidato adulto `567513` quedó fuera.
- Episodios de series: las credenciales Xtream se derivan del propio catálogo y `get_series_episodes` consulta directamente `player_api.php?...action=get_series_info`, con edge como respaldo. Breaking Bad devolvió 62 episodios en 5 temporadas y The Stand 0; la ficha mostró 7 filas de T1 para Breaking Bad y el estado deshabilitado «Sin episodios disponibles» para The Stand.
- Reanudación: se conserva `lastRequestedStartSec` y la posición confirmada al fallar; el watchdog es de 25 s cuando se reanuda pasados 5 s. Reintentar o cambiar de servidor mantiene la posición en lugar de volver a 00:00. Prueba con `2090.171` s superada.
- Borrado: comandos SQLite `delete_watch_progress` y `clear_watch_progress`; controles X y «Borrar todo» en «Seguir viendo», y X y «Borrar historial» en Historial. La UI de Historial se comprobó en ejecución real con 13 elementos; la UI de «Seguir viendo» se cubrió con DOM simulado e IPC interceptado, sin tocar filas de la DB compartida.
- Validación final: `npm test` 20/20, `cargo test --offline --release --lib` 18/18, `npm run build` correcto y `tauri build --no-bundle` correcto. La verificación CDP no registró excepciones. La instancia de prueba se cerró y no se modificó la instalación normal.
- Artefacto final: `src-tauri/target/release/supertv-tauri.exe` y `portable-win/SuperTV.exe` SHA-256 `A09309AB59BB137EBA3AE4B9DE7BDB9DB75CB60E87C446ECA5AD191FD1B285A5`; ZIP SHA-256 `6A3ECBA09D09188CA8888F7F6E164C46EAD33F9881DD35A49BDEDEE7A4FA0EC5`, 52.753.283 bytes, 6 miembros.
- Alcance pendiente: el Worker desplegado mantiene `/api/series` en 404, pero el camino directo Xtream funciona. No se probó reproducción con una fuente autorizada real ni se certificó el comportamiento de GPU/compositor.

## Mapa previo a las correcciones

- Vite monta src/main.ts. Estado global de catálogo, modal, ficha, preview, player, live, perfiles y progreso. WebView2 usa IPC global, web-bridge.ts gestiona HTMLVideoElement en navegador. styles.css controla la transparencia.
- main.rs → lib.rs (AppState, catálogo en memoria y disco, comandos, ventanas, sesiones y descargas). models.rs define el contrato. providers.rs, hub.rs y magis_backend.rs alimentan el catálogo. fast_stream.rs conserva resoluciones. epg.rs convierte XMLTV a claves y db.rs persiste FTS5, progreso, puntuaciones y descargas. img_cache.rs sirve imágenes.
- Reproducir → resolve_playable/resolve_episode o resolve_live_channel → mpv_open → mpv_player.rs (FFI, ventana, reloj y fallback) → mpv_status/mpv_get_stats → HUD, historial y progreso. gpu_detect.rs selecciona perfil. media_controls.rs publica el estado al SO.
- build.rs y env_config.rs gestionan configuración. Cargo.toml, tauri.conf.json y overrides de plataforma, capabilities/default.json, icons, shaders y release-v3.yml definen el paquete. updater.rs consulta Releases y lanza la actualización. Android y plataformas con UI propia quedan fuera de la prueba de escritorio.

### Comandos registrados al inicio

check_app_update, install_app_update, load_cached_catalog, load_all_catalogs, get_catalog_view, get_service_sections, get_popular_items, search_catalog, get_live_channels, resolve_live_channel, prefetch_live_channels, get_epg_now_next, search_epg_live, find_channel_by_epg_key, get_detected_gpu, set_now_playing_os, toggle_pip_mode, pip_start_drag, pip_start_resize, mpv_get_stats, mpv2_open, mpv2_set_rect, mpv2_set_mute, mpv2_stop, save_watch_progress, get_watch_progress_list, get_item_watch_progress, record_server_outcome, kv_save, kv_load_all, export_sqlite_backup, list_offline_downloads, pause_offline_download, delete_offline_download, start_resumable_download, probe_live_channels, get_person_detail, get_hero_logo, recover_missing_poster, load_stremio_addon, magis_reset_identity, add_custom_m3u, get_detail_meta, get_series_episodes, resolve_episode, resolve_playable, prefetch_vod_servers, prefetch_episode_servers, mpv_set_buffer_profile, mpv_open, mpv_set_rect, mpv_stop, mpv_toggle_pause, mpv_set_mute, mpv_seek, mpv_set_volume, mpv_set_speed, mpv_set_fit_mode, mpv_set_audio_delay, mpv_set_sub_delay, mpv_add_sub_url, mpv_set_audio, mpv_set_sub, mpv_set_gpu, mpv_apply_scaling, mpv_apply_custom_shaders, mpv_status, toggle_fullscreen, download_stream, get_download_progress, cancel_download.

## Registro de revisión antes del parche

Referencias al árbol local inicial, con sus cinco cambios previos. Confirmado significa demostrable en código o con entrada controlada. La instalada externa no sirve de evidencia de ejecución del proyecto.

| ID | Prioridad | Ubicación inicial | Causa, reproducción e impacto |
|---|---|---|---|
| U | P0 | updater.rs:138–189, providers.rs:33, lib.rs:139 | El IPC acepta cualquier HTTPS, con validación TLS desactivada en el cliente compartido. No comprueba versión ni integridad en instalación. Una respuesta parcial o fallo al lanzar puede terminar en cierre. Revisado sin ejecutar instaladores. |
| V | P1 | main.ts:647,864,968,1165,2848 | Abrir sin primer frame deja esperando para siempre. Cerrar espera el IPC. Pulsar antes del temporizador de preview cancela su apertura pero solicita traspaso. |
| L | P1 | main.ts:568,1030,1319,1352 | Cambiar A→B con resolución pendiente deja A visible y audible, oculta la carga antes del frame. Sin canal también se perfora el fondo. La recuperación depende de recibir status. |
| S | P1 | main.ts:973,1018,3083,4309 | Resolver un poll anterior después de cambiar de servidor sobrescribe HUD y estadísticas. Reintentar no limpia el error. No se confirmó el origen de cifras de la instalada. |
| H | P2 | main.ts:887,2915,1966 | Fallar resolve_playable o resolve_episode ya agrega el título al historial. |
| B | P2 | main.ts:3304,3358,1187 | Descripción oculta la fuente. Al cerrar ficha se pierde el modal de origen. Dos consultas pueden acabar en orden inverso. |
| E | P2 | lib.rs:1828, main.ts:1282,2532 | Claves compactas bilingües no coinciden. Una coincidencia parcial puede escoger otra señal. Una guía no certifica disponibilidad. Categoría vacía o lenta carece de estado y una respuesta vieja puede sintonizar. |
| P | P2 | main.ts:709,4402,4422 | Al cambiar perfil queda el progreso anterior en pantalla. |
| D | P1 | lib.rs:1945,1989,2050 | Dos descargas de igual título comparten destino. Un 206 incorrecto se concatena y un error deja la fila descargando. |
| F | P2 | mpv_player.rs:1520, providers.rs:33 | Un fallo de comando devuelve argumentos con URL. El cliente acepta certificados inválidos. |

Pendientes de prueba física y sin atribución causal a la portable quedan el compositor de Windows, bloqueo del hilo GUI por drivers, disponibilidad de servidores y compatibilidad real de cada GPU.

| ID | Prioridad | Ubicación inicial | Causa, reproducción e impacto |
|---|---|---|---|
| N | P1 | mpv_player.rs:526,561,868,1627,1684 | Mensajes de ventana reentrantes toman el mutex que protege SetWindowPos. Riesgo de bloqueo, sin reproducción física. En release se busca la DLL también en el directorio de trabajo. El comando de shaders acepta nombres arbitrarios. |
| G | P2 | mpv_player.rs:218,429,823 | Reconstruir pierde pista seleccionada. El separador de listas de shaders es el de Windows en todos los sistemas. |
| C | P2 | main.ts:4711 (después de cambios) | Recargar catálogo desde diagnóstico con rechazo de IPC deja el indicador activo. |

| ID | Prioridad | Ubicación inicial | Causa, reproducción e impacto |
|---|---|---|---|
| R | P1 | providers.rs:193,396, lib.rs:1054, main.ts:1137 | Con catálogo Edge y sin variables locales, los episodios se pedían con una base vacía aunque el mismo servicio expone /api/series. Buscar NCIS también podía traer primero otra serie cuyo título contuviera NCIS. La ficha enviaba por duplicado la resolución de películas y esperaba los metadatos para mostrar episodios. |
| I | P2 | lib.rs:871,898 | PiP guarda tamaño exterior y lo restaura como tamaño interior, cambiando dimensiones y el mínimo de la ventana. |
| T | P2 | main.ts:3113 | Los episodios se descargan con el identificador de la serie y sobrescriben la fila anterior. |

**S2 · P1 · mpv_player.rs:155–174**. Confirmado en la segunda ejecución de local_video_stats_and_reopen. Después de stop y apertura de la misma URL sintética, status entregó primer frame y stats devolvió ancho 0 en vez de 160. La ruta puede corresponder al archivo anterior. El encabezado local include/mpv/client.h del paquete mpv-dev define START_FILE, FILE_LOADED y PLAYBACK_RESTART.

| ID | Prioridad | Ubicación | Causa, reproducción e impacto |
|---|---|---|---|
| X | P2 | tauri.conf.json:25, main.ts:2006–2426 | Sin CSP y con manejadores de imagen en línea se pierde una defensa frente a contenido externo. Riesgo de configuración, sin evidencia de ejecución de contenido no confiable. |
| M | P2 | mpv_player.rs:1604–1638 inicial | En rutas temporales se reutiliza la copia de DLL por tamaño sin comprobar contenido. Si falla la carga restringida se reintenta con búsqueda amplia. |

## Resultado de la corrección y trazabilidad

Las referencias siguientes corresponden al árbol final. El mapa anterior conserva los números originales. La demostración de una carrera con datos locales no identifica por sí sola la causa de un incidente en otro ejecutable.

| ID | Estado y ubicación final | Comprobación y alcance |
|---|---|---|
| U | Corregido en updater.rs:35,44,71,130 y providers.rs:31 | SemVer estable y superior, consulta nueva al repositorio oficial, TLS válido, coincidencia exacta de URL, solo instalador Windows -setup.exe, HTTP 200, máximo 512 MiB, tamaño y SHA-256 anunciados, archivo exclusivo y limpieza al fallar. El cierre solo sucede tras iniciar el proceso. Se eliminó la copia por BAT. Fuentes personalizadas, otros sistemas y paquetes sin digest llevan a Releases. Las pruebas rechazan versión antigua o preliminar, URL ajena, ZIP, falta de digest, tamaño y hash incorrectos. No hay firma independiente de GitHub ni prueba de instalación. |
| V | Corregido en main.ts:690,938,965,1292 | 12 s para resolver y 12 s por apertura, con una sola alternativa distinta. Se conserva la posición pedida al cambiar de servidor. Reintentar restablece el estado. Escape cierra durante conexión aunque la ventana esté en fullscreen. El cierre no espera al guardado ni a mpv_stop. IPC simulado sin respuesta y servidor HTTP de bucle local sin datos. No se puede garantizar el desbloqueo de un controlador que cuelgue el hilo nativo. |
| L | Corregido en main.ts:594,1078,1480 | Se detiene la sesión anterior antes de resolver la siguiente. Fondo opaco y estado de carga hasta el primer frame. Fallo de inicio visible a los 12 s. Hasta cuatro recuperaciones de interrupciones después de arrancar. Pruebas de pausa, cambio tardío y límite. Pendiente comprobar DWM. |
| S, S2 | Corregido en mpv_player.rs:160,1002 y main.ts:1078 | Eventos no bloqueantes con ID de playlist, muestras y estadísticas ligadas a la sesión. FPS de contenedor como alternativa. Prueba nativa de ocho reaperturas consecutivas con la misma URL y salida nula. Se comprueban dimensiones, FPS disponibles, serial y primer frame. La marca representa reproducción iniciada según libmpv y el sondeo, no una medición del monitor. |
| H, P | Corregido en main.ts:542,785,1066 | Registro tras inicio confirmado. Se conserva la clave histórica original para p1. Los demás perfiles usan su propia clave. Se descartan progresos tardíos de otro perfil. No se borra el historial previo, que puede contener entradas antiguas incorrectas. |
| B | Corregido en main.ts:1336,3484,3537 | La ficha de búsqueda muestra proveedor aunque tenga descripción. Volver restaura consulta y resultados. Prueba de clic con DOM simulado. No se fusionan fichas de fuentes distintas. |
| E | Corregido en main.ts:1437,2363, epg.rs:124 y lib.rs:1828 | Carga, vacío, filtros, error y reintento. Límite de 15 s para listas. Solo se comparan las listas cargadas. La coincidencia conservadora de claves normalizadas distingue CNN internacional, CNN y CNN en español. No se garantiza cobertura de alias desconocidos o categorías aún sin cargar. |
| R | Corregido en providers.rs:400, lib.rs:1036,1145 y main.ts:1229 | Contrato de episodios de cloudflare-worker/src/index.js:406 probado con JSON local sin credenciales. Se usa la ruta hermana de bootstrap si faltan los datos locales de Xtream. Coincidencia exacta normalizada para series y preferencia por ID TMDB para películas cuando existe en ambas fichas. Las fichas de metadatos pueden seguir sin URL. |
| D, T | Corregido en lib.rs:1895,1910,1928 y main.ts:3291 | Destino por identificador, identificación de episodio, comprobación de Content-Range, tamaño final, error persistido y borrado restringido a la carpeta de descargas. Prueba de rango válido, inválido, parcial y ausente. Pendientes reanudación real, cierres forzados y bloqueo de disco. |
| F, X | Mitigado en providers.rs:31, mpv_player.rs, tauri.conf.json:28 y main.ts | TLS y eliminación de URL en mensajes de error tratados. CSP de scripts y manejadores externos al HTML. La lista de permisos se limita a la ventana principal y core. Falta prueba de ejecución de CSP con WebView2. El catálogo, historial y SQLite pueden conservar URL privadas en el equipo. |
| N, M | Mitigado en mpv_player.rs:563,891,1656,1688 | try_lock en sincronización reentrante, click-through, shaders restringidos a los cuatro recursos, carga restringida de DLL y copia completa en ruta temporal. ABI contrastada con include/mpv/client.h local. Prueba de DLL real sin WinRAR ni simulación de permisos. |
| G, I | Corregido a nivel de código en gpu_detect.rs:72, mpv_player.rs:1311, lib.rs:857 | Pruebas de clasificación, hwdec, perfiles de respaldo, dimensiones físicas y fillWindow para PiP y fullscreen. Restauración de aid y sid y separador de shaders según plataforma. Pendientes GPU real, cambio de pistas, minimización, multimonitor y restauración visual. |
| C | Corregido en main.ts:4795 | La recarga sale del indicador en finally. Revisión de código y compilación. |

## Validación reproducible en Windows

Desde el worktree, con las variables de MSVC 14.44.35207, SDK 10.0.28000.0 y el shim facilitado en el encargo. La detección inicial con GNU falló por dlltool.exe. MSVC sin el entorno personalizado no encontraba link.exe o kernel32.lib. Se resolvió usando el entorno facilitado. El intento intermedio de formatear directamente el digest de sha2 falló con E0277 y se corrigió antes de las pruebas finales.

| Comando | Resultado |
|---|---|
| npm test | 20 pruebas, 20 correctas, cero omitidas. VM de Node, código de main.ts transformado con esbuild, DOM mínimo e IPC y tiempo controlados. Incluye reanudación, serie sin episodios y borrado de Historial/Seguir viendo con DOM simulado. |
| npm run build | Código 0. Ejecutado también por beforeBuildCommand en la compilación final. Vite 6.4.6, JS 778,58 kB y 235,15 kB gzip. Aviso por superar 500 kB. |
| cargo check --offline --manifest-path src-tauri/Cargo.toml | Código 0, cinco avisos. |
| cargo test --manifest-path src-tauri/Cargo.toml --offline --release --lib | Código 0, 18 correctas, 0 fallidas, 0 omitidas. Incluye cross-match adulto, parsing Xtream y borrado selectivo/masivo en SQLite en memoria. |
| .\node_modules\.bin\tauri.cmd build --no-bundle | Código 0. Compilación release MSVC. Sin instalador. |
| git checkout -- src-tauri/gen/schemas/desktop-schema.json src-tauri/gen/schemas/windows-schema.json | Ambos esquemas restaurados en el worktree. |
| git diff --check | Código 0. Git informa de normalización LF a CRLF en Cargo.lock y updater.rs. |

Los cinco avisos de Rust se refieren al campo smtc que retiene una referencia, lookup_image_cache sin llamadas, SEAL_MASK y unseal sin valores sellados, y las variantes PlaybackFailed y EpgUpdated sin emisores. Los errores de reproducción se manejan en el cliente y las métricas se registran por IPC. La notificación de guía también tiene una ruta directa. Estos avisos no acreditan un fallo de reproducción.

### Entrega

Se siguió la estructura del flujo release-v3.yml: copia de supertv-tauri.exe como SuperTV.exe, DLL original y contenido de shaders en el subdirectorio ya existente para evitar shaders/shaders. El ZIP se regeneró con `ZipFile.CreateFromDirectory` sobre `portable-win` (6 miembros, sin carpeta contenedora extra) y se verificó que `portable-win/SuperTV.exe` coincide en SHA-256 con el release.

| Archivo | Bytes | SHA-256 |
|---|---:|---|
| portable-win/SuperTV.exe | 10770944 | a09309ab59bb137eba3ae4b9de7bdb9db75cb60e87c446eca5ad191fd1b285a5 |
| portable-win/libmpv-2.dll | 123267584 | 0cdea144d82472c0fa7b74e6184d30cbea123d2bcad9f4f8dec9bded4fccb62a |
| SuperTV-Windows-x64-Portable.zip | 52753283 | 6a3ecba09d09188ca8888f7f6e164c46ead33f9881dd35a49bdedee7a4fa0ec5 |

Ninguna de las seis variables de proveedores estaba definida. Los archivos generados de configuración release contenían cero entradas selladas. El examen por patrones de URL con credenciales en los logs de trabajo y el ejecutable nuevo no encontró coincidencias. No equivale a certificar el contenido de compilaciones de CI. El sellado de build.rs es ofuscación reversible y no garantiza confidencialidad de secretos distribuidos al cliente.

### Catálogo completo (actualización)

- Bootstrap edge `https://supertv-v3-worker.supertv-jeremy.workers.dev/api/bootstrap` descargado y validado: 10.596 películas y 2.395 series StarLatino, 68 películas y 55 series TMDB, 2.459 canales StarLatino y 761 AndroidLatino (16.334 ítems edge).
- Base compartida `%LOCALAPPDATA%\SuperTV-Tauri\supertv.db` respaldada y sembrada con 13.114 entradas VOD (13.114 en FTS5) y 3.220 canales live en dos categorías agregadas (`androidlatino_live`, `starlatino_xtream`), preservando EPG y KV. El respaldo previo está en `%LOCALAPPDATA%\Temp\opencode\supertv-backup-before-full-catalog-20261219\`. También se escribió `catalog_cache_v1.json` como respaldo JSON de 13.114 VOD y 3.220 canales.
- `providers.rs`: descarga edge con timeout de 35 s (cliente 45 s), single-flight bajo mutex y resultado en caché de 60 s. `lib.rs`: fallback a SQLite si el núcleo edge queda incompleto (por debajo de 1.000 películas, 200 series, 100 canales StarLatino, sin TMDB o menos de 100 canales Android). `db.rs`: no se guarda un vaciado ni una reducción inferior al 75 % de los VOD o canales existentes.
- Validación ejecutada: `cargo test --offline --release --lib` → 18/18; `tauri build --no-bundle` → código 0; `npm test` → 20/20. En la última ejecución real, `load_cached_catalog` devuelve 10.664 películas, 2.451 series, 3.220 canales y 2 categorías live; la DB contiene 13.115 entradas VOD.
- Con `SUPERTV_EDGE_CATALOG_URL` apuntando a un destino inválido, la portable conserva los 13.114 VOD y 3.220 canales tras la recarga (no hay sobrescritura parcial). Los códigos de `server_stats` y la caché no se usan como prueba de que la recarga haya terminado.
- El paquete portable se reconstruyó con `ZipFile.CreateFromDirectory` (6 miembros, sin carpeta contenedora extra) y su `SuperTV.exe` coincide en SHA-256 con `src-tauri/target/release/supertv-tauri.exe`. El `.zip` incluye el ejecutable nuevo, `libmpv-2.dll` y los cuatro shaders.

### Pendiente antes de publicar

1. Abrir la portable extraída en un equipo de prueba y comprobar la ventana principal, CSP, teclado, posición y foco en dos monitores con escalas distintas. Probar PiP, maximizar, minimizar y volver. Confirmar que no aparece el escritorio en transiciones.
2. Con fuente autorizada disponible, comprobar VOD, audio, subtítulos, reanudación y cambio de servidor. Cortar la fuente y verificar salida y reintento. Repetir en Intel UHD 630, Radeon clásica y NVIDIA. Verificar calidad y shaders.
3. Verificar la guía con listas reales. Cambiar de un canal con vídeo a otro lento y comprobar que no persiste el audio ni el vídeo previo. Repetir en vista doble, con PiP y al salir de TV.
4. Probar descargas y recuperación tras interrupción de proceso con almacenamiento aislado. Probar el instalador firmado en una máquina desechable y la descarga manual en otros sistemas.
5. Probar Linux y macOS con su libmpv y ejecutar CI con la configuración autorizada. El adaptador web y Android usan reproductores distintos. No se compilaron ni probaron. La evaluación del resto de módulos fue estática y por flujos, sin cobertura exhaustiva de cada rama. No se ejecutó ni modificó la instalación externa.

### Revisión de ficha y arranque VOD (líneas antes de corregir)

- P1 confirmado, src/main.ts 1061–1066, 3171–3221. Abrir una serie sin URL global con episodios y pulsar Pantalla completa. La ruta genérica rechaza la serie aunque Reproducir y la fila sí pasan el episodio. Bloquea la ampliación.
- P2 confirmado, src/main.ts 1347–1416, 3145–3155. Abrir la misma ficha o agotar la espera de una película. Solo se resuelven películas para la previa y el cartel de carga aparece siempre que la previa está inactiva, incluso tras fallar.
- P2 confirmado, src/main.ts 788–818 y src-tauri/src/lib.rs 1125, 1266. Agotar 12 s con una única dirección y reintentar. Se sugiere cambiar de servidor aunque no exista otro y se reutiliza la misma URL aun si caducó. La caché puede conservarla 120 s. No está demostrada la causa de la falta de imagen en las fuentes externas de las capturas.

#### Resultado de la revisión adicional

| ID | Nivel | Cambio y archivo | Estado y evidencia |
|---|---|---|---|
| F1 | P1 | src/main.ts 3215, 3270. Reproducir y Pantalla completa comparten la selección. La fila amplía la sesión solo para el mismo episodio. | Corregido. Pruebas de tres accesos, temporada, selección distinta y ampliación real en copia QA. |
| F2 | P2 | src/main.ts 1369–1449, 3042. Previa silenciada del primer episodio de la temporada, espera acotada y mensajes de carga, fallo e inactividad. | Corregido. Se prueban espera, error, lista vacía y respuesta tardía. Abrir la ficha de una serie con episodios inicia una solicitud de vídeo y puede consumir datos. |
| F3 | P2 | src/main.ts 788–836, src-tauri/src/lib.rs 1124, 1267, src-tauri/src/fast_stream.rs 51. Al reintentar un fallo VOD, invalidar la entrada concreta de caché y resolver de nuevo. Conservar posición e ignorar respuestas al salir. | Corregido el reintento. Una dirección directa fija puede seguir siendo la misma. La ausencia de primer frame por sí sola no identifica una caída de servidor. |

Pruebas en tests/playback.test.mjs. npm test pasó 29/29. cargo check --offline --manifest-path src-tauri/Cargo.toml pasó. cargo test --manifest-path src-tauri/Cargo.toml --offline --release --lib pasó 18/18 con libmpv, incluidas ocho reaperturas de vídeo, audio y cancelación de HTTP bloqueado. Cinco advertencias Rust de código sin usar. npm run build pasó con aviso de tamaño del paquete JS.

En una copia temporal de QA (identificador y almacenamiento separados) se usó WebView2, la DLL de libmpv y un MP4 de prueba con pista AAC silenciosa. Se simularon el catálogo con cinco tarjetas, los proveedores y los clics DOM tras comprobar el elemento bajo el centro de cada control. El primer intento falló en el simulador por usar click sobre SVG y devolver una lista como póster. Se corrigió el simulador. El segundo completó Inicio, ficha, Volver, búsqueda, Servicios, Netflix, TV, Inicio, película, Volver, serie, ampliación, Volver y fila. En TV, película y serie avanzó el tiempo y se detectó 640×360 a 25 FPS, AAC, gpu-next y primer frame a 431, 488 y 455 ms respectivamente. La serie mantuvo la sesión 5 al ampliar. Se comprobó apertura por la fila, sin medir un segundo primer frame por esa ruta.

No se usó la instalación externa. No se comprobó el contenido real de los títulos, disponibilidad de enlaces externos, audio audible, entrada física, Tab, Skydive, otros equipos o GPU ni otros sistemas. El recorrido instrumentado no equivale a probar el binario distribuido con un catálogo autenticado. No se incluyó el simulador en la portable.

#### Artefactos vigentes tras corregir la vista previa

tauri build --no-bundle con MSVC finalizó en 3 min 57 s. Se restauraron los dos esquemas generados. Compress-Archive generó seis entradas. Se comparó por SHA-256 cada archivo con la carpeta y su origen. Sin secretos CI sellados y sin coincidencias de los patrones de credenciales en URL examinados en el ejecutable y los registros de compilación. Estos valores sustituyen los de compilaciones anteriores.

| Archivo | Bytes | SHA-256 |
|---|---:|---|
| portable-win/SuperTV.exe | 10768896 | 9f065f6046c75b0fcf8f8a9c7949229ea22d311d6d0bea9355fd17e3875888a6 |
| SuperTV-Windows-x64-Portable.zip | 54184920 | 8db7d65e5999051ceb9c68a7250eca515ef76b6f2ca99d6e660dcdf23bb6cafd |

### Inicio y disponibilidad de películas (líneas previas)

- D1, P2. src/main.ts 2141–2144 y 2201–2216, src/styles.css 542–574. Con progreso guardado se ve el encabezado pegado a ambos bordes. Usa clases sin estilos y el fondo repite la portada por encima y debajo del destacado.
- D2, P2. src/main.ts 2172–2186, 3042–3053 y 3088, src-tauri/src/lib.rs 1306–1375. Una película de TMDB sin fuente se anuncia como reproducible y HD incluso al quedar sin servidores. La ficha pierde la causa de resolución. No basta con mirar el origen de la ficha para deducir disponibilidad.
- D3, P2. src/main.ts 1939–1945, 2152 y 2350. Con dos destacados se reemplaza el contenido de todas las filas cada nueve segundos o cuando llega un logo. Se pierde desplazamiento horizontal y se recrean imágenes y eventos. src-tauri/src/lib.rs 1321 y 1359 normalizan el título objetivo por candidato y consultan puntuaciones aun sin servidores que ordenar.

- D4, P2 confirmado. src/main.ts 2560–2592 antes del ajuste de arrastre. Cada montaje de cada carrusel instala dos manejadores permanentes en window. Volver varias veces a Inicio conserva referencias a filas retiradas y multiplica el trabajo por movimiento de ratón.

- D5, P2 confirmado. src/main.ts 1972–2025. En modo Cine predeterminado se limpia un lienzo de toda la ventana en cada fotograma sin dibujar partículas. Se observa el trabajo programado aun sin efectos activos.

#### Verificación de Inicio, TMDB y rendimiento

| ID | Nivel | Archivos y cambio | Verificación |
|---|---|---|---|
| D1 | P2 | src/main.ts 2306, src/styles.css 314, 480 y 581. Usar el mismo encabezado y margen en Seguir viendo, reservar la imagen del destacado a la portada, mantener fondo personalizado, remitir el progreso al color de acento y ampliar los controles de los puntos. | WebView2 con 16 tarjetas. Título del destacado, encabezado y primera tarjeta a 44 px CSS. El margen derecho de Borrar todo es 44 px más el ancho del scroll. |
| D2 | P2 | src-tauri/src/lib.rs 1265–1298 y src/main.ts 2127–2158, 3135. Comparar en el catálogo VOD completo por ID TMDB positivo o por título normalizado y año compatible si falta ID. Excluir otras fichas TMDB, series y contenido adulto. Distinguir lista vacía, ausencia de coincidencia, falta de fuente y error de consulta. | Prueba Rust en lib.rs 2513. tests/playback.test.mjs comprueba avisos, reutilización de la comprobación, actualización de catálogo, respuestas tardías y reproducción cuando se obtiene vídeo. La consulta local no prueba si el servidor funciona. |
| D3 | P2 | src/main.ts 1957 y 2160, src-tauri/src/lib.rs 1300 y 1387. Aislar portada, sustituir solo el título al llegar el logo, pausar rotación fuera de vista, conservar filas, evitar repetir la normalización del objetivo y consultar puntuaciones solo con varias fuentes. | Tras 20 cambios se conservan el mismo nodo y el desplazamiento de la fila. No se midió un porcentaje de mejora global. |
| D4 | P2 | src/main.ts 2556. Instalar manejadores globales solo al arrastrar y retirarlos al soltar o perder el foco. | Prueba de recuento en ambas salidas. |
| D5 | P2 | src/main.ts 1973. No programar fotogramas de partículas en Cine o sin efecto. Activar y cancelar desde ajustes o al importar configuración. | Prueba de agenda de fotogramas en Cine, lluvia, nieve y desactivación. |
| D6 | P1 | src/main.ts 2160. La primera revisión reutilizaba data-item-id para la portada, de modo que el selector de tarjetas también abría una ficha al pulsar un punto si el título estaba en una fila. Usar data-hero-id. | Detectado durante la comprobación aislada, corregido y cubierto por prueba de regresión y repetición en WebView2. |

En la copia QA temporal se simularon las respuestas de listas y proveedores, con un título de TMDB ausente y otro con vídeo local. La fuente tipográfica de la app no se incluyó en la copia temporal. Se revisaron geometría y acciones DOM, sin inspección visual de píxeles. Se comprobó el aviso en Inicio y en la ficha, el bloqueo de ampliación sin fuente, la vuelta desde la ficha, la rotación y el clic en Reproducir. El archivo de prueba avanzó en libmpv con gpu-next, 640×360, 25 FPS, AAC silencioso y primer frame en 462 ms. Al finalizar, los controles ya se habían ocultado y el simulador accionó el botón Atrás directamente. No se verificó ese último clic físico ni audio audible. Los proveedores externos y la disponibilidad real de Yo soy Rocky quedan sin verificar.

npm test pasó 37/37. cargo check --offline --manifest-path src-tauri/Cargo.toml pasó tras adaptar el retorno del comando asíncrono al Result requerido por Tauri. cargo test --manifest-path src-tauri/Cargo.toml --offline --release --lib pasó 19/19. npm run build pasó con aviso por tamaño del JS. git diff --check sin errores, con avisos de finales de línea.

#### Última portable de Inicio y disponibilidad

tauri build --no-bundle (MSVC) pasó en 1 min 31 s con cinco advertencias de código sin uso. Se restauraron los dos esquemas. Se verificó igualdad SHA-256 de las seis entradas de Compress-Archive con los originales y con portable-win. No se detectaron patrones de URL con credenciales en el ejecutable ni en los registros revisados. Sin secretos de CI sellados. Estos archivos reemplazan los de las secciones anteriores.

| Archivo | Bytes | SHA-256 |
|---|---:|---|
| portable-win/SuperTV.exe | 10818560 | 8fe7f47feeca241c2c13ac70f165d6288655b3c2f3e419c88cd7055bcf94f9e2 |
| SuperTV-Windows-x64-Portable.zip | 54178601 | f1e91942833b77aee980a3fc9acbc7355ff061c3772253ac25384b368621f10e |

### Socias por accidente y errores de libmpv (referencias previas)

- V1 P1 confirmado. src/main.ts 1428, 1466–1474, 3135–3145. Resolver un enlace sin imagen y esperar 12 s, o recibir un error y volver del reproductor. La ficha infería disponibilidad del array de servidores conservado aun tras fallar. La etiqueta positiva y la previa inactiva se contradicen.
- V2 P2 confirmado. src-tauri/src/mpv_player.rs 176–185, 981. Abrir un archivo inexistente o ilegible. END_FILE se reducía a un booleano, por lo que la interfaz perdía el código que diferencia apertura, formato y salidas. La captura no permite inferir el código original.
- V3 P1 confirmado en código. src/main.ts 780–832, 850–869 y 1096. Ampliar una previa aceptada por mpv antes de su primer frame volvía a cargar la misma dirección. Tras un fallo se volvía a priorizar la misma fuente aun con opciones distintas. Se identifica el catálogo TMDB como si fuera el servidor.
- V4 P1 confirmado en código. src-tauri/src/magis_backend.rs 627–643. La búsqueda de respaldo acepta fragmentos en ambos sentidos. «Socias» podría satisfacer «Socias por accidente». No hay evidencia de que haya ocurrido con el proveedor de la captura.

#### Resultados de VOD y libmpv

| ID | Nivel | Solución | Verificación |
|---|---|---|---|
| V1 | P1 | src/main.ts 762, 1506, 3185. Guardar el fallo por objeto de película o episodio, distinguir espera, error, inactividad y reproducción confirmada. Quitar la advertencia al confirmar el primer frame vigente. | tests/playback.test.mjs y WebView2, archivo ausente y servidor HTTP local que acepta sin enviar datos. Al regresar se conserva el error. |
| V2 | P2 | src-tauri/src/mpv_player.rs 42–59 y 196–214. Leer el código de END_FILE al terminar con error y traducirlo sin incluir URLs. El final previo al primer frame se distingue de un EOF normal. | Se cotejó la estructura con [client.h de mpv](https://raw.githubusercontent.com/mpv-player/mpv/master/include/mpv/client.h) y los códigos con mpv_error_string de la DLL. Archivo ausente produjo -13. Los demás mensajes se probaron por código, sin inducir fallos físicos de GPU o audio. |
| V3 | P1 | src/main.ts 771–895, 1506 y 3463. Conservar el número de sesión al ampliar una apertura aceptada antes del primer frame. Priorizar otras direcciones, con una alternativa automática por intento y sin duplicados. Mostrar el servidor en el reproductor de películas. | Regresiones de reintento, cambio de dirección, fallo de previa, límite y sesión pendiente. El HTTP local conservó la sesión al ampliar y venció en 12 s. |
| V4 | P1 | src-tauri/src/magis_backend.rs 610–635 y src-tauri/src/lib.rs 1378, 2513. Aplicar la comprobación de catálogo a películas de respaldo en lugar de aceptar cualquier fragmento. | Prueba de título parcial, secuela y edición HD. El origen exacto de las capturas sigue sin verificarse. |

npm test pasó 42/42. cargo check --offline --manifest-path src-tauri/Cargo.toml pasó. cargo test --manifest-path src-tauri/Cargo.toml --offline --release --lib pasó 21/21. tauri build --no-bundle con MSVC y npm run build pasó en 3 min 14 s. Cinco avisos Rust y aviso de tamaño JS. Se restauraron los dos esquemas. git diff --check sin errores. Se compararon por SHA-256 las seis entradas de Compress-Archive con los archivos originales y la carpeta portable. No se encontraron patrones de credenciales en enlaces revisados. Sin secretos de CI sellados.

| Últimos artefactos | Bytes | SHA-256 |
|---|---:|---|
| portable-win/SuperTV.exe | 10836992 | 3664e5020cc8c079c284e1bcb5e15f35391f9a0ea869c2d927b5d03245f2b101 |
| SuperTV-Windows-x64-Portable.zip | 54185082 | 2079d61b5a4cab7915b5c48ba9d5ba9425169c53451388cce368b55a5be21517 |

Prueba final de recuperación en WebView2 aislado. El primer simulador entregó solo el MP4 válido para el segundo título, así que se corrigió la prueba y se exigieron dos aperturas. La sesión 4 falló por archivo inexistente. La sesión 5 abrió el MP4 alternativo y se mantuvo al ampliar. Stats registró 457 ms hasta el primer frame, 640×360, 25 FPS, gpu-next y AAC silencioso. Avanzó la posición. Se usó la DLL real con catálogo simulado, sin acceder al proveedor del usuario ni a la instalación externa. Quedan sin validar la película real, el audio audible y la conexión externa.

## Auditoría del 20 de diciembre de 2026

Referencias de esta ronda. Las cifras y hashes anteriores corresponden a entregas históricas.

| Severidad | Archivo y línea | Hallazgo y corrección |
|---|---|---|
| Alta | src/main.ts:286–330 | Datos locales dañados podían bloquear el arranque. Lectura validada con valores por defecto y comprobación de perfiles. |
| Alta | src-tauri/src/db.rs:682–687 y lib.rs, copia SQLite | Copiar el archivo principal omitía páginas confirmadas en WAL. Ahora se genera una instantánea con VACUUM INTO, probada en una base temporal. |
| Alta | src-tauri/Cargo.toml:24–25 y src-tauri/src/epg.rs:255–283 | Actualización preventiva de rusqlite 0.32.1 a 0.44.0, libsqlite3-sys 0.30.1 a 0.41.0 y quick-xml 0.36.2 a 0.42.0. Adaptación de entidades, CDATA y fechas. Sin cambios de esquema. |
| Media | src/main.ts:330 y 620 | Listas compartidas y restauración incompleta. Migración por perfil al iniciar, conservación de originales, validación de copia y reversión ante falta de espacio. JSON completo por decisión del usuario, con aviso de privacidad. |
| Media | src/main.ts:21, src-tauri/src/img_cache.rs:67–155, tauri.conf.json | Escape de fondos y avatares, límites de imágenes de 8 MB y ocho descargas simultáneas, restricciones de reenvío a terceros, menos escrituras y política de contenido más restrictiva. |
| Media | src-tauri/src/epg.rs:52 y 221 | Cargas concurrentes y estados vacíos. Coordinación, reintentos espaciados, límites de descarga y descompresión. Queda comprobar la caché de respuestas inválidas. |
| Media | src/main.ts:3881–3892 y src-tauri/src/lib.rs:601 | La búsqueda esperaba al proveedor. Se muestran resultados locales primero, se integran remotos y se descartan respuestas antiguas. Servicios distingue espera, error y vacío. |
| Media | src/web-bridge.ts:104 y src/main.ts:3802 | HLS bajo demanda, aislamiento entre sesiones, corrección de progreso web y menos actualizaciones repetidas de controles y lecturas de historial. |
| Media | src/main.ts:3322 y src/styles.css:2756–2804 | Foco de diálogos, uso por teclado, etiquetas accesibles, controles adaptables y movimiento reducido. |

### Evidencia y límites

- npm test pasó 54/54 y cargo test de release 27/27, con SQLite temporal, XMLTV sintético y vídeo local. cargo check y Tauri build --no-bundle terminaron correctamente. Quedan cuatro advertencias de código sin uso y el aviso de tamaño de HLS.
- WebView2 y libmpv en aplicación de ensayo aislada, con eventos sintéticos. Búsqueda local antes del proveedor simulado, combinación, Enter, ficha, ampliación, Stats, regreso a resultados, Inicio, Servicios vacío y TV. MP4 local en ambas rutas, 640 × 360, 25 FPS, AAC silencioso, gpu-next, primer frame registrado a 458 y 360 ms respectivamente. Son dos observaciones locales. No se midió latencia de streaming real ni se validó el audio audible o el control remoto.
- JS inicial de producción de 783,31 a 194,51 kB, gzip de 237,04 a 53,85 kB. HLS diferido de 597,45 kB. La diferencia mide bytes iniciales, sin medir tiempo de arranque ni ahorro total.
- npm audit sin avisos en la consulta. OSV de Cargo.lock pasó de cuatro avisos a uno entre 459 paquetes consultados. Pendiente [mantenimiento de chrono](https://osv.dev/vulnerability/RUSTSEC-2026-0543). Revisar por separado el salto mayor de Vite. La comprobación de patrones de credenciales en EXE y logs dio cero coincidencias y la compilación local no tiene valores sellados. Estas comprobaciones tienen cobertura limitada.
- La base y las copias pueden contener datos privados en claro. Quedan pendientes la revisión del servicio remoto, autorización y sesiones, enlaces temporales, pruebas de GPU, consumo con catálogos grandes, accesibilidad asistida y fuentes externas autorizadas. No se certifica cobertura completa OWASP.
- Valoración de ingeniería orientativa sobre 10, antes y después de la ronda. Seguridad 6 → 7, rendimiento 6 → 8, calidad 6 → 8, diseño 6 → 7. Se valoraron protección de datos, carga inicial, cobertura de regresiones y manejo del foco.

### Entrega verificada

Portable de Windows x64 con seis archivos contrastados por SHA-256 entre origen, carpeta y ZIP. Sin commit ni push. La instalación externa quedó intacta.

- portable-win/SuperTV.exe · 11 009 024 bytes · SHA-256 `901c3776902827eae6d575dadacc7e7538a7424698d9b650dfc2f39ff335ee0a`
- SuperTV-Windows-x64-Portable.zip · 54 271 962 bytes · SHA-256 `c7783b6c19a930e8418d8b3dde97f2cc180e9526e9f40f46db4876a3b633e558`
