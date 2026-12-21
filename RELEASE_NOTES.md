# 📺 Super TV v3.1.0 — Novedades

Todo lo que cambió desde la v3.0.0 en la versión de escritorio (Windows). Más abajo siguen las notas completas de la v3.0.0.

## ▶️ Reproducción

- **Fuentes unificadas:** todas las fuentes (Catálogo Principal, StarLatino, Magis, LaMovie, TMDB y VideoAPI) se buscan juntas. StarLatino carga en segundo plano y ya no frena cada título; Magis tiene un tope de 5–8 s. Si una fuente falla o tarda, se prueba VideoAPI antes de rendirse.
- **Recuperación automática ante fallos:** hasta 6 intentos sin que hagas nada: reconecta la misma fuente donde ibas, prueba otro servidor y, si hace falta, pide enlaces nuevos.
- **Saltar créditos:** botón «Saltar créditos» en los últimos 2 minutos del episodio (tecla **N**). La app aprende por serie cuánto duran los créditos y la cuenta atrás del siguiente episodio empieza justo ahí. «Saltar intro» sigue igual.
- **Idioma y subtítulos por serie:** si elegís audio en inglés o apagás los subtítulos, los siguientes episodios de esa serie se abren igual.
- **Miniaturas en la barra de reproducción:** al pasar el ratón por la barra se ve la escena de ese momento (en enlaces de vídeo directos).
- **Episodios vistos y progreso por temporada:** marca de visto en cada episodio, avance de cada temporada en sus pestañas, botón «Continuar · TxEy» y opción para marcar o desmarcar la temporada entera.
- **Menos tirones:** la ventana del vídeo ya no se recoloca cada medio segundo si no cambió nada, lo que provocaba saltos periódicos en la imagen.
- **Caché de vídeo según la memoria del equipo** (de 96 a 384 MB) para equipos con poca RAM.

## 🏠 Inicio y catálogo

- **Rediseño cinematográfico de Inicio:** destacado más grande con zoom lento, transición entre títulos, viñeta, columna «A continuación» y barra de tiempo en el punto activo.
- **Prioridad a lo que funciona:** la app recuerda qué títulos reprodujeron bien y cuáles fallaron. Las filas muestran primero los que funcionan, aparece la fila «Listas para ver ahora» y el destacado evita títulos con fallos.
- **Nuevos episodios:** cada 6 horas revisa las series de Mi Lista e Historial; si sale un episodio nuevo te avisa y aparece en la fila «Nuevos episodios».
- **Filtros en Películas y Series:** por categoría, década, nota mínima y «Solo que funcionan».
- **Portadas más rápidas:** se piden en el tamaño justo, se precargan por fila y no se descargan dos veces.
- **Más fluidez al desplazarte:** menos capas gráficas, animaciones más livianas y las tarjetas no reaccionan al ratón mientras te desplazás.
- **Corrección:** la fila de servicios (Todo, Netflix, Disney+…) ya no queda tapada por el borde del destacado.

## 📥 Descargas

- **Descarga de fuentes HLS (`.m3u8`):** ahora se pueden guardar, incluidas las cifradas con AES-128. Elige la mejor calidad, baja 4 fragmentos a la vez y avisa si no hay espacio. Las emisiones en directo, el DRM y las fuentes con audio separado no se pueden descargar y lo indica con un mensaje claro.
- **Resistentes a cortes:** si el servidor corta la conexión una y otra vez, la descarga sigue en tramos de 8 MB y solo se rinde si deja de avanzar. «Reintentar» reutiliza las cabeceras originales.
- **Administrador de descargas:** espacio libre y usado, botón para abrir la carpeta, filtros (Todas, En curso, Pausadas o fallidas, Listas), progreso en vivo y confirmación antes de borrar.
- **La cola sobrevive al cierre:** si cerrás la app con descargas en curso, quedan en pausa para reanudarlas después.
- **Temporadas completas:** «Descargar temporada» usa un archivo directo y, si no hay, la fuente HLS.

