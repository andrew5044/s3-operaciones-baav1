/* =====================================================================
   RADAR FLOTA EJC — Rastreo por mensajes del grupo + capa ADS-B opcional
   - Mapa de Colombia (Leaflet) con departamentos (DANE) y aeródromos
   - Posición ESTIMADA de cada vuelo: interpolación por tiempo transcurrido
     entre el último punto conocido y el destino (ETA reportada o velocidad
     crucero del tipo de aeronave), con el departamento que sobrevuela
   - Fuente "Servidor": Worker (Telegram → Claude → KV) · Fuente "Demo": local
   - Capa ADS-B en vivo sin censura (rastreo/adsb.js): airplanes.live / adsb.fi /
     adsb.lol. Cada hex que coincide con flota.json recibe su matrícula real,
     aunque la API la entregue como N/A. Distingue vuelo, rodaje y estacionado
   Depende de rastreo/nucleo.js (window.RastreoNucleo).
   ===================================================================== */
(function () {
  "use strict";

  var N = window.RastreoNucleo;
  var LS_CFG = "BAAV1_RASTREO_CFG_V1";
  var LS_DEMO = "BAAV1_RASTREO_DEMO_V1";
  var LS_CACHE = "BAAV1_RASTREO_CACHE_V1";
  var LEAFLET_JS = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js";
  var LEAFLET_CSS = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css";
  var SRI_JS = "sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=";
  var SRI_CSS = "sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=";
  var BASES = ["SKBO", "SKAP", "SKTQ", "SKLR", "SKTI", "SKPQ", "SKME", "SKMD", "SKCL", "SKUC", "SKVV", "SKSJ", "SKLT", "SKGB", "SKBG", "SKCC", "SKPS", "SKNV", "SKFL", "SKBQ"];
  var ATRASO_ALERTA_MIN = 15;

  // ---------------------------------------------------------------
  // Estado
  // ---------------------------------------------------------------
  var cfg = leer(LS_CFG, null) || { fuente: "demo", url: "", tokenLectura: "", tokenIngesta: "", intervalo: 20 };
  var estado = cfg.fuente === "demo" ? (leer(LS_DEMO, null) || N.estadoVacio()) : (leer(LS_CACHE, null) || N.estadoVacio());
  var reloj = { base: Date.now(), baseSim: Date.now(), vel: 1 };   // reloj de simulación (solo demo)
  var mapa = null, capaDeptos = null, capaAeros = null, capaVuelos = null, deptos = null;
  var iniciado = false, visible = false, timerRender = null, timerSondeo = null;
  var panel = "aeronaves", seleccion = null, ultimoSondeo = 0, errorServidor = "";
  // ADS-B en vivo
  var A = window.ADSBEJC;
  var LS_ADSB = "BAAV1_RASTREO_ADSB_V1";
  var ADSB_INTERVALO_S = 15;
  var adsbCfg = leer(LS_ADSB, null) || { activo: true, otros: true };
  var adsb = { registro: {}, regTotal: 0, regErrores: [], lista: [], fuente: "", error: "", intentos: [], t: 0, cargando: false };
  var capaADSB = null, timerADSB = null;

  function leer(k, d) { try { var v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } }
  function guardar(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function aviso(msg, tipo) { if (typeof window.notificar === "function") window.notificar(msg, tipo); }
  function ahora() { return cfg.fuente === "demo" ? reloj.baseSim + (Date.now() - reloj.base) * reloj.vel : Date.now(); }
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
      ".rt-top{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px;}" +
      ".rt-grid{display:grid;grid-template-columns:1fr;gap:12px;}" +
      ".rt-mapa{position:relative;height:56vh;min-height:320px;border-radius:14px;overflow:hidden;border:1px solid var(--border);box-shadow:var(--shadow);background:#0a1120;}" +
      ".rt-mapa.full{position:fixed;inset:0;z-index:120;height:auto;border-radius:0;padding-top:env(safe-area-inset-top);}" +
      "#rtMapa{position:absolute;inset:0;}" +
      ".rt-tools{position:absolute;top:10px;right:10px;z-index:500;display:flex;flex-direction:column;gap:6px;}" +
      ".rt-tools button{width:40px;height:40px;border-radius:10px;border:1px solid var(--border-strong);background:rgba(10,16,29,.92);color:var(--text);font-size:16px;cursor:pointer;box-shadow:var(--shadow);}" +
      ".rt-tools button.on{border-color:var(--accent);color:var(--accent);}" +
      ".rt-leyenda{position:absolute;left:10px;bottom:10px;z-index:500;background:rgba(10,16,29,.9);border:1px solid var(--border);border-radius:10px;padding:6px 9px;font-size:10.5px;color:var(--muted);display:flex;gap:10px;flex-wrap:wrap;max-width:calc(100% - 20px);}" +
      ".rt-leyenda i{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:4px;vertical-align:-1px;}" +
      ".rt-kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin-bottom:10px;}" +
      ".rt-kpi{background:rgba(10,17,32,.7);border:1px solid var(--border);border-radius:12px;padding:8px;text-align:center;}" +
      ".rt-kpi b{display:block;font-size:22px;font-weight:900;line-height:1.1;}" +
      ".rt-kpi span{font-size:9.5px;color:var(--muted);font-weight:800;text-transform:uppercase;}" +
      ".rt-tabs{display:flex;gap:4px;background:#0a1120;border:1px solid var(--border-strong);border-radius:12px;padding:3px;margin-bottom:10px;}" +
      ".rt-tabs button{flex:1;min-height:40px;border:none;background:none;color:var(--muted);font-weight:900;font-size:12px;border-radius:9px;cursor:pointer;}" +
      ".rt-tabs button.on{background:var(--surface-3);color:var(--text);}" +
      ".rt-card{background:#0b1324;border:1px solid var(--border);border-left:4px solid #475569;border-radius:12px;padding:10px 11px;margin-bottom:8px;cursor:pointer;transition:border-color .15s,transform .15s;}" +
      ".rt-card:hover{border-color:var(--border-strong);}" +
      ".rt-card.vuelo{border-left-color:var(--ok);}.rt-card.atraso{border-left-color:var(--warn);}.rt-card.alerta{border-left-color:var(--danger);background:rgba(244,63,94,.06);}.rt-card.tierra{border-left-color:var(--info);}" +
      ".rt-card.sel{outline:2px solid var(--accent);}" +
      ".rt-prog{height:6px;background:#1c2740;border-radius:999px;overflow:hidden;margin:7px 0 5px;}.rt-prog div{height:100%;background:linear-gradient(90deg,#22c55e,#38bdf8);}" +
      ".rt-meta{display:flex;justify-content:space-between;gap:6px;flex-wrap:wrap;font-size:11px;color:var(--muted);}" +
      ".rt-meta b{color:var(--text);}" +
      ".rt-chips{display:flex;gap:6px;flex-wrap:wrap;margin:8px 0;}" +
      ".rt-chip{font-size:11px;font-weight:800;padding:6px 9px;border-radius:999px;background:#0f1a2e;border:1px solid var(--border-strong);color:#cfe3ff;cursor:pointer;}" +
      ".rt-ev{font-size:11.5px;border-bottom:1px solid var(--border);padding:7px 0;}" +
      ".rt-ev .q{color:var(--faint);font-size:10.5px;}" +
      ".rt-avion{filter:drop-shadow(0 2px 4px rgba(0,0,0,.8));}" +
      ".rt-etq{background:rgba(10,16,29,.88)!important;border:1px solid #31415f!important;color:#eef3fb!important;font-weight:800;font-size:10.5px;padding:1px 6px!important;border-radius:6px!important;box-shadow:none!important;}" +
      ".rt-etq:before{display:none!important;}" +
      "#rtMapa .leaflet-popup-content-wrapper,#rtMapa .leaflet-popup-tip{background:#0e1525;color:#eef3fb;border:1px solid #31415f;box-shadow:0 12px 30px -10px rgba(0,0,0,.8);}" +
      "#rtMapa .leaflet-popup-content{margin:10px 12px;font-size:12px;line-height:1.45;}" +
      "#rtMapa .leaflet-popup-close-button{color:#9aabc6;}" +
      "#rtMapa.leaflet-container{background:#0a1120;font-family:inherit;}" +
      "#rtMapa .leaflet-bar a{background:#0e1525;color:#eef3fb;border-color:#31415f;}" +
      ".leaflet-control-attribution{background:rgba(10,16,29,.75)!important;color:#6b7c99!important;font-size:9px!important;}.leaflet-control-attribution a{color:#9aabc6!important;}" +
      ".rt-taxi{width:22px;height:22px;border-radius:50%;background:var(--c);border:2px solid #0a1120;display:flex;align-items:center;justify-content:center;box-shadow:0 0 0 0 var(--c);animation:rtPulso 1.6s infinite;}" +
      ".rt-park{width:18px;height:18px;margin:2px;border-radius:4px;background:var(--c);border:2px solid #0a1120;color:#0a1120;font:900 10px/14px system-ui;text-align:center;}" +
      "@keyframes rtPulso{0%{box-shadow:0 0 0 0 var(--c);}70%{box-shadow:0 0 0 9px rgba(0,0,0,0);}100%{box-shadow:0 0 0 0 rgba(0,0,0,0);}}" +
      ".rt-etq-vivo{border-color:#facc15!important;}" +
      "@media(min-width:900px){.rt-grid{grid-template-columns:minmax(0,1.7fr) minmax(360px,1fr);align-items:start;}.rt-mapa{height:calc(100vh - 170px);position:sticky;top:124px;}.rt-scroll{max-height:calc(100vh - 330px);overflow-y:auto;padding-right:4px;}}";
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

  function crearMapa() {
    mapa = L.map("rtMapa", { zoomControl: false, attributionControl: true, maxBounds: [[-8, -88], [17, -60]], minZoom: 5, worldCopyJump: false }).setView([4.3, -73.8], 6);
    L.control.zoom({ position: "bottomright" }).addTo(mapa);
    L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", {
      subdomains: "abcd", maxZoom: 13, attribution: "© OpenStreetMap · © CARTO · Límites: DANE"
    }).addTo(mapa);

    capaDeptos = L.layerGroup().addTo(mapa);
    fetch("data/departamentos.geojson").then(function (r) { return r.json(); }).then(function (g) {
      deptos = g;
      L.geoJSON(g, {
        style: { color: "#5b7bb0", weight: 1, opacity: .55, fillColor: "#38bdf8", fillOpacity: .03 },
        onEachFeature: function (f, capa) { capa.bindTooltip(titulo(f.properties.nombre), { sticky: true, className: "rt-etq" }); }
      }).addTo(capaDeptos);
      render();
    }).catch(function () { aviso("No se pudo cargar el mapa de departamentos", "warn"); });

    capaAeros = L.layerGroup().addTo(mapa);
    Object.keys(N.AERODROMOS).forEach(function (c) {
      var a = N.AERODROMOS[c], base = BASES.indexOf(c) !== -1;
      L.circleMarker([a.lat, a.lon], { radius: base ? 4.5 : 3, color: base ? "#f5a524" : "#7d8fb0", weight: 1, fillColor: base ? "#f5a524" : "#9aabc6", fillOpacity: base ? .9 : .6 })
        .bindTooltip(c + " · " + a.nombre, { className: "rt-etq", direction: "top" })
        .addTo(capaAeros);
    });
    capaVuelos = L.layerGroup().addTo(mapa);
    capaADSB = L.layerGroup().addTo(mapa);
  }

  // ---------------------------------------------------------------
  // Cálculo de la situación de cada aeronave
  // ---------------------------------------------------------------
  function situacion() {
    var t = ahora();
    var lista = [];
    var vivos = adsbPorMatricula();
    N.FLOTA.forEach(function (a) {
      var v = estado.vuelos[a.matricula];
      var vivo = vivos[a.matricula] || null;
      if (vivo) { lista.push({ a: a, v: v, vivo: vivo, clase: vivo.fase === "VUELO" ? "vuelo" : "tierra", depto: departamento(vivo.lat, vivo.lon) }); return; }
      if (!v) { lista.push({ a: a, v: null, clase: "sin" }); return; }
      if (v.estado === "EN_VUELO") {
        var p = N.posicionEstimada(v, t);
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

  function iconoAvion(color, rumbo) {
    var svg = '<svg class="rt-avion" width="30" height="30" viewBox="0 0 24 24" style="transform:rotate(' + Math.round(rumbo || 0) + 'deg)"><path fill="' + color + '" stroke="#0a1120" stroke-width=".8" d="M12 1.5c.8 0 1.4 1 1.4 2.4v5.3l7.6 4.4v2.1l-7.6-2.3v4.9l2.3 1.7v1.6L12 20.6l-3.7 1v-1.6l2.3-1.7v-4.9l-7.6 2.3v-2.1l7.6-4.4V3.9c0-1.4.6-2.4 1.4-2.4z"/></svg>';
    return L.divIcon({ html: svg, className: "", iconSize: [30, 30], iconAnchor: [15, 15], popupAnchor: [0, -12] });
  }
  var COLORES = { vuelo: "#22c55e", atraso: "#f59e0b", alerta: "#f43f5e", tierra: "#38bdf8", sinpos: "#a855f7" };

  function popupHTML(s) {
    var a = s.a, v = s.v, p = s.p;
    var h = '<div style="font-weight:900;font-size:14px;">' + esc(a.matricula) + ' <span style="color:#9aabc6;font-weight:600;font-size:11px;">' + esc(a.modelo) + '</span></div>';
    if (v.estado === "EN_VUELO") {
      h += '<div style="margin:4px 0;"><b>' + esc(v.origen || "¿?") + '</b> ➔ <b>' + esc(v.destino || "¿?") + '</b> · ' + esc(nombreAero(v.origen)) + ' a ' + esc(nombreAero(v.destino)) + '</div>';
      if (p) {
        h += '<div>Sobrevolando: <b>' + esc(s.depto || "—") + '</b></div>';
        if (p.fraccion !== null) h += '<div>Recorrido: <b>' + Math.round(p.fraccion * 100) + '%</b> · faltan ' + p.restanteNM + ' NM</div>';
        if (p.etaMs) h += '<div>ETA: <b>' + hhmm(p.etaMs) + '</b> (' + (p.etaFuente === "reportada" ? "reportada" : "estimada por velocidad") + ')</div>';
        if (p.atrasadoMin > 0) h += '<div style="color:#fbbf24;">⚠️ Sin reporte de llegada · ' + minutosTxt(p.atrasadoMin) + ' después de la ETA</div>';
      }
      h += '<div>Despegue: <b>' + esc(v.salida ? v.salida.slice(11, 16) : "—") + '</b>' + (v.ancla && v.ancla.reportada ? ' · último reporte ' + esc(v.ancla.t.slice(11, 16)) + (v.ancla.icao ? ' sobre ' + esc(nombreAero(v.ancla.icao)) : "") : "") + '</div>';
      h += '<div style="color:#9aabc6;font-size:10.5px;margin-top:4px;">📍 Posición ESTIMADA a partir de los mensajes, no es un rastreo real.</div>';
    } else {
      h += '<div style="margin:4px 0;">En tierra: <b>' + esc(nombreAero(v.ubicacion)) + '</b>' + (v.llegada ? ' desde ' + esc(v.llegada.slice(11, 16)) : "") + '</div>';
    }
    if (v.novedad) h += '<div style="color:#fde68a;margin-top:4px;">Novedad: ' + esc(v.novedad) + '</div>';
    if (v.ultimoMensaje) h += '<div style="color:#6b7c99;font-size:10.5px;margin-top:6px;border-top:1px solid #22304a;padding-top:5px;">“' + esc(v.ultimoMensaje) + '”</div>';
    return h;
  }

  function dibujarMapa(lista) {
    if (!mapa) return;
    capaVuelos.clearLayers();
    dibujarADSB();
    var enTierraPorAero = {};
    lista.forEach(function (s) {
      if (s.clase === "sin" || s.vivo) return;   // con ADS-B en vivo se dibuja la posición real
      var color = COLORES[s.clase] || "#94a3b8";
      if (s.v.estado === "EN_VUELO" && s.p) {
        var v = s.v, p = s.p;
        var dest = v.destino && N.AERODROMOS[v.destino];
        if (dest && v.ancla) {
          L.polyline([[v.ancla.lat, v.ancla.lon], [dest.lat, dest.lon]], { color: color, weight: 2, opacity: .45, dashArray: "6 6" }).addTo(capaVuelos);
          L.polyline([[v.ancla.lat, v.ancla.lon], [p.lat, p.lon]], { color: color, weight: 3, opacity: .9 }).addTo(capaVuelos);
        }
        var mk = L.marker([p.lat, p.lon], { icon: iconoAvion(color, p.rumbo), zIndexOffset: 1000 })
          .bindPopup(popupHTML(s), { maxWidth: 280 })
          .bindTooltip(s.a.matricula.replace("EJC-", ""), { permanent: true, direction: "right", offset: [12, 0], className: "rt-etq" })
          .addTo(capaVuelos);
        mk.on("click", function () { seleccion = s.a.matricula; pintarPanel(); });
        if (seleccion === s.a.matricula) mk.openPopup();
      } else if (s.v.estado === "EN_TIERRA" && s.v.ubicacion && N.AERODROMOS[s.v.ubicacion]) {
        var ap = N.AERODROMOS[s.v.ubicacion];
        var n = enTierraPorAero[s.v.ubicacion] = (enTierraPorAero[s.v.ubicacion] || 0) + 1;
        var ang = (n - 1) * 1.2, r = n > 1 ? 0.06 * Math.sqrt(n) : 0;
        var mk2 = L.circleMarker([ap.lat + r * Math.sin(ang), ap.lon + r * Math.cos(ang)], { radius: 7, color: "#0a1120", weight: 2, fillColor: color, fillOpacity: 1 })
          .bindPopup(popupHTML(s), { maxWidth: 280 })
          .bindTooltip(s.a.matricula.replace("EJC-", ""), { permanent: true, direction: "right", offset: [8, 0], className: "rt-etq" })
          .addTo(capaVuelos);
        mk2.on("click", function () { seleccion = s.a.matricula; pintarPanel(); });
      }
    });
  }

  // ---------------------------------------------------------------
  // Interfaz
  // ---------------------------------------------------------------
  function construir() {
    var cont = $("viewRadar");
    cont.innerHTML =
      '<div class="rt-top">' +
        '<div><div style="font-size:13px;font-weight:900;color:#7dd3fc;text-transform:uppercase;">📡 Radar Flota EJC</div>' +
        '<div style="font-size:10.5px;color:var(--muted);">Posición estimada a partir de los mensajes del grupo · ' + N.FLOTA.length + ' aeronaves</div></div>' +
        '<div style="display:flex;gap:6px;align-items:center;"><span class="pill pill-gray" id="rtFuente">—</span><span class="pill pill-gray" id="rtReloj">—</span></div>' +
      '</div>' +
      '<div class="rt-grid">' +
        '<div class="rt-mapa" id="rtMapaWrap"><div id="rtMapa" aria-label="Mapa de Colombia con la flota"></div>' +
          '<div class="rt-tools">' +
            '<button id="rtBtnCentrar" title="Ver todo Colombia">🇨🇴</button>' +
            '<button id="rtBtnDeptos" class="on" title="Departamentos">🗺️</button>' +
            '<button id="rtBtnAeros" class="on" title="Aeródromos">🛬</button>' +
            '<button id="rtBtnADSB" class="' + (adsbCfg.activo ? "on" : "") + '" title="ADS-B en vivo">📡</button>' +
            '<button id="rtBtnOtros" class="' + (adsbCfg.otros ? "on" : "") + '" title="Otro tráfico ADS-B">🛩️</button>' +
            '<button id="rtBtnFull" title="Pantalla completa">⛶</button>' +
          '</div>' +
          '<div class="rt-leyenda"><span><i style="background:#22c55e"></i>En vuelo</span><span><i style="background:#f59e0b"></i>ETA vencida</span><span><i style="background:#f43f5e"></i>+30 min sin reporte</span><span><i style="background:#38bdf8"></i>En tierra</span>' +
            '<span><i style="background:#facc15"></i>📡 ADS-B vuelo</span><span><i style="background:#fb923c"></i>📡 Rodaje</span><span><i style="background:#2dd4bf;border-radius:2px"></i>📡 Estacionado</span></div>' +
        '</div>' +
        '<div>' +
          '<div class="rt-kpis" id="rtKpis"></div>' +
          '<div class="rt-tabs" role="tablist">' +
            '<button data-p="aeronaves" class="on">✈️ Flota</button>' +
            '<button data-p="mensajes">💬 Mensajes</button>' +
            '<button data-p="adsb">📡 ADS-B</button>' +
            '<button data-p="ajustes">⚙️</button>' +
          '</div>' +
          '<div class="rt-scroll" id="rtPanel"></div>' +
        '</div>' +
      '</div>';

    cont.querySelector(".rt-tabs").onclick = function (e) {
      var b = e.target.closest("button[data-p]");
      if (!b) return;
      panel = b.getAttribute("data-p");
      var bs = this.querySelectorAll("button");
      for (var i = 0; i < bs.length; i++) bs[i].className = bs[i] === b ? "on" : "";
      pintarPanel();
    };
    $("rtBtnCentrar").onclick = function () { if (mapa) mapa.setView([4.3, -73.8], 6); };
    $("rtBtnDeptos").onclick = function () { alternarCapa(capaDeptos, this); };
    $("rtBtnAeros").onclick = function () { alternarCapa(capaAeros, this); };
    $("rtBtnADSB").onclick = function () {
      adsbCfg.activo = !adsbCfg.activo; guardar(LS_ADSB, adsbCfg);
      this.className = adsbCfg.activo ? "on" : "";
      if (adsbCfg.activo) programarADSB(); else { detenerADSB(); adsb.lista = []; }
      render(); if (panel === "adsb") pintarPanel();
    };
    $("rtBtnOtros").onclick = function () {
      adsbCfg.otros = !adsbCfg.otros; guardar(LS_ADSB, adsbCfg);
      this.className = adsbCfg.otros ? "on" : ""; render();
    };
    $("rtBtnFull").onclick = function () {
      var w = $("rtMapaWrap"); var f = w.classList.toggle("full");
      this.textContent = f ? "✕" : "⛶";
      setTimeout(function () { if (mapa) mapa.invalidateSize(); }, 50);
    };
  }

  function alternarCapa(capa, btn) {
    if (!mapa || !capa) return;
    if (mapa.hasLayer(capa)) { mapa.removeLayer(capa); btn.className = ""; } else { mapa.addLayer(capa); btn.className = "on"; }
  }

  function pintarCabecera(lista) {
    var f = $("rtFuente"), r = $("rtReloj");
    if (f) {
      if (cfg.fuente === "demo") { f.className = "pill pill-purple"; f.textContent = "DEMO LOCAL"; }
      else if (errorServidor) { f.className = "pill pill-red"; f.textContent = "SIN CONEXIÓN"; }
      else { f.className = "pill pill-green"; f.textContent = ultimoSondeo ? "EN VIVO " + hhmm(ultimoSondeo) : "CONECTANDO"; }
    }
    if (r) { r.className = "pill " + (reloj.vel > 1 && cfg.fuente === "demo" ? "pill-amber" : "pill-gray"); r.textContent = "🕒 " + hhmm(ahora()) + (reloj.vel > 1 && cfg.fuente === "demo" ? " ×" + reloj.vel : ""); }
    var c = { vuelo: 0, tierra: 0, atraso: 0, sin: 0 };
    lista.forEach(function (s) {
      if (s.clase === "vuelo" || s.clase === "sinpos") c.vuelo++;
      else if (s.clase === "atraso" || s.clase === "alerta") { c.vuelo++; c.atraso++; }
      else if (s.clase === "tierra") c.tierra++;
      else c.sin++;
    });
    var k = $("rtKpis");
    if (k) k.innerHTML =
      '<div class="rt-kpi"><b style="color:#4ade80;">' + c.vuelo + '</b><span>En vuelo</span></div>' +
      '<div class="rt-kpi"><b style="color:#7dd3fc;">' + c.tierra + '</b><span>En tierra</span></div>' +
      '<div class="rt-kpi"><b style="color:' + (c.atraso ? "#fbbf24" : "#9aabc6") + ';">' + c.atraso + '</b><span>ETA vencida</span></div>' +
      '<div class="rt-kpi"><b style="color:#9aabc6;">' + c.sin + '</b><span>Sin reporte</span></div>';
  }

  function tarjeta(s) {
    var a = s.a, v = s.v, p = s.p;
    var cuerpo = "";
    if (s.vivo) {
      var x = s.vivo;
      cuerpo = '<div style="display:flex;justify-content:space-between;gap:6px;align-items:center;margin-top:5px;">' +
        '<div style="font-family:ui-monospace,Menlo,monospace;font-weight:900;font-size:12.5px;">' + esc(textoFase(x)) + '</div>' +
        '<span class="pill ' + (x.fase === "VUELO" ? "pill-amber" : "pill-gray") + '">📡 ADS-B en vivo</span></div>' +
        '<div class="rt-meta" style="margin-top:6px;"><span>' + (x.fase === "VUELO" ? 'Sobre <b>' + esc(s.depto || "—") + '</b>' : 'En <b>' + esc(x.aerodromo ? x.aerodromo.nombre : (s.depto || "—")) + '</b>') + '</span>' +
        '<span>' + (x.altFt != null && x.fase === "VUELO" ? '<b>' + x.altFt.toLocaleString("es-CO") + '</b> ft · ' : '') + '<b>' + (x.gs != null ? x.gs : "—") + '</b> kt</span>' +
        '<span>' + (x.indicativo ? '📻 <b>' + esc(x.indicativo) + '</b>' : 'hex ' + esc(x.hex.toUpperCase())) + '</span></div>';
      if (v && v.novedad) cuerpo += '<div style="font-size:11px;color:#fde68a;margin-top:6px;">⚠️ ' + esc(v.novedad) + '</div>';
      return '<div class="rt-card ' + s.clase + (seleccion === a.matricula ? " sel" : "") + '" data-mat="' + esc(a.matricula) + '" style="border-left-color:' + colorFase(x.fase) + ';">' +
        '<div style="display:flex;justify-content:space-between;gap:6px;"><div style="font-weight:900;font-size:14px;">' + esc(a.matricula) + ' <span style="font-size:11px;color:var(--muted);font-weight:600;">' + esc(x.modelo || a.modelo) + '</span></div>' +
        '<span style="font-size:10px;color:var(--faint);">' + (x.vistoSeg != null ? "hace " + Math.round(x.vistoSeg) + " s" : "") + '</span></div>' + cuerpo + '</div>';
    }
    if (v.estado === "EN_VUELO") {
      var etiqueta = s.clase === "alerta" ? '<span class="pill pill-red">🚨 Sin reporte</span>' : s.clase === "atraso" ? '<span class="pill pill-amber">⚠️ ETA vencida</span>' : '<span class="pill pill-green">● En vuelo</span>';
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
      var orden = { alerta: 0, atraso: 1, vuelo: 2, sinpos: 3, tierra: 4, sin: 5 };
      var conDatos = lista.filter(function (s) { return s.clase !== "sin"; }).sort(function (x, y) { return orden[x.clase] - orden[y.clase]; });
      var sinDatos = lista.filter(function (s) { return s.clase === "sin"; });
      cont.innerHTML = (conDatos.length ? conDatos.map(tarjeta).join("") :
          '<div class="vacio">Aún no hay reportes. ' + (cfg.fuente === "demo" ? 'Ve a <b>💬 Mensajes</b> y carga el escenario de ejemplo.' : 'Esperando mensajes del grupo…') + '</div>') +
        (sinDatos.length ? '<details style="margin-top:6px;"><summary style="cursor:pointer;font-size:11px;font-weight:800;color:var(--muted);">Sin reportes hoy (' + sinDatos.length + ')</summary><div style="font-size:11.5px;color:var(--faint);margin-top:6px;line-height:1.7;">' +
          sinDatos.map(function (s) { return esc(s.a.matricula) + " · " + esc(s.a.modelo); }).join("<br>") + '</div></details>' : "");
      cont.onclick = function (e) {
        var c = e.target.closest(".rt-card");
        if (!c) return;
        seleccion = c.getAttribute("data-mat");
        var s = situacion().filter(function (x) { return x.a.matricula === seleccion; })[0];
        if (mapa && s) {
          var ll = s.vivo ? [s.vivo.lat, s.vivo.lon] : s.p ? [s.p.lat, s.p.lon] : (s.v.ubicacion && N.AERODROMOS[s.v.ubicacion] ? [N.AERODROMOS[s.v.ubicacion].lat, N.AERODROMOS[s.v.ubicacion].lon] : null);
          if (ll) mapa.setView(ll, Math.max(mapa.getZoom(), s.vivo && s.vivo.fase !== "VUELO" ? 12 : 7));
          if (window.innerWidth < 900) $("rtMapaWrap").scrollIntoView({ behavior: "smooth", block: "start" });
        }
        render();
      };
    } else if (panel === "mensajes") {
      pintarMensajes(cont);
    } else if (panel === "adsb") {
      pintarADSB(cont);
    } else {
      pintarAjustes(cont);
    }
  }

  // ----- Mensajes: pegar texto del grupo (WhatsApp) o simular -----
  function ejemplos() {
    var t = ahora();
    function h(min) { return hhmm(t + min * 60000).replace(":", ""); }
    return [
      { n: "Despegue con ETA", txt: "EJC 1120 despegó de Bogotá " + h(-25) + " con destino Tres Esquinas, ETA " + h(50) + ", 6 pax" },
      { n: "Despegue sin ETA", txt: "La 1146 decoló de Apiay " + h(-12) + " hacia Larandia con 30 pax" },
      { n: "Reporte de posición", txt: "1138 sobre Florencia estimando Tres Esquinas " + h(15) },
      { n: "ETA vencida", txt: "EJC 1125 despegó SKBO " + h(-75) + " destino SKCL ETA " + h(-20) },
      { n: "Aterrizaje", txt: "La 1133 en tierra Larandia " + h(-5) + " sin novedad" },
      { n: "Mensaje doble", txt: "Buenos días. La 1147 despegó CATAM " + h(-15) + " con destino Tolemaida.\nLa 1116 aterrizó en Neiva " + h(-3) + "." }
    ];
  }

  function pintarMensajes(cont) {
    var demo = cfg.fuente === "demo";
    var ej = ejemplos();
    cont.innerHTML =
      '<div class="aviso' + (demo ? " warn" : "") + '">' + (demo
        ? '🧪 <b>Modo demo:</b> los mensajes se interpretan en este teléfono con reglas simples. Con el servidor activo los interpreta <b>Claude</b>, que entiende redacción libre.'
        : '💬 Los mensajes de <b>Telegram</b> llegan solos. Aquí puedes pegar mensajes de <b>WhatsApp</b> para que Claude los interprete.') + '</div>' +
      '<div class="field" style="margin-bottom:8px;"><label class="lbl" for="rtTexto"><span>Mensaje del grupo</span></label>' +
        '<textarea id="rtTexto" class="textarea-msg" rows="4" placeholder="Ej: EJC 1120 despegó de Bogotá 0812 destino Tres Esquinas ETA 0935"></textarea></div>' +
      '<button class="btn btn-info" id="rtProcesar">⚙️ Interpretar y ubicar en el mapa</button>' +
      '<div class="lbl" style="margin:12px 0 4px;"><span>Mensajes de ejemplo (horas relativas a ahora)</span></div>' +
      '<div class="rt-chips">' + ej.map(function (e, i) { return '<button class="rt-chip" data-i="' + i + '">' + esc(e.n) + '</button>'; }).join("") + '</div>' +
      (demo ? '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">' +
        '<button class="btn-outline btn-ghost-ok" id="rtEscenario">▶️ Cargar escenario completo</button>' +
        '<button class="btn-outline" id="rtVel">⏩ Velocidad ×' + reloj.vel + '</button>' +
        '<button class="btn-outline btn-ghost-danger" id="rtReiniciar">↺ Reiniciar demo</button></div>' : "") +
      '<div class="lbl" style="margin:12px 0 4px;"><span>Últimos eventos interpretados</span></div>' +
      '<div id="rtEventos">' + (estado.eventos.length ? estado.eventos.slice(0, 25).map(function (e) {
        return '<div class="rt-ev"><b>' + esc(e.matricula || "¿?") + '</b> · ' + esc(e.tipo) + (e.origen || e.destino ? ' · ' + esc(e.origen || "") + (e.destino ? " ➔ " + esc(e.destino) : "") : "") +
          (e.aplicado ? '' : ' <span class="pill pill-amber">' + esc(e.motivo || "no aplicado") + '</span>') +
          '<div class="q">' + esc(e.t.slice(11, 16)) + ' · ' + esc(e.fuente) + (e.confianza !== null && e.confianza !== undefined ? ' · confianza ' + Math.round(e.confianza * 100) + '%' : '') + ' · “' + esc(e.texto) + '”</div></div>';
      }).join("") : '<div class="vacio">Sin eventos todavía.</div>') + '</div>';

    $("rtProcesar").onclick = function () {
      var txt = $("rtTexto").value.trim();
      if (!txt) { aviso("Escribe o pega un mensaje del grupo", "warn"); return; }
      procesarTexto(txt).then(function () { $("rtTexto").value = ""; });
    };
    cont.querySelector(".rt-chips").onclick = function (e) {
      var b = e.target.closest(".rt-chip");
      if (b) $("rtTexto").value = ej[parseInt(b.getAttribute("data-i"), 10)].txt;
    };
    if (demo) {
      $("rtEscenario").onclick = function () {
        var cadena = Promise.resolve();
        ejemplos().forEach(function (e) { cadena = cadena.then(function () { return procesarTexto(e.txt, true); }); });
        cadena.then(function () { aviso("Escenario de ejemplo cargado: revisa el mapa", "ok"); panel = "aeronaves"; marcarTab(); pintarPanel(); });
      };
      $("rtVel").onclick = function () {
        var t = ahora();
        reloj.vel = reloj.vel === 1 ? 10 : (reloj.vel === 10 ? 60 : 1);
        reloj.base = Date.now(); reloj.baseSim = t;
        this.textContent = "⏩ Velocidad ×" + reloj.vel;
        aviso(reloj.vel === 1 ? "Tiempo real" : "Simulación acelerada ×" + reloj.vel, "info");
        render();
      };
      $("rtReiniciar").onclick = function () {
        if (!confirm("¿Borrar todos los vuelos de la demo?")) return;
        estado = N.estadoVacio(); reloj = { base: Date.now(), baseSim: Date.now(), vel: 1 };
        guardar(LS_DEMO, estado); render(); pintarPanel();
      };
    }
  }

  function marcarTab() {
    var bs = document.querySelectorAll("#viewRadar .rt-tabs button");
    for (var i = 0; i < bs.length; i++) bs[i].className = bs[i].getAttribute("data-p") === panel ? "on" : "";
  }

  function procesarTexto(txt, silencioso) {
    if (cfg.fuente === "demo") {
      var salida = N.interpretarLocal(txt);
      var r = N.aplicarEventos(estado, salida, { refMs: ahora(), texto: txt, fuente: "demo" });
      estado = r.estado; guardar(LS_DEMO, estado);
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

  // ----- ADS-B comunitario (respaldo) -----
  function pintarADSB(cont) {
    var flota = adsb.lista.filter(function (x) { return x.flota; });
    var otros = adsb.lista.length - flota.length;
    var estadoTxt = !adsbCfg.activo ? '<span class="pill pill-gray">Apagado</span>' :
      adsb.error ? '<span class="pill pill-red">Sin fuente</span>' :
      adsb.t ? '<span class="pill pill-green">' + esc(adsb.fuente) + ' · ' + hhmm(adsb.t) + '</span>' : '<span class="pill pill-gray">Consultando…</span>';
    var h = '<div class="aviso">📡 <b>ADS-B sin censura</b> (sin filtros LADD/militares). Cada código Mode S que coincide con <code>flota.json</code> se muestra con su matrícula real aunque la red lo entregue como <i>N/A</i>. Radio: ' + A.CENTRO.radioNM + ' NM desde SKBO + búsqueda global de los ' + adsb.regTotal + ' hex de la flota.</div>' +
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin:8px 0;flex-wrap:wrap;">' + estadoTxt +
      '<span style="font-size:11px;color:var(--muted);">Flota en vivo: <b>' + flota.length + '</b> · otro tráfico: <b>' + otros + '</b></span>' +
      '<button class="btn" id="rtADSBYa" style="min-height:32px;padding:4px 10px;font-size:11.5px;">↻ Actualizar</button></div>';
    if (adsb.error) h += '<div class="vacio" style="text-align:left;font-size:11.5px;">' + esc(adsb.error) + (adsb.intentos.length ? '<br><span style="color:var(--faint);">' + adsb.intentos.map(esc).join("<br>") + '</span>' : '') +
      (cfg.url ? '' : '<br><br>Recomendado: configure el Worker en ⚙️; adsb.fi solo se puede consultar a través de él.') + '</div>';
    if (flota.length) {
      h += flota.map(function (x) {
        var censurado = !x.apiMatricula || !x.apiIndicativo;
        return '<div class="rt-card" data-hex="' + esc(x.hex) + '" style="border-left-color:' + colorFase(x.fase) + ';">' +
          '<div style="display:flex;justify-content:space-between;gap:6px;"><div style="font-weight:900;font-size:14px;">' + esc(x.matricula) + ' <span style="font-size:11px;color:var(--muted);font-weight:600;">' + esc(x.modelo || "") + '</span></div>' +
          '<span style="font-size:10px;color:var(--faint);">' + esc(x.unidad || "") + '</span></div>' +
          '<div class="rt-meta" style="margin-top:5px;"><span><b>' + esc(textoFase(x)) + '</b></span><span>' + (x.fase !== "VUELO" ? "en tierra" : (x.altFt != null ? x.altFt.toLocaleString("es-CO") + ' ft' : "—")) + ' · ' + (x.gs != null ? x.gs : "—") + ' kt</span>' +
          '<span>hex ' + esc(x.hex.toUpperCase()) + (x.squawk ? ' · sq ' + esc(x.squawk) : '') + '</span></div>' +
          (censurado ? '<div style="font-size:10.5px;color:var(--faint);margin-top:4px;">La red entregó: matrícula ' + esc(x.apiMatricula || "N/A") + ' · indicativo ' + esc(x.apiIndicativo || "N/A") + ' → corregido con flota.json</div>' : '') +
          '</div>';
      }).join("");
    } else if (adsbCfg.activo && adsb.t) {
      h += '<div class="vacio">Ninguna aeronave de la flota está transmitiendo dentro de la cobertura en este momento.</div>';
    }
    if (adsb.regErrores.length) h += '<div class="aviso" style="border-color:var(--warn);">⚠️ Revise flota.json:<br>' + adsb.regErrores.map(esc).join("<br>") + '</div>';
    h += '<details style="margin-top:8px;"><summary style="cursor:pointer;font-size:11px;font-weight:800;color:var(--muted);">Registro hex → matrícula (' + adsb.regTotal + ')</summary><div style="font-size:11px;color:var(--faint);margin-top:6px;line-height:1.7;font-family:ui-monospace,Menlo,monospace;">' +
      Object.keys(adsb.registro).sort().map(function (k) { var e = adsb.registro[k]; return k.toUpperCase() + ' → ' + esc(e.matricula) + ' · ' + esc(e.modelo || e.tipo || "") + (e.unidad ? ' · ' + esc(e.unidad) : ''); }).join("<br>") +
      '</div><div style="font-size:10.5px;color:var(--faint);margin-top:6px;">Para agregar o corregir aeronaves edite <code>flota.json</code> en la raíz del repositorio.</div></details>';
    cont.innerHTML = h;
    $("rtADSBYa").onclick = function () { consultarADSB(true); };
    cont.onclick = function (e) {
      var c = e.target.closest(".rt-card[data-hex]"); if (!c || !mapa) return;
      var x = adsb.lista.filter(function (y) { return y.hex === c.getAttribute("data-hex"); })[0];
      if (x) { mapa.setView([x.lat, x.lon], x.fase === "VUELO" ? Math.max(mapa.getZoom(), 8) : 12); if (window.innerWidth < 900) $("rtMapaWrap").scrollIntoView({ behavior: "smooth", block: "start" }); }
    };
  }

  // ----- Ajustes -----
  function pintarAjustes(cont) {
    cont.innerHTML =
      '<div class="field" style="margin-bottom:10px;"><span class="lbl"><span>Fuente de datos</span></span>' +
        '<div class="seg" id="rtSegFuente"><button type="button" data-f="demo" class="' + (cfg.fuente === "demo" ? "on" : "") + '">🧪 Demo local</button>' +
        '<button type="button" data-f="servidor" class="' + (cfg.fuente === "servidor" ? "on" : "") + '">☁️ Servidor (Claude)</button></div></div>' +
      '<div class="field" style="margin-bottom:10px;"><label class="lbl" for="rtUrl"><span>URL del servidor (Worker)</span></label><input id="rtUrl" class="inp" type="url" placeholder="https://rastreo-s3-baav1.SU-USUARIO.workers.dev" value="' + esc(cfg.url) + '"></div>' +
      '<div class="field" style="margin-bottom:10px;"><label class="lbl" for="rtTokL"><span>Clave de lectura (READ_TOKEN)</span></label><input id="rtTokL" class="inp" type="password" autocomplete="off" value="' + esc(cfg.tokenLectura) + '"></div>' +
      '<div class="field" style="margin-bottom:10px;"><label class="lbl" for="rtTokI"><span>Clave de envío (INGEST_TOKEN)</span></label><input id="rtTokI" class="inp" type="password" autocomplete="off" value="' + esc(cfg.tokenIngesta) + '"><div class="hint">Las claves se guardan solo en este dispositivo.</div></div>' +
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
      cfg = { fuente: fuenteSel, url: url, tokenLectura: $("rtTokL").value.trim(), tokenIngesta: $("rtTokI").value.trim(), intervalo: Number($("rtInt").value) || 20 };
      guardar(LS_CFG, cfg);
      if (cambioFuente) estado = cfg.fuente === "demo" ? (leer(LS_DEMO, null) || N.estadoVacio()) : (leer(LS_CACHE, null) || N.estadoVacio());
      if (cfg.fuente === "demo") { detenerSondeo(); aviso("Modo demo activado", "ok"); render(); return; }
      fetch(url.replace(/\/+$/, "") + "/salud").then(function (r) { return r.json(); }).then(function (j) {
        aviso(j.ok ? "Servidor conectado · Claude " + (j.claude ? "configurado" : "SIN clave") + " · almacenamiento " + (j.kv ? "OK" : "SIN KV") : "El servidor respondió con error", j.ok && j.claude && j.kv ? "ok" : "warn");
      }).catch(function () { aviso("No se pudo conectar con el servidor", "err"); });
      programarSondeo();
      programarADSB();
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
  function programarSondeo() {
    detenerSondeo();
    if (cfg.fuente !== "servidor" || !visible) return;
    sondear();
    timerSondeo = setInterval(function () { if (document.visibilityState === "visible") sondear(); }, Math.max(10, cfg.intervalo) * 1000);
  }
  function detenerSondeo() { if (timerSondeo) { clearInterval(timerSondeo); timerSondeo = null; } }

  // ---------------------------------------------------------------
  // ADS-B en vivo (rastreo/adsb.js + flota.json)
  // ---------------------------------------------------------------
  var FASE_COLOR = { VUELO: "#facc15", RODAJE: "#fb923c", ESTACIONADO: "#2dd4bf" };
  function colorFase(f) { return FASE_COLOR[f] || "#94a3b8"; }
  function textoFase(x) {
    if (x.fase === "VUELO") return "✈️ En vuelo" + (x.vs != null && Math.abs(x.vs) > 300 ? (x.vs > 0 ? " ↑" : " ↓") : "");
    var lugar = x.aerodromo ? " · " + x.aerodromo.icao : "";
    return (x.fase === "RODAJE" ? "🛞 Rodaje" : "🅿️ Estacionado") + lugar;
  }
  function adsbPorMatricula() {
    var m = {};
    if (!adsbCfg.activo) return m;
    adsb.lista.forEach(function (x) { if (x.flota) m[x.matricula] = x; });
    return m;
  }
  function cargarRegistro() {
    return fetch("flota.json", { cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    }).then(function (doc) {
      var r = A.indexarRegistro(doc);
      adsb.registro = r.indice; adsb.regTotal = r.total; adsb.regErrores = r.errores;
    }).catch(function (e) {
      // Respaldo: los hex que vienen en el núcleo generado
      var lista = N.FLOTA.filter(function (a) { return a.hex; }).map(function (a) { return { hex: a.hex, matricula: a.matricula, tipo: a.tipo, modelo: a.modelo }; });
      var r = A.indexarRegistro(lista);
      adsb.registro = r.indice; adsb.regTotal = r.total; adsb.regErrores = ["No se pudo leer flota.json (" + e.message + "); se usan los códigos del núcleo"];
    });
  }
  function consultarADSB(manual) {
    if (!A || !adsbCfg.activo || adsb.cargando) return Promise.resolve();
    adsb.cargando = true;
    var usarWorker = cfg.url && /^https:\/\//i.test(cfg.url);
    return A.consultar({ worker: usarWorker ? cfg.url : null, token: cfg.tokenLectura, hexes: Object.keys(adsb.registro) })
      .then(function (r) {
        adsb.lista = A.procesarRespuestas(r.respuestas, adsb.registro, N.AERODROMOS);
        adsb.fuente = r.fuente; adsb.intentos = r.intentos || []; adsb.error = ""; adsb.t = Date.now();
        if (manual) aviso("ADS-B: " + adsb.lista.filter(function (x) { return x.flota; }).length + " de la flota · " + adsb.lista.length + " en total", "ok");
      }).catch(function (e) {
        adsb.error = e.message; adsb.intentos = e.intentos || [];
        // Si la última lectura buena tiene más de 2 min, se borra para no mostrar posiciones viejas
        if (Date.now() - adsb.t > 120000) adsb.lista = [];
        if (manual) aviso("ADS-B: " + e.message, "err");
      }).then(function () {
        adsb.cargando = false; render(); if (panel === "adsb") pintarPanel();
      });
  }
  function programarADSB() {
    detenerADSB();
    if (!A || !adsbCfg.activo || !visible) return;
    consultarADSB(false);
    timerADSB = setInterval(function () { if (document.visibilityState === "visible") consultarADSB(false); }, ADSB_INTERVALO_S * 1000);
  }
  function detenerADSB() { if (timerADSB) { clearInterval(timerADSB); timerADSB = null; } }

  function iconoADSB(x) {
    var c = colorFase(x.fase);
    if (x.fase === "VUELO") {
      var svg = '<svg class="rt-avion" width="' + (x.flota ? 32 : 18) + '" height="' + (x.flota ? 32 : 18) + '" viewBox="0 0 24 24" style="transform:rotate(' + Math.round(x.rumbo || 0) + 'deg)"><path fill="' + (x.flota ? c : (x.militar ? "#c084fc" : "#64748b")) + '" stroke="#0a1120" stroke-width=".8" d="M12 1.5c.8 0 1.4 1 1.4 2.4v5.3l7.6 4.4v2.1l-7.6-2.3v4.9l2.3 1.7v1.6L12 20.6l-3.7 1v-1.6l2.3-1.7v-4.9l-7.6 2.3v-2.1l7.6-4.4V3.9c0-1.4.6-2.4 1.4-2.4z"/></svg>';
      var sz = x.flota ? 32 : 18;
      return L.divIcon({ html: svg, className: "", iconSize: [sz, sz], iconAnchor: [sz / 2, sz / 2], popupAnchor: [0, -10] });
    }
    // En tierra: rodaje = círculo naranja con anillo animado y flecha de rumbo; estacionado = cuadro verde azulado
    var col = x.flota ? c : "#64748b";
    var html = x.fase === "RODAJE"
      ? '<div class="rt-taxi" style="--c:' + col + '"><svg width="14" height="14" viewBox="0 0 24 24" style="transform:rotate(' + Math.round(x.rumbo || 0) + 'deg)"><path fill="#0a1120" d="M12 2l6 14h-12z"/></svg></div>'
      : '<div class="rt-park" style="--c:' + col + '">P</div>';
    return L.divIcon({ html: html, className: "", iconSize: [22, 22], iconAnchor: [11, 11], popupAnchor: [0, -10] });
  }
  function popupADSB(x) {
    var h = '<div style="font-weight:900;font-size:14px;">' + esc(x.matricula || x.hex.toUpperCase()) + ' <span style="color:#9aabc6;font-weight:600;font-size:11px;">' + esc(x.modelo || "") + '</span></div>';
    h += '<div style="margin:4px 0;"><b style="color:' + colorFase(x.fase) + ';">' + esc(textoFase(x)) + '</b>' + (x.unidad ? ' · ' + esc(x.unidad) : '') + '</div>';
    if (x.indicativo) h += '<div>Indicativo: <b>' + esc(x.indicativo) + '</b></div>';
    h += '<div>' + (x.fase === "VUELO" ? 'Altitud: <b>' + (x.altFt != null ? x.altFt.toLocaleString("es-CO") + " ft" : "—") + '</b> · ' : '') + 'Velocidad: <b>' + (x.gs != null ? x.gs + " kt" : "—") + '</b> · Rumbo: <b>' + Math.round(x.rumbo || 0) + '°</b></div>';
    h += '<div style="color:#9aabc6;font-size:10.5px;">Hex ' + esc(x.hex.toUpperCase()) + (x.squawk ? ' · squawk ' + esc(x.squawk) : '') + (x.mlat ? ' · MLAT' : '') + (x.militar ? ' · militar' : '') + (x.vistoSeg != null ? ' · hace ' + Math.round(x.vistoSeg) + ' s' : '') + '</div>';
    if (x.flota && (!x.apiMatricula || !x.apiIndicativo)) h += '<div style="color:#6b7c99;font-size:10.5px;margin-top:4px;">La red la entregó como ' + esc(x.apiMatricula || "N/A") + ' / ' + esc(x.apiIndicativo || "N/A") + '; identificada por flota.json.</div>';
    h += '<div style="color:#9aabc6;font-size:10.5px;margin-top:4px;border-top:1px solid #22304a;padding-top:4px;">📡 Posición REAL por ADS-B · ' + esc(adsb.fuente) + '</div>';
    return h;
  }
  function dibujarADSB() {
    if (!capaADSB) return;
    capaADSB.clearLayers();
    if (!adsbCfg.activo) return;
    adsb.lista.forEach(function (x) {
      if (!x.flota && !adsbCfg.otros) return;
      var mk = L.marker([x.lat, x.lon], { icon: iconoADSB(x), zIndexOffset: x.flota ? 2000 : 0 }).bindPopup(popupADSB(x), { maxWidth: 290 });
      if (x.flota) {
        mk.bindTooltip(x.matricula.replace("EJC-", "") + (x.fase === "VUELO" ? "" : x.fase === "RODAJE" ? " · rodaje" : " · tierra"), { permanent: true, direction: "right", offset: [12, 0], className: "rt-etq rt-etq-vivo" });
        mk.on("click", function () { seleccion = x.matricula; pintarPanel(); });
        if (seleccion === x.matricula) setTimeout(function () { mk.openPopup(); }, 0);
      } else if (x.matricula || x.indicativo) {
        mk.bindTooltip(esc(x.indicativo || x.matricula), { direction: "top", className: "rt-etq" });
      }
      mk.addTo(capaADSB);
    });
  }

  // ---------------------------------------------------------------
  // Render general
  // ---------------------------------------------------------------
  function render() {
    if (!iniciado) return;
    var lista = situacion();
    pintarCabecera(lista);
    dibujarMapa(lista);
    if (panel === "aeronaves") pintarPanel();
  }

  window.RadarEJC = {
    mostrar: function () {
      visible = true;
      if (!iniciado) {
        if (!N) { $("viewRadar").innerHTML = '<div class="vacio">Falta rastreo/nucleo.js</div>'; return; }
        estilos(); construir(); iniciado = true; pintarPanel();
        if (A) cargarRegistro().then(function () { programarADSB(); if (panel === "adsb") pintarPanel(); });
        cargarLeaflet().then(function () { crearMapa(); render(); })
          .catch(function (e) { $("rtMapa").innerHTML = '<div class="vacio" style="margin:20px;">' + esc(e.message) + '</div>'; });
      }
      setTimeout(function () { if (mapa) mapa.invalidateSize(); }, 60);
      render();
      if (!timerRender) timerRender = setInterval(function () { if (visible && document.visibilityState === "visible") render(); }, 5000);
      programarSondeo();
      if (A && adsb.regTotal) programarADSB();
    },
    ocultar: function () {
      visible = false;
      detenerSondeo();
      detenerADSB();
      if (timerRender) { clearInterval(timerRender); timerRender = null; }
    },
    procesar: procesarTexto
  };
})();
