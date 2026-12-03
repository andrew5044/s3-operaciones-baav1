/* =====================================================================
   RADAR FLOTA EJC — Rastreo por mensajes del grupo + capa ADS-B opcional
   - Mapa de Colombia (Leaflet) con departamentos (DANE) y aeródromos
   - Posición ESTIMADA de cada vuelo: interpolación por tiempo transcurrido
     entre el último punto conocido y el destino (ETA reportada o velocidad
     crucero del tipo de aeronave), con el departamento que sobrevuela
   - Fuente "Servidor": Worker (Telegram → Claude → KV) · Fuente "Demo": local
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
  // ADS-B en vivo (ya filtrado y enriquecido por N.filtrarADSB)
  var adsb = { aeronaves: [], descartadas: 0, fuente: null, consultado: 0, error: "", fallos: [] };
  var ADSB_VIGENCIA_S = 120;   // más viejo que esto deja de mandar sobre la estimación
  var AMARILLO = "#ffd43b", NARANJA = "#ff8a00";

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
      ".rt-iframe{width:100%;height:56vh;border:0;border-radius:12px;background:#0a1120;}" +
      ".rt-etq.vivo{border-color:rgba(255,212,59,.6)!important;color:#ffe066!important;}" +
      ".rt-ficha{display:none;position:absolute;z-index:600;left:10px;right:60px;bottom:10px;max-height:62%;overflow:auto;background:rgba(14,21,37,.97);border:1px solid #31415f;border-top:3px solid #ffd43b;border-radius:14px;padding:12px;box-shadow:0 18px 40px -12px rgba(0,0,0,.85);}" +
      ".rt-ficha.on{display:block;animation:entrar .2s ease;}" +
      ".rt-ficha-cab{display:flex;justify-content:space-between;gap:8px;align-items:flex-start;}" +
      ".rt-cs{font-size:20px;font-weight:900;color:#ffe066;letter-spacing:.5px;font-family:ui-monospace,Menlo,monospace;}" +
      ".rt-sub{font-size:11.5px;color:var(--muted);}" +
      ".rt-cerrar{background:#18233b;border:1px solid #31415f;color:var(--text);border-radius:9px;width:34px;height:34px;cursor:pointer;flex-shrink:0;}" +
      ".rt-ruta{display:grid;grid-template-columns:auto 1fr auto;gap:10px;align-items:center;margin:6px 0;}" +
      ".rt-ruta b{display:block;font-size:15px;font-family:ui-monospace,Menlo,monospace;}.rt-ruta span{font-size:10.5px;color:var(--muted);}" +
      ".rt-ruta-barra{position:relative;height:4px;background:#22304a;border-radius:4px;}.rt-ruta-barra div{height:100%;background:#ffd43b;border-radius:4px;}" +
      ".rt-ruta-barra i{position:absolute;top:-9px;transform:translateX(-50%) rotate(90deg);font-style:normal;color:#ffd43b;font-size:14px;}" +
      ".rt-datos{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin-top:8px;}" +
      ".rt-dato{background:#0a1120;border:1px solid #22304a;border-radius:9px;padding:6px 7px;}.rt-dato span{display:block;font-size:9.5px;color:var(--faint);text-transform:uppercase;font-weight:800;}.rt-dato b{font-size:12.5px;font-variant-numeric:tabular-nums;}" +
      ".rt-reemplazos{margin-top:9px;background:rgba(255,212,59,.06);border:1px dashed rgba(255,212,59,.35);border-radius:10px;padding:8px;font-size:11.5px;}" +
      ".rt-reemplazos>div:not(.lbl){display:flex;gap:6px;align-items:baseline;flex-wrap:wrap;padding:2px 0;}.rt-reemplazos>div>span{color:var(--muted);min-width:118px;}.rt-reemplazos s{color:#fb7185;}.rt-reemplazos b{color:#ffe066;}" +
      "@media(max-width:600px){#rtMapa .leaflet-control-zoom{display:none;}.rt-ficha{right:10px;left:10px;bottom:8px;max-height:52%;padding:10px;}.rt-cs{font-size:17px;}.rt-datos{grid-template-columns:repeat(4,1fr);gap:4px;}.rt-dato{padding:5px;}.rt-dato span{font-size:8.5px;}.rt-dato b{font-size:11.5px;}}" +
      "@media(min-width:900px){.rt-ficha{right:auto;bottom:auto;top:10px;width:360px;max-height:calc(100% - 20px);}}" +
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
  }

  // ---------------------------------------------------------------
  // Cálculo de la situación de cada aeronave
  // ---------------------------------------------------------------
  /** Posición ADS-B extrapolada (rumbo y velocidad desde el último contacto) para que se mueva suave */
  function adsbVigente(a) {
    if (!a.hex) return null;
    var x = null;
    for (var i = 0; i < adsb.aeronaves.length; i++) if (adsb.aeronaves[i].hex === a.hex.toUpperCase()) { x = adsb.aeronaves[i]; break; }
    if (!x || x.lat === null || x.lon === null) return null;
    var edad = (Date.now() - adsb.consultado) / 1000 + (x.segundosDesdeContacto || 0);
    if (edad > ADSB_VIGENCIA_S) return null;
    var lat = x.lat, lon = x.lon;
    if (!x.enTierra && x.velocidadKt && x.rumbo !== null && edad < 60) {
      var nm = x.velocidadKt * edad / 3600, ang = x.rumbo * Math.PI / 180;
      lat += (nm / 60) * Math.cos(ang);
      lon += (nm / 60) * Math.sin(ang) / Math.cos(lat * Math.PI / 180);
    }
    return { dato: x, lat: lat, lon: lon, edad: Math.round(edad) };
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

  function iconoAvion(color, rumbo, estimada, seleccionado) {
    var tam = seleccionado ? 36 : 30;
    var svg = '<svg class="rt-avion" width="' + tam + '" height="' + tam + '" viewBox="0 0 24 24" style="transform:rotate(' + Math.round(rumbo || 0) + 'deg)">' +
      '<path fill="' + (seleccionado ? NARANJA : color) + '" fill-opacity="' + (estimada ? .55 : 1) + '" stroke="' + (estimada ? "#ffffff" : "#0a1120") + '" stroke-width="' + (estimada ? 1 : .8) + '"' + (estimada ? ' stroke-dasharray="1.6 1.2"' : '') +
      ' d="M12 1.5c.8 0 1.4 1 1.4 2.4v5.3l7.6 4.4v2.1l-7.6-2.3v4.9l2.3 1.7v1.6L12 20.6l-3.7 1v-1.6l2.3-1.7v-4.9l-7.6 2.3v-2.1l7.6-4.4V3.9c0-1.4.6-2.4 1.4-2.4z"/></svg>';
    return L.divIcon({ html: svg, className: "", iconSize: [tam, tam], iconAnchor: [tam / 2, tam / 2] });
  }
  // ADS-B en vivo = amarillo sólido · estimada por mensajes = color de estado, translúcida y punteada
  var COLORES = { adsb: AMARILLO, adsbTierra: AMARILLO, vuelo: "#22c55e", atraso: "#f59e0b", alerta: "#f43f5e", tierra: "#38bdf8", sinpos: "#a855f7" };

  function seleccionar(mat) { seleccion = mat; render(); pintarFicha(); if (panel === "aeronaves") pintarPanel(); }

  function dibujarMapa(lista) {
    if (!mapa) return;
    capaVuelos.clearLayers();
    var enTierraPorAero = {};
    lista.forEach(function (s) {
      if (s.clase === "sin") return;
      var sel = seleccion === s.a.matricula;
      var color = COLORES[s.clase] || "#94a3b8";
      var etiqueta = (s.vivo && s.vivo.dato.callsign) ? s.vivo.dato.callsign : s.a.matricula.replace("EJC-", "");
      var mk = null;
      if (s.vivo) {
        var x = s.vivo;
        if (s.v && s.v.destino && N.AERODROMOS[s.v.destino] && !x.dato.enTierra) {
          var d = N.AERODROMOS[s.v.destino];
          L.polyline([[x.lat, x.lon], [d.lat, d.lon]], { color: AMARILLO, weight: 2, opacity: .45, dashArray: "6 6" }).addTo(capaVuelos);
        }
        mk = L.marker([x.lat, x.lon], { icon: iconoAvion(color, x.dato.rumbo, false, sel), zIndexOffset: sel ? 3000 : 2000 });
      } else if (s.v.estado === "EN_VUELO" && s.p) {
        var v = s.v, p = s.p;
        var dest = v.destino && N.AERODROMOS[v.destino];
        if (dest && v.ancla) {
          L.polyline([[v.ancla.lat, v.ancla.lon], [dest.lat, dest.lon]], { color: color, weight: 2, opacity: .45, dashArray: "6 6" }).addTo(capaVuelos);
          L.polyline([[v.ancla.lat, v.ancla.lon], [p.lat, p.lon]], { color: color, weight: 3, opacity: .9 }).addTo(capaVuelos);
        }
        mk = L.marker([p.lat, p.lon], { icon: iconoAvion(color, p.rumbo, true, sel), zIndexOffset: sel ? 3000 : 1000 });
      } else if (s.v.estado === "EN_TIERRA" && s.v.ubicacion && N.AERODROMOS[s.v.ubicacion]) {
        var ap = N.AERODROMOS[s.v.ubicacion];
        var n = enTierraPorAero[s.v.ubicacion] = (enTierraPorAero[s.v.ubicacion] || 0) + 1;
        var ang = (n - 1) * 1.2, r = n > 1 ? 0.06 * Math.sqrt(n) : 0;
        mk = L.circleMarker([ap.lat + r * Math.sin(ang), ap.lon + r * Math.cos(ang)], { radius: sel ? 9 : 7, color: "#0a1120", weight: 2, fillColor: sel ? NARANJA : color, fillOpacity: 1 });
      }
      if (!mk) return;
      mk.bindTooltip(etiqueta, { permanent: true, interactive: true, direction: "right", offset: [12, 0], className: "rt-etq" + (s.vivo ? " vivo" : "") })
        .on("click", function () { seleccionar(s.a.matricula); })
        .addTo(capaVuelos);
      // Tocar la etiqueta (matrícula / indicativo) también abre la ficha
      var tt = mk.getTooltip && mk.getTooltip();
      if (tt && tt.getElement && tt.getElement()) {
        tt.getElement().style.cursor = "pointer";
        L.DomEvent.on(tt.getElement(), "click", function (ev) { L.DomEvent.stop(ev); seleccionar(s.a.matricula); });
      }
    });
  }

  // ---------------------------------------------------------------
  // Ficha de la aeronave seleccionada (estilo rastreador aéreo)
  // ---------------------------------------------------------------
  function dato(etq, val) { return '<div class="rt-dato"><span>' + etq + '</span><b>' + (val === null || val === undefined || val === "" ? "—" : val) + '</b></div>'; }

  function pintarFicha() {
    var f = $("rtFicha");
    if (!f) return;
    var s = seleccion ? situacion().filter(function (x) { return x.a.matricula === seleccion; })[0] : null;
    if (!s || s.clase === "sin") { f.className = "rt-ficha"; f.innerHTML = ""; return; }
    var a = s.a, v = s.v, x = s.vivo ? s.vivo.dato : null, p = s.p;
    var cs = x ? x.callsign : (a.callsign || a.matricula.replace("-", ""));
    var fuente = x
      ? '<span class="pill" style="background:rgba(255,212,59,.15);color:#ffe066;border:1px solid rgba(255,212,59,.45);">● ADS-B EN VIVO · ' + esc(x.fuente) + (x.mlat ? " · MLAT" : "") + '</span>'
      : '<span class="pill pill-purple">◌ POSICIÓN ESTIMADA · mensajes</span>';
    var origen = v && v.origen, destino = v && v.destino;
    var frac = p && p.fraccion !== null ? p.fraccion : null;
    var alt = x ? (x.enTierra ? "En tierra" : (x.altitudFt !== null ? x.altitudFt.toLocaleString("es-CO") + " ft" : null)) : (v && v.estado === "EN_TIERRA" ? "En tierra" : null);
    var html =
      '<div class="rt-ficha-cab">' +
        '<div><div class="rt-cs">' + esc(cs) + '</div><div class="rt-sub">' + esc(a.matricula) + ' · ' + esc(x ? x.serie : (a.serie || a.modelo)) + ' · ' + esc(a.modeloRadar || a.modelo) + '</div>' +
        '<div class="rt-sub">' + esc(x ? x.unidad : (a.unidad ? "Ejército Nacional · " + a.unidad : "Ejército Nacional de Colombia")) + '</div></div>' +
        '<button class="rt-cerrar" aria-label="Cerrar">✕</button>' +
      '</div>' +
      '<div style="display:flex;gap:5px;flex-wrap:wrap;margin:8px 0;">' + fuente + (x && x.emergencia ? '<span class="pill pill-red">🚨 ' + esc(x.emergencia) + '</span>' : '') +
        (x && /^(7500|7600|7700)$/.test(x.squawk || "") ? '<span class="pill pill-red">🚨 SQUAWK ' + esc(x.squawk) + '</span>' : '') + '</div>' +
      (origen || destino ? '<div class="rt-ruta"><div><b>' + esc(origen || "—") + '</b><span>' + esc(nombreAero(origen)) + '</span></div>' +
        '<div class="rt-ruta-barra"><div style="width:' + Math.round((frac || 0) * 100) + '%"></div><i style="left:' + Math.round((frac || 0) * 100) + '%">✈</i></div>' +
        '<div style="text-align:right;"><b>' + esc(destino || "—") + '</b><span>' + esc(nombreAero(destino)) + '</span></div></div>' +
        (p && p.etaMs ? '<div class="rt-sub" style="text-align:center;margin-top:2px;">ETA ' + hhmm(p.etaMs) + (p.etaFuente === "estimada" ? " (estimada)" : "") + (p.atrasadoMin > 0 ? ' · <b style="color:#fbbf24;">+' + minutosTxt(p.atrasadoMin) + '</b>' : '') + '</div>' : '') : '') +
      '<div class="rt-datos">' +
        dato("Altitud", alt) +
        dato("Vel. suelo", x && x.velocidadKt !== null ? Math.round(x.velocidadKt) + " kt" : null) +
        dato("Rumbo", x && x.rumbo !== null ? ("00" + Math.round(x.rumbo)).slice(-3) + "°" : (p && p.rumbo !== null && p.rumbo !== undefined ? ("00" + Math.round(p.rumbo)).slice(-3) + "° est." : null)) +
        dato("Vel. vertical", x && x.vsFpm !== null ? (x.vsFpm > 0 ? "+" : "") + Math.round(x.vsFpm) + " fpm" : null) +
        dato("Squawk", x ? x.squawk : null) +
        dato("ICAO24", a.hex || "Sin ADS-B") +
        dato("Sobrevuela", s.depto ? esc(s.depto) : null) +
        dato("Último dato", x ? "hace " + s.vivo.edad + " s" : (v && v.actualizado ? esc(v.actualizado.slice(11, 16)) : null)) +
      '</div>' +
      (x && x.reemplazados.length ? '<div class="rt-reemplazos"><div class="lbl" style="margin-bottom:4px;"><span>🔐 Datos internos aplicados</span></div>' +
        x.reemplazados.map(function (r) { return '<div><span>' + esc(r.campo) + '</span><s>' + esc(r.fuente || "vacío") + '</s> → <b>' + esc(r.interno) + '</b></div>'; }).join("") + '</div>' : '') +
      (v && v.novedad ? '<div style="font-size:11.5px;color:#fde68a;margin-top:8px;">⚠️ ' + esc(v.novedad) + '</div>' : '') +
      (!x ? '<div class="rt-sub" style="margin-top:8px;">📍 Sin señal ADS-B: posición calculada con el último mensaje del grupo.</div>' : '');
    f.innerHTML = html;
    f.className = "rt-ficha on";
    f.querySelector(".rt-cerrar").onclick = function () { seleccion = null; f.className = "rt-ficha"; render(); if (panel === "aeronaves") pintarPanel(); };
  }

  // ---------------------------------------------------------------
  // Interfaz
  // ---------------------------------------------------------------
  function construir() {
    var cont = $("viewRadar");
    cont.innerHTML =
      '<div class="rt-top">' +
        '<div><div style="font-size:13px;font-weight:900;color:#7dd3fc;text-transform:uppercase;">📡 Radar Flota EJC</div>' +
        '<div style="font-size:10.5px;color:var(--muted);">ADS-B en vivo (solo ' + N.HEX_AUTORIZADOS.length + ' ICAO24 autorizados) + posición estimada por mensajes · ' + N.FLOTA.length + ' aeronaves</div></div>' +
        '<div style="display:flex;gap:6px;align-items:center;"><span class="pill pill-gray" id="rtFuente">—</span><span class="pill pill-gray" id="rtReloj">—</span></div>' +
      '</div>' +
      '<div class="rt-grid">' +
        '<div class="rt-mapa" id="rtMapaWrap"><div id="rtMapa" aria-label="Mapa de Colombia con la flota"></div>' +
          '<div class="rt-tools">' +
            '<button id="rtBtnCentrar" title="Ver todo Colombia">🇨🇴</button>' +
            '<button id="rtBtnDeptos" class="on" title="Departamentos">🗺️</button>' +
            '<button id="rtBtnAeros" class="on" title="Aeródromos">🛬</button>' +
            '<button id="rtBtnFull" title="Pantalla completa">⛶</button>' +
          '</div>' +
          '<div class="rt-leyenda"><span><i style="background:' + AMARILLO + '"></i>ADS-B en vivo</span><span><i style="background:#22c55e;opacity:.6;outline:1px dashed #fff"></i>Estimada</span><span><i style="background:#f59e0b"></i>ETA vencida</span><span><i style="background:#f43f5e"></i>+30 min</span><span><i style="background:#38bdf8"></i>En tierra</span></div>' +
          '<div class="rt-ficha" id="rtFicha" aria-live="polite"></div>' +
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
    var c = { vuelo: 0, tierra: 0, atraso: 0, sin: 0, vivo: 0 };
    lista.forEach(function (s) {
      if (s.vivo) { c.vivo++; if (s.clase === "adsb") c.vuelo++; else c.tierra++; return; }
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
      '<div class="rt-kpi"><b style="color:' + (c.vivo ? AMARILLO : "#9aabc6") + ';">' + c.vivo + '</b><span>ADS-B en vivo</span></div>';
  }

  function tarjeta(s) {
    var a = s.a, v = s.v, p = s.p;
    var cuerpo = "";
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
      var orden = { alerta: 0, atraso: 1, adsb: 2, vuelo: 3, sinpos: 4, adsbTierra: 5, tierra: 6, sin: 7 };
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
          var ll = s.vivo ? [s.vivo.lat, s.vivo.lon] : s.p ? [s.p.lat, s.p.lon] : (s.v && s.v.ubicacion && N.AERODROMOS[s.v.ubicacion] ? [N.AERODROMOS[s.v.ubicacion].lat, N.AERODROMOS[s.v.ubicacion].lon] : null);
          if (ll) mapa.setView(ll, Math.max(mapa.getZoom(), 7));
          if (window.innerWidth < 900) $("rtMapaWrap").scrollIntoView({ behavior: "smooth", block: "start" });
        }
        render(); pintarFicha();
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

  // ----- ADS-B en vivo: estado del filtro, simulador y visor comunitario -----
  function trafico(n, lat, lon) {   // tráfico ajeno aleatorio para la simulación
    var out = [], pref = ["AVA", "LAN", "ARE", "CMP", "SKU", "RPB", "AAL", "N"], tipos = ["A320", "B738", "A319", "AT76", "C172", "B788"];
    for (var i = 0; i < n; i++) {
      var h = (Math.floor(Math.random() * 0xffffff)).toString(16);
      while (h.length < 6) h = "0" + h;
      if (N.esHexAutorizado(h)) continue;
      out.push({ hex: h, flight: pref[i % pref.length] + (100 + Math.floor(Math.random() * 8900)), r: "HK-" + (4000 + i), t: tipos[i % tipos.length],
        lat: lat + (Math.random() - .5) * 6, lon: lon + (Math.random() - .5) * 6, alt_baro: 3000 + Math.floor(Math.random() * 35000), gs: 120 + Math.random() * 350, track: Math.random() * 360, seen: Math.random() * 5 });
    }
    return out;
  }
  function simularTraficoMixto() {
    // 30 aeronaves ajenas + 3 de la flota con metadatos censurados ("N/A", "No aplica", "BLOCKED", vacíos)
    var crudos = trafico(30, 4.6, -74.1).concat([
      { hex: "0aca4e", flight: "N/A", r: "N/A", t: "No aplica", ownOp: "BLOCKED", lat: 3.95, lon: -74.25, alt_baro: 17500, gs: 238, track: 192, baro_rate: -64, squawk: "4521", seen: 1 },
      { hex: "0ac74a", flight: "", r: "", t: "", lat: 1.62, lon: -75.55, alt_baro: 9800, gs: 205, track: 145, squawk: "2000", seen: 2, mlat: ["lat", "lon"] },
      { hex: "0ac9fc", flight: "N/A", r: "n/a", t: "N/A", lat: 4.70, lon: -74.15, alt_baro: "ground", gs: 0, track: 130, seen: 3 },
      { hex: "~0aca53", flight: "TISB", lat: 4.6, lon: -74.2, alt_baro: 9000 },        // dirección no ICAO: se rechaza
      { hex: "0aca54", flight: "N/A", r: "N/A", lat: 4.4, lon: -74.0, alt_baro: 9000 }   // un dígito distinto: se rechaza
    ]);
    var r = N.filtrarADSB(crudos, "simulación");
    adsb = { aeronaves: r.aeronaves, descartadas: r.descartadas, fuente: "simulación (" + crudos.length + " detecciones)", consultado: Date.now(), error: "", fallos: [] };
    aviso("Simulación: " + crudos.length + " detecciones → " + r.aeronaves.length + " de la flota, " + r.descartadas + " ajenas descartadas", "ok");
    render(); pintarPanel();
  }

  function pintarADSB(cont) {
    var hex = N.HEX_AUTORIZADOS.map(function (h) { return h.toUpperCase(); });
    var edad = adsb.consultado ? Math.round((Date.now() - adsb.consultado) / 1000) : null;
    var estadoFuente = cfg.fuente === "servidor"
      ? (adsb.error ? '<span class="pill pill-red">Sin datos: ' + esc(adsb.error) + '</span>' : adsb.fuente ? '<span class="pill pill-green">Fuente: ' + esc(adsb.fuente) + ' · hace ' + edad + ' s</span>' : '<span class="pill pill-amber">Consultando…</span>')
      : (adsb.fuente ? '<span class="pill pill-amber">' + esc(adsb.fuente) + '</span>' : '<span class="pill pill-gray">Modo demo: usa la simulación</span>');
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
        '<button class="btn-outline btn-ghost-warn" id="rtSimADSB">🧪 Simular tráfico mixto</button>' +
        (adsb.consultado && cfg.fuente === "demo" ? '<button class="btn-outline btn-ghost-danger" id="rtLimpiarADSB">✕ Quitar simulación</button>' : '') +
        '<button class="btn-outline" id="rtVisor">🌐 Visor comunitario</button>' +
      '</div>' +
      '<div id="rtVisorCont"></div>' +
      '<details style="margin-top:10px;"><summary class="hint" style="cursor:pointer;">Códigos autorizados (' + hex.length + ')</summary><div class="hint" style="margin-top:6px;line-height:1.7;">' +
        N.FLOTA.filter(function (a) { return a.hex; }).map(function (a) { return esc(a.hex) + " → " + esc(a.matricula) + " · " + esc(a.serie) + (a.unidad ? " · " + esc(a.unidad) : "") + (a.callsign ? " · " + esc(a.callsign) : ""); }).join("<br>") + '</div></details>';
    $("rtSimADSB").onclick = simularTraficoMixto;
    if ($("rtLimpiarADSB")) $("rtLimpiarADSB").onclick = function () { adsb = { aeronaves: [], descartadas: 0, fuente: null, consultado: 0, error: "", fallos: [] }; render(); pintarPanel(); };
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
  function sondearADSB() {
    if (cfg.fuente !== "servidor" || !cfg.url) return Promise.resolve();
    var u = cfg.url.replace(/\/+$/, "") + "/api/adsb" + (cfg.tokenLectura ? "?token=" + encodeURIComponent(cfg.tokenLectura) : "");
    return fetch(u, { cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error(r.status === 401 ? "clave de lectura" : (r.status === 404 ? "el servidor aún no tiene /api/adsb" : "error " + r.status));
      return r.json();
    }).then(function (j) {
      // Doble filtro: el servidor ya filtró y enriqueció; el navegador vuelve a validar
      // cada ICAO24 contra la lista autorizada y descarta cualquier otro registro.
      var recibidas = Array.isArray(j.aeronaves) ? j.aeronaves : [];
      var validas = recibidas.filter(function (x) { return x && N.esHexAutorizado(x.hex) && typeof x.lat === "number" && typeof x.lon === "number"; });
      validas.forEach(function (x) { var a = N.aeronave(x.matricula) || N.FLOTA.filter(function (f) { return f.hex && f.hex.toUpperCase() === String(x.hex).toUpperCase(); })[0]; if (a) x.matricula = a.matricula; if (!Array.isArray(x.reemplazados)) x.reemplazados = []; });
      adsb = { aeronaves: validas, descartadas: (j.descartadas || 0) + (recibidas.length - validas.length), fuente: j.fuente || "sin fuente disponible", consultado: Date.now(), error: "", fallos: j.fallos || [] };
      render(); if (panel === "adsb") pintarPanel();
    }).catch(function (e) { adsb.error = e.message; if (panel === "adsb") pintarPanel(); });
  }

  function programarSondeo() {
    detenerSondeo();
    if (cfg.fuente !== "servidor" || !visible) return;
    sondear(); sondearADSB();
    timerSondeo = setInterval(function () { if (document.visibilityState === "visible") { sondear(); sondearADSB(); } }, Math.max(10, cfg.intervalo) * 1000);
  }
  function detenerSondeo() { if (timerSondeo) { clearInterval(timerSondeo); timerSondeo = null; } }

  // ---------------------------------------------------------------
  // Render general
  // ---------------------------------------------------------------
  function render() {
    if (!iniciado) return;
    var lista = situacion();
    pintarCabecera(lista);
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