## 🛡️ Anuncios y rastreadores

- **Bloqueador integrado:** en el reproductor de VideoAPI se bloquean anuncios de vídeo (VAST/VPAID), ventanas emergentes, publicidad de casinos y apuestas (incluida la red AdAngle) y rastreadores.
- El botón 🛡 muestra cuántos se bloquearon y, al pasar el ratón, si el filtro está activo. Se puede desactivar desde el mismo botón.

## ✨ Otras mejoras

- Subtítulos desde OpenSubtitles, envío a Chromecast y a televisores DLNA.
- PIN por perfil y modo infantil; copia de seguridad cifrada.
- TV en vivo: pausa, grabación y mosaico de 4 canales.
- Recomendaciones «Porque viste…» y Top 10 por puntuación.
- Mensajes de error más claros y esqueletos de carga al cambiar de sección.

---
# 📺 Super TV v3.0.0 — Edición Nativa (Rust + Tauri v2 + shinchiro libmpv 2026)

Nueva generación de **Super TV**, reescrita desde cero en **Rust + Tauri v2** para escritorio (con motor **shinchiro `libmpv` 2026 `gpu-next` / `libplacebo`**) y en **Kotlin Nativo + Jetpack Compose + Google Media3 ExoPlayer** para Android y Google TV.

---

## ⬇️ ¿Qué archivo descargar según tu dispositivo?

| Dispositivo / Sistema | Archivo recomendado | Qué incluye |
| :--- | :--- | :--- |
| **Windows 10 / 11 (Instalador Setup)** | **`Super.TV_3.0.0_x64-setup.exe`** | ⭐ **Recomendado.** Instalador limpio todo-en-uno: incluye `libmpv-2.dll` (`shinchiro 2026`), shaders GPU (Anime4K / FSR / CAS) y acceso directo. |
| **Windows 10 / 11 (Portable)** | **`SuperTV-Windows-x64-Portable.zip`** | Sin instalación: descomprimís la carpeta y abrís `SuperTV.exe`. Ya trae `libmpv-2.dll` (`shinchiro 2026`) y `shaders/` listos para usar. |
| **Windows (MSI)** | `Super.TV_3.0.0_x64_en-US.msi` | Instalador alternativo formato MSI. |
| **macOS (Apple Silicon)** | **`Super.TV_3.0.0_aarch64.dmg`** | Incluye `libmpv.2.dylib` y shaders integrados. |
| **Linux (Ubuntu / Debian)** | **`Super.TV_3.0.0_amd64.deb`** | Instala automáticamente la dependencia `libmpv2` / `libmpv1`. |
| **Linux (Universal)** | **`Super.TV_3.0.0_amd64.AppImage`** | Ejecutar directamente (`chmod +x`). |
| **Android / Android TV / Google TV** | `SuperTV-v3.0.0-Android-TV-Universal.apk` | ⚠️ **En desarrollo / adaptación — NO descargar por el momento.** |
| **Samsung Smart TV (Tizen)** | `SuperTV-v3-Samsung-Tizen.wgt` | ⚠️ **En desarrollo / adaptación — NO descargar por el momento.** |
| **LG Smart TV (webOS)** | `SuperTV-v3-LG-webOS.zip` | ⚠️ **En desarrollo / adaptación — NO descargar por el momento.** |

> ⚠️ **Aviso sobre Android y Smart TV:** Las versiones de **Android, Google TV y Smart TV** todavía no están completamente adaptadas a todos los dispositivos. **Por favor, no las descarguen por el momento** — usen la versión oficial de escritorio (**Windows, macOS o Linux**) mientras terminamos de pulirlas.

> 💡 **Windows SmartScreen:** Si Windows muestra un aviso de *"Editor desconocido"* al abrir el instalador por primera vez, hacé clic en **Más información → Ejecutar de todas formas**.

---

## ✨ Todo lo que trae la versión de PC (Setup y Portable)

