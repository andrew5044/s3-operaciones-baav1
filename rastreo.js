/* =====================================================================
   RADAR FLOTA EJC — Rastreo por mensajes del grupo + capa ADS-B opcional
   - Mapa de Colombia (Leaflet) con departamentos (DANE) y aeródromos
   - Posición ESTIMADA de cada vuelo: interpolación por tiempo transcurrido
     entre el último punto conocido y el destino (ETA reportada o velocidad
     crucero del tipo de aeronave), con el departamento que sobrevuela
   - Fuente "Servidor": Worker (Telegram → Claude → KV) · Fuente "Este teléfono": mensajes pegados
   - ADS-B EN VIVO híbrido (servidor /api/adsb): FILTRO ESTRICTO por los ICAO24
     de rastreo/flota-autorizada.json y reemplazo de "N/A" / "No aplica" con la
     base interna (matrícula, serie, unidad, indicativo). Si hay señal ADS-B,
     manda sobre la posición estimada.
   Depende de rastreo/nucleo.js (window.RastreoNucleo).
   ===================================================================== */
(function () {
  "use strict";

  var N = window.RastreoNucleo;
  var LS_CFG = "BAAV1_RASTREO_CFG_V1";
  var LS_LOCAL = "BAAV1_RASTREO_LOCAL_V2";
  try { localStorage.removeItem("BAAV1_RASTREO_DEMO_V1"); } catch (e) {}   // datos de la antigua demo: se descartan
  var LS_CACHE = "BAAV1_RASTREO_CACHE_V1";
  var LEAFLET_JS = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js";
  var LEAFLET_CSS = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css";
  var SRI_JS = "sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=";
  var SRI_CSS = "sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=";
  var BASES = ["SKBO", "SKAP", "SKTQ", "SKLR", "SKTI", "SKPQ", "SKME", "SKMD", "SKCL", "SKUC", "SKVV", "SKSJ", "SKLT", "SKGB", "SKBG", "SKCC", "SKPS", "SKNV", "SKFL", "SKBQ"];
  var ATRASO_ALERTA_MIN = 15;
  // Posición calculada con mensajes ("≈") solo mientras es creíble: ETA vencida >10 min, sin destino >60 min
  // o reporte de hace >8 h → sale del mapa (queda en la lista como "Sin reporte de aterrizaje").
  var ESTIMADO_MAX_ATRASO_MIN = 10, ESTIMADO_SIN_DESTINO_MIN = 60, ESTIMADO_MAX_EDAD_H = 8;
  function estimadoVencido(v, p) {
    if (!p) return true;
    var edadH = (Date.now() - (Date.parse((v && (v.actualizado || (v.ancla && v.ancla.t))) || "") || 0)) / 3600000;
    if (edadH > ESTIMADO_MAX_EDAD_H) return true;
    if (p.sinDestino) return (p.minutosDesdeAncla || 0) > ESTIMADO_SIN_DESTINO_MIN;
    return (p.atrasadoMin || 0) > ESTIMADO_MAX_ATRASO_MIN;
  }

  // ---------------------------------------------------------------
  // Estado
  // ---------------------------------------------------------------
  var cfg = leer(LS_CFG, null) || { fuente: "local", url: "", tokenLectura: "", tokenIngesta: "", intervalo: 20 };
  if (cfg.fuente !== "servidor") cfg.fuente = "local";
  var estado = cfg.fuente === "local" ? (leer(LS_LOCAL, null) || N.estadoVacio()) : (leer(LS_CACHE, null) || N.estadoVacio());
  var mapa = null, capaDeptos = null, capaAeros = null, capaVuelos = null, capaMil = null, capaRastro = null, capaTrafico = null, deptos = null;
  // Todo el tráfico (civiles y demás) de adsb.fi/OpenSky, que el proceso de GitHub deja en Firebase
  var FIREBASE_TRAFICO = "https://baav1-d1225-default-rtdb.firebaseio.com/radar_trafico.json";
  var trafico = { ms: 0, ac: [], leido: 0 }, traficoAbierto = null, redibujandoTrf = false;
  var iniciado = false, visible = false, timerRender = null, timerSondeo = null, timerMov = null;
  var panel = "aeronaves", seleccion = null, ultimoSondeo = 0, errorServidor = "";
  // ADS-B en vivo (ya filtrado y enriquecido por N.filtrarADSB)
  var adsb = { aeronaves: [], ultimos: {}, descartadas: 0, totalRegion: 0, fuente: null, consultado: 0, error: "", fallos: [] };
  // 17-dic-2026: sin aviones "fantasma". Lo que no se actualiza en 2 min o ya aterrizó sale del mapa.
  var TTL_RADAR_MS = 120000;
  var ADSB_VIGENCIA_S = TTL_RADAR_MS / 1000;
  var ULTIMA_POSICION_H = 0;        // ya no se muestran últimas posiciones viejas (gris)
  var SOLO_FR24 = false;  // 8-dic-2026: FR24 + OpenSky/adsb.fi/adsb.lol (GitHub Actions → Firebase); si FR24 se cae, siguen las otras
  var FIREBASE_ADSB = "https://baav1-d1225-default-rtdb.firebaseio.com/radar_adsb.json";  // lo llena GitHub Actions (OpenSky)
  var timerADSB = null;
  var AMARILLO = "#ffd43b", NARANJA = "#ff8a00";

  function leer(k, d) { try { var v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } }
  function guardar(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function aviso(msg, tipo) { if (typeof window.notificar === "function") window.notificar(msg, tipo); }
  function ahora() { return Date.now(); }
  function hhmm(ms) { var d = new Date(ms - 5 * 3600000); return ("0" + d.getUTCHours()).slice(-2) + ":" + ("0" + d.getUTCMinutes()).slice(-2); }
  function nombreAero(c) { return c && N.AERODROMOS[c] ? N.AERODROMOS[c].nombre : (c || "—"); }
  function minutosTxt(m) { m = Math.round(m); if (Math.abs(m) < 60) return m + " min"; return Math.floor(m / 60) + " h " + Math.abs(m % 60) + " min"; }

  // ---------------------------------------------------------------
  // Departamento por punto (ray casting sobre el GeoJSON del DANE)
  // ---------------------------------------------------------------
  function dentro(x, y, anillos) {
    var ins = false;
    for (var r = 0; r < anillos.length; r++) {
      var a = anillos[r];
      for (var i = 0, j = a.length - 1; i < a.length; j = i++) {
        var xi = a[i][0], yi = a[i][1], xj = a[j][0], yj = a[j][1];
        if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) ins = !ins;
      }
    }
    return ins;
  }
  function titulo(s) { return String(s).toLowerCase().replace(/(^|\s|,)(\S)/g, function (m, a, b) { return a + b.toUpperCase(); }).replace(/\bD\.c\./i, "D.C.").replace(/\bDe\b/g, "de").replace(/\bY\b/g, "y").replace(/\bDel\b/g, "del"); }
  function departamento(lat, lon) {
    if (!deptos) return null;
    for (var k = 0; k < deptos.features.length; k++) {
      var g = deptos.features[k].geometry;
      var polys = g.type === "MultiPolygon" ? g.coordinates : [g.coordinates];
      for (var p = 0; p < polys.length; p++) if (dentro(lon, lat, polys[p])) return titulo(deptos.features[k].properties.nombre);
    }
    var mejor = null;
    Object.keys(N.AERODROMOS).forEach(function (c) {
      var a = N.AERODROMOS[c], d = N.distanciaNM(lat, lon, a.lat, a.lon);
      if (!mejor || d < mejor.d) mejor = { c: c, d: d };
    });
    return mejor ? "Fuera de límites · " + Math.round(mejor.d) + " NM de " + nombreAero(mejor.c) : null;
  }

  // ---------------------------------------------------------------
  // Estilos
  // ---------------------------------------------------------------
  function estilos() {
    if ($("rtEstilos")) return;
    var st = document.createElement("style");
    st.id = "rtEstilos";
    st.textContent =
      /* Pantalla completa tipo rastreador aéreo */
      "#viewRadar.active{padding:0!important;max-width:none!important;}" +
      ".rt-app{position:relative;height:calc(100dvh - 58px - 84px - env(safe-area-inset-top) - env(safe-area-inset-bottom));min-height:420px;overflow:hidden;background:#0b0f14;}" +
      "@media(min-width:900px){.rt-app{height:calc(100vh - 112px);}}" +
      ".rt-app.full{position:fixed;inset:0;z-index:150;height:auto;}" +
      "#rtMapa{position:absolute;inset:0;}" +
      "#rtMapa.leaflet-container{background:#0b0f14;font-family:inherit;}" +
      /* Barra superior: buscador + contadores */
      ".rt-barra{position:absolute;top:10px;left:10px;right:10px;z-index:700;display:flex;gap:8px;align-items:center;pointer-events:none;}" +
      ".rt-barra>*{pointer-events:auto;}" +
      ".rt-buscar{flex:1;max-width:420px;display:flex;align-items:center;gap:8px;background:rgba(32,34,38,.94);border-radius:12px;padding:0 12px;height:44px;box-shadow:0 6px 18px rgba(0,0,0,.45);}" +
      ".rt-buscar input{flex:1;background:none;border:none;color:#fff;font-size:16px;font-weight:600;outline:none;min-width:0;}" +
      ".rt-buscar input::placeholder{color:#9aa3ad;font-weight:500;}" +
      ".rt-chip-top{background:rgba(32,34,38,.94);color:#fff;border-radius:12px;height:44px;padding:0 12px;display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:800;box-shadow:0 6px 18px rgba(0,0,0,.45);white-space:nowrap;}" +
      ".rt-chip-top i{width:8px;height:8px;border-radius:50%;display:inline-block;}" +
      ".rt-resultados{position:absolute;top:58px;left:10px;width:min(420px,calc(100% - 20px));z-index:720;background:rgba(32,34,38,.98);border-radius:12px;overflow:hidden;box-shadow:0 12px 28px rgba(0,0,0,.55);display:none;}" +
      ".rt-resultados.on{display:block;}" +
      ".rt-resultados button{display:flex;justify-content:space-between;width:100%;background:none;border:none;border-bottom:1px solid #3a3d42;color:#fff;padding:12px 14px;font-size:14px;font-weight:700;text-align:left;cursor:pointer;}" +
      ".rt-resultados button span{color:#9aa3ad;font-weight:600;font-size:12px;}" +
      /* Botones flotantes a la derecha */
      ".rt-flotantes{position:absolute;right:10px;top:64px;z-index:700;display:flex;flex-direction:column;gap:8px;}" +
      ".rt-flotantes button{width:44px;height:44px;border-radius:12px;border:none;background:rgba(32,34,38,.94);color:#fff;font-size:18px;cursor:pointer;box-shadow:0 6px 18px rgba(0,0,0,.45);}" +
      ".rt-flotantes button.on{background:#ffd43b;color:#111;}" +
      ".rt-capas{position:absolute;right:62px;top:64px;z-index:710;background:rgba(32,34,38,.98);border-radius:12px;padding:8px;display:none;flex-direction:column;gap:4px;box-shadow:0 12px 28px rgba(0,0,0,.55);min-width:190px;}" +
      ".rt-capas.on{display:flex;}" +
      ".rt-capas button{background:none;border:none;color:#fff;text-align:left;padding:10px;border-radius:8px;font-size:13.5px;font-weight:700;cursor:pointer;}" +
      ".rt-capas button.on{background:#ffd43b;color:#111;}" +
      ".rt-capas hr{border:none;border-top:1px solid #3a3d42;margin:4px 0;}" +
      /* Aviones y etiquetas */
      ".rt-avion{filter:drop-shadow(0 1px 2px rgba(0,0,0,.9));}" +
      ".rt-etq{background:rgba(255,212,59,.88)!important;border:none!important;color:#111!important;font-weight:800;font-size:11.5px;padding:1px 6px!important;border-radius:5px!important;box-shadow:0 1px 3px rgba(0,0,0,.5)!important;}" +
      ".rt-etq.est{background:rgba(255,255,255,.82)!important;color:#333!important;}" +
      ".rt-etq.sel{background:#ff5a36!important;color:#fff!important;}" +
      ".rt-etq.mil{background:rgba(126,224,129,.9)!important;color:#0b0f14!important;}" +
      ".rt-etq.trf{background:rgba(233,238,244,.85)!important;color:#0b0f14!important;font-size:10px!important;padding:0 4px!important;}" +
      ".rt-pop-mil .leaflet-popup-content-wrapper,.rt-pop-mil .leaflet-popup-tip{background:#2a2c30;color:#fff;}.rt-pop-mil .leaflet-popup-content{margin:10px 12px;font-size:12px;line-height:1.45;}" +
      ".rt-etq.aero{background:rgba(20,22,26,.82)!important;color:#fff!important;font-weight:700;font-size:10.5px;}" +
      ".rt-etq:before{display:none!important;}" +
      "#rtMapa .leaflet-control-attribution{background:rgba(0,0,0,.55)!important;color:#bbb!important;font-size:9px!important;}#rtMapa .leaflet-control-attribution a{color:#ddd!important;}" +
      "#rtMapa .leaflet-control-zoom{display:none;}" +
      /* Barra inferior (sin selección) */
      ".rt-pie{position:absolute;left:10px;right:10px;bottom:10px;z-index:700;display:flex;gap:8px;}" +
      ".rt-pie button{flex:1;height:48px;border:none;border-radius:12px;background:rgba(32,34,38,.94);color:#fff;font-size:13px;font-weight:800;box-shadow:0 6px 18px rgba(0,0,0,.45);cursor:pointer;display:flex;align-items:center;justify-content:center;gap:8px;}" +
      ".rt-pie b{color:#ffd43b;font-size:16px;}" +
      /* Ficha inferior de la aeronave */
      ".rt-ficha{position:absolute;left:0;right:0;bottom:0;z-index:750;background:#2a2c30;color:#fff;transform:translateY(105%);transition:transform .25s ease;box-shadow:0 -10px 30px rgba(0,0,0,.5);border-radius:14px 14px 0 0;overflow:hidden;max-height:88%;display:flex;flex-direction:column;}" +
      ".rt-ficha.on{transform:none;}" +
      ".rt-f-cab{display:flex;align-items:stretch;background:#2a2c30;min-height:72px;}" +
      ".rt-f-id{flex:1;padding:12px 14px;display:flex;flex-direction:column;justify-content:center;gap:2px;min-width:0;}" +
      ".rt-f-cs{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}" +
      ".rt-f-cs b{color:#ffd43b;font-size:22px;font-weight:900;letter-spacing:.3px;}" +
      ".rt-f-tipo{background:#1f6fb2;color:#fff;font-size:12.5px;font-weight:900;padding:2px 7px;border-radius:5px;}" +
      ".rt-f-fuente{font-size:10.5px;font-weight:800;padding:2px 7px;border-radius:5px;}" +
      ".rt-f-sil{width:38%;max-width:180px;background:linear-gradient(160deg,#5b88b8,#a9c4dd);display:flex;align-items:center;justify-content:center;position:relative;}" +
      ".rt-f-sil svg{width:86%;height:auto;}" +
      ".rt-f-cerrar{position:absolute;top:6px;right:6px;width:30px;height:30px;border-radius:50%;border:none;background:rgba(0,0,0,.45);color:#fff;font-size:14px;cursor:pointer;}" +
      ".rt-f-cuerpo{overflow-y:auto;padding:8px;display:flex;flex-direction:column;gap:8px;}" +
      ".rt-f-fila{display:grid;grid-template-columns:1fr 158px;gap:8px;}" +
      ".rt-f-caja{background:#eef0f2;color:#1b1d20;border-radius:10px;padding:10px 12px;}" +
      ".rt-f-ruta{display:grid;grid-template-columns:1fr auto 1fr;align-items:center;text-align:center;}" +
      ".rt-f-ruta b{display:block;font-size:30px;font-weight:800;letter-spacing:.5px;line-height:1.05;}" +
      ".rt-f-ruta span{display:block;font-size:12px;font-weight:800;color:#333;text-transform:uppercase;}" +
      ".rt-f-avion{width:38px;height:38px;border-radius:50%;background:#fff;display:flex;align-items:center;justify-content:center;box-shadow:0 1px 3px rgba(0,0,0,.2);}" +
      ".rt-f-barra{height:5px;background:#c9ced4;border-radius:5px;margin:10px 0 6px;overflow:hidden;}.rt-f-barra div{height:100%;background:#ffb000;}" +
      ".rt-f-tiempos{display:flex;justify-content:space-between;font-size:12px;color:#6b7178;font-weight:600;}" +
      ".rt-f-mini span{display:block;font-size:11px;font-weight:800;color:#6b7178;text-transform:uppercase;}.rt-f-mini b{display:block;font-size:19px;font-weight:700;margin-bottom:6px;}" +
      ".rt-f-modelo{font-size:16px;font-weight:600;}" +
      ".rt-f-matr{display:flex;align-items:center;white-space:nowrap;}.rt-f-matr span{font-size:11px;font-weight:800;color:#6b7178;margin-right:6px;}.rt-f-matr b{font-size:16px;white-space:nowrap;}" +
      ".rt-f-mas{display:none;}.rt-f-mas.on{display:block;}" +
      ".rt-f-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:6px 14px;font-size:13px;}" +
      ".rt-f-grid span{color:#6b7178;font-weight:700;font-size:11px;text-transform:uppercase;display:block;}.rt-f-grid b{font-weight:700;}" +
      ".rt-f-reemp{margin-top:8px;font-size:12.5px;border-top:1px solid #d5d9de;padding-top:8px;}" +
      ".rt-f-reemp div{display:flex;gap:6px;flex-wrap:wrap;padding:2px 0;}.rt-f-reemp s{color:#c0392b;}.rt-f-reemp em{font-style:normal;color:#6b7178;min-width:120px;}" +
      ".rt-f-acciones{display:grid;grid-template-columns:repeat(5,1fr);background:#202226;padding:4px 0 calc(4px + env(safe-area-inset-bottom));}" +
      ".rt-f-acciones button{background:none;border:none;color:#fff;font-size:11.5px;font-weight:600;display:flex;flex-direction:column;align-items:center;gap:4px;padding:8px 2px;cursor:pointer;border-radius:8px;}" +
      ".rt-f-acciones button.on{background:#3a3d42;}" +
      ".rt-f-acciones svg{width:24px;height:24px;stroke:#fff;fill:none;stroke-width:1.6;}" +
      /* Cajón con la lista, mensajes, ADS-B y ajustes */
      ".rt-cajon{position:absolute;left:0;right:0;bottom:0;z-index:760;height:78%;background:#0e1525;border-radius:16px 16px 0 0;box-shadow:0 -12px 30px rgba(0,0,0,.6);transform:translateY(105%);transition:transform .25s ease;display:flex;flex-direction:column;}" +
      ".rt-cajon.on{transform:none;}" +
      ".rt-cajon-cab{display:flex;justify-content:space-between;align-items:center;padding:10px 12px 0;}" +
      ".rt-cajon-cab b{font-size:13px;text-transform:uppercase;color:#7dd3fc;}" +
      ".rt-cajon .rt-tabs{margin:8px 12px;}" +
      ".rt-cajon-cuerpo{flex:1;overflow-y:auto;padding:0 12px 16px;}" +
      "@media(min-width:900px){.rt-cajon{left:auto;top:0;height:auto;width:400px;border-radius:0;transform:translateX(105%);}.rt-cajon.on{transform:none;}" +
      ".rt-ficha{left:12px;right:auto;bottom:12px;width:430px;border-radius:14px;}.rt-pie{left:auto;width:430px;right:12px;}}" +
      /* Elementos de los paneles */
      ".rt-kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin-bottom:10px;}" +
      ".rt-kpi{background:rgba(10,17,32,.7);border:1px solid var(--border);border-radius:12px;padding:8px;text-align:center;}" +
      ".rt-kpi b{display:block;font-size:22px;font-weight:900;line-height:1.1;}" +
      ".rt-kpi span{font-size:9.5px;color:var(--muted);font-weight:800;text-transform:uppercase;}" +
      ".rt-tabs{display:flex;gap:4px;background:#0a1120;border:1px solid var(--border-strong);border-radius:12px;padding:3px;}" +
      ".rt-tabs button{flex:1;min-height:40px;border:none;background:none;color:var(--muted);font-weight:900;font-size:12px;border-radius:9px;cursor:pointer;}" +
      ".rt-tabs button.on{background:var(--surface-3);color:var(--text);}" +
      ".rt-card{background:#0b1324;border:1px solid var(--border);border-left:4px solid #475569;border-radius:12px;padding:10px 11px;margin-bottom:8px;cursor:pointer;}" +
      ".rt-card.vuelo{border-left-color:var(--ok);}.rt-card.atraso{border-left-color:var(--warn);}.rt-card.alerta{border-left-color:var(--danger);background:rgba(244,63,94,.06);}.rt-card.tierra{border-left-color:var(--info);}" +
      ".rt-card.sel{outline:2px solid var(--accent);}" +
      ".rt-prog{height:6px;background:#1c2740;border-radius:999px;overflow:hidden;margin:7px 0 5px;}.rt-prog div{height:100%;background:linear-gradient(90deg,#22c55e,#38bdf8);}" +
      ".rt-meta{display:flex;justify-content:space-between;gap:6px;flex-wrap:wrap;font-size:11px;color:var(--muted);}" +
      ".rt-meta b{color:var(--text);}" +
      ".rt-chips{display:flex;gap:6px;flex-wrap:wrap;margin:8px 0;}" +
      ".rt-chip{font-size:11px;font-weight:800;padding:6px 9px;border-radius:999px;background:#0f1a2e;border:1px solid var(--border-strong);color:#cfe3ff;cursor:pointer;}" +
      ".rt-ev{font-size:11.5px;border-bottom:1px solid var(--border);padding:7px 0;}" +
      ".rt-ev .q{color:var(--faint);font-size:10.5px;}" +
      ".rt-iframe{width:100%;height:50vh;border:0;border-radius:12px;background:#0a1120;}";
    document.head.appendChild(st);
  }

  // ---------------------------------------------------------------
  // Carga perezosa de Leaflet y del mapa de departamentos
  // ---------------------------------------------------------------
  function cargarLeaflet() {
    return new Promise(function (ok, fallo) {
      if (window.L) return ok();
      var css = document.createElement("link");
      css.rel = "stylesheet"; css.href = LEAFLET_CSS; css.integrity = SRI_CSS; css.crossOrigin = "";
      document.head.appendChild(css);
      var s = document.createElement("script");
      s.src = LEAFLET_JS; s.integrity = SRI_JS; s.crossOrigin = ""; s.onload = function () { ok(); }; s.onerror = function () { fallo(new Error("No se pudo cargar el mapa (sin conexión)")); };
      document.head.appendChild(s);
    });
  }

  // Capas base: satélite (por defecto, como los rastreadores aéreos), oscuro y claro
  var BASES_MAPA = {
    satelite: { n: "🛰️ Satélite", url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", attr: "Imágenes © Esri, Maxar, Earthstar Geographics", etiquetas: true, max: 19 },
    oscuro: { n: "🌑 Oscuro", url: "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", attr: "© OpenStreetMap · © CARTO", sub: "abcd", max: 18 },
    claro: { n: "🗺️ Claro", url: "https://{s}.basemaps.cartocdn.com/voyager/{z}/{x}/{y}{r}.png", attr: "© OpenStreetMap · © CARTO", sub: "abcd", max: 18 }
  };
  var capaBase = null, capaEtiquetasBase = null, seguir = false, verRuta = true, verMas = false;

  function ponerBase(clave) {
    var b = BASES_MAPA[clave] || BASES_MAPA.satelite;
    if (capaBase) mapa.removeLayer(capaBase);
    if (capaEtiquetasBase) { mapa.removeLayer(capaEtiquetasBase); capaEtiquetasBase = null; }
    capaBase = L.tileLayer(b.url, { subdomains: b.sub || "abc", maxZoom: b.max, maxNativeZoom: b.max, attribution: b.attr + " · Límites: DANE" }).addTo(mapa);
    capaBase.bringToBack();
    if (b.etiquetas) {
      capaEtiquetasBase = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", { maxZoom: 19, opacity: .9 }).addTo(mapa);
    }
    cfg.mapaBase = clave; guardar(LS_CFG, cfg);
  }

  function crearMapa() {
    mapa = L.map("rtMapa", { fadeAnimation: false, zoomControl: true, attributionControl: true, maxBounds: [[-8, -88], [17, -60]], minZoom: 5, maxZoom: 18 }).setView([4.6, -74.1], 6);
    ponerBase(cfg.mapaBase || "satelite");

    capaDeptos = L.layerGroup();
    fetch("data/departamentos.geojson").then(function (r) { return r.json(); }).then(function (g) {
      deptos = g;
      L.geoJSON(g, { interactive: false, style: { color: "#ffffff", weight: 1, opacity: .35, fill: false } }).addTo(capaDeptos);
      render();
    }).catch(function () {});
    if (cfg.verDeptos) capaDeptos.addTo(mapa);

    // Aeródromos: punto pequeño; el código ICAO aparece al acercarse
    capaAeros = L.layerGroup().addTo(mapa);
    Object.keys(N.AERODROMOS).forEach(function (c) {
      var a = N.AERODROMOS[c], base = BASES.indexOf(c) !== -1;
      L.circleMarker([a.lat, a.lon], { radius: base ? 4 : 3, color: "#111", weight: 1, fillColor: base ? "#ffd43b" : "#e8edf2", fillOpacity: .9, interactive: false })
        .bindTooltip(c, { permanent: true, direction: "bottom", offset: [0, 4], className: "rt-etq aero" })
        .addTo(capaAeros);
    });
    function etiquetasAeros() {
      var z = mapa.getZoom();
      capaAeros.eachLayer(function (l) { var t = l.getTooltip(); if (t && t.getElement()) t.getElement().style.display = z >= 8 ? "" : "none"; });
    }
    mapa.on("zoomend", etiquetasAeros);
    setTimeout(etiquetasAeros, 50);

    capaRastro = L.layerGroup().addTo(mapa);
    capaTrafico = L.layerGroup();
    if (cfg.verTrafico !== false) capaTrafico.addTo(mapa);
    var trfMov = null;
    mapa.on("zoomend", function () { dibujarTrafico(); });
    mapa.on("moveend", function () { clearTimeout(trfMov); trfMov = setTimeout(function () { cargarTrafico(true); }, 1500); });
    setTimeout(cargarTrafico, 0);
    capaMil = L.layerGroup();
    if (cfg.verMil !== false) capaMil.addTo(mapa);
    capaVuelos = L.layerGroup().addTo(mapa);
    mapa.on("click", function () { traficoAbierto = null; if (seleccion) { seleccion = null; pintarFicha(); render(); } $("rtResultados").className = "rt-resultados"; });
    mapa.on("dragstart", function () { if (seguir) { seguir = false; pintarFicha(); } });
  }

  // ---------------------------------------------------------------
  // Cálculo de la situación de cada aeronave
  // ---------------------------------------------------------------
  /** ¿Aterrizó? on_ground, o altitud ≤ 0 con velocidad mínima */
  function aterrizo(x) {
    if (!x) return true;
    if (x.enTierra === true) return true;
    var alt = typeof x.altitudFt === "number" ? x.altitudFt : null, vel = typeof x.velocidadKt === "number" ? x.velocidadKt : null;
    return alt !== null && alt <= 0 && (vel === null || vel < 50);
  }
  function msDeContacto(x, consultado) {
    return x.vistoMs || ((consultado || Date.now()) - (Number(x.segundosDesdeContacto) || 0) * 1000);
  }
  /** Limpieza estricta: fuera del estado activo todo lo que aterrizó o lleva más de 2 min sin actualizar */
  function purgarFantasmas() {
    var ahoraMs = Date.now();
    adsb.aeronaves = (adsb.aeronaves || []).filter(function (x) { return x && ahoraMs - msDeContacto(x, adsb.consultado) <= TTL_RADAR_MS && !aterrizo(x); });
    adsb.militares = (adsb.militares || []).filter(function (x) { return x && ahoraMs - msDeContacto(x, adsb.consultado) <= TTL_RADAR_MS && !aterrizo(x); });
    adsb.ultimos = {};
    trafico.ac = (trafico.ac || []).filter(function (t) {
      return t && ahoraMs - (t[10] || 0) <= TTL_RADAR_MS && !t[9] && !(typeof t[6] === "number" && t[6] <= 0 && (t[7] == null || t[7] < 50));
    });
  }
  /** Posición ADS-B extrapolada (rumbo y velocidad desde el último contacto) para que se mueva suave */
  function adsbVigente(a) {
    var x = null;
    for (var i = 0; i < adsb.aeronaves.length; i++) if (adsb.aeronaves[i].matricula === a.matricula) { x = adsb.aeronaves[i]; break; }
    if (!x || x.lat === null || x.lon === null) return null;
    var edad = x.vistoMs ? (Date.now() - x.vistoMs) / 1000 : (Date.now() - adsb.consultado) / 1000 + (x.segundosDesdeContacto || 0);
    if (edad > ADSB_VIGENCIA_S || aterrizo(x)) return null;
    var lat = x.lat, lon = x.lon;
    if (!x.enTierra && x.velocidadKt && x.rumbo !== null && edad < 240) {   // se mueve suave entre consultas
      var nm = x.velocidadKt * edad / 3600, ang = x.rumbo * Math.PI / 180;
      lat += (nm / 60) * Math.cos(ang);
      lon += (nm / 60) * Math.sin(ang) / Math.cos(lat * Math.PI / 180);
    }
    return { dato: x, lat: lat, lon: lon, edad: Math.round(edad) };
  }

  /** Indicativo transmitido que es OTRA matrícula de la flota (ej. código de EJC 1118 volando como "EJC1106") */
  function indicativoDistinto(a, x) {
    if (!x || !x.callsign) return null;
    var cs = String(x.callsign).toUpperCase().replace(/[\s-]/g, "");
    if (!/^EJC\d{4}$/.test(cs)) return null;
    return cs === a.matricula.replace(/[\s-]/g, "") ? null : cs;
  }

  /** Última posición ADS-B conocida (si ya no transmite): para verla estacionada o donde se perdió la señal */
  function adsbUltimo(a) {
    var u = adsb.ultimos && adsb.ultimos[a.matricula.replace(/\W/g, "")];
    if (!u || typeof u.lat !== "number" || typeof u.lon !== "number" || !u.vistoMs) return null;
    if (!N.esRegistroAutorizado(u)) return null;
    var edadH = (Date.now() - u.vistoMs) / 3600000;
    if (!ULTIMA_POSICION_H || edadH > ULTIMA_POSICION_H) return null;
    return { dato: u, lat: u.lat, lon: u.lon, edadMin: Math.round(edadH * 60) };
  }

  function situacion() {
    var t = ahora();
    var lista = [];
    N.FLOTA.forEach(function (a) {
      var v = estado.vuelos[a.matricula];
      var vivo = adsbVigente(a);
      if (vivo) {
        lista.push({ a: a, v: v || null, vivo: vivo, clase: vivo.dato.enTierra ? "adsbTierra" : "adsb",
          p: v && v.estado === "EN_VUELO" ? N.posicionEstimada(v, t) : null, depto: departamento(vivo.lat, vivo.lon) });
        return;
      }
      if (!v) {
        var ult = adsbUltimo(a);
        if (ult) { lista.push({ a: a, v: null, ultimo: ult, clase: "ultimo", depto: departamento(ult.lat, ult.lon) }); return; }
        lista.push({ a: a, v: null, clase: "sin" }); return;
      }
      if (v.estado === "EN_VUELO") {
        // Si su última señal (FR24) es posterior al último reporte, se muestra donde se vio por última vez
        var ultV = adsbUltimo(a);
        if (ultV && ultV.dato.vistoMs > (Date.parse(v.actualizado || "") || 0)) { lista.push({ a: a, v: v, ultimo: ultV, clase: "ultimo", depto: departamento(ultV.lat, ultV.lon) }); return; }
        var p = N.posicionEstimada(v, t);
        if (p && estimadoVencido(v, p)) { lista.push({ a: a, v: v, p: p, clase: "vencido", depto: null }); return; }
        var clase = !p ? "sinpos" : (p.atrasadoMin > ATRASO_ALERTA_MIN * 2 ? "alerta" : (p.atrasadoMin > ATRASO_ALERTA_MIN ? "atraso" : "vuelo"));
        lista.push({ a: a, v: v, p: p, clase: clase, depto: p ? departamento(p.lat, p.lon) : null });
      } else if (v.estado === "EN_TIERRA") {
        var ap = v.ubicacion && N.AERODROMOS[v.ubicacion];
        lista.push({ a: a, v: v, clase: "tierra", depto: ap ? departamento(ap.lat, ap.lon) : null });
      } else {
        lista.push({ a: a, v: v, clase: "sin" });
      }
    });
    return lista;
  }

  function iconoAvion(rumbo, estimada, seleccionado, viejo) {
    var tam = seleccionado ? 38 : 30;
    var relleno = seleccionado ? "#ff5a36" : (viejo ? "#b8bec6" : "#ffd43b");
    var svg = '<svg class="rt-avion" width="' + tam + '" height="' + tam + '" viewBox="0 0 24 24" style="transform:rotate(' + Math.round(rumbo || 0) + 'deg)">' +
      '<path fill="' + relleno + '" fill-opacity="' + (estimada && !seleccionado ? .6 : 1) + '" stroke="' + (estimada ? "#ffffff" : "#1a1a1a") + '" stroke-width="' + (estimada ? 1.1 : .7) + '"' + (estimada ? ' stroke-dasharray="1.6 1.2"' : '') +
      ' d="M12 1.5c.8 0 1.4 1 1.4 2.4v5.3l7.6 4.4v2.1l-7.6-2.3v4.9l2.3 1.7v1.6L12 20.6l-3.7 1v-1.6l2.3-1.7v-4.9l-7.6 2.3v-2.1l7.6-4.4V3.9c0-1.4.6-2.4 1.4-2.4z"/></svg>';
    return L.divIcon({ html: svg, className: "", iconSize: [tam, tam], iconAnchor: [tam / 2, tam / 2] });
  }

  function seleccionar(mat) {
    seleccion = mat; verMas = false;
    if (traficoAbierto || milAbierto) { traficoAbierto = null; milAbierto = null; if (mapa) mapa.closePopup(); if (capaRastro) capaRastro.clearLayers(); dibujarTrafico(); }
    var cj = $("rtCajon"); if (cj) cj.className = "rt-cajon";
    render(); pintarFicha();
    if (panel === "aeronaves") pintarPanel();
  }

  /** Posición a dibujar: ADS-B vigente > estimada por mensajes > aeródromo en tierra */
  function posicionDe(s) {
    if (s.vivo) return { lat: s.vivo.lat, lon: s.vivo.lon, rumbo: s.vivo.dato.rumbo, estimada: false, tierra: s.vivo.dato.enTierra };
    if (s.ultimo) return { lat: s.ultimo.lat, lon: s.ultimo.lon, rumbo: s.ultimo.dato.rumbo, estimada: false, tierra: s.ultimo.dato.enTierra, viejo: true };
    if (s.clase === "vencido") return null;
    if (s.v && s.v.estado === "EN_VUELO" && s.p) return { lat: s.p.lat, lon: s.p.lon, rumbo: s.p.rumbo, estimada: true, tierra: false };
    return null;   // en tierra por mensajes: fuera del mapa, sigue en la lista
  }

  // ---------------------------------------------------------------
  // Otros militares / Fuerza Pública (sin matrícula en las redes comerciales)
  // Los escribe el proceso de GitHub Actions en radar_adsb.militares
  // ---------------------------------------------------------------
  var COLOR_MIL = "#7ee081";
  function iconoMil(m) {
    var svg = '<svg width="24" height="24" viewBox="0 0 24 24" style="transform:rotate(' + Math.round(m.rumbo || 0) + 'deg)">' +
      '<path fill="' + (m.enTierra ? "#b8bec6" : COLOR_MIL) + '" stroke="#0b0f14" stroke-width=".8" d="M12 1.5c.8 0 1.4 1 1.4 2.4v5.3l7.6 4.4v2.1l-7.6-2.3v4.9l2.3 1.7v1.6L12 20.6l-3.7 1v-1.6l2.3-1.7v-4.9l-7.6 2.3v-2.1l7.6-4.4V3.9c0-1.4.6-2.4 1.4-2.4z"/></svg>';
    return L.divIcon({ html: svg, className: "", iconSize: [24, 24], iconAnchor: [12, 12], popupAnchor: [0, -10] });
  }
  // Tipo ICAO de Flightradar24 → tipo interno de la flota
  var TIPO_ICAO = { B350: "B-350", BE20: "B-200", BE9L: "C-90", AC90: "TC-690", AC95: "TC-690", C208: "C-208B", AN32: "AN-32", C212: "C-212" };
  /**
   * Para una aeronave anónima de Flightradar24 (sin hex ni matrícula), sugiere cuál de la flota
   * PODRÍA ser: solo si hay exactamente UN avión de ese tipo en vuelo (según mensajes del grupo o
   * su última señal ADS-B en vuelo de los últimos 90 min) que no esté ya ubicado por ADS-B en vivo,
   * y solo si no hay otra anónima del mismo tipo. Nunca se presenta como confirmado.
   */
  // ---- Identificar aeronaves ocultas por FR24 (sin hex) ----
  // 1) Tipos que en Colombia solo opera la BAAV1: si hay una sola de ese tipo en la flota, es ella.
  var TIPOS_EXCLUSIVOS = { AN32: true };
  // 2) Asignación manual desde la ventana de la aeronave, compartida en Firebase por vuelo (fr24_id).
  var FIREBASE_ASIG = "https://baav1-d1225-default-rtdb.firebaseio.com/radar_asignaciones";
  var asignaciones = {}, asigMs = 0;
  // Última posición de la flota vista solo por FR24 (ocultas/asignadas): el proceso automático no la
  // conoce, así que la app la guarda para que, al perder la señal, quede en el mapa con su hora.
  var FIREBASE_ULT_FR24 = "https://baav1-d1225-default-rtdb.firebaseio.com/radar_fr24_ultimos";
  var ultFR24 = {}, ultFR24Escrito = {};
  function cargarAsignaciones(forzar) {
    if (!forzar && Date.now() - asigMs < 15000) return Promise.resolve(asignaciones);
    asigMs = Date.now();
    fetch(FIREBASE_ULT_FR24 + ".json?t=" + Date.now(), { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { if (j && typeof j === "object") Object.keys(j).forEach(function (c) { if (!ultFR24[c] || (j[c].vistoMs || 0) > (ultFR24[c].vistoMs || 0)) ultFR24[c] = j[c]; }); }).catch(function () {});
    return fetch(FIREBASE_ASIG + ".json?t=" + Date.now(), { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { asignaciones = j && typeof j === "object" ? j : {}; return asignaciones; }).catch(function () { return asignaciones; });
  }
  function guardarUltimasFR24(base) {
    if (!base) return;
    (base.aeronaves || []).forEach(function (x) {
      if (x.fuente !== "Flightradar24" || !x.vistoMs || typeof x.lat !== "number") return;
      var c = String(x.matricula).replace(/\W/g, "");
      if (ultFR24[c] && (ultFR24[c].vistoMs || 0) >= x.vistoMs) return;
      ultFR24[c] = JSON.parse(JSON.stringify(x));
      if (Date.now() - (ultFR24Escrito[c] || 0) > 30000) {   // como máximo una escritura cada 30 s por aeronave
        ultFR24Escrito[c] = Date.now();
        fetch(FIREBASE_ULT_FR24 + "/" + encodeURIComponent(c) + ".json", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(ultFR24[c]) }).catch(function () {});
      }
    });
    Object.keys(ultFR24).forEach(function (c) {
      var u = ultFR24[c];
      if (!u || Date.now() - (u.vistoMs || 0) > 2 * 3600000 || !N.esRegistroAutorizado(u)) return;
      if (!base.ultimos[c] || (base.ultimos[c].vistoMs || 0) < u.vistoMs) base.ultimos[c] = u;
    });
  }
  function flotaPorTexto(t) {
    var d = String(t || "").replace(/\D/g, "");
    if (!d) return null;
    return N.FLOTA.filter(function (a) { return a.matricula.replace(/\D/g, "") === d || a.matricula.replace(/\D/g, "").slice(-d.length) === d && d.length >= 3; })[0] || null;
  }
  /** Cualquier avión del tráfico de FR24 al que el usuario le asignó una matrícula pasa a la flota */
  function sumarTraficoAsignado(base) {
    if (!Array.isArray(base.militares)) base.militares = [];
    var ids = {};
    [].concat(base.militares, base.aeronaves || []).forEach(function (y) { var i = y && fr24IdDe(y); if (i) ids[i] = 1; });
    (trafico.ac || []).forEach(function (t) {
      var id = t[12], asig = id && asignaciones[id];
      if (!asig || ids[id] || Date.now() - (asig.ms || 0) > 24 * 3600000 || Date.now() - t[10] > TTL_RADAR_MS) return;
      base.militares.push({ id: "FR24-" + id, hex: null, callsign: t[1], matricula: null, tipo: t[3], lat: t[4], lon: t[5], enTierra: !!t[9],
        altitudFt: t[6], velocidadKt: t[7], rumbo: t[8], squawk: null, vistoMs: t[10], fuente: "Flightradar24", motivo: "asignada a mano (tráfico FR24)" });
    });
  }
  function identificarAnonimos(base) {
    if (!base || !Array.isArray(base.militares)) return;
    var quedan = [];
    base.militares.forEach(function (m) {
      var id = fr24IdDe(m), a = null, motivo = "";
      var asig = id && asignaciones[id];
      if (asig && asig.matricula && Date.now() - (asig.ms || 0) < 24 * 3600000) { a = N.FLOTA.filter(function (f) { return f.matricula === asig.matricula; })[0]; motivo = "asignada a mano"; }
      if (!a && !m.hex && TIPOS_EXCLUSIVOS[String(m.tipo || "").toUpperCase()]) {
        var tipo = TIPO_ICAO[String(m.tipo).toUpperCase()];
        var cand = N.FLOTA.filter(function (f) { return f.tipo === tipo; });
        var anonMismoTipo = base.militares.filter(function (x) { return !x.hex && String(x.tipo || "").toUpperCase() === String(m.tipo).toUpperCase(); }).length;
        if (cand.length === 1 && anonMismoTipo === 1) { a = cand[0]; motivo = "única " + tipo + " de la flota"; }
      }
      if (!a && !m.hex) {
        // 3) OpenSky/adsb.fi ya identificó una aeronave de la flota del mismo tipo justo ahí: es la misma
        var tipoM = TIPO_ICAO[String(m.tipo || "").toUpperCase()];
        var cerca = base.aeronaves.filter(function (x) {
          var f = N.FLOTA.filter(function (y) { return y.matricula === x.matricula; })[0];
          if (!f || x.fuente === "Flightradar24" || typeof x.lat !== "number" || Math.abs((x.vistoMs || 0) - (m.vistoMs || 0)) > 10 * 60000) return false;
          var dLat = Math.abs(x.lat - m.lat), dLon = Math.abs(x.lon - m.lon);
          var mismaAlt = typeof x.altitudFt === "number" && typeof m.altitudFt === "number" && Math.abs(x.altitudFt - m.altitudFt) < 1500 || (x.enTierra && m.enTierra);
          // mismo tipo a ≤15 km, o cualquier tipo a ≤5 km y misma altitud (la tabla puede tener el modelo mal)
          return (f.tipo === tipoM && dLat < 0.15 && dLon < 0.15) || (dLat < 0.05 && dLon < 0.05 && mismaAlt);
        });
        if (cerca.length === 1) { a = N.FLOTA.filter(function (f) { return f.matricula === cerca[0].matricula; })[0]; motivo = "misma posición que OpenSky"; }
      }
      if (!a) { quedan.push(m); return; }
      // Ya tiene señal propia (con su hex) más reciente: se respeta esa
      var previa = base.aeronaves.filter(function (x) { return x.matricula === a.matricula; })[0];
      if (previa && (previa.vistoMs || 0) >= (m.vistoMs || 0) && previa.fuente !== "Flightradar24") { return; }
      var r = a.hex ? N.filtrarADSB([{ hex: a.hex, flight: m.callsign, r: null, t: m.tipo, lat: m.lat, lon: m.lon, alt_baro: m.enTierra ? "ground" : m.altitudFt,
        gs: m.velocidadKt, track: m.rumbo, squawk: m.squawk, seen: Math.max(0, (Date.now() - (m.vistoMs || Date.now())) / 1000) }], "Flightradar24").aeronaves[0]
        : { hex: null, matricula: a.matricula, serie: a.serie || null, modelo: a.modelo || a.tipo || null, callsign: m.callsign || null, unidad: a.unidad || null,   // sin código en la tabla
            lat: m.lat, lon: m.lon, altitudFt: m.altitudFt, enTierra: !!m.enTierra, velocidadKt: m.velocidadKt, rumbo: m.rumbo, vsFpm: m.vs || null, squawk: m.squawk || null,
            emergencia: null, segundosDesdeContacto: Math.max(0, (Date.now() - (m.vistoMs || Date.now())) / 1000), mlat: false, fuente: "Flightradar24", reemplazados: [] };
      if (!r) { quedan.push(m); return; }
      if (!Array.isArray(r.reemplazados)) r.reemplazados = [];
      remapear(r);
      Object.assign(r, { fr24Id: id, vistoMs: m.vistoMs, vs: m.vs, identificada: motivo, asignadaManual: motivo === "asignada a mano", hexOculto: true, fuente: "Flightradar24" });
      if (previa) base.aeronaves.splice(base.aeronaves.indexOf(previa), 1);
      base.aeronaves.push(r);
      var c = String(a.matricula).replace(/\W/g, "");
      if (!base.ultimos[c] || (base.ultimos[c].vistoMs || 0) <= r.vistoMs) base.ultimos[c] = r;
      // la trayectoria acumulada como "verde" pasa a la matrícula
      var k = m.hex || m.id; if (rastros[k] && !rastros[a.matricula]) rastros[a.matricula] = rastros[k].slice();
    });
    base.militares = quedan;
  }
  function asignarMatricula(id, tipo) {
    var sug = N.FLOTA.filter(function (f) { return f.tipo === TIPO_ICAO[String(tipo || "").toUpperCase()]; }).map(function (f) { return f.matricula; });
    var t = window.prompt("¿Qué aeronave de la BAAV1 es este " + (tipo || "avión") + "?\nEscribe el número (ej. 1147)" + (sug.length ? ".\nDe la flota con ese tipo: " + sug.join(", ") : "") +
      "\n\nSe compartirá con todos los teléfonos mientras dure este vuelo.", sug.length === 1 ? sug[0].replace(/\D/g, "") : "");
    if (t === null) return;
    var a = flotaPorTexto(t);
    if (!a) { aviso("No encontré esa matrícula en la flota", "err"); return; }
    fetch(FIREBASE_ASIG + "/" + encodeURIComponent(id) + ".json", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ matricula: a.matricula, ms: Date.now() }) })
      .then(function (r) { if (!r.ok) throw new Error(); asignaciones[id] = { matricula: a.matricula, ms: Date.now() }; milAbierto = null; aviso("✅ Asignado: " + a.matricula, "ok"); traficoAbierto = null; return sondearADSB(); })
      .catch(function () { aviso("No se pudo guardar la asignación", "err"); });
  }
  function quitarAsignacion(id) {
    if (!window.confirm("¿Quitar la matrícula asignada a esta aeronave?")) return;
    fetch(FIREBASE_ASIG + "/" + encodeURIComponent(id) + ".json", { method: "DELETE" }).then(function () { delete asignaciones[id]; seleccion = null; pintarFicha(); return sondearADSB(); });
  }
  document.addEventListener("click", function (e) {
    var b = e.target.closest && e.target.closest("[data-asignar],[data-quitar-asig]");
    if (!b) return;
    e.preventDefault(); e.stopPropagation();
    if (b.hasAttribute("data-asignar")) asignarMatricula(b.getAttribute("data-asignar"), b.getAttribute("data-tipo"));
    else quitarAsignacion(b.getAttribute("data-quitar-asig"));
  }, true);

  function probableFlota(m, anonimasPorTipo) {
    var tipo = TIPO_ICAO[String(m.tipo || "").toUpperCase()];
    if (m.hex || !tipo || anonimasPorTipo[tipo] !== 1) return null;
    var cand = N.FLOTA.filter(function (a) {
      if (a.tipo !== tipo || adsbVigente(a)) return false;
      var v = estado.vuelos[a.matricula];
      if (v && v.estado === "EN_VUELO") return true;
      var u = adsbUltimo(a);
      return !!(u && !u.dato.enTierra && u.edadMin <= 90);
    });
    return cand.length === 1 ? cand[0].matricula : null;
  }
  function nombreMil(m) {
    if (m.probable) return "¿" + m.probable + "?";
    return m.callsign || m.matricula || (m.hex ? "MIL " + m.hex : (m.tipo || "?") + " · sin identificar");
  }
  function popupMil(m) {
    var edad = Math.max(0, Math.round((Date.now() - (m.vistoMs || Date.now())) / 60000));
    return '<div style="font-weight:900;font-size:14px;">' + esc(nombreMil(m)) + (m.tipo ? ' <span style="font-weight:600;font-size:11px;opacity:.75;">' + esc(m.tipo) + '</span>' : '') + '</div>' +
      (m.descripcion ? '<div>' + esc(m.descripcion) + '</div>' : '') +
      '<div>Matrícula: <b>' + esc(m.matricula || "N/A") + '</b> · Indicativo: <b>' + esc(m.callsign || "N/A") + '</b></div>' +
      (m.operador ? '<div>Operador: <b>' + esc(m.operador) + '</b></div>' : '') +
      '<div>' + (m.enTierra ? 'En tierra' : 'Altitud: <b>' + (m.altitudFt != null ? m.altitudFt.toLocaleString("es-CO") + ' ft' : '—') + '</b>') +
        ' · Velocidad: <b>' + (m.velocidadKt != null ? m.velocidadKt + ' kt' : '—') + '</b></div>' +
      (m.probable ? '<div style="color:#ffd43b;margin-top:4px;">Probablemente <b>' + esc(m.probable) + '</b>: es el único ' + esc(TIPO_ICAO[String(m.tipo).toUpperCase()] || m.tipo) + ' de la flota en vuelo según los mensajes o su última señal. <b>No confirmado</b>: Flightradar24 oculta su identidad.</div>' : '') +
      '<div style="font-size:10.5px;opacity:.7;margin-top:4px;">Hex ' + esc(m.hex || "oculto") + (m.squawk && m.squawk !== "0" ? ' · squawk ' + esc(m.squawk) : '') + ' · ' + esc(m.motivo || "") + ' · ' + esc(m.fuente || "") + ' · hace ' + edad + ' min</div>' +
      (fr24IdDe(m) && !m.hex ? '<button type="button" data-asignar="' + esc(fr24IdDe(m)) + '" data-tipo="' + esc(m.tipo || "") + '" style="margin-top:6px;width:100%;min-height:34px;border-radius:8px;border:1px solid #ffd43b;background:#ffd43b;color:#111;font-weight:800;cursor:pointer;">✈️ Es de la BAAV1: asignar matrícula</button>'
        : '<div style="font-size:10.5px;opacity:.7;">No es de la flota BAAV1.</div>');
  }
  // ---- Todo el tráfico, con filtro ----
  // Todo el tráfico desde Flightradar24, solo para la zona que se ve en el mapa (como la app de FR24):
  // así cada consulta trae menos aeronaves y gasta menos créditos. Al mover el mapa se vuelve a pedir.
  var TRAFICO_CADA_MS = 60000, TRAFICO_MIN_MS = 15000;
  /** Respaldo: tráfico de OpenSky/adsb.fi/adsb.lol que deja el proceso de GitHub en Firebase */
  function cargarTraficoRespaldo(motivo) {
    return fetch(FIREBASE_TRAFICO + "?t=" + Date.now(), { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        if (j && Array.isArray(j.ac)) { trafico.ms = j.ms || Date.now(); trafico.ac = j.ac; trafico.respaldo = true; }
        trafico.error = motivo || ""; dibujarTrafico(); pintarCapas(); mostrarEstadoFR24();
      }).catch(function () { trafico.error = motivo || ""; mostrarEstadoFR24(); });
  }
  function cargarTrafico(forzar) {
    if (!mapa || !mapa.hasLayer(capaTrafico)) return Promise.resolve(null);
    if (!tokenFR24()) { if (Date.now() - trafico.leido < TRAFICO_MIN_MS) return Promise.resolve(null); trafico.leido = Date.now(); return cargarTraficoRespaldo(""); }
    if (Date.now() - trafico.leido < (forzar ? TRAFICO_MIN_MS : TRAFICO_CADA_MS)) return Promise.resolve(null);
    trafico.leido = Date.now();
    var v = mapa.getBounds();
    var n = Math.min(v.getNorth(), 16), sur = Math.max(v.getSouth(), -6), o = Math.max(v.getWest(), -84), e = Math.min(v.getEast(), -64);
    if (n <= sur || e <= o) { trafico.ac = []; dibujarTrafico(); return Promise.resolve(null); }
    var b = [n.toFixed(3), sur.toFixed(3), o.toFixed(3), e.toFixed(3)].join(",");
    return fetch("https://fr24api.flightradar24.com/api/live/flight-positions/full?bounds=" + b,
      { headers: { Authorization: "Bearer " + tokenFR24(), "Accept-Version": "v1", Accept: "application/json" }, cache: "no-store" })
      .then(function (r) {
        if (r.status === 402) throw new Error("Flightradar24: sin créditos");
        if (r.status === 429) throw new Error("Flightradar24: límite de consultas por minuto");
        if (!r.ok) throw new Error("Flightradar24 respondió " + r.status);
        return r.json();
      })
      .then(function (j) {
        var ahora = Date.now();
        trafico.ms = ahora; trafico.error = ""; trafico.respaldo = false;
        trafico.ac = (j.data || []).filter(function (f) { return typeof f.lat === "number" && typeof f.lon === "number"; }).map(function (f) {
          var ts = f.timestamp ? Date.parse(f.timestamp) : ahora, tierra = (f.alt === 0 || f.alt == null) && (Number(f.gspeed) || 0) < 50;
          return [limpioFR(f.hex) ? String(f.hex).toUpperCase() : null, limpioFR(f.callsign), limpioFR(f.reg), limpioFR(f.type), f.lat, f.lon,
            tierra ? 0 : (typeof f.alt === "number" ? f.alt : null), typeof f.gspeed === "number" ? f.gspeed : null, typeof f.track === "number" ? f.track : null,
            tierra ? 1 : 0, ts, "F", f.fr24_id || null, limpioFR(f.orig_iata || f.orig_icao), limpioFR(f.dest_iata || f.dest_icao)];
        });
        dibujarTrafico(); pintarCapas(); mostrarEstadoFR24();
      })
      .catch(function (e) { return cargarTraficoRespaldo(e.message); });
  }
  /** Las que ya salen como flota (amarillo) o sin identificar (verde) no se repiten en el tráfico */
  function yaMostrada(t) {
    var asig = t[12] && asignaciones[t[12]];
    if (asig && asig.matricula && Date.now() - (asig.ms || 0) < 24 * 3600000) return true;   // ya sale con su matrícula
    if (!t[12] || !fr24.datos) return false;
    return [].concat(fr24.datos.aeronaves || [], fr24.datos.militares || []).some(function (y) { return y && fr24IdDe(y) === t[12]; });
  }
  function pasaFiltro(t) {
    var f = cfg.filtroTrafico || {};
    if (f.ocultarTierra && t[9]) return false;
    var q = String(f.texto || "").trim().toUpperCase();
    if (!q) return true;
    return q.split(/[\s,]+/).some(function (w) {
      return w && [t[0], t[1], t[2], t[3]].some(function (v) { return v && String(v).toUpperCase().replace(/[\s-]/g, "").indexOf(w.replace(/[\s-]/g, "")) !== -1; });
    });
  }
  function iconoTrafico(t, abierto) {
    var tam = abierto ? 26 : 18;
    var svg = '<svg width="' + tam + '" height="' + tam + '" viewBox="0 0 24 24" style="transform:rotate(' + Math.round(t[8] || 0) + 'deg)">' +
      '<path fill="' + (abierto ? "#ff5a36" : t[9] ? "#9aa3ad" : "#e9eef4") + '" stroke="#0b0f14" stroke-width=".9" d="M12 1.5c.8 0 1.4 1 1.4 2.4v5.3l7.6 4.4v2.1l-7.6-2.3v4.9l2.3 1.7v1.6L12 20.6l-3.7 1v-1.6l2.3-1.7v-4.9l-7.6 2.3v-2.1l7.6-4.4V3.9c0-1.4.6-2.4 1.4-2.4z"/></svg>';
    return L.divIcon({ html: svg, className: "", iconSize: [tam, tam], iconAnchor: [tam / 2, tam / 2], popupAnchor: [0, -8] });
  }
  function traficoTotal() { return (trafico.ac || []).filter(function (t) { return Date.now() - t[10] <= TTL_RADAR_MS && !t[9] && !yaMostrada(t); }).length; }
  function traficoVisible() { return (trafico.ac || []).filter(function (t) { return Date.now() - t[10] <= TTL_RADAR_MS && !t[9] && !yaMostrada(t) && pasaFiltro(t); }); }
  function dibujarTrafico() {
    if (!capaTrafico) return;
    purgarFantasmas();
    redibujandoTrf = true; capaTrafico.clearLayers(); redibujandoTrf = false;
    if (!mapa || !mapa.hasLayer(capaTrafico)) return;
    var conEtiqueta = mapa.getZoom() >= 9 || !!String((cfg.filtroTrafico || {}).texto || "").trim();
    traficoVisible().forEach(function (t) {
      // Clave propia de cada avión: muchos de FR24 llegan sin hex (null) y antes TODOS quedaban "abiertos"
      var clave = t[12] || t[0] || (t[4] + "," + t[5]);
      var pm = extrapolar(t[4], t[5], t[9] ? 0 : t[7], t[8], t[10]), abierto = !!traficoAbierto && traficoAbierto === clave;
      var nombre = t[1] || t[2] || t[3] || t[0] || "N/A";
      var mk = L.marker([pm.lat, pm.lon], { icon: iconoTrafico(t, abierto), zIndexOffset: abierto ? 2500 : 0 })
        .bindPopup('<div style="font-weight:800;font-size:14px;">' + esc(nombre) + (t[3] ? ' <span style="opacity:.7;font-weight:600;">' + esc(t[3]) + '</span>' : '') + '</div>' +
          '<div style="font-size:12px;margin-top:3px;">' + (t[2] ? 'Matrícula: <b>' + esc(t[2]) + '</b><br>' : '') + (t[1] && t[2] ? 'Indicativo: <b>' + esc(t[1]) + '</b><br>' : '') +
          (t[9] ? 'En tierra' : 'Altitud: <b>' + (t[6] != null ? t[6].toLocaleString("es-CO") + ' ft' : '—') + '</b> · Velocidad: <b>' + (t[7] != null ? t[7] + ' kt' : '—') + '</b>') + '</div>' +
          (t[13] || t[14] ? '<div style="font-size:12px;">Ruta: <b>' + esc(t[13] || "?") + ' → ' + esc(t[14] || "?") + '</b></div>' : '') +
          '<div style="font-size:10.5px;opacity:.7;margin-top:4px;">Hex ' + esc(t[0] || "oculto") + ' · ' + (t[11] === "F" ? "Flightradar24" : t[11] === "A" ? "adsb.fi" : "OpenSky Network") + ' · hace ' + Math.max(0, Math.round((Date.now() - t[10]) / 60000)) + ' min</div>' +
          (t[12] ? '<button type="button" data-asignar="' + esc(t[12]) + '" data-tipo="' + esc(t[3] || "") + '" style="margin-top:6px;width:100%;min-height:34px;border-radius:8px;border:1px solid #ffd43b;background:#ffd43b;color:#111;font-weight:800;cursor:pointer;">✈️ Es de la BAAV1: asignar matrícula</button>' : ''), { maxWidth: 260, autoPan: !abierto })   // al reabrir en cada redibujo no mueve el mapa
        .on("click", function (e) { L.DomEvent.stopPropagation(e); })
        .on("popupopen", function () { traficoAbierto = clave; })
        .on("popupclose", function () { if (!redibujandoTrf && traficoAbierto === clave) traficoAbierto = null; })
        .addTo(capaTrafico);
      if (conEtiqueta) mk.bindTooltip(nombre, { permanent: true, direction: "right", offset: [8, 0], className: "rt-etq trf" });
      if (abierto) mk.openPopup();
    });
  }

  var milAbierto = null, redibujandoMil = false;   // ventana abierta: se conserva entre redibujos
  function dibujarMilitares() {
    purgarFantasmas();
    if (!capaMil) return;
    redibujandoMil = true; capaMil.clearLayers(); redibujandoMil = false;
    var porTipo = {};
    (adsb.militares || []).forEach(function (m) { var t = !m.hex && TIPO_ICAO[String(m.tipo || "").toUpperCase()]; if (t) porTipo[t] = (porTipo[t] || 0) + 1; });
    (adsb.militares || []).forEach(function (m) {
      m.probable = probableFlota(m, porTipo);
      var clave = m.hex || m.id;
      var pm = extrapolar(m.lat, m.lon, m.enTierra ? 0 : m.velocidadKt, m.rumbo, m.vistoMs);
      if (milAbierto === clave) dibujarRastro(clave, fr24IdDe(m), pm, m.altitudFt);
      var mk = L.marker([pm.lat, pm.lon], { icon: iconoMil(m), zIndexOffset: 200 })
        .bindTooltip(nombreMil(m) + (m.tipo && (m.hex || m.probable) ? " · " + m.tipo : ""), { permanent: true, direction: "right", offset: [10, 0], className: "rt-etq mil" })
        .bindPopup(popupMil(m), { maxWidth: 280, className: "rt-pop-mil", autoPan: milAbierto !== clave })   // al reabrir en cada redibujo no mueve el mapa
        .on("click", function (e) { L.DomEvent.stopPropagation(e); })
        .on("popupopen", function () { if (milAbierto !== clave) { milAbierto = clave; dibujarRastro(clave, fr24IdDe(m), pm, m.altitudFt); } })
        .on("popupclose", function () { if (!redibujandoMil && milAbierto === clave) { milAbierto = null; if (capaRastro) capaRastro.clearLayers(); } })
        .addTo(capaMil);
      if (milAbierto === clave) mk.openPopup();
    });
  }

  function dibujarMapa(lista) {
    if (!mapa) return;
    capaVuelos.clearLayers();
    if (capaRastro) capaRastro.clearLayers();
    dibujarMilitares();
    var enTierraPorAero = {};
    lista.forEach(function (s) {
      if (s.clase === "sin") return;
      var pos = posicionDe(s);
      if (!pos) return;
      var sel = seleccion === s.a.matricula;
      var lat = pos.lat, lon = pos.lon;
      if (pos.aero) {   // varias en el mismo aeródromo: se separan un poco
        var n = enTierraPorAero[pos.aero] = (enTierraPorAero[pos.aero] || 0) + 1;
        var ang = (n - 1) * 1.2, r = n > 1 ? 0.004 * Math.sqrt(n) : 0;
        lat += r * Math.sin(ang); lon += r * Math.cos(ang);
      }
      // Ruta: solo para la aeronave seleccionada (como en los rastreadores) o si no hay selección
      var v = s.v;
      if (verRuta && v && v.estado === "EN_VUELO" && v.destino && N.AERODROMOS[v.destino] && (sel || !seleccion)) {
        var d = N.AERODROMOS[v.destino];
        var desde = v.ancla ? [v.ancla.lat, v.ancla.lon] : null;
        if (desde) L.polyline([desde, [lat, lon]], { color: sel ? "#ff5a36" : "#ffd43b", weight: sel ? 3 : 2, opacity: sel ? .95 : .55, interactive: false }).addTo(capaVuelos);
        L.polyline([[lat, lon], [d.lat, d.lon]], { color: sel ? "#ff5a36" : "#ffd43b", weight: 2, opacity: sel ? .8 : .35, dashArray: "6 7", interactive: false }).addTo(capaVuelos);
      }
      var datoX = s.vivo ? s.vivo.dato : (s.ultimo ? s.ultimo.dato : null), otroCs = indicativoDistinto(s.a, datoX);
      if (sel && datoX) dibujarRastro(s.a.matricula, datoX.fr24Id || null, { lat: lat, lon: lon }, datoX.enTierra ? 0 : datoX.altitudFt);
      var etiqueta = s.a.matricula + (otroCs ? " (" + otroCs + ")" : "") + (pos.estimada ? " ≈" : "") + (pos.viejo ? " · " + (s.ultimo.edadMin < 60 ? s.ultimo.edadMin + " min" : Math.round(s.ultimo.edadMin / 60) + " h") : "");
      var mk = L.marker([lat, lon], { icon: iconoAvion(pos.tierra ? ((s.vivo || s.ultimo) ? pos.rumbo : 0) : pos.rumbo, pos.estimada, sel, pos.viejo), zIndexOffset: sel ? 3000 : (s.vivo ? 2000 : (pos.viejo ? 500 : 1000)) });
      mk.bindTooltip(etiqueta, { permanent: true, interactive: true, direction: "right", offset: [12, 0], className: "rt-etq" + (sel ? " sel" : (pos.estimada || pos.viejo ? " est" : "")) })
        .on("click", function (e) { L.DomEvent.stopPropagation(e); seleccionar(s.a.matricula); })
        .addTo(capaVuelos);
      var tt = mk.getTooltip();
      if (tt && tt.getElement()) {
        tt.getElement().style.cursor = "pointer";
        L.DomEvent.on(tt.getElement(), "click", function (ev) { L.DomEvent.stop(ev); seleccionar(s.a.matricula); });
      }
      if (sel && seguir) mapa.panTo([lat, lon], { animate: true });
    });
  }

  // ---------------------------------------------------------------
  // Ficha inferior de la aeronave (estilo rastreador aéreo)
  // ---------------------------------------------------------------
  var NOMBRE_TIPO = {
    "B-350": "Beechcraft King Air 350", "B-200": "Beechcraft King Air 200", "C-90": "Beechcraft King Air C90",
    "TC-690": "Rockwell Turbo Commander 690", "C-208B": "Cessna 208B Grand Caravan", "AN-32": "Antonov An-32", "C-212": "CASA C-212 Aviocar"
  };
  function nombreCompleto(a) {
    var n = NOMBRE_TIPO[a.tipo] || a.modelo;
    if (/EX/.test(a.modeloRadar || "")) n += " EX";
    if (a.tipo === "TC-690" && a.modeloRadar) n = "Rockwell Turbo Commander " + a.modeloRadar.replace("TC-", "");
    if (a.tipo === "AN-32" && a.modeloRadar) n = "Antonov " + a.modeloRadar.replace("AN-", "An-");
    return n;
  }
  var SILUETA = '<svg viewBox="0 0 200 70"><path fill="#f4f6f8" stroke="#2b3a4d" stroke-width="1.4" d="M12 40c10-4 40-7 70-8l46-1c18 0 34 2 44 5l10 4c4 2 2 4-2 5l-20 3H40c-12 0-22-2-28-4-4-1-4-3 0-4z"/><path fill="#1f3b63" d="M150 31l18-22h10l-6 26zM70 41l30 18h12l-14-18zM70 33l28-14h12l-14 14z"/><path fill="#2b3a4d" d="M120 35h44v2h-44zM46 35h6v3h-6zM58 35h6v3h-6zM70 35h6v3h-6zM82 35h6v3h-6zM94 35h6v3h-6z"/><circle cx="84" cy="49" r="3" fill="#2b3a4d"/><circle cx="148" cy="49" r="3" fill="#2b3a4d"/></svg>';
  var ICONOS = {
    centrar: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/></svg>',
    ruta: '<svg viewBox="0 0 24 24"><circle cx="5" cy="6" r="2.2"/><circle cx="19" cy="18" r="2.2"/><path d="M7 7c6 2 2 8 10 10"/></svg>',
    mas: '<svg viewBox="0 0 24 24"><path d="M6 15l6-6 6 6"/></svg>',
    menos: '<svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>',
    seguir: '<svg viewBox="0 0 24 24"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5M9 9l6 6M15 9l-6 6"/></svg>',
    compartir: '<svg viewBox="0 0 24 24"><path d="M12 15V3M7 8l5-5 5 5M5 12v8h14v-8"/></svg>'
  };

  function pintarFicha() {
    var f = $("rtFicha");
    if (!f) return;
    var s = seleccion ? situacion().filter(function (x) { return x.a.matricula === seleccion; })[0] : null;
    var pie = $("rtPie");
    if (!s || s.clase === "sin") { f.className = "rt-ficha"; if (pie) pie.style.display = ""; return; }
    if (pie) pie.style.display = "none";
    var a = s.a, v = s.v, x = s.vivo ? s.vivo.dato : (s.ultimo ? s.ultimo.dato : null), p = s.p;
    var esUltimo = !s.vivo && !!s.ultimo;
    var cs = x ? x.callsign : (a.callsign || a.matricula.replace("-", ""));
    var origen = v && v.estado === "EN_VUELO" ? v.origen : null;
    var destino = v && v.estado === "EN_VUELO" ? v.destino : (v && v.estado === "EN_TIERRA" ? v.ubicacion : null);
    var frac = p && p.fraccion !== null && p.fraccion !== undefined ? p.fraccion : (v && v.estado === "EN_TIERRA" ? 1 : 0);
    var tDesde = v && v.salida && v.estado === "EN_VUELO" ? "Despegó hace " + minutosTxt((ahora() - Date.parse(v.salida)) / 60000) : (v && v.llegada ? "Aterrizó " + v.llegada.slice(11, 16) : "Despegue sin reporte");
    var tHasta = p && p.etaMs ? (p.atrasadoMin > 0 ? "ETA vencida +" + minutosTxt(p.atrasadoMin) : "Llega en " + minutosTxt((p.etaMs - ahora()) / 60000)) : (v && v.estado === "EN_TIERRA" ? "En tierra" : "Llegada sin reporte");
    var alt = x ? (x.enTierra ? "0 ft" : (x.altitudFt !== null ? x.altitudFt.toLocaleString("es-CO") + " ft" : "—")) : (v && v.estado === "EN_TIERRA" ? "0 ft" : "—");
    var vel = x && x.velocidadKt !== null ? Math.round(x.velocidadKt) + " kts" : (v && v.estado === "EN_TIERRA" ? "0 kts" : (a && N.VELOCIDAD_KT[a.tipo] ? "≈ " + N.VELOCIDAD_KT[a.tipo] + " kts" : "—"));
    var fuente = esUltimo ? '<span class="rt-f-fuente" style="background:#b8bec6;color:#111;">ÚLTIMA SEÑAL HACE ' + (s.ultimo.edadMin < 60 ? s.ultimo.edadMin + " MIN" : Math.round(s.ultimo.edadMin / 60) + " H") + '</span>'
      : x ? '<span class="rt-f-fuente" style="background:#ffd43b;color:#111;">' + (/Flightradar24/.test(x.fuente || "") ? "FLIGHTRADAR24 EN VIVO" : "ADS-B EN VIVO") + '</span>' +
        (x.identificada ? ' <span class="rt-f-fuente" style="background:#2b3a4d;color:#fff;" title="Flightradar24 oculta su código">' + (x.asignadaManual ? 'ASIGNADA A MANO' : 'IDENTIFICADA: ' + esc(x.identificada.toUpperCase())) + '</span>' +
          (x.asignadaManual && x.fr24Id ? ' <button type="button" data-asignar="' + esc(x.fr24Id) + '" data-tipo="" class="rt-f-fuente" style="background:#ffd43b;color:#111;border:0;cursor:pointer;">Cambiar</button>' +
            ' <button type="button" data-quitar-asig="' + esc(x.fr24Id) + '" class="rt-f-fuente" style="background:#5b5f66;color:#fff;border:0;cursor:pointer;">Quitar</button>' : '') : '') : '<span class="rt-f-fuente" style="background:#5b5f66;color:#fff;">ESTIMADA · MENSAJES</span>';

    f.innerHTML =
      '<div class="rt-f-cab">' +
        '<div class="rt-f-id">' +
          '<div class="rt-f-cs"><b>' + esc(cs) + '</b><span class="rt-f-tipo">' + esc(x ? x.serie : (a.serie || a.modelo)) + '</span></div>' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">' + fuente +
            (x && /^(7500|7600|7700)$/.test(x.squawk || "") ? '<span class="rt-f-fuente" style="background:#e53935;color:#fff;">SQUAWK ' + esc(x.squawk) + '</span>' : '') +
            '<span style="font-size:11.5px;color:#c9ced4;">Ejército Nacional' + (a.unidad ? " · " + esc(a.unidad) : "") + '</span></div>' +
        '</div>' +
        '<div class="rt-f-sil">' + SILUETA + '<button class="rt-f-cerrar" id="rtFCerrar" aria-label="Cerrar">✕</button></div>' +
      '</div>' +
      '<div class="rt-f-cuerpo">' +
        (indicativoDistinto(a, x) ? '<div class="rt-f-caja" style="background:#fff4d6;border:1px solid #f0c24b;font-size:12.5px;">⚠️ Transmite el indicativo <b>' + esc(indicativoDistinto(a, x)) + '</b>, pero su código <b>' + esc(x.hex) + '</b> figura en tu tabla como <b>' + esc(a.matricula) + '</b> (' + esc(a.modelo) + '). Verifica cuál avión es y corrige la tabla.</div>' : '') +
        (x && x.hexDistinto ? '<div class="rt-f-caja" style="background:#fff4d6;border:1px solid #f0c24b;font-size:12.5px;">⚠️ Identificada por su indicativo. Transmite el código <b>' + esc(x.hex) + '</b>, pero en tu tabla figura <b>' + esc(x.hexTabla) + '</b>. Corrige la tabla para que coincida.</div>' : '') +
        '<div class="rt-f-fila">' +
          '<div class="rt-f-caja">' +
            '<div class="rt-f-ruta">' +
              '<div><b>' + esc(origen || "—") + '</b><span>' + esc(origen ? nombreAero(origen) : "Sin reporte") + '</span></div>' +
              '<div class="rt-f-avion"><svg viewBox="0 0 24 24" width="22" height="22" style="transform:rotate(90deg)"><path fill="#ffb000" d="M12 1.5c.8 0 1.4 1 1.4 2.4v5.3l7.6 4.4v2.1l-7.6-2.3v4.9l2.3 1.7v1.6L12 20.6l-3.7 1v-1.6l2.3-1.7v-4.9l-7.6 2.3v-2.1l7.6-4.4V3.9c0-1.4.6-2.4 1.4-2.4z"/></svg></div>' +
              '<div><b>' + esc(destino || "—") + '</b><span>' + esc(destino ? nombreAero(destino) : "Sin reporte") + '</span></div>' +
            '</div>' +
            '<div class="rt-f-barra"><div style="width:' + Math.round(frac * 100) + '%"></div></div>' +
            '<div class="rt-f-tiempos"><span>' + esc(tDesde) + '</span><span>' + esc(tHasta) + '</span></div>' +
          '</div>' +
          '<div class="rt-f-caja rt-f-mini"><span>Alt. barométrica</span><b>' + alt + '</b><span>Vel.-tierra</span><b style="margin-bottom:0;">' + vel + '</b></div>' +
        '</div>' +
        '<div class="rt-f-fila">' +
          '<div class="rt-f-caja rt-f-modelo">' + esc(nombreCompleto(a)) + '</div>' +
          '<div class="rt-f-caja rt-f-matr"><span>MATR.</span><b>' + esc(a.matricula) + '</b></div>' +
        '</div>' +
        '<div class="rt-f-caja rt-f-mas' + (verMas ? " on" : "") + '">' +
          '<div class="rt-f-grid">' +
            '<div><span>ICAO24 (Mode-S)</span><b>' + esc(x ? x.hex : (a.hex || "Sin ADS-B")) + (x && x.hexDistinto ? " ≠ tabla" : "") + '</b></div>' +
            '<div><span>Indicativo</span><b>' + esc(cs) + '</b></div>' +
            '<div><span>Squawk</span><b>' + esc(x && x.squawk ? x.squawk : "—") + '</b></div>' +
            '<div><span>Rumbo</span><b>' + (x && x.rumbo !== null ? ("00" + Math.round(x.rumbo)).slice(-3) + "°" : (p && p.rumbo !== undefined && p.rumbo !== null ? ("00" + Math.round(p.rumbo)).slice(-3) + "° est." : "—")) + '</b></div>' +
            '<div><span>Vel. vertical</span><b>' + (x && x.vsFpm !== null ? (x.vsFpm > 0 ? "+" : "") + Math.round(x.vsFpm) + " fpm" : "—") + '</b></div>' +
            '<div><span>Sobrevuela</span><b>' + esc(s.depto || "—") + '</b></div>' +
            '<div><span>Fuente</span><b>' + esc(x ? x.fuente + (x.mlat ? " · MLAT" : "") : "Mensajes del grupo") + '</b></div>' +
            '<div><span>Último dato</span><b>' + (s.vivo ? "hace " + s.vivo.edad + " s" : esUltimo ? "hace " + minutosTxt(s.ultimo.edadMin) : (v && v.actualizado ? esc(v.actualizado.slice(11, 16)) : "—")) + '</b></div>' +
          '</div>' +
          (x && x.reemplazados.length ? '<div class="rt-f-reemp"><b>🔐 Datos internos aplicados</b>' +
            x.reemplazados.map(function (r) { return '<div><em>' + esc(r.campo) + '</em><s>' + esc(r.fuente || "vacío") + '</s> → <b>' + esc(r.interno) + '</b></div>'; }).join("") + '</div>' : '') +
          (v && v.novedad ? '<div class="rt-f-reemp">⚠️ ' + esc(v.novedad) + '</div>' : '') +
          (!x ? '<div class="rt-f-reemp" style="color:#6b7178;">≈ Sin señal ADS-B: posición calculada con el último mensaje del grupo.</div>' : '') +
          (esUltimo ? '<div class="rt-f-reemp" style="color:#6b7178;">Sin señal ADS-B ahora. Se muestra la última posición recibida (OpenSky Network).</div>' : '') +
        '</div>' +
      '</div>' +
      '<div class="rt-f-acciones">' +
        '<button id="rtFCentrar">' + ICONOS.centrar + 'Centrar</button>' +
        '<button id="rtFRuta" class="' + (verRuta ? "on" : "") + '">' + ICONOS.ruta + 'Ruta</button>' +
        '<button id="rtFMas" class="' + (verMas ? "on" : "") + '">' + (verMas ? ICONOS.menos : ICONOS.mas) + (verMas ? "Menos info." : "Más info.") + '</button>' +
        '<button id="rtFSeguir" class="' + (seguir ? "on" : "") + '">' + ICONOS.seguir + 'Seguir</button>' +
        '<button id="rtFCompartir">' + ICONOS.compartir + 'Compartir</button>' +
      '</div>';
    f.className = "rt-ficha on";

    var pos = posicionDe(s);
    $("rtFCerrar").onclick = function () { seleccion = null; seguir = false; pintarFicha(); render(); };
    $("rtFCentrar").onclick = function () { if (pos && mapa) mapa.setView([pos.lat, pos.lon], Math.max(mapa.getZoom(), 9)); };
    $("rtFRuta").onclick = function () { verRuta = !verRuta; render(); pintarFicha(); };
    $("rtFMas").onclick = function () { verMas = !verMas; pintarFicha(); };
    $("rtFSeguir").onclick = function () { seguir = !seguir; if (seguir && pos && mapa) mapa.setView([pos.lat, pos.lon], Math.max(mapa.getZoom(), 9)); pintarFicha(); };
    $("rtFCompartir").onclick = function () {
      var t = a.matricula + " (" + nombreCompleto(a) + ")" + (origen || destino ? " · " + (origen || "—") + " → " + (destino || "—") : "") +
        " · " + alt + " · " + vel + (pos ? " · " + pos.lat.toFixed(4) + ", " + pos.lon.toFixed(4) : "") + " · " + (x ? "ADS-B en vivo" : "posición estimada por mensajes") + " · " + hhmm(Date.now());
      if (navigator.share) navigator.share({ title: a.matricula, text: t }).catch(function () {});
      else if (navigator.clipboard) navigator.clipboard.writeText(t).then(function () { aviso("Datos de " + a.matricula + " copiados", "ok"); });
    };
  }

  // ---------------------------------------------------------------
  // Interfaz: mapa a pantalla completa + cajón con los paneles
  // ---------------------------------------------------------------
  function construir() {
    var cont = $("viewRadar");
    cont.innerHTML =
      '<div class="rt-app" id="rtApp">' +
        '<div id="rtMapa" aria-label="Mapa de la flota del Ejército"></div>' +
        '<div class="rt-barra">' +
          '<label class="rt-buscar"><span style="font-size:16px;">🔍</span><input id="rtBuscar" type="search" placeholder="Matrícula, ICAO24 o indicativo" autocomplete="off" enterkeyhint="search"></label>' +
          '<div class="rt-chip-top" id="rtChipVivo">—</div>' +
        '</div>' +
        '<div class="rt-resultados" id="rtResultados"></div>' +
        '<div class="rt-flotantes">' +
          '<button id="rtBtnFR24" title="Flightradar24" aria-label="Flightradar24" style="font-size:11px;font-weight:800;letter-spacing:-.3px;">FR24</button>' +
          '<button id="rtBtnCapas" title="Capas del mapa" aria-label="Capas">🗂️</button>' +
          '<button id="rtBtnCentrar" title="Ver toda Colombia" aria-label="Ver Colombia">🇨🇴</button>' +
          '<button id="rtBtnLista" title="Lista, mensajes y ajustes" aria-label="Abrir panel">☰</button>' +
          '<button id="rtBtnFull" title="Pantalla completa" aria-label="Pantalla completa">⛶</button>' +
        '</div>' +
        '<div class="rt-capas" id="rtCapas"></div>' +
        '<div class="rt-pie" id="rtPie">' +
          '<button id="rtPieLista">✈️ <b id="rtPieVuelo">0</b> en vuelo · <b id="rtPieTierra">0</b> en tierra</button>' +
          '<button id="rtPieMsg" style="flex:0 0 auto;padding:0 16px;">💬</button>' +
        '</div>' +
        '<div class="rt-ficha" id="rtFicha" aria-live="polite"></div>' +
        '<div class="rt-cajon" id="rtCajon">' +
          '<div class="rt-cajon-cab"><b>📡 Radar Flota EJC</b><div style="display:flex;gap:6px;align-items:center;"><span class="pill pill-gray" id="rtFuente">—</span><span class="pill pill-gray" id="rtReloj">—</span>' +
            '<button class="btn-outline" id="rtCajonCerrar" style="min-height:34px;padding:4px 10px;">✕</button></div></div>' +
          '<div class="rt-tabs" role="tablist">' +
            '<button data-p="aeronaves" class="on">✈️ Flota</button><button data-p="mensajes">💬 Mensajes</button><button data-p="adsb">📡 ADS-B</button><button data-p="ajustes">⚙️</button>' +
          '</div>' +
          '<div class="rt-cajon-cuerpo"><div class="rt-kpis" id="rtKpis"></div><div id="rtPanel"></div></div>' +
        '</div>' +
      '</div>';

    function abrirCajon(p) {
      if (p) { panel = p; marcarTab(); }
      seleccion = null; pintarFicha();
      $("rtCajon").className = "rt-cajon on"; pintarPanel();
    }
    cont.querySelector(".rt-tabs").onclick = function (e) {
      var b = e.target.closest("button[data-p]"); if (!b) return;
      panel = b.getAttribute("data-p"); marcarTab(); pintarPanel();
    };
    $("rtBtnLista").onclick = function () { var c = $("rtCajon"); if (c.className.indexOf(" on") !== -1) c.className = "rt-cajon"; else abrirCajon(); };
    $("rtPieLista").onclick = function () { abrirCajon("aeronaves"); };
    $("rtPieMsg").onclick = function () { abrirCajon("mensajes"); };
    $("rtCajonCerrar").onclick = function () { $("rtCajon").className = "rt-cajon"; };
    $("rtBtnCentrar").onclick = function () { if (mapa) mapa.setView([4.3, -73.8], 6); };
    $("rtBtnFull").onclick = function () {
      var w = $("rtApp"); var f = w.classList.toggle("full");
      this.textContent = f ? "✕" : "⛶";
      setTimeout(function () { if (mapa) mapa.invalidateSize(); }, 60);
    };
    $("rtBtnFR24").onclick = function () {
      if (fr24Encendido()) {
        if (!window.confirm("Flightradar24 está encendido (gasta créditos). Se apaga solo a las " + hhmm(cfg.fr24Hasta) + ".\n\n¿Apagarlo ahora?")) return;
        cfg = Object.assign({}, cfg, { fr24Hasta: 0 }); guardar(LS_CFG, cfg); fr24 = { ms: 0, datos: null, error: "" }; trafico.leido = 0;
        pintarBotonFR24(); aviso("Flightradar24 apagado · el radar sigue con OpenSky, adsb.fi y adsb.lol (gratis)", "ok"); sondearADSB(); return;
      }
      if (!window.confirm("Flightradar24 gasta créditos de tu plan.\n\n¿Encenderlo por " + FR24_ENCENDIDO_MIN + " minutos? Después se apaga solo.")) return;
      cfg = Object.assign({}, cfg, { fr24Hasta: Date.now() + FR24_ENCENDIDO_MIN * 60000 }); guardar(LS_CFG, cfg);
      fr24 = { ms: 0, datos: null, error: "" }; trafico.leido = 0; pintarBotonFR24();
      aviso("Probando Flightradar24…", "ok");
      consultarFR24Nav(true).then(function (d) {
        aviso("✈️ Flightradar24 encendido hasta las " + hhmm(cfg.fr24Hasta) + (d ? " · flota " + d.aeronaves.length : ""), "ok"); sondearADSB(); cargarTrafico(true);
      }).catch(function (e) { aviso(e.message, "err"); }).then(pintarBotonFR24);
    };
    window.__cambiarTokenFR24 = function () {
      var actual = tokenReal();
      var msg = actual
        ? "Flightradar24 " + (fr24.error ? "con error: " + fr24.error : fr24.datos ? "conectado · flota " + fr24.datos.aeronaves.length + " · sin identificar " + fr24.datos.militares.length : "conectado") +
          ".\n\nPega un token nuevo para usarlo en este dispositivo, o borra el texto y acepta para volver al token de la app."
        : "Pega el token de la API de Flightradar24 (fr24api.flightradar24.com → API keys).\nSe guarda solo en este dispositivo.";
      var t = window.prompt(msg, actual ? "••••••••" : "");
      if (t === null || t === "••••••••") return;
      t = t.replace(/^Bearer\s+/i, "").trim();
      cfg = Object.assign({}, cfg, { fr24Token: t }); guardar(LS_CFG, cfg);
      fr24 = { ms: 0, datos: null, error: "" }; pintarBotonFR24();
      if (!t && !FR24_TOKEN_APP) { aviso("Flightradar24 desconectado en este dispositivo", "warn"); sondearADSB(); return; }
      aviso("Probando Flightradar24…", "ok");
      consultarFR24Nav(true).then(function (d) {
        aviso("✈️ Flightradar24 conectado · flota " + d.aeronaves.length + " · sin identificar " + d.militares.length, "ok"); sondearADSB();
      }).catch(function (e) { aviso(e.message, "err"); }).then(pintarBotonFR24);
    };
    $("rtBtnCapas").onclick = function () { var c = $("rtCapas"); c.className = c.className.indexOf(" on") !== -1 ? "rt-capas" : "rt-capas on"; pintarCapas(); };

    // Buscador
    var inp = $("rtBuscar"), res = $("rtResultados");
    inp.oninput = function () {
      var q = this.value.trim().toUpperCase().replace(/[\s-]/g, "");
      if (!q) { res.className = "rt-resultados"; return; }
      var lista = situacion().filter(function (s) {
        var cs = s.vivo ? s.vivo.dato.callsign : (s.a.callsign || "");
        return (s.a.matricula.replace(/[\s-]/g, "") + " " + (s.a.hex || "") + " " + String(cs).toUpperCase() + " " + s.a.modelo.toUpperCase()).indexOf(q) !== -1;
      }).slice(0, 8);
      res.innerHTML = lista.length ? lista.map(function (s) {
        var est = s.vivo ? "● ADS-B" : (s.clase === "sin" ? "sin reporte" : (s.v && s.v.estado === "EN_TIERRA" ? "en tierra ≈" : "en vuelo ≈"));
        return '<button data-mat="' + esc(s.a.matricula) + '">' + esc(s.a.matricula) + ' · ' + esc(s.a.serie || s.a.modelo) + '<span>' + est + '</span></button>';
      }).join("") : '<button disabled>Sin coincidencias en la flota</button>';
      res.className = "rt-resultados on";
    };
    res.onclick = function (e) {
      var b = e.target.closest("button[data-mat]"); if (!b) return;
      var mat = b.getAttribute("data-mat");
      res.className = "rt-resultados"; inp.value = ""; inp.blur();
      var s = situacion().filter(function (x) { return x.a.matricula === mat; })[0];
      var pos = s && posicionDe(s);
      if (!pos) { aviso(mat + " no tiene posición: sin ADS-B ni mensajes recientes", "warn"); return; }
      if (mapa) mapa.setView([pos.lat, pos.lon], Math.max(mapa.getZoom(), 9));
      seleccionar(mat);
    };
  }

  function pintarCapas() {
    var c = $("rtCapas"); if (!c) return;
    if (document.activeElement && document.activeElement.id === "rtFiltroTrf") return;   // no interrumpir mientras escribe
    var actual = cfg.mapaBase || "satelite";
    c.innerHTML = Object.keys(BASES_MAPA).map(function (k) { return '<button data-b="' + k + '" class="' + (k === actual ? "on" : "") + '">' + BASES_MAPA[k].n + '</button>'; }).join("") +
      '<hr><button data-t="deptos" class="' + (mapa && mapa.hasLayer(capaDeptos) ? "on" : "") + '">Límites de departamentos</button>' +
      '<button data-t="aeros" class="' + (mapa && mapa.hasLayer(capaAeros) ? "on" : "") + '">Aeródromos</button>' +
      '<button data-t="mil" class="' + (mapa && mapa.hasLayer(capaMil) ? "on" : "") + '">Otros militares (' + ((adsb.militares || []).length) + ')</button>' +
      '<hr><button data-t="trafico" class="' + (mapa && mapa.hasLayer(capaTrafico) ? "on" : "") + '">Todo el tráfico ' + (trafico.respaldo ? 'OpenSky/adsb' : 'FR24') + (trafico.error ? ' ⚠' : '') + ' (' + (mapa && mapa.hasLayer(capaTrafico) ? traficoVisible().length + (traficoVisible().length !== traficoTotal() ? " de " + traficoTotal() : "") : "apagado") + ')</button>' +
      '<input id="rtFiltroTrf" class="inp" style="margin:6px 0;width:100%;font-size:16px;" placeholder="Filtrar: matrícula, indicativo o tipo (ej. AVA, HK, C208)" value="' + esc((cfg.filtroTrafico || {}).texto || "") + '">' +
      '<button data-t="tierra" class="' + ((cfg.filtroTrafico || {}).ocultarTierra ? "on" : "") + '">Ocultar los que están en tierra</button>' +
      '<hr><button data-t="abrirfr24">🌐 Ver esta zona en Flightradar24 (gratis)</button>' +
      '<button data-t="tokenfr24">🔑 Token de la API de Flightradar24</button>';
    c.onclick = function (e) {
      var b = e.target.closest("button"); if (!b || !mapa) return;
      if (b.getAttribute("data-b")) ponerBase(b.getAttribute("data-b"));
      if (b.getAttribute("data-t") === "deptos") { if (mapa.hasLayer(capaDeptos)) mapa.removeLayer(capaDeptos); else capaDeptos.addTo(mapa); cfg.verDeptos = mapa.hasLayer(capaDeptos); guardar(LS_CFG, cfg); }
      if (b.getAttribute("data-t") === "aeros") { if (mapa.hasLayer(capaAeros)) mapa.removeLayer(capaAeros); else capaAeros.addTo(mapa); }
      if (b.getAttribute("data-t") === "trafico") { if (mapa.hasLayer(capaTrafico)) mapa.removeLayer(capaTrafico); else { capaTrafico.addTo(mapa); trafico.leido = 0; cargarTrafico(true); } cfg.verTrafico = mapa.hasLayer(capaTrafico); guardar(LS_CFG, cfg); dibujarTrafico(); }
      if (b.getAttribute("data-t") === "abrirfr24") { var cm = mapa.getCenter(); window.open("https://www.flightradar24.com/" + cm.lat.toFixed(2) + "," + cm.lng.toFixed(2) + "/" + Math.round(mapa.getZoom()), "_blank"); return; }
      if (b.getAttribute("data-t") === "tokenfr24") { window.__cambiarTokenFR24(); return; }
      if (b.getAttribute("data-t") === "tierra") { cfg.filtroTrafico = Object.assign({}, cfg.filtroTrafico, { ocultarTierra: !(cfg.filtroTrafico || {}).ocultarTierra }); guardar(LS_CFG, cfg); dibujarTrafico(); }
      if (b.getAttribute("data-t") === "mil") { if (mapa.hasLayer(capaMil)) mapa.removeLayer(capaMil); else capaMil.addTo(mapa); cfg.verMil = mapa.hasLayer(capaMil); guardar(LS_CFG, cfg); }
      pintarCapas();
    };
    var fi = $("rtFiltroTrf");
    if (fi) fi.oninput = function () {
      cfg.filtroTrafico = Object.assign({}, cfg.filtroTrafico, { texto: fi.value }); guardar(LS_CFG, cfg); dibujarTrafico();
      var b = c.querySelector('[data-t="trafico"]'); if (b && mapa && mapa.hasLayer(capaTrafico)) b.textContent = "Todo el tráfico FR24 (" + traficoVisible().length + " de " + traficoTotal() + ")";
    };
  }

  function pintarCabecera(lista) {
    var f = $("rtFuente"), r = $("rtReloj");
    if (f) {
      if (cfg.fuente === "local") { f.className = "pill pill-blue"; f.textContent = "ESTE TELÉFONO"; }
      else if (errorServidor) { f.className = "pill pill-red"; f.textContent = "SIN CONEXIÓN"; }
      else { f.className = "pill pill-green"; f.textContent = ultimoSondeo ? "EN VIVO " + hhmm(ultimoSondeo) : "CONECTANDO"; }
    }
    if (r) { r.className = "pill pill-gray"; r.textContent = "🕒 " + hhmm(ahora()); }
    var c = { vuelo: 0, tierra: 0, atraso: 0, vivo: 0, est: 0 };
    lista.forEach(function (s) {
      if (s.vivo) { c.vivo++; if (s.clase === "adsb") c.vuelo++; else c.tierra++; return; }
      if (s.clase === "vuelo" || s.clase === "sinpos") { c.vuelo++; c.est++; }
      else if (s.clase === "atraso" || s.clase === "alerta") { c.vuelo++; c.atraso++; c.est++; }
      else if (s.clase === "tierra") { c.tierra++; c.est++; }
    });
    var k = $("rtKpis");
    if (k) k.innerHTML =
      '<div class="rt-kpi"><b style="color:#4ade80;">' + c.vuelo + '</b><span>En vuelo</span></div>' +
      '<div class="rt-kpi"><b style="color:#7dd3fc;">' + c.tierra + '</b><span>En tierra</span></div>' +
      '<div class="rt-kpi"><b style="color:' + (c.atraso ? "#fbbf24" : "#9aabc6") + ';">' + c.atraso + '</b><span>ETA vencida</span></div>' +
      '<div class="rt-kpi"><b style="color:' + (c.vivo ? "#ffd43b" : "#9aabc6") + ';">' + c.vivo + '</b><span>ADS-B en vivo</span></div>';
    var chip = $("rtChipVivo");
    if (chip) chip.innerHTML = '<i style="background:' + (c.vivo ? "#ffd43b" : "#5b5f66") + '"></i>' + c.vivo + ' ADS-B' + (c.est ? ' · ' + c.est + ' ≈' : '') +
      (tokenFR24() ? ' · <span style="color:' + (fr24.error ? '#ff6b6b' : '#7ee081') + ';">FR24 ' + (fr24.error ? '⚠' : fr24.datos ? (fr24.datos.aeronaves.length + fr24.datos.militares.length) + ' ' + hhmm(fr24.datos.consultado) : '…') + '</span>' : '');
    if ($("rtPieVuelo")) $("rtPieVuelo").textContent = c.vuelo;
    if ($("rtPieTierra")) $("rtPieTierra").textContent = c.tierra;
  }

  function tarjeta(s) {
    var a = s.a, v = s.v, p = s.p;
    var cuerpo = "";
    if (s.ultimo && !s.vivo && !v) {
      var u = s.ultimo.dato;
      return '<div class="rt-card' + (seleccion === a.matricula ? " sel" : "") + '" data-mat="' + esc(a.matricula) + '" style="border-left-color:#b8bec6;">' +
        '<div style="display:flex;justify-content:space-between;gap:6px;"><div style="font-weight:900;font-size:14px;">' + esc(a.matricula) + ' <span style="font-size:11px;color:var(--muted);font-weight:600;">' + esc(u.serie || a.modelo) + '</span></div>' +
        '<span style="font-size:10px;color:var(--faint);">hace ' + minutosTxt(s.ultimo.edadMin) + '</span></div>' +
        '<div class="rt-meta" style="margin-top:6px;"><span>Última señal ADS-B · ' + (u.enTierra ? "en tierra" : "en vuelo") + '</span><span>' + esc(s.depto || "") + '</span></div></div>';
    }
    if (s.vivo) {
      var x = s.vivo.dato;
      cuerpo = '<div style="display:flex;justify-content:space-between;gap:6px;align-items:center;margin-top:5px;">' +
        '<div style="font-family:ui-monospace,Menlo,monospace;font-weight:900;font-size:12.5px;color:#ffe066;">' + esc(x.callsign) + '</div>' +
        '<span class="pill" style="background:rgba(255,212,59,.15);color:#ffe066;border:1px solid rgba(255,212,59,.45);">● ADS-B</span></div>' +
        '<div class="rt-meta" style="margin-top:6px;"><span>' + (x.enTierra ? "En tierra" : (x.altitudFt !== null ? x.altitudFt.toLocaleString("es-CO") + " ft" : "—")) + '</span>' +
        '<span>' + (x.velocidadKt !== null ? Math.round(x.velocidadKt) + " kt" : "") + '</span><span>Sobre <b>' + esc(s.depto || "—") + '</b></span></div>';
      return '<div class="rt-card adsb' + (seleccion === a.matricula ? " sel" : "") + '" data-mat="' + esc(a.matricula) + '" style="border-left-color:' + AMARILLO + ';">' +
        '<div style="display:flex;justify-content:space-between;gap:6px;"><div style="font-weight:900;font-size:14px;">' + esc(a.matricula) + ' <span style="font-size:11px;color:var(--muted);font-weight:600;">' + esc(x.serie) + '</span></div>' +
        '<span style="font-size:10px;color:var(--faint);">hace ' + s.vivo.edad + ' s</span></div>' + cuerpo + '</div>';
    }
    if (v.estado === "EN_VUELO") {
      var etiqueta = s.clase === "vencido" ? '<span class="pill pill-gray">⏱️ Sin reporte de aterrizaje</span>' : s.clase === "alerta" ? '<span class="pill pill-red">🚨 Sin reporte</span>' : s.clase === "atraso" ? '<span class="pill pill-amber">⚠️ ETA vencida</span>' : '<span class="pill pill-green">● En vuelo</span>';
      cuerpo = '<div style="display:flex;justify-content:space-between;gap:6px;align-items:center;margin-top:5px;">' +
        '<div style="font-family:ui-monospace,Menlo,monospace;font-weight:900;font-size:12.5px;">' + esc(v.origen || "¿?") + ' ➔ ' + esc(v.destino || "¿?") + '</div>' + etiqueta + '</div>';
      if (p && p.fraccion !== null) {
        cuerpo += '<div class="rt-prog"><div style="width:' + Math.round(p.fraccion * 100) + '%"></div></div>' +
          '<div class="rt-meta"><span>Sobre <b>' + esc(s.depto || "—") + '</b></span><span>ETA <b>' + hhmm(p.etaMs) + '</b>' + (p.etaFuente === "estimada" ? " (est.)" : "") + '</span>' +
          '<span>' + (p.atrasadoMin > 0 ? '<b style="color:#fbbf24;">+' + minutosTxt(p.atrasadoMin) + '</b>' : 'Faltan <b>' + minutosTxt((p.etaMs - ahora()) / 60000) + '</b>') + '</span></div>';
      } else if (p && p.sinDestino) {
        cuerpo += '<div class="rt-meta" style="margin-top:6px;"><span>Sin destino reportado · último punto conocido</span></div>';
      } else {
        cuerpo += '<div class="rt-meta" style="margin-top:6px;"><span>Falta el aeródromo de origen para ubicarla</span></div>';
      }
    } else {
      cuerpo = '<div class="rt-meta" style="margin-top:5px;"><span>En tierra: <b>' + esc(nombreAero(v.ubicacion)) + '</b></span><span>' + (v.llegada ? "desde " + esc(v.llegada.slice(11, 16)) : "") + '</span></div>';
    }
    if (v.novedad) cuerpo += '<div style="font-size:11px;color:#fde68a;margin-top:6px;">⚠️ ' + esc(v.novedad) + '</div>';
    return '<div class="rt-card ' + s.clase + (seleccion === a.matricula ? " sel" : "") + '" data-mat="' + esc(a.matricula) + '">' +
      '<div style="display:flex;justify-content:space-between;gap:6px;"><div style="font-weight:900;font-size:14px;">' + esc(a.matricula) + ' <span style="font-size:11px;color:var(--muted);font-weight:600;">' + esc(a.modelo) + '</span></div>' +
      '<span style="font-size:10px;color:var(--faint);">' + (v.actualizado ? "act. " + esc(v.actualizado.slice(11, 16)) : "") + '</span></div>' + cuerpo + '</div>';
  }

  function pintarPanel() {
    var cont = $("rtPanel");
    if (!cont) return;
    var lista = situacion();
    if (panel === "aeronaves") {
      var orden = { alerta: 0, atraso: 1, adsb: 2, vuelo: 3, sinpos: 4, adsbTierra: 5, tierra: 6, vencido: 7, ultimo: 8, sin: 9 };
      var conDatos = lista.filter(function (s) { return s.clase !== "sin"; }).sort(function (x, y) { return orden[x.clase] - orden[y.clase]; });
      var sinDatos = lista.filter(function (s) { return s.clase === "sin"; });
      cont.innerHTML = (conDatos.length ? conDatos.map(tarjeta).join("") :
          '<div class="vacio">Aún no hay reportes de vuelo. ' + (cfg.fuente === "local" ? 'Pega en <b>💬 Mensajes</b> los reportes del grupo (despegues, posiciones, aterrizajes).' : 'Esperando mensajes del grupo…') + '</div>') +
        (sinDatos.length ? '<details style="margin-top:6px;"><summary style="cursor:pointer;font-size:11px;font-weight:800;color:var(--muted);">Sin reportes hoy (' + sinDatos.length + ')</summary><div style="font-size:11.5px;color:var(--faint);margin-top:6px;line-height:1.7;">' +
          sinDatos.map(function (s) { return esc(s.a.matricula) + " · " + esc(s.a.modelo); }).join("<br>") + '</div></details>' : "");
      cont.onclick = function (e) {
        var c = e.target.closest(".rt-card");
        if (!c) return;
        var mat = c.getAttribute("data-mat");
        var s = situacion().filter(function (x) { return x.a.matricula === mat; })[0];
        var pos = s && posicionDe(s);
        if (mapa && pos) mapa.setView([pos.lat, pos.lon], Math.max(mapa.getZoom(), 8));
        seleccionar(mat);   // cierra el cajón y abre la ficha
      };
    } else if (panel === "mensajes") {
      pintarMensajes(cont);
    } else if (panel === "adsb") {
      pintarADSB(cont);
    } else {
      pintarAjustes(cont);
    }
  }

  // ----- Mensajes: pegar los reportes reales del grupo -----
  function pintarMensajes(cont) {
    var local = cfg.fuente === "local";
    cont.innerHTML =
      '<div class="aviso">' + (local
        ? '📱 Los mensajes que pegues se interpretan <b>en este teléfono</b> y ubican la aeronave en el mapa. Con el servidor activo los interpreta <b>Claude</b> y llegan solos desde Telegram.'
        : '💬 Los mensajes de <b>Telegram</b> llegan solos. Aquí puedes pegar mensajes de <b>WhatsApp</b> para que Claude los interprete.') + '</div>' +
      '<div class="field" style="margin-bottom:8px;"><label class="lbl" for="rtTexto"><span>Mensaje del grupo</span></label>' +
        '<textarea id="rtTexto" class="textarea-msg" rows="4" placeholder="Ej: EJC 1120 despegó de Bogotá 0812 destino Tres Esquinas ETA 0935"></textarea></div>' +
      '<button class="btn btn-info" id="rtProcesar">⚙️ Interpretar y ubicar en el mapa</button>' +
      '<div class="lbl" style="margin:14px 0 4px;"><span>Últimos eventos interpretados</span>' +
        (local && estado.eventos.length ? '<button class="btn-outline btn-ghost-danger" id="rtBorrarTodo" style="min-height:30px;padding:3px 9px;font-size:10.5px;">Borrar todo</button>' : '') + '</div>' +
      '<div id="rtEventos">' + (estado.eventos.length ? estado.eventos.slice(0, 25).map(function (e) {
        return '<div class="rt-ev"><b>' + esc(e.matricula || "¿?") + '</b> · ' + esc(e.tipo) + (e.origen || e.destino ? ' · ' + esc(e.origen || "") + (e.destino ? " ➔ " + esc(e.destino) : "") : "") +
          (e.aplicado ? '' : ' <span class="pill pill-amber">' + esc(e.motivo || "no aplicado") + '</span>') +
          '<div class="q">' + esc(e.t.slice(11, 16)) + ' · ' + esc(e.fuente === "demo" ? "este teléfono" : e.fuente) + (e.confianza !== null && e.confianza !== undefined ? ' · confianza ' + Math.round(e.confianza * 100) + '%' : '') + ' · “' + esc(e.texto) + '”</div></div>';
      }).join("") : '<div class="vacio">Sin eventos todavía.</div>') + '</div>';

    $("rtProcesar").onclick = function () {
      var txt = $("rtTexto").value.trim();
      if (!txt) { aviso("Escribe o pega un mensaje del grupo", "warn"); return; }
      procesarTexto(txt).then(function () { $("rtTexto").value = ""; pintarPanel(); });
    };
    if ($("rtBorrarTodo")) $("rtBorrarTodo").onclick = function () {
      if (!confirm("¿Borrar todos los vuelos y eventos guardados en este teléfono? No se puede deshacer.")) return;
      estado = N.estadoVacio(); guardar(LS_LOCAL, estado); seleccion = null; render(); pintarFicha(); pintarPanel();
      aviso("Vuelos borrados de este teléfono", "warn");
    };
  }

  function marcarTab() {
    var bs = document.querySelectorAll("#viewRadar .rt-tabs button");
    for (var i = 0; i < bs.length; i++) bs[i].className = bs[i].getAttribute("data-p") === panel ? "on" : "";
  }

  function procesarTexto(txt, silencioso) {
    if (cfg.fuente === "local") {
      var salida = N.interpretarLocal(txt);
      var r = N.aplicarEventos(estado, salida, { refMs: ahora(), texto: txt, fuente: "este teléfono" });
      estado = r.estado; guardar(LS_LOCAL, estado);
      if (!silencioso) resumen(r.aplicados, salida);
      render(); pintarPanel();
      return Promise.resolve();
    }
    if (!cfg.url || !cfg.tokenIngesta) { aviso("Configura la URL del servidor y la clave de envío en ⚙️", "warn"); return Promise.resolve(); }
    aviso("Enviando a Claude para interpretar…", "info");
    return fetch(cfg.url.replace(/\/+$/, "") + "/api/mensajes", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + cfg.tokenIngesta },
      body: JSON.stringify({ texto: txt, fecha: new Date().toISOString(), fuente: "app-manual" })
    }).then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || ("Error " + r.status)); return j; }); })
      .then(function (j) { resumen(j.aplicados || [], j.interpretacion); return sondear(); })
      .catch(function (e) { aviso("No se pudo interpretar: " + e.message, "err"); });
  }

  function resumen(aplicados, salida) {
    if (!salida || !salida.es_operativo) { aviso("El mensaje no tiene información de vuelos", "info"); return; }
    var ok = aplicados.filter(function (a) { return a.aplicado; });
    var no = aplicados.filter(function (a) { return !a.aplicado; });
    if (ok.length) aviso(ok.map(function (a) { return a.matricula + ": " + a.tipo.replace(/_/g, " ").toLowerCase(); }).join(" · "), "ok");
    if (no.length) aviso("Sin aplicar: " + no.map(function (a) { return (a.matricula || "¿?") + " (" + a.motivo + ")"; }).join(" · "), "warn");
    if (salida.ambiguedades && salida.ambiguedades.length) aviso("Dudas: " + salida.ambiguedades.join(" · "), "warn");
  }

  // ----- ADS-B en vivo: estado del filtro y visor comunitario -----
  function pintarADSB(cont) {
    var hex = N.HEX_AUTORIZADOS.map(function (h) { return h.toUpperCase(); });
    var edad = adsb.consultado ? Math.round((Date.now() - adsb.consultado) / 1000) : null;
    var estadoFuente = adsb.error && !adsb.consultado ? '<span class="pill pill-red">Sin datos: ' + esc(adsb.error) + '</span>'
      : adsb.consultado ? '<span class="pill ' + (edad < 600 ? "pill-green" : "pill-amber") + '">' + esc(adsb.fuente) + ' · actualizado hace ' + (edad < 120 ? edad + " s" : Math.round(edad / 60) + " min") + '</span>' +
        (adsb.totalRegion ? '<span class="pill pill-gray">' + adsb.totalRegion + ' aeronaves sobre Colombia</span>' : '')
      : '<span class="pill pill-amber">Consultando…</span>';
    cont.innerHTML =
      '<div class="aviso">🔒 <b>Filtro estricto:</b> solo se dibujan detecciones cuyo ICAO24 coincide <b>exactamente</b> con uno de los ' + hex.length + ' códigos autorizados. ' +
        'Si la fuente trae <b>"N/A"</b>, <b>"No aplica"</b>, <b>"BLOCKED"</b> o vacío, se reemplaza con la base interna (matrícula, serie, unidad e indicativo).</div>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:10px;">' + estadoFuente +
        (adsb.consultado ? '<span class="pill pill-blue">' + adsb.aeronaves.length + ' de la flota</span><span class="pill pill-gray">' + adsb.descartadas + ' ajenas descartadas</span>' : '') + '</div>' +
      (adsb.fallos && adsb.fallos.length ? '<div class="hint" style="margin-bottom:8px;">Fuentes que no respondieron: ' + esc(adsb.fallos.join(" · ")) + '</div>' : '') +
      (adsb.aeronaves.length ? adsb.aeronaves.map(function (x) {
        return '<div class="rt-ev"><b style="color:#ffe066;">' + esc(x.callsign) + '</b> · ' + esc(x.matricula) + ' · ' + esc(x.serie) + ' · ' + (x.enTierra ? "en tierra" : (x.altitudFt !== null ? x.altitudFt.toLocaleString("es-CO") + " ft" : "—")) +
          '<div class="q">ICAO24 ' + esc(x.hex) + (x.reemplazados.length ? ' · reemplazados: ' + esc(x.reemplazados.map(function (r) { return r.campo; }).join(", ")) : ' · sin campos censurados') + '</div></div>';
      }).join("") : '<div class="vacio">Ninguna aeronave de la flota con señal ADS-B en este momento.</div>') +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px;">' +

        '<button class="btn-outline" id="rtVisor">🌐 Visor comunitario</button>' +
      '</div>' +
      '<div id="rtVisorCont"></div>' +
      '<details style="margin-top:10px;"><summary class="hint" style="cursor:pointer;">Códigos autorizados (' + hex.length + ')</summary><div class="hint" style="margin-top:6px;line-height:1.7;">' +
        N.FLOTA.filter(function (a) { return a.hex; }).map(function (a) { return esc(a.hex) + " → " + esc(a.matricula) + " · " + esc(a.serie) + (a.unidad ? " · " + esc(a.unidad) : "") + (a.callsign ? " · " + esc(a.callsign) : ""); }).join("<br>") + '</div></details>';

    $("rtVisor").onclick = function () {
      var url = "https://globe.adsb.lol/?icaoFilter=" + N.HEX_AUTORIZADOS.join(",") + "&lat=4.5&lon=-74&zoom=6" + (window.innerWidth < 900 ? "&hideSidebar&hideButtons" : "");
      $("rtVisorCont").innerHTML = '<div class="hint" style="margin:8px 0 4px;">Visor de adsb.lol, también filtrado por los ICAO24. No permite reemplazar sus etiquetas: para eso está tu mapa.</div>' +
        '<iframe class="rt-iframe" src="' + url + '" title="Visor ADS-B comunitario filtrado" referrerpolicy="no-referrer" loading="lazy"></iframe>';
    };
  }

  // ----- Ajustes -----
  function pintarAjustes(cont) {
    cont.innerHTML =
      '<div class="field" style="margin-bottom:10px;"><span class="lbl"><span>Fuente de datos</span></span>' +
        '<div class="seg" id="rtSegFuente"><button type="button" data-f="local" class="' + (cfg.fuente === "local" ? "on" : "") + '">📱 Este teléfono</button>' +
        '<button type="button" data-f="servidor" class="' + (cfg.fuente === "servidor" ? "on" : "") + '">☁️ Servidor (Claude)</button></div></div>' +
      '<div class="field" style="margin-bottom:10px;"><label class="lbl" for="rtUrl"><span>URL del servidor (Worker)</span></label><input id="rtUrl" class="inp" type="url" placeholder="https://rastreo-s3-baav1.SU-USUARIO.workers.dev" value="' + esc(cfg.url) + '"></div>' +
      '<div class="field" style="margin-bottom:10px;"><label class="lbl" for="rtTokL"><span>Clave de lectura (READ_TOKEN)</span></label><input id="rtTokL" class="inp" type="password" autocomplete="off" value="' + esc(cfg.tokenLectura) + '"></div>' +
      '<div class="field" style="margin-bottom:10px;"><label class="lbl" for="rtTokI"><span>Clave de envío (INGEST_TOKEN)</span></label><input id="rtTokI" class="inp" type="password" autocomplete="off" value="' + esc(cfg.tokenIngesta) + '"><div class="hint">Las claves se guardan solo en este dispositivo.</div></div>' +
      '<div class="field" style="margin-bottom:10px;"><label class="lbl" for="rtFr24"><span>Token de Flightradar24 (API)</span></label><input id="rtFr24" class="inp" type="password" autocomplete="off" placeholder="Vacío = token de la app (S3)" value="' + esc(cfg.fr24Token || "") + '"><div class="hint">Se guarda solo en este dispositivo. Con él, el mapa consulta Flightradar24 cada minuto mientras la app está abierta.</div></div>' +
      '<div class="field" style="margin-bottom:10px;"><label class="lbl" for="rtInt"><span>Actualizar cada</span></label><select id="rtInt" class="inp">' +
        [10, 20, 30, 60].map(function (s) { return '<option value="' + s + '"' + (Number(cfg.intervalo) === s ? " selected" : "") + '>' + s + ' segundos</option>'; }).join("") + '</select></div>' +
      '<div style="display:flex;gap:8px;"><button class="btn btn-ok" id="rtGuardar">💾 Guardar y probar</button></div>';
    var fuenteSel = cfg.fuente;
    $("rtSegFuente").onclick = function (e) {
      var b = e.target.closest("button[data-f]"); if (!b) return;
      fuenteSel = b.getAttribute("data-f");
      var bs = this.querySelectorAll("button"); for (var i = 0; i < bs.length; i++) bs[i].className = bs[i] === b ? "on" : "";
    };
    $("rtGuardar").onclick = function () {
      var url = $("rtUrl").value.trim();
      if (fuenteSel === "servidor" && !/^https:\/\/\S+$/i.test(url)) { aviso("La URL del servidor debe empezar por https://", "err"); return; }
      var cambioFuente = fuenteSel !== cfg.fuente;
      cfg = Object.assign({}, cfg, { fuente: fuenteSel, url: url, tokenLectura: $("rtTokL").value.trim(), tokenIngesta: $("rtTokI").value.trim(), intervalo: Number($("rtInt").value) || 20, fr24Token: $("rtFr24").value.replace(/^Bearer\s+/i, "").trim() });
      guardar(LS_CFG, cfg);
      if (cfg.fr24Token) consultarFR24Nav(true).then(function (d) {
        aviso("Flightradar24 conectado · flota " + d.aeronaves.length + " · sin identificar " + d.militares.length, "ok"); sondearADSB();
      }).catch(function (e) { aviso(e.message, "err"); });
      if (cambioFuente) estado = cfg.fuente === "local" ? (leer(LS_LOCAL, null) || N.estadoVacio()) : (leer(LS_CACHE, null) || N.estadoVacio());
      if (cfg.fuente === "local") { programarSondeo(); aviso("Mensajes: solo los que pegues en este teléfono · ADS-B real: activo", "ok"); render(); return; }
      fetch(url.replace(/\/+$/, "") + "/salud").then(function (r) { return r.json(); }).then(function (j) {
        aviso(j.ok ? "Servidor conectado · Claude " + (j.claude ? "configurado" : "SIN clave") + " · almacenamiento " + (j.kv ? "OK" : "SIN KV") : "El servidor respondió con error", j.ok && j.claude && j.kv ? "ok" : "warn");
      }).catch(function () { aviso("No se pudo conectar con el servidor", "err"); });
      programarSondeo();
    };
  }

  // ---------------------------------------------------------------
  // Servidor: lectura periódica del estado
  // ---------------------------------------------------------------
  function sondear() {
    if (cfg.fuente !== "servidor" || !cfg.url) return Promise.resolve();
    var u = cfg.url.replace(/\/+$/, "") + "/api/vuelos" + (cfg.tokenLectura ? "?token=" + encodeURIComponent(cfg.tokenLectura) : "");
    return fetch(u, { cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error(r.status === 401 ? "Clave de lectura incorrecta" : "Error " + r.status);
      return r.json();
    }).then(function (j) {
      estado = j; errorServidor = ""; ultimoSondeo = Date.now();
      guardar(LS_CACHE, estado); render();
    }).catch(function (e) { errorServidor = e.message; render(); });
  }
  function remapear(x) {
    var a = N.FLOTA.filter(function (f) { return f.hex && f.hex.toUpperCase() === String(x.hex).toUpperCase(); })[0];
    if (a) { x.matricula = a.matricula; x.serie = a.serie || x.serie; x.modelo = a.modelo || x.modelo; x.coincidencia = "icao24"; x.hexDistinto = false; x.hexTabla = a.hex.toUpperCase(); }
    return x;
  }

  function aceptarADSB(j, fuentePorDefecto) {
    // Doble filtro: quien escribió ya filtró; el navegador vuelve a validar cada registro
    var recibidas = Array.isArray(j.aeronaves) ? j.aeronaves : [];
    var validas = recibidas.filter(function (x) { return x && N.esRegistroAutorizado(x) && typeof x.lat === "number" && typeof x.lon === "number"; });
    validas.forEach(function (x) { if (!Array.isArray(x.reemplazados)) x.reemplazados = []; remapear(x); });
    var ultimos = {};
    Object.keys(j.ultimos || {}).forEach(function (k) {
      var u = j.ultimos[k]; if (!N.esRegistroAutorizado(u)) return;
      remapear(u); var clave = String(u.matricula).replace(/\W/g, "");
      if (!ultimos[clave] || (ultimos[clave].vistoMs || 0) < (u.vistoMs || 0)) ultimos[clave] = u;
    });
    // Otros militares: nunca de la flota (esa va en su capa), solo con posición sobre Colombia
    var militares = (Array.isArray(j.militares) ? j.militares : []).filter(function (m) {
      return m && typeof m.lat === "number" && typeof m.lon === "number" && !N.esHexAutorizado(m.hex) &&
        m.lat >= -4.5 && m.lat <= 13.5 && m.lon >= -80 && m.lon <= -66.5 && Date.now() - (m.vistoMs || 0) < 20 * 60000;
    });
    return { aeronaves: validas, ultimos: ultimos, militares: militares, descartadas: (j.descartadas || 0) + (recibidas.length - validas.length), totalRegion: j.totalRegion || 0,
      fuente: j.fuente || fuentePorDefecto, consultado: j.consultadoMs || Date.now(), error: "", fallos: j.fallos || [], conCuenta: !!j.conCuenta };
  }

  // ---- Flightradar24 directo desde el navegador (la API permite CORS) ----
  // El token vive solo en este dispositivo (Ajustes), nunca en el repositorio.
  var FR24_URL = "https://fr24api.flightradar24.com/api/live/flight-positions/full?bounds=13.5,-4.5,-80,-66.5&aircraft=AN32,AC90,AC95,B350,BE20,BE9L,C208,C212";
  var FR24_CADA_MS = 60000, FR24_CADA_SEL_MS = 30000;   // cada consulta gasta créditos de FR24
  // Token "S3" de la cuenta FR24 de la unidad, incluido a petición del dueño (4-dic-2026) para que funcione
  // en todos los dispositivos sin configurarlo. Es visible para cualquiera: si se abusa, revocarlo en
  // fr24api.flightradar24.com y cambiarlo aquí. El botón FR24 permite usar otro token por dispositivo.
  var FR24_TOKEN_APP = "01a23f26-abfc-736a-990d-bdd4e8567b2b|ZMIwHERt26upBqnEdNYYRjJlvC8endXWqJ41bzEd3362ff92";
  // 1-ene-2027: FR24 gasta créditos. Queda APAGADO por defecto; al encenderlo dura 30 min y se apaga solo.
  var FR24_ENCENDIDO_MIN = 30;
  function fr24Encendido() { return !!cfg.fr24Hasta && Date.now() < cfg.fr24Hasta; }
  function tokenReal() { return cfg.fr24Token || FR24_TOKEN_APP; }
  function tokenFR24() { return fr24Encendido() ? tokenReal() : ""; }
  var fr24 = { ms: 0, datos: null, error: "" };
  function limpioFR(v) { return N.esValorNulo(v) ? null : String(v).trim(); }
  function consultarFR24Nav(forzar) {
    if (!tokenFR24()) return Promise.resolve(null);
    var cada = (seleccion || milAbierto) ? FR24_CADA_SEL_MS : FR24_CADA_MS;
    if (!forzar && Date.now() - fr24.ms < cada) return Promise.resolve(fr24.datos);
    fr24.ms = Date.now();
    return fetch(FR24_URL, { headers: { Authorization: "Bearer " + tokenFR24(), "Accept-Version": "v1", Accept: "application/json" }, cache: "no-store" }).then(function (r) {
      if (r.status === 401 || r.status === 403) throw new Error("Flightradar24 rechazó el token");
      if (r.status === 402) throw new Error("Flightradar24: sin créditos");
      if (r.status === 429) throw new Error("Flightradar24: límite de consultas por minuto");
      if (!r.ok) throw new Error("Flightradar24 respondió " + r.status);
      return r.json();
    }).then(function (j) {
      var ahora = Date.now();
      var lista = (j.data || []).map(function (f) {
        var ts = f.timestamp ? Date.parse(f.timestamp) : ahora, tierra = (f.alt === 0 || f.alt == null) && (Number(f.gspeed) || 0) < 50;
        return { id: f.fr24_id, hex: f.hex, flight: f.callsign, r: f.reg, t: f.type, lat: f.lat, lon: f.lon, alt_baro: tierra ? "ground" : f.alt,
          gs: f.gspeed, track: f.track, baro_rate: f.vspeed, squawk: f.squawk && Number(f.squawk) !== 0 ? String(f.squawk) : null, seen: Math.max(0, (ahora - ts) / 1000) };
      }).filter(function (x) { return typeof x.lat === "number" && typeof x.lon === "number" && x.lat >= -4.5 && x.lat <= 13.5 && x.lon >= -80 && x.lon <= -66.5; });
      var flota = N.filtrarADSB(lista, "Flightradar24").aeronaves, idPorHex = {};
      lista.forEach(function (x) { var h = N.hexNormalizado(x.hex); if (h && x.id) idPorHex[h] = x.id; });
      var crudoPorId = {};
      lista.forEach(function (x) { if (x.id) crudoPorId[x.id] = x; });
      flota.forEach(function (x) { x.fr24Id = idPorHex[N.hexNormalizado(x.hex)] || null; var c = x.fr24Id && crudoPorId[x.fr24Id]; x.vs = c && typeof c.baro_rate === "number" ? c.baro_rate : null; });
      flota.forEach(function (x) { if (!Array.isArray(x.reemplazados)) x.reemplazados = []; remapear(x); x.vistoMs = ahora - (x.segundosDesdeContacto || 0) * 1000; });
      // Sin hex o sin matrícula y no es de la flota → capa verde (bloqueadas/militares)
      var militares = lista.filter(function (x) {
        return !N.esHexAutorizado(x.hex) && (!N.hexNormalizado(x.hex) || !limpioFR(x.r)) && !N.filtrarADSB([x], "Flightradar24").aeronaves.length;
      }).map(function (x) {
        var anon = !N.hexNormalizado(x.hex);
        return { id: "FR24-" + (x.id || x.lat.toFixed(3) + "," + x.lon.toFixed(3)), hex: anon ? null : N.hexNormalizado(x.hex),
          callsign: limpioFR(x.flight), matricula: limpioFR(x.r), tipo: limpioFR(x.t), lat: x.lat, lon: x.lon, enTierra: x.alt_baro === "ground",
          altitudFt: x.alt_baro === "ground" ? 0 : (typeof x.alt_baro === "number" ? Math.round(x.alt_baro) : null),
          velocidadKt: typeof x.gs === "number" ? Math.round(x.gs) : null, rumbo: typeof x.track === "number" ? x.track : null,
          squawk: x.squawk, vistoMs: ahora - (x.seen || 0) * 1000, fuente: "Flightradar24", vs: typeof x.baro_rate === "number" ? x.baro_rate : null,
          motivo: anon ? "sin identificar (Flightradar24 oculta hex y matrícula)" : "sin matrícula (Flightradar24)" };
      });
      fr24.datos = { aeronaves: flota, militares: militares, consultado: ahora }; fr24.error = "";
      return fr24.datos;
    }).catch(function (e) {
      var grave = /token|créditos/.test(e.message);
      if (/límite/.test(e.message)) grave = false;
      if (grave || !fr24.datos || Date.now() - fr24.datos.consultado > 180000) { fr24.error = e.message; fr24.datos = null; }
      throw e;
    });
  }
  // ---- Trayectoria (como en Flightradar24): se acumula con cada señal y, si la aeronave
  // viene de FR24, al tocarla se pide una vez su recorrido completo (flight-tracks) ----
  var rastros = {}, pistas = {}, rastrosFB = {};
  var FIREBASE_RASTROS = "https://baav1-d1225-default-rtdb.firebaseio.com/radar_rastros/";
  function pedirRastroFB(clave) {   // recorrido guardado por el proceso automático (aunque la app estuviera cerrada)
    var c = String(clave).replace(/[.#$\/\[\]]/g, "_"), e = rastrosFB[c];
    if (e && (e.cargando || Date.now() - e.ms < 20000)) return;
    rastrosFB[c] = { cargando: true, ms: Date.now(), puntos: e ? e.puntos : [] };
    fetch(FIREBASE_RASTROS + encodeURIComponent(c) + ".json?t=" + Date.now(), { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        var pts = (Array.isArray(j) ? j : []).filter(function (q) { return Array.isArray(q) && typeof q[0] === "number"; }).map(function (q) { return { lat: q[0], lon: q[1], alt: q[2], t: q[3] }; });
        var antes = rastrosFB[c].puntos.length;
        rastrosFB[c] = { ms: Date.now(), puntos: pts };
        if (pts.length !== antes) dibujarSoloMapa();
      }).catch(function () { rastrosFB[c] = { ms: Date.now(), puntos: e ? e.puntos : [] }; });
  }
  function anotarRastro(clave, lat, lon, alt, t) {
    if (!clave || typeof lat !== "number" || typeof lon !== "number" || !t) return;
    var r = rastros[clave] = rastros[clave] || [], u = r[r.length - 1];
    if (u && t <= u.t) return;
    if (u && Math.abs(u.lat - lat) < 1e-5 && Math.abs(u.lon - lon) < 1e-5) { u.t = t; return; }
    r.push({ lat: lat, lon: lon, alt: alt, t: t });
    while (r.length && (r[0].t < t - 6 * 3600000 || r.length > 3000)) r.shift();
  }
  function fr24IdDe(m) { var x = /^FR24-([0-9a-f]+)$/i.exec(m.id || ""); return x ? x[1] : (m.fr24Id || null); }
  function extrapolar(lat, lon, kt, rumbo, desdeMs) {
    var dt = desdeMs ? (Date.now() - desdeMs) / 1000 : 0;
    if (!kt || kt < 40 || rumbo == null || dt <= 0 || dt > 180) return { lat: lat, lon: lon };
    var nm = kt * dt / 3600, ang = rumbo * Math.PI / 180;
    return { lat: lat + (nm / 60) * Math.cos(ang), lon: lon + (nm / 60) * Math.sin(ang) / Math.cos(lat * Math.PI / 180) };
  }
  function colorAlt(ft) {   // tierra amarillo → bajo verde → alto azul/violeta
    var a = Math.max(0, Math.min(Number(ft) || 0, 30000));
    return "hsl(" + Math.round(50 + a / 30000 * 230) + ",90%,55%)";
  }
  function pedirPista(id) {
    if (!id || !tokenFR24()) return Promise.resolve(null);
    if (pistas[id]) return pistas[id].promesa || Promise.resolve(pistas[id]);
    pistas[id] = { cargando: true, puntos: [] };
    pistas[id].promesa = fetch("https://fr24api.flightradar24.com/api/flight-tracks?flight_id=" + encodeURIComponent(id), { headers: { Authorization: "Bearer " + tokenFR24(), "Accept-Version": "v1", Accept: "application/json" }, cache: "no-store" })
      .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then(function (j) {
        var d = Array.isArray(j) ? j[0] : (j && j.data ? j.data[0] : j);
        pistas[id] = { puntos: ((d && d.tracks) || []).map(function (p) { return { lat: p.lat, lon: p.lon, alt: p.alt, t: Date.parse(p.timestamp) }; })
          .filter(function (p) { return typeof p.lat === "number" && typeof p.lon === "number" && p.t; }), gs: ((d && d.tracks) || []).map(function (p) { return p.gspeed; }) };
        render();
        return pistas[id];
      }).catch(function () { pistas[id] = { puntos: [], fallo: Date.now() }; return pistas[id]; });
    return pistas[id].promesa;
  }
  function dibujarRastro(clave, id, actual, altActual) {
    if (!capaRastro) return;
    capaRastro.clearLayers();
    if (id) pedirPista(id);
    var esFlota = N.FLOTA.some(function (a) { return a.matricula === clave; });
    var cFB = (esFlota ? String(clave).replace(/\W/g, "") : String(clave)).replace(/[.#$\/\[\]]/g, "_");
    if (!SOLO_FR24) pedirRastroFB(cFB);
    // Se unen: recorrido completo de FR24 + recorrido guardado en Firebase + señales recibidas en la app
    var todos = [].concat(id && pistas[id] ? pistas[id].puntos : [], rastrosFB[cFB] ? rastrosFB[cFB].puntos : [], rastros[clave] || []);
    todos.sort(function (a, b) { return a.t - b.t; });
    var pts = [];
    todos.forEach(function (q) { var u = pts[pts.length - 1]; if (!u || q.t - u.t > 2000) pts.push(q); });
    if (actual) pts = pts.concat([{ lat: actual.lat, lon: actual.lon, alt: altActual != null ? altActual : (pts.length ? pts[pts.length - 1].alt : 0) }]);
    if (pts.length > 1) L.polyline(pts.map(function (q) { return [q.lat, q.lon]; }), { color: "#0b0f14", weight: 6.5, opacity: .55, interactive: false }).addTo(capaRastro);
    for (var i = 1; i < pts.length; i++) {
      L.polyline([[pts[i - 1].lat, pts[i - 1].lon], [pts[i].lat, pts[i].lon]], { color: colorAlt(pts[i].alt), weight: 3.5, opacity: .95, interactive: false }).addTo(capaRastro);
    }
  }

  var FR24_SEL_MS = 15000, fr24SelPausa = 0, fr24SelMs = 0;
  function objetivoSeleccionado() {
    var m = null;
    if (milAbierto) (adsb.militares || []).forEach(function (x) { if ((x.hex || x.id) === milAbierto) m = x; });
    if (!m && seleccion) (adsb.aeronaves || []).forEach(function (x) { if (x.matricula === seleccion) m = x; });
    var id = m ? fr24IdDe(m) : null;
    return id && typeof m.lat === "number" ? { m: m, id: id } : null;
  }
  function refrescarSeleccionFR24() {
    var o = objetivoSeleccionado();
    if (!o || !tokenFR24() || Date.now() < fr24SelPausa || Date.now() - fr24SelMs < FR24_SEL_MS - 500) return;
    fr24SelMs = Date.now();
    var b = [(o.m.lat + .7).toFixed(3), (o.m.lat - .7).toFixed(3), (o.m.lon - .7).toFixed(3), (o.m.lon + .7).toFixed(3)].join(",");
    fetch("https://fr24api.flightradar24.com/api/live/flight-positions/light?bounds=" + b + "&aircraft=AN32,AC90,AC95,B350,BE20,BE9L,C208,C212",
      { headers: { Authorization: "Bearer " + tokenFR24(), "Accept-Version": "v1", Accept: "application/json" }, cache: "no-store" })
      .then(function (r) { if (r.status === 429) { fr24SelPausa = Date.now() + 60000; return null; } return r.ok ? r.json() : null; })
      .then(function (j) {
        var f = j && (j.data || []).filter(function (x) { return x.fr24_id === o.id; })[0];
        if (!f) return;
        var t = f.timestamp ? Date.parse(f.timestamp) : Date.now(), tierra = (f.alt === 0 || f.alt == null) && (Number(f.gspeed) || 0) < 50;
        var nuevo = { lat: f.lat, lon: f.lon, altitudFt: tierra ? 0 : f.alt, velocidadKt: f.gspeed, rumbo: f.track, enTierra: tierra, vistoMs: t, segundosDesdeContacto: 0 };
        Object.assign(o.m, nuevo);
        // también en el último dato de FR24, para que el próximo sondeo no la devuelva a una posición vieja
        if (fr24.datos) [].concat(fr24.datos.militares, fr24.datos.aeronaves).forEach(function (y) { if (y && fr24IdDe(y) === o.id && (y.vistoMs || 0) < t) Object.assign(y, nuevo); });
        anotarRastro(o.m.matricula && seleccion ? o.m.matricula : (o.m.hex || o.m.id), f.lat, f.lon, tierra ? 0 : f.alt, t);
        dibujarSoloMapa();
      }).catch(function () {});
  }
  function dibujarSoloMapa() { if (iniciado && visible && mapa) dibujarMapa(situacion()); }

  // ---- Despegues y aterrizajes automáticos con Flightradar24 ----
  // Se detectan en cualquier teléfono con la app abierta y se comparten en Firebase (radar_eventos),
  // así cada teléfono los aplica una sola vez al estado de la flota (en vuelo / en tierra).
  var FIREBASE_EVENTOS = "https://baav1-d1225-default-rtdb.firebaseio.com/radar_eventos";
  var eventosFB = {}, eventosMs = 0, buscandoDespegue = {}, LS_EVENTOS = "BAAV1_EVENTOS_FR24";
  var aplicadosEv = leer(LS_EVENTOS, {}) || {};
  function distKm(a, b, c, d) {
    var r = Math.PI / 180, x = Math.sin((c - a) * r / 2), y = Math.sin((d - b) * r / 2);
    return 12742 * Math.asin(Math.sqrt(x * x + Math.cos(a * r) * Math.cos(c * r) * y * y));
  }
  function aeroCercano(lat, lon, maxKm) {
    var mejor = null;
    Object.keys(N.AERODROMOS).forEach(function (k) {
      var a = N.AERODROMOS[k]; if (typeof a.lat !== "number") return;
      var d = distKm(lat, lon, a.lat, a.lon);
      if (d <= maxKm && (!mejor || d < mejor.km)) mejor = { icao: k, km: d, nombre: a.nombre };
    });
    return mejor;
  }
  function cargarEventos(forzar) {
    if (!forzar && Date.now() - eventosMs < 15000) return Promise.resolve(null);
    eventosMs = Date.now();
    return fetch(FIREBASE_EVENTOS + ".json?t=" + Date.now(), { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { if (j && typeof j === "object") Object.keys(j).forEach(function (k) { eventosFB[k] = j[k]; }); aplicarPendientes(); return null; })
      .catch(function () { return null; });
  }
  function textoEvento(ev) {
    var ae = ev.icao && N.AERODROMOS[ev.icao] ? N.AERODROMOS[ev.icao].nombre + " (" + ev.icao + ")" : null;
    return (ev.tipo === "DESPEGUE" ? "🛫 " + ev.matricula + " despegó" + (ae ? " de " + ae : "") : "🛬 " + ev.matricula + (ev.probable ? " probablemente aterrizó" : " aterrizó") + (ae ? " en " + ae : "")) +
      " a las " + hhmm(ev.ms) + " · Flightradar24" + (ev.probable ? " (perdió la señal descendiendo)" : "");
  }
  function publicarEvento(ev) {
    var k = ev.fr24Id + "_" + ev.tipo;
    if (eventosFB[k]) return;
    eventosFB[k] = ev;
    fetch(FIREBASE_EVENTOS + "/" + encodeURIComponent(k) + ".json", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(ev) }).catch(function () {});
    aplicarPendientes();
  }
  function aplicarPendientes() {
    var cambio = false;
    Object.keys(eventosFB).sort(function (a, b) { return (eventosFB[a].ms || 0) - (eventosFB[b].ms || 0); }).forEach(function (k) {
      var ev = eventosFB[k];
      if (!ev || !ev.matricula || aplicadosEv[k] || Date.now() - (ev.ms || 0) > 12 * 3600000) return;
      aplicadosEv[k] = Date.now(); cambio = true;
      if (cfg.fuente !== "local") return;   // con servidor propio, el estado lo lleva el servidor
      var v = estado.vuelos[ev.matricula];
      if (v && v.actualizado && Date.parse(v.actualizado) > ev.ms + 60000) return;   // hay un reporte posterior: manda ese
      var txt = textoEvento(ev);
      var salida = { es_operativo: true, ambiguedades: [], eventos: [{
        matricula: ev.matricula, indicativo: null, tipo_evento: ev.tipo, estado: ev.tipo === "DESPEGUE" ? "EN_VUELO" : "EN_TIERRA",
        origen_icao: ev.tipo === "DESPEGUE" ? ev.icao || null : null, destino_icao: ev.tipo === "ATERRIZAJE" ? ev.icao || null : null,
        hora_salida: ev.tipo === "DESPEGUE" ? hhmm(ev.ms) : null, hora_llegada: ev.tipo === "ATERRIZAJE" ? hhmm(ev.ms) : null,
        eta: null, zona_horaria: "LOCAL", hora_inferida: false, posicion_reportada: null, pax: null, novedad: null,
        confianza: ev.probable ? 0.7 : 0.95, texto_fuente: txt }] };
      estado = N.aplicarEventos(estado, salida, { refMs: ev.ms, texto: txt, fuente: "Flightradar24 (automático)" }).estado;
      guardar(LS_LOCAL, estado);
      if (Date.now() - ev.ms < 30 * 60000) aviso(txt, "ok");   // los viejos se aplican en silencio
    });
    if (cambio) {
      Object.keys(aplicadosEv).forEach(function (k) { if (Date.now() - aplicadosEv[k] > 24 * 3600000) delete aplicadosEv[k]; });
      guardar(LS_EVENTOS, aplicadosEv);
      if (iniciado) render();
    }
  }
  function detectarDespegue(x) {
    var id = x.fr24Id;
    if (buscandoDespegue[id] || eventosFB[id + "_DESPEGUE"]) return;
    buscandoDespegue[id] = true;
    pedirPista(id).then(function (pi) {   // el recorrido completo dice dónde y a qué hora despegó
      var pts = (pi && pi.puntos) || [], gs = (pi && pi.gs) || [];
      var ev = { fr24Id: id, matricula: x.matricula, tipo: "DESPEGUE", icao: null, ms: null, probable: false, detectado: Date.now() };
      for (var i = 1; i < pts.length; i++) {
        if ((pts[i].alt || 0) > 0 && (gs[i] || 0) > 60 && (pts[i - 1].alt || 0) === 0) {
          var ap = aeroCercano(pts[i - 1].lat, pts[i - 1].lon, 8);
          ev.icao = ap ? ap.icao : null; ev.ms = pts[i].t; break;
        }
      }
      if (!ev.ms && pts.length) {   // FR24 lo vio ya en el aire: el aeródromo más cercano al primer punto, si está bajo
        var p0 = pts[0], ap0 = (p0.alt || 0) < 6000 ? aeroCercano(p0.lat, p0.lon, 20) : null;
        ev.icao = ap0 ? ap0.icao : null; ev.ms = p0.t; ev.probable = true;
      }
      if (!ev.ms) { buscandoDespegue[id] = false; return; }
      publicarEvento(ev);
    });
  }
  function detectarEventos(base) {
    var vivos = {};
    (base.aeronaves || []).forEach(function (x) {
      if (x.fuente !== "Flightradar24" || !x.fr24Id) return;
      vivos[x.fr24Id] = true;
      if (!x.enTierra) detectarDespegue(x);
      else if (eventosFB[x.fr24Id + "_DESPEGUE"] && !eventosFB[x.fr24Id + "_ATERRIZAJE"]) {   // FR24 lo muestra en tierra tras volar
        var ap = aeroCercano(x.lat, x.lon, 10);
        publicarEvento({ fr24Id: x.fr24Id, matricula: x.matricula, tipo: "ATERRIZAJE", icao: ap ? ap.icao : null, ms: x.vistoMs || Date.now(), probable: false, detectado: Date.now() });
      }
    });
    // Perdió la señal: si iba descendiendo y bajo, cerca de un aeródromo → aterrizaje probable allí
    Object.keys(ultFR24).forEach(function (c) {
      var u = ultFR24[c];
      if (!u || !u.fr24Id || vivos[u.fr24Id] || u.enTierra || eventosFB[u.fr24Id + "_ATERRIZAJE"]) return;
      var edad = Date.now() - (u.vistoMs || 0);
      if (edad < 3 * 60000 || edad > 6 * 3600000) return;
      var baja = typeof u.altitudFt === "number" && u.altitudFt < 12000;
      var desciende = typeof u.vs === "number" ? u.vs < -150 : false;
      var ap = typeof u.lat === "number" ? aeroCercano(u.lat, u.lon, 30) : null;
      if (!(baja && desciende && ap)) return;
      var minutos = u.velocidadKt ? Math.min(10, ap.km / (u.velocidadKt * 1.852) * 60) : 3;
      publicarEvento({ fr24Id: u.fr24Id, matricula: u.matricula, tipo: "ATERRIZAJE", icao: ap.icao, ms: u.vistoMs + Math.round(minutos * 60000), probable: true, detectado: Date.now() });
    });
  }

  function pintarBotonFR24() {
    var b = $("rtBtnFR24"); if (!b) return;
    var c = !fr24Encendido() ? ["#5f6b7a", "#fff", "Flightradar24 apagado (ahorra créditos): toca para encenderlo 30 min"] : fr24.error ? ["#e53935", "#fff", "Flightradar24: " + fr24.error] : ["#2e7d32", "#fff", "Flightradar24 conectado"];
    b.style.background = c[0]; b.style.color = c[1]; b.title = c[2];
  }
  function unirFR24(base, d) {
    if (!d) return base;
    if (!base) base = { aeronaves: [], ultimos: {}, militares: [], descartadas: 0, totalRegion: 0, fuente: "", consultado: d.consultado, error: "", fallos: [], conCuenta: false };
    d.aeronaves.forEach(function (x) {   // por matrícula gana la señal más reciente
      var i = -1; base.aeronaves.forEach(function (y, k) { if (y.matricula === x.matricula) i = k; });
      if (i === -1) base.aeronaves.push(x);
      else if ((base.aeronaves[i].segundosDesdeContacto || 0) > (x.segundosDesdeContacto || 0)) base.aeronaves[i] = x;
      var c = String(x.matricula).replace(/\W/g, "");
      if (!base.ultimos[c] || (base.ultimos[c].vistoMs || 0) <= x.vistoMs) base.ultimos[c] = x;
    });
    var ids = {}; base.militares.forEach(function (m) { ids[m.hex || m.id] = 1; });
    d.militares.forEach(function (m) { if (!ids[m.hex || m.id]) base.militares.push(m); });
    if (!/Flightradar24/.test(base.fuente || "")) base.fuente = base.fuente ? "Flightradar24 + " + base.fuente : "Flightradar24";
    return base;
  }

  function sondearADSB() {
    // Flightradar24 + OpenSky/adsb.fi (Firebase): FR24 no entrega las aeronaves que oculta; OpenSky sí
    var pedidos = [Promise.resolve(SOLO_FR24 ? null : fetch(FIREBASE_ADSB + "?t=" + Date.now(), { cache: "no-store" }).then(function (r) { if (!r.ok) throw new Error("Firebase " + r.status); return r.json(); })
      .then(function (j) { return j ? aceptarADSB(j, "OpenSky Network") : null; })),
    consultarFR24Nav(false), cargarAsignaciones(false), cargarEventos(false)];
    cargarTrafico();
    if (cfg.fuente === "servidor" && cfg.url) {
      var u = cfg.url.replace(/\/+$/, "") + "/api/adsb" + (cfg.tokenLectura ? "?token=" + encodeURIComponent(cfg.tokenLectura) : "");
      pedidos.push(fetch(u, { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) { return j && j.aeronaves && j.aeronaves.length ? aceptarADSB(j, j.fuente) : null; }).catch(function () { return null; }));
    }
    return Promise.all(pedidos.map(function (p) { return p.catch(function (e) { return { error: e.message }; }); })).then(function (res) {
      var base = res[0], dFR = res[1] && !res[1].error ? res[1] : null;
      if (dFR) base = unirFR24(base && !base.error ? base : null, dFR);
      if (base && !base.error) { sumarTraficoAsignado(base); identificarAnonimos(base); guardarUltimasFR24(base); detectarEventos(base); }
      if (!base || base.error) { adsb.error = fr24.error || (base && base.error) || "sin datos de Flightradar24 todavía"; if (panel === "adsb") pintarPanel(); return; }
      if (res[4] && res[4].aeronaves) {   // el servidor propio (receptor) complementa: gana el dato más reciente por aeronave
        res[4].aeronaves.forEach(function (x) {
          var i = base.aeronaves.map(function (y) { return y.matricula; }).indexOf(x.matricula);
          if (i === -1) base.aeronaves.push(x);
        });
      }
      adsb = base; purgarFantasmas();
      base.aeronaves.forEach(function (x) {
        var t = x.vistoMs || (base.consultado - (x.segundosDesdeContacto || 0) * 1000);
        anotarRastro(x.matricula, x.lat, x.lon, x.enTierra ? 0 : x.altitudFt, t);
      });
      (base.militares || []).forEach(function (m) { anotarRastro(m.hex || m.id, m.lat, m.lon, m.enTierra ? 0 : m.altitudFt, m.vistoMs); });
      render(); if (panel === "adsb") pintarPanel(); if (seleccion) pintarFicha();
    });
  }

  // Auto-actualización: si se publicó una versión nueva, la página se recarga sola
  var VERSION_APP = "20270101a", versionRevisada = 0;
  function revisarVersion() {
    if (Date.now() - versionRevisada < 120000) return;
    versionRevisada = Date.now();
    fetch("version.json?t=" + Date.now(), { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
      if (!j || !j.v || j.v === VERSION_APP) return;
      // Una vez por versión cada 10 min (evita bucles si la caché aún sirve la copia vieja);
      // la URL nueva obliga al navegador a pedir index.html otra vez
      var k = "BAAV1_RECARGA_" + j.v, previo = 0;
      try { previo = Number(localStorage.getItem(k)) || 0; localStorage.setItem(k, String(Date.now())); } catch (e) {}
      if (Date.now() - previo < 600000) return;
      location.replace(location.pathname + "?v=" + encodeURIComponent(j.v) + location.hash);
    }).catch(function () {});
  }
  setInterval(function () { if (document.visibilityState === "visible") revisarVersion(); }, 120000);
  setTimeout(revisarVersion, 5000);
  // Al volver a la app (desde otra app o con la pantalla apagada) se actualiza de inmediato
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") { versionRevisada = 0; revisarVersion(); }
    if (document.visibilityState !== "visible" || !visible || !iniciado) return;
    if (Date.now() - fr24.ms > 20000) fr24.ms = 0;
    sondearADSB();
  });
  function programarSondeo() {
    detenerSondeo();
    if (!visible) return;
    // ADS-B real (OpenSky vía GitHub Actions → Firebase): siempre, en cualquier modo
    sondearADSB();
    timerADSB = setInterval(function () { if (document.visibilityState === "visible") sondearADSB(); }, 20000);
    // Movimiento continuo (cada 2 s) y refresco rápido de la aeronave tocada (FR24 cada 15 s)
    timerMov = setInterval(function () { if (document.visibilityState === "visible") { dibujarSoloMapa(); refrescarSeleccionFR24(); } }, 2000);
    if (cfg.fuente !== "servidor") return;
    sondear();
    timerSondeo = setInterval(function () { if (document.visibilityState === "visible") sondear(); }, Math.max(10, cfg.intervalo) * 1000);
  }
  function detenerSondeo() {
    if (timerSondeo) { clearInterval(timerSondeo); timerSondeo = null; }
    if (timerADSB) { clearInterval(timerADSB); timerADSB = null; }
    if (timerMov) { clearInterval(timerMov); timerMov = null; }
  }

  // ---------------------------------------------------------------
  // Render general
  // ---------------------------------------------------------------
  /** Aviso grande sobre el mapa cuando Flightradar24 no entrega datos (sin créditos, token, límite) */
  function mostrarEstadoFR24() {
    var app = $("rtApp"); if (!app) return;
    var el = $("rtAvisoFR24");
    var err = fr24.error || trafico.error || "";
    if (!err) { if (el) el.remove(); return; }
    if (!el) { el = document.createElement("div"); el.id = "rtAvisoFR24"; app.appendChild(el); }
    var conRespaldo = !SOLO_FR24 && ((adsb.aeronaves || []).length || trafico.respaldo || adsb.consultado);
    el.style.cssText = "position:absolute;left:12px;right:12px;top:70px;z-index:1200;background:" + (conRespaldo ? "#b54708" : "#b42318") + ";color:#fff;border-radius:12px;padding:10px 12px;font-size:13.5px;font-weight:700;box-shadow:0 6px 18px rgba(0,0,0,.4);";
    var porQue = /créditos/i.test(err) ? "Se acabaron los créditos del plan de Flightradar24. Recárgalos o espera la renovación del plan."
      : /token/i.test(err) ? "Flightradar24 rechazó el token. Revísalo en el botón FR24."
      : /límite/i.test(err) ? "Demasiadas consultas por minuto; se reintenta solo."
      : "Se reintenta automáticamente.";
    el.innerHTML = "⚠️ " + esc(err) + "<div style='font-weight:500;font-size:12.5px;margin-top:3px;'>" +
      (conRespaldo ? "Mientras tanto el radar sigue con OpenSky, adsb.fi y adsb.lol. " : "No están llegando aviones. ") + porQue + "</div>";
  }

  function render() {
    if (cfg.fr24Hasta && !fr24Encendido()) { cfg = Object.assign({}, cfg, { fr24Hasta: 0 }); guardar(LS_CFG, cfg); fr24 = { ms: 0, datos: null, error: "" }; pintarBotonFR24(); }
    var nT = (trafico.ac || []).length, nM = (adsb.militares || []).length;
    purgarFantasmas();
    if (iniciado && (trafico.ac || []).length !== nT) dibujarTrafico();
    if (iniciado && (adsb.militares || []).length !== nM && typeof dibujarMilitares === "function") dibujarMilitares();
    mostrarEstadoFR24();
    if (!iniciado) return;
    var lista = situacion();
    pintarCabecera(lista);
    pintarBotonFR24();
    dibujarMapa(lista);
    if (panel === "aeronaves") pintarPanel();
    if (seleccion) pintarFicha();
  }

  window.RadarEJC = {
    mostrar: function () {
      visible = true;
      if (!iniciado) {
        if (!N) { $("viewRadar").innerHTML = '<div class="vacio">Falta rastreo/nucleo.js</div>'; return; }
        estilos(); construir(); iniciado = true; pintarPanel();
        cargarLeaflet().then(function () { crearMapa(); render(); })
          .catch(function (e) { $("rtMapa").innerHTML = '<div class="vacio" style="margin:20px;">' + esc(e.message) + '</div>'; });
      }
      setTimeout(function () { if (mapa) mapa.invalidateSize(); }, 60);
      render();
      if (!timerRender) timerRender = setInterval(function () { if (visible && document.visibilityState === "visible") render(); }, 5000);
      programarSondeo();
    },
    ocultar: function () {
      visible = false;
      detenerSondeo();
      if (timerRender) { clearInterval(timerRender); timerRender = null; }
    },
    procesar: procesarTexto
  };
})();