- **🚀 Motor de video `shinchiro libmpv 2026` (`gpu-next` + `libplacebo` + D3D11 + HDR):**
  - Arranque más rápido de canales y películas, soporte completo de **MKV, MP4, HLS (`.m3u8`), MPEG-TS, H.264, H.265 (HEVC), AV1** y pistas de audio/subtítulos múltiples.
  - **Detección automática de placa de video:** si tu PC tiene placa dedicada (NVIDIA / AMD) o gráficos integrados compatibles, usa aceleración por hardware `d3d11va` zero-copy (mínimo uso de procesador); **si no tenés placa de video**, cambia automáticamente a modo seguro por CPU sin pantallas negras ni bloqueos.
- **⚡ Catálogo, Guías EPG y Portadas acelerados (Cloudflare Edge + SQLite FTS5 + Caché RAM):**
  - Arranque instantáneo, búsqueda en milisegundos y caché de portadas en RAM/disco para desplazarte con fluidez.
- **🗂️ Catálogos divididos por servidor:**
  - Los catálogos están **organizados y separados por fuente** (**Catálogo Principal**, **StarLatino**, **Servidor 2 / Magis**, **LaMovie** y **TMDB**) desde el botón de servidores/fuentes, para que puedas alternar libremente y que si una fuente está lenta no afecte a las demás.
- **📺 TV en vivo avanzada:**
  - **Modo 2x (Pantalla dividida)** para ver 2 canales al mismo tiempo (ideal para deportes) con cambio rápido de audio.
  - **Modo PiP (Ventana flotante)** movible y redimensionable libremente para hacer otras cosas mientras mirás.
  - **Guía EPG integrada** con búsqueda de programas y salto directo al canal.
- **🎨 Shaders GPU y calidad de imagen:** Anime4K, FSR y CAS configurables en tiempo real + Modo Técnico (tecla `I`).
- **▶️ Seguir viendo por perfil + Auto-Siguiente Episodio:** guarda el segundo exacto donde dejaste cada película o serie.
- **📥 Biblioteca Offline + Joystick:** descargas con pausa/reanudación, respaldo en `supertv.db` y compatibilidad con controles Xbox / PlayStation.
- **🔄 Auto-actualizador integrado:** te avisa dentro de la app cuando salga una nueva versión oficial en GitHub Releases.

---

## 💻 Requisitos del sistema (PC Windows)

| Nivel | Procesador (CPU) | Memoria RAM | Gráficos (GPU) | Sistema e Internet |
| :--- | :--- | :--- | :--- | :--- |
| **Mínimos** | Intel Core i3 (3.ª gen o superior) / AMD equivalente Dual-Core 64-bit | **4 GB RAM** | Integrados (Intel HD / UHD) o sin placa dedicada *(modo CPU automático)* | Windows 10 64-bit · Internet **15 Mbps+** |
| **Recomendados (Aceptables / Óptimos)** | Intel Core i3 / i5 / Ryzen 3 o superior | **8 GB RAM** | GPU con Direct3D 11 (NVIDIA GT 1030 / GTX / RTX, AMD Radeon o Intel UHD/Iris) | Windows 10 / 11 64-bit · Internet **30 Mbps+** *(para 4K o Modo 2x)* |

> ℹ️ **Nota sobre canales de Argentina:** En TV en vivo funcionan **varios canales argentinos** (deportes, noticias y aire), pero **no todos están activos al 100% todo el tiempo**, ya que dependen de la disponibilidad y estabilidad de las señales externas.

---

## 🤝 Aviso importante para la comunidad

Este proyecto se desarrolla y se comparte con mucho tiempo y dedicación para que todos puedan disfrutarlo en PC, celular y Smart TV.

- **Los reportes constructivos, sugerencias y comentarios con respeto siempre son bienvenidos** y ayudan a mejorar Super TV.
- **No se tolerarán insultos, faltas de respeto ni comentarios destructivos que no sumen al proyecto.** Ante malos comportamientos reiterados, **se cerrarán o limitarán las descargas compartidas en determinadas plataformas**.

Gracias a todos los que prueban, apoyan y suman con buena onda. 🙌
