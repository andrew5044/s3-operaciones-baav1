/* =====================================================================
   RADAR FLOTA EJC — Rastreo aéreo en vivo (ADS-B)
   Monitorea EXCLUSIVAMENTE las 20 aeronaves del catálogo FLOTA_RADAR.
   - Mapa en vivo: visor tar1090 (adsb.lol / airplanes.live / adsb.fi)
     filtrado solo a los códigos ICAO24 de la flota.
   - Estado por aeronave (en vuelo / en tierra / sin señal): requiere el
     "enlace de datos" (Cloudflare Worker gratuito, ver worker.js), porque
     las APIs públicas no permiten consultas directas desde otra página.
   ===================================================================== */
(function () {
  "use strict";

  // ---------------------------------------------------------------
  // 1. BASE DE DATOS FIJA DE LA FLOTA (LISTA ÚNICA PERMITIDA)
  // ---------------------------------------------------------------
  var FLOTA_RADAR = [
    { "id": 1, "matricula": "EJC 1106", "serie": "AC90", "modelo": "TC-690C", "adsb": "0ACA53" },
    { "id": 2, "matricula": "EJC 1108", "serie": "AC90", "modelo": "TC-690D", "adsb": "0ACA88" },
    { "id": 3, "matricula": "EJC 1101", "serie": "B350", "modelo": "B350", "adsb": "0AC9C6" },
    { "id": 4, "matricula": "EJC 1116", "serie": "BE9L", "modelo": "C-90", "adsb": "0AC9FC" },
    { "id": 5, "matricula": "EJC 1117", "serie": "BE20", "modelo": "B-200", "adsb": "0ACA87" },
    { "id": 6, "matricula": "EJC 1118", "serie": "BE20", "modelo": "B-200", "adsb": "0AC40A" },
    { "id": 7, "matricula": "EJC 1124", "serie": "BE20", "modelo": "B-200", "adsb": "0AC0F1" },
    { "id": 8, "matricula": "EJC 1120", "serie": "B350", "modelo": "B-350", "adsb": "0ACA4E" },
    { "id": 9, "matricula": "EJC 1125", "serie": "B350", "modelo": "B-350", "adsb": "0ACA4B" },
    { "id": 10, "matricula": "EJC 1126", "serie": "B350", "modelo": "B-350", "adsb": "0AC10B" },
    { "id": 11, "matricula": "EJC 1132", "serie": "C208B", "modelo": "C208B", "adsb": "0ACA48" },
    { "id": 12, "matricula": "EJC 1133", "serie": "C208B", "modelo": "C208B", "adsb": "0ACA47" },
    { "id": 13, "matricula": "EJC 1134", "serie": "C208B", "modelo": "C208B", "adsb": "0AC74F" },
    { "id": 14, "matricula": "EJC 1135", "serie": "C208B", "modelo": "C208B", "adsb": "0AC74E" },
    { "id": 15, "matricula": "EJC 1136", "serie": "C208B", "modelo": "C208B", "adsb": "0AC74D" },
    { "id": 16, "matricula": "EJC 1138", "serie": "C208B EX", "modelo": "C208B EX", "adsb": "0AC74C" },
    { "id": 17, "matricula": "EJC 1139", "serie": "C208B EX", "modelo": "C208B EX", "adsb": "0AC343" },
    { "id": 18, "matricula": "EJC 1140", "serie": "C208B EX", "modelo": "C208B EX", "adsb": "0AC385" },
    { "id": 19, "matricula": "EJC 1146", "serie": "AN-32A", "modelo": "AN-32A", "adsb": "0AC74A" },
    { "id": 20, "matricula": "EJC 1147", "serie": "AN-32B", "modelo": "AN-32B", "adsb": "0AC749" }
  ];

  var FUENTES_MAPA = {
    adsblol:       { nombre: "adsb.lol",       url: "https://globe.adsb.lol/" },
    airplaneslive: { nombre: "airplanes.live", url: "https://globe.airplanes.live/" },
    adsbfi:        { nombre: "adsb.fi",        url: "https://globe.adsb.fi/" }
  };

  var LS_CFG = "BAAV1_RADAR_CFG_V1";
  var LS_ULTIMAS = "BAAV1_RADAR_ULTIMAS_V1";
  var SQUAWK_EMERG = { "7500": "INTERFERENCIA ILÍCITA", "7600": "FALLA DE COMUNICACIONES", "7700": "EMERGENCIA" };

  // ---------------------------------------------------------------
  // 2. ESTADO
  // ---------------------------------------------------------------
  var cfg = leerLS(LS_CFG, null) || { fuente: "adsblol", proxy: "", intervalo: 15 };
  var ultimas = leerLS(LS_ULTIMAS, {});      // hex -> última posición conocida
  var vivo = {};                              // hex -> datos ADS-B de la última consulta
  var estadoPrevio = {};                      // hex -> "VUELO" | "TIERRA" | "SIN"
  var filtro = "todas";
  var busqueda = "";
  var hexSeleccionado = "";
  var timer = null;
  var iniciado = false;
  var visible = false;
  var consultando = false;
  var ultimaConsulta = 0;
  var ultimoError = "";
  var primeraLectura = true;

  var HEX_PERMITIDOS = FLOTA_RADAR.map(function (a) { return a.adsb.toLowerCase(); });

  // ---------------------------------------------------------------
  // 3. UTILIDADES
  // ---------------------------------------------------------------
  function leerLS(k, def) { try { var v = JSON.parse(localStorage.getItem(k)); return v == null ? def : v; } catch (e) { return def; } }
  function guardarLS(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function $(id) { return document.getElementById(id); }
  function soloAlfaNum(s) { return String(s || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase(); }
  function hace(ms) {
    var s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return "hace " + s + " s";
    var m = Math.round(s / 60);
    if (m < 60) return "hace " + m + " min";
    var h = Math.floor(m / 60);
    if (h < 48) return "hace " + h + " h " + (m % 60) + " min";
    return "hace " + Math.round(h / 24) + " días";
  }
  function horaCorta(ts) {
    var d = new Date(ts);
    return ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2);
  }
  function fechaHora(ts) {
    var d = new Date(ts);
    return ("0" + d.getDate()).slice(-2) + "/" + ("0" + (d.getMonth() + 1)).slice(-2) + " " + horaCorta(ts);
  }

  // Aeródromo más cercano usando el catálogo AEROPUERTOS de la app
  function aeropuertoCercano(lat, lon) {
    if (typeof AEROPUERTOS === "undefined" || typeof distanciaNM !== "function") return null;
    var mejor = null;
    Object.keys(AEROPUERTOS).forEach(function (icao) {
      var ap = AEROPUERTOS[icao];
      var d = distanciaNM(lat, lon, ap.lat, ap.lon);
      if (!mejor || d < mejor.dist) mejor = { icao: icao, nombre: ap.nombre, dist: d };
    });
    return mejor;
  }

  // Cruce con la flota del parte diario (estado S-3 y ubicación)
  function datosS3(matricula) {
    if (typeof flota === "undefined" || !Array.isArray(flota)) return null;
    var t = soloAlfaNum(matricula);
    for (var i = 0; i < flota.length; i++) {
      var a = flota[i];
      if (a && (soloAlfaNum(a.matricula) === t || soloAlfaNum(a.id) === t)) return a;
    }
    return null;
  }

  // Clasifica la aeronave según los datos ADS-B recibidos
  function clasificar(hex) {
    var ac = vivo[hex];
    if (!ac) return "SIN";
    if (typeof ac.seen === "number" && ac.seen > 90) return "SIN";
    if (ac.alt_baro === "ground") return "TIERRA";
    var alt = Number(ac.alt_baro);
    var gs = Number(ac.gs);
    if (!isNaN(gs) && gs < 45 && (isNaN(alt) || alt < 10000)) return "TIERRA";
    return "VUELO";
  }

  function emergencia(ac) {
    if (!ac) return "";
    if (ac.squawk && SQUAWK_EMERG[ac.squawk]) return SQUAWK_EMERG[ac.squawk] + " (" + ac.squawk + ")";
    if (ac.emergency && ac.emergency !== "none") return String(ac.emergency).toUpperCase();
    return "";
  }

  // ---------------------------------------------------------------
  // 4. ESTILOS DE LA PESTAÑA (inyectados para no tocar el CSS existente)
  // ---------------------------------------------------------------
  function inyectarEstilos() {
    if ($("radarEstilos")) return;
    var css =
      "#viewRadar.active{display:block;}" +
      ".rd-grid{display:flex;flex-direction:column;gap:10px;}" +
      ".rd-mapa-wrap{position:relative;background:#0f172a;border:1px solid #1e293b;border-radius:12px;overflow:hidden;height:52vh;min-height:300px;}" +
      ".rd-mapa-wrap iframe{width:100%;height:100%;border:0;display:block;}" +
      ".rd-mapa-wrap.rd-full{position:fixed;inset:0;z-index:100;height:auto;border-radius:0;}" +
      ".rd-mapa-tools{position:absolute;top:8px;left:8px;display:flex;gap:6px;z-index:2;}" +
      ".rd-btn{background:#0f172a;border:1px solid #334155;color:#e2e8f0;padding:6px 10px;border-radius:8px;font-size:11px;font-weight:800;cursor:pointer;}" +
      ".rd-btn:hover{border-color:#38bdf8;color:#38bdf8;}" +
      ".rd-btn-pri,.rd-btn-pri:hover{background:#38bdf8;border-color:#38bdf8;color:#000;}" +
      ".rd-btn-pri:hover{background:#7dd3fc;}" +
      ".rd-btn:focus-visible,.rd-kpi:focus-visible{outline:2px solid #f59e0b;outline-offset:2px;}" +
      ".rd-kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;}" +
      ".rd-kpi{background:#131d31;border:1px solid #1e293b;border-radius:10px;padding:8px;text-align:center;cursor:pointer;}" +
      ".rd-kpi.sel{outline:2px solid #f59e0b;}" +
      ".rd-kpi b{display:block;font-size:22px;font-weight:900;line-height:1.1;font-variant-numeric:tabular-nums;}" +
      ".rd-kpi span{font-size:9px;font-weight:800;color:#94a3b8;text-transform:uppercase;letter-spacing:.4px;}" +
      ".rd-input{width:100%;background:#0f172a;border:1px solid #334155;color:#f8fafc;padding:9px 10px;border-radius:8px;font-size:13px;}" +
      ".rd-item{background:#131d31;border:1px solid #1e293b;border-left:4px solid #475569;border-radius:10px;padding:10px;margin-bottom:8px;}" +
      ".rd-item.VUELO{border-left-color:#10b981;}" +
      ".rd-item.TIERRA{border-left-color:#38bdf8;}" +
      ".rd-item.EMERG{border-left-color:#f43f5e;background:rgba(244,63,94,.08);}" +
      ".rd-item.sel{outline:2px solid #f59e0b;}" +
      ".rd-datos{display:grid;grid-template-columns:repeat(4,1fr);gap:4px;margin-top:8px;background:#0f172a;border-radius:8px;padding:6px;}" +
      ".rd-datos div{text-align:center;font-size:9px;color:#94a3b8;text-transform:uppercase;font-weight:700;}" +
      ".rd-datos b{display:block;font-size:13px;color:#f1f5f9;font-variant-numeric:tabular-nums;}" +
      ".rd-aviso{font-size:11px;line-height:1.45;color:#cbd5e1;background:rgba(56,189,248,.08);border-left:3px solid #38bdf8;border-radius:6px;padding:8px 10px;}" +
      ".rd-err{background:rgba(244,63,94,.1);border-left-color:#f43f5e;}" +
      ".rd-toast-zona{position:fixed;top:64px;right:12px;z-index:120;display:flex;flex-direction:column;gap:6px;max-width:320px;}" +
      ".rd-toast{background:#0f172a;border:1px solid #334155;border-left:4px solid #38bdf8;color:#f1f5f9;padding:10px 12px;border-radius:8px;font-size:12px;font-weight:700;box-shadow:0 8px 24px rgba(0,0,0,.4);}" +
      ".rd-toast.ok{border-left-color:#10b981;}.rd-toast.err{border-left-color:#f43f5e;}" +
      "@media (min-width:960px){.rd-grid{display:grid;grid-template-columns:minmax(0,1.7fr) minmax(340px,1fr);align-items:start;}" +
      ".rd-mapa-wrap{height:calc(100vh - 150px);position:sticky;top:70px;}" +
      ".rd-lista-scroll{max-height:calc(100vh - 330px);overflow-y:auto;padding-right:4px;}}";
    var st = document.createElement("style");
    st.id = "radarEstilos";
    st.textContent = css;
    document.head.appendChild(st);
  }

  // ---------------------------------------------------------------
  // 5. NOTIFICACIONES (toasts)
  // ---------------------------------------------------------------
  function toast(msg, tipo) {
    var zona = $("rdToasts");
    if (!zona) {
      zona = document.createElement("div");
      zona.id = "rdToasts";
      zona.className = "rd-toast-zona";
      zona.setAttribute("aria-live", "polite");
      document.body.appendChild(zona);
    }
    var t = document.createElement("div");
    t.className = "rd-toast " + (tipo || "");
    t.textContent = msg;
    zona.appendChild(t);
    setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, tipo === "err" ? 9000 : 5000);
  }

  // ---------------------------------------------------------------
  // 6. MAPA EN VIVO (visor tar1090 filtrado a la flota)
  // ---------------------------------------------------------------
  function urlMapa(hexSel) {
    var f = FUENTES_MAPA[cfg.fuente] || FUENTES_MAPA.adsblol;
    var url = f.url + "?icaoFilter=" + HEX_PERMITIDOS.join(",");
    if (hexSel) {
      url += "&icao=" + hexSel + "&zoom=9";
    } else {
      url += "&lat=4.6&lon=-74.1&zoom=6";
    }
    if (window.innerWidth < 960) url += "&hideSidebar&hideButtons";
    return url;
  }

  function cargarMapa(hexSel) {
    var fr = $("rdIframe");
    if (fr) fr.src = urlMapa(hexSel);
  }

  // ---------------------------------------------------------------
  // 7. CONSULTA DE DATOS (vía enlace de datos / Worker)
  // ---------------------------------------------------------------
  function consultar(manual) {
    if (!cfg.proxy) { render(); return; }
    if (consultando) return;
    consultando = true;
    pintarEstadoEnlace("Consultando…");

    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var corte = setTimeout(function () { if (ctrl) ctrl.abort(); }, 12000);
    var url = cfg.proxy.replace(/\/+$/, "") + "/?hex=" + HEX_PERMITIDOS.join(",") + "&t=" + Date.now();

    fetch(url, ctrl ? { signal: ctrl.signal, cache: "no-store" } : { cache: "no-store" })
      .then(function (r) {
        if (!r.ok) throw new Error("El enlace respondió " + r.status);
        return r.json();
      })
      .then(function (j) {
        clearTimeout(corte);
        consultando = false;
        ultimoError = "";
        ultimaConsulta = Date.now();
        var lista = (j && (j.ac || j.aircraft)) || [];
        var nuevo = {};
        lista.forEach(function (ac) {
          var hex = String(ac.hex || "").toLowerCase().replace(/^~/, "");
          if (HEX_PERMITIDOS.indexOf(hex) === -1) return; // SOLO flota autorizada
          nuevo[hex] = ac;
          var lat = ac.lat != null ? ac.lat : (ac.lastPosition && ac.lastPosition.lat);
          var lon = ac.lon != null ? ac.lon : (ac.lastPosition && ac.lastPosition.lon);
          if (lat != null && lon != null) {
            ultimas[hex] = {
              lat: lat, lon: lon,
              alt: ac.alt_baro, gs: ac.gs, track: ac.track,
              ts: Date.now() - (Number(ac.seen_pos || ac.seen || 0) * 1000)
            };
          }
        });
        vivo = nuevo;
        guardarLS(LS_ULTIMAS, ultimas);
        detectarCambios();
        render();
        if (manual) toast("Radar actualizado: " + lista.length + " aeronave(s) con señal", "ok");
      })
      .catch(function (err) {
        clearTimeout(corte);
        consultando = false;
        ultimoError = err && err.name === "AbortError" ? "Tiempo de espera agotado" : (err && err.message) || "Error de conexión";
        render();
        if (manual) toast("No se pudo consultar el radar: " + ultimoError, "err");
      });
  }

  // Avisos de despegue, aterrizaje y emergencia
  function detectarCambios() {
    FLOTA_RADAR.forEach(function (a) {
      var hex = a.adsb.toLowerCase();
      var ahora = clasificar(hex);
      var antes = estadoPrevio[hex];
      var em = emergencia(vivo[hex]);
      if (em) toast("🚨 " + a.matricula + ": " + em, "err");
      if (!primeraLectura && antes && antes !== ahora) {
        if (ahora === "VUELO" && antes === "TIERRA") toast("🛫 " + a.matricula + " despegó", "ok");
        else if (ahora === "VUELO" && antes === "SIN") toast("📡 " + a.matricula + " apareció en vuelo");
        else if (ahora === "TIERRA" && antes === "VUELO") toast("🛬 " + a.matricula + " aterrizó");
        else if (ahora === "SIN" && antes === "VUELO") toast("⚠️ " + a.matricula + ": se perdió la señal en vuelo", "err");
      }
      estadoPrevio[hex] = ahora;
    });
    primeraLectura = false;
  }

  function programarSondeo() {
    detenerSondeo();
    if (!cfg.proxy || !visible) return;
    consultar(false);
    timer = setInterval(function () {
      if (document.visibilityState === "visible") consultar(false);
    }, Math.max(10, Number(cfg.intervalo) || 15) * 1000);
  }
  function detenerSondeo() { if (timer) { clearInterval(timer); timer = null; } }

  // ---------------------------------------------------------------
  // 8. INTERFAZ
  // ---------------------------------------------------------------
  function construir() {
    var cont = $("viewRadar");
    if (!cont) return;
    var opcionesFuente = Object.keys(FUENTES_MAPA).map(function (k) {
      return '<option value="' + k + '"' + (cfg.fuente === k ? " selected" : "") + ">" + FUENTES_MAPA[k].nombre + "</option>";
    }).join("");
    var opcionesIntervalo = [10, 15, 30, 60].map(function (s) {
      return '<option value="' + s + '"' + (Number(cfg.intervalo) === s ? " selected" : "") + ">Cada " + s + " s</option>";
    }).join("");

    cont.innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;gap:8px;flex-wrap:wrap;">' +
        '<div>' +
          '<div style="font-size:13px;font-weight:900;color:#38bdf8;text-transform:uppercase;">📡 Radar Flota EJC</div>' +
          '<div style="font-size:10px;color:#94a3b8;">Rastreo aéreo en vivo • ' + FLOTA_RADAR.length + ' aeronaves autorizadas (ADS-B)</div>' +
        '</div>' +
        '<div style="display:flex;gap:6px;align-items:center;">' +
          '<span class="pill pill-gray" id="rdEstadoEnlace">—</span>' +
          '<button class="rd-btn" id="rdBtnActualizar" title="Actualizar ahora">↻ Actualizar</button>' +
        '</div>' +
      '</div>' +
      '<div class="rd-grid">' +
        '<div class="rd-mapa-wrap" id="rdMapaWrap">' +
          '<div class="rd-mapa-tools">' +
            '<button class="rd-btn" id="rdBtnFlota" title="Ver toda la flota">🗺️ Toda la flota</button>' +
            '<button class="rd-btn" id="rdBtnFull" title="Pantalla completa">⛶ Pantalla completa</button>' +
          '</div>' +
          '<iframe id="rdIframe" title="Mapa en vivo de la flota EJC" referrerpolicy="no-referrer" allow="fullscreen"></iframe>' +
        '</div>' +
        '<div>' +
          '<div class="rd-kpis" id="rdKpis"></div>' +
          '<div style="margin:8px 0;"><input class="rd-input" id="rdBuscar" type="search" placeholder="Buscar matrícula, modelo o código ADS-B…" autocomplete="off"></div>' +
          '<div id="rdAviso" style="margin-bottom:8px;"></div>' +
          '<div class="rd-lista-scroll" id="rdLista"></div>' +
          '<details class="card" style="margin-top:8px;">' +
            '<summary style="cursor:pointer;font-size:11px;font-weight:900;color:#94a3b8;text-transform:uppercase;">⚙️ Configuración del radar (avanzado)</summary>' +
            '<div style="display:flex;flex-direction:column;gap:8px;margin-top:10px;">' +
              '<label style="font-size:10px;color:#94a3b8;font-weight:800;text-transform:uppercase;">Fuente del mapa' +
                '<select class="rd-input" id="rdFuente" style="margin-top:4px;">' + opcionesFuente + '</select></label>' +
              '<label style="font-size:10px;color:#94a3b8;font-weight:800;text-transform:uppercase;">Enlace de datos (URL del Worker)' +
                '<input class="rd-input" id="rdProxy" type="url" placeholder="https://radar-ejc.SU-USUARIO.workers.dev" value="' + esc(cfg.proxy) + '" style="margin-top:4px;"></label>' +
              '<label style="font-size:10px;color:#94a3b8;font-weight:800;text-transform:uppercase;">Frecuencia de actualización' +
                '<select class="rd-input" id="rdIntervalo" style="margin-top:4px;">' + opcionesIntervalo + '</select></label>' +
              '<div style="display:flex;gap:6px;">' +
                '<button class="rd-btn rd-btn-pri" id="rdGuardarCfg" style="flex:1;">💾 Guardar y probar</button>' +
                '<button class="rd-btn" id="rdBorrarUltimas" style="flex:1;">🧹 Borrar últimas posiciones</button>' +
              '</div>' +
            '</div>' +
          '</details>' +
        '</div>' +
      '</div>';

    // Eventos
    $("rdBtnActualizar").onclick = function () {
      if (!cfg.proxy) { cargarMapa(hexSeleccionado); toast("Mapa recargado"); return; }
      consultar(true);
    };
    $("rdBtnFlota").onclick = function () { hexSeleccionado = ""; cargarMapa(""); render(); };
    $("rdBtnFull").onclick = alternarPantallaCompleta;
    $("rdBuscar").oninput = function () { busqueda = this.value; render(); };
    $("rdGuardarCfg").onclick = guardarConfiguracion;
    $("rdBorrarUltimas").onclick = function () {
      if (!confirm("¿Borrar las últimas posiciones guardadas de las 20 aeronaves en este dispositivo?")) return;
      ultimas = {};
      guardarLS(LS_ULTIMAS, ultimas);
      render();
      toast("Últimas posiciones borradas", "ok");
    };
    $("rdKpis").onclick = function (e) {
      var k = e.target.closest ? e.target.closest("[data-filtro]") : null;
      if (!k) return;
      if (!cfg.proxy && k.getAttribute("data-filtro") !== "todas") {
        toast("Configura el enlace de datos para filtrar por estado de vuelo");
        return;
      }
      filtro = filtro === k.getAttribute("data-filtro") ? "todas" : k.getAttribute("data-filtro");
      render();
    };
    $("rdKpis").onkeydown = function (e) {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("rdKpis").onclick(e); }
    };
    $("rdLista").onclick = function (e) {
      var b = e.target.closest ? e.target.closest("[data-seguir]") : null;
      if (!b) return;
      hexSeleccionado = b.getAttribute("data-seguir");
      cargarMapa(hexSeleccionado);
      render();
      if (window.innerWidth < 960) $("rdMapaWrap").scrollIntoView({ behavior: "smooth", block: "start" });
    };
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") {
        var w = $("rdMapaWrap");
        if (w && w.classList.contains("rd-full")) alternarPantallaCompleta();
      }
    });

    cargarMapa("");
  }

  function alternarPantallaCompleta() {
    var w = $("rdMapaWrap");
    var b = $("rdBtnFull");
    var full = w.classList.toggle("rd-full");
    b.textContent = full ? "✕ Salir (Esc)" : "⛶ Pantalla completa";
  }

  function guardarConfiguracion() {
    var proxy = $("rdProxy").value.trim();
    if (proxy && !/^https:\/\/[^\s/$.?#].[^\s]*$/i.test(proxy)) {
      toast("La URL del enlace debe comenzar por https://", "err");
      $("rdProxy").focus();
      return;
    }
    var fuenteAntes = cfg.fuente;
    cfg = {
      fuente: $("rdFuente").value,
      proxy: proxy,
      intervalo: Number($("rdIntervalo").value) || 15
    };
    guardarLS(LS_CFG, cfg);
    if (fuenteAntes !== cfg.fuente) cargarMapa(hexSeleccionado);
    toast("Configuración del radar guardada", "ok");
    primeraLectura = true;
    if (cfg.proxy) { programarSondeo(); consultar(true); } else { detenerSondeo(); vivo = {}; render(); }
  }

  function pintarEstadoEnlace(texto) {
    var b = $("rdEstadoEnlace");
    if (!b) return;
    var clase = "pill-gray";
    if (!cfg.proxy) { texto = "SOLO MAPA"; clase = "pill-gray"; }
    else if (texto) { clase = "pill-amber"; }
    else if (ultimoError) { texto = "SIN ENLACE"; clase = "pill-red"; }
    else if (ultimaConsulta) { texto = "EN VIVO " + horaCorta(ultimaConsulta); clase = "pill-green"; }
    else { texto = "CONECTANDO"; clase = "pill-amber"; }
    b.className = "pill " + clase;
    b.textContent = texto;
  }

  function render() {
    if (!iniciado) return;
    pintarEstadoEnlace("");

    // Conteos
    var cVuelo = 0, cTierra = 0, cSin = 0;
    FLOTA_RADAR.forEach(function (a) {
      var c = clasificar(a.adsb.toLowerCase());
      if (c === "VUELO") cVuelo++; else if (c === "TIERRA") cTierra++; else cSin++;
    });
    function kpi(id, valor, etiqueta, color) {
      return '<div class="rd-kpi' + (filtro === id ? " sel" : "") + '" data-filtro="' + id + '" role="button" tabindex="0">' +
        '<b style="color:' + color + ';">' + valor + '</b><span>' + etiqueta + '</span></div>';
    }
    $("rdKpis").innerHTML =
      kpi("todas", FLOTA_RADAR.length, "Flota", "#f1f5f9") +
      kpi("VUELO", cfg.proxy ? cVuelo : "–", "En vuelo", "#34d399") +
      kpi("TIERRA", cfg.proxy ? cTierra : "–", "En tierra", "#38bdf8") +
      kpi("SIN", cfg.proxy ? cSin : "–", "Sin señal", "#94a3b8");

    // Avisos
    var aviso = "";
    if (!cfg.proxy) {
      aviso = '<div class="rd-aviso">🗺️ El <b>mapa en vivo</b> muestra solo las 20 aeronaves de la flota. ' +
        'Toca <b>🎯 Seguir</b> para centrar y seguir una aeronave. Las que vuelan sin ADS-B activo o fuera de la cobertura ' +
        'de receptores comunitarios (escasa en Colombia) no aparecen en el mapa.</div>';
    } else if (ultimoError) {
      aviso = '<div class="rd-aviso rd-err">⚠️ No hay respuesta del enlace de datos (' + esc(ultimoError) + '). ' +
        'Se muestran las últimas posiciones conocidas. El mapa sigue funcionando.</div>';
    }
    $("rdAviso").innerHTML = aviso;

    // Lista
    var q = soloAlfaNum(busqueda);
    var orden = { VUELO: 0, TIERRA: 1, SIN: 2 };
    var items = FLOTA_RADAR.map(function (a) {
      var hex = a.adsb.toLowerCase();
      return { a: a, hex: hex, clase: clasificar(hex), ac: vivo[hex] };
    }).filter(function (it) {
      if (filtro !== "todas" && it.clase !== filtro) return false;
      if (!q) return true;
      return (soloAlfaNum(it.a.matricula) + soloAlfaNum(it.a.modelo) + soloAlfaNum(it.a.serie) + it.hex.toUpperCase()).indexOf(q) !== -1;
    }).sort(function (x, y) {
      var ex = emergencia(x.ac) ? -1 : 0, ey = emergencia(y.ac) ? -1 : 0;
      if (ex !== ey) return ex - ey;
      if (cfg.proxy && orden[x.clase] !== orden[y.clase]) return orden[x.clase] - orden[y.clase];
      return x.a.id - y.a.id;
    });

    if (!items.length) {
      $("rdLista").innerHTML = '<div style="color:#64748b;font-size:12px;text-align:center;padding:16px;">Ninguna aeronave coincide con el filtro.</div>';
      return;
    }

    $("rdLista").innerHTML = items.map(function (it) { return tarjeta(it); }).join("");
  }

  function tarjeta(it) {
    var a = it.a, ac = it.ac, hex = it.hex;
    var em = emergencia(ac);
    var s3 = datosS3(a.matricula);
    var clase = em ? "EMERG" : it.clase;

    var pillVivo;
    if (!cfg.proxy) pillVivo = '<span class="pill pill-gray">ADS-B ' + esc(a.adsb) + '</span>';
    else if (em) pillVivo = '<span class="pill pill-red">🚨 ' + esc(em) + '</span>';
    else if (it.clase === "VUELO") pillVivo = '<span class="pill pill-green">● EN VUELO</span>';
    else if (it.clase === "TIERRA") pillVivo = '<span class="pill pill-blue">● EN TIERRA</span>';
    else pillVivo = '<span class="pill pill-gray">○ SIN SEÑAL</span>';

    var pillS3 = "";
    if (s3) {
      var enHangar = typeof esDeBAMAV1 === "function" && esDeBAMAV1(s3);
      pillS3 = '<span class="pill ' + (enHangar ? "pill-red" : "pill-amber") + '" title="Estado según el parte diario S-3">S-3: ' +
        esc(s3.estado || "—") + " • " + esc(s3.pernocta || "—") + "</span>";
    }

    var cuerpo = "";
    if (ac && it.clase !== "SIN") {
      var lat = ac.lat, lon = ac.lon;
      var cerca = (lat != null && lon != null) ? aeropuertoCercano(lat, lon) : null;
      var alt = ac.alt_baro === "ground" ? "TIERRA" : (ac.alt_baro != null ? Math.round(ac.alt_baro).toLocaleString("es-CO") + " ft" : "—");
      var vs = Number(ac.baro_rate != null ? ac.baro_rate : ac.geom_rate);
      var flecha = isNaN(vs) ? "" : (vs > 300 ? " ↑" : (vs < -300 ? " ↓" : ""));
      cuerpo =
        '<div class="rd-datos">' +
          '<div>Altitud<b>' + esc(alt) + flecha + '</b></div>' +
          '<div>Vel. suelo<b>' + (ac.gs != null ? Math.round(ac.gs) + " kt" : "—") + '</b></div>' +
          '<div>Rumbo<b>' + (ac.track != null ? ("00" + Math.round(ac.track)).slice(-3) + "°" : "—") + '</b></div>' +
          '<div>Squawk<b>' + esc(ac.squawk || "—") + '</b></div>' +
        '</div>' +
        '<div style="display:flex;justify-content:space-between;gap:6px;font-size:10px;color:#94a3b8;margin-top:6px;flex-wrap:wrap;">' +
          '<span>' + (cerca ? "📍 " + Math.round(cerca.dist) + " NM de " + esc(cerca.icao) + " (" + esc(cerca.nombre) + ")" : "📍 Sin posición") + '</span>' +
          '<span>' + (ac.flight ? "Indicativo: <b style=\"color:#e2e8f0;\">" + esc(String(ac.flight).trim()) + "</b> • " : "") +
            "Señal " + hace((Number(ac.seen) || 0) * 1000) + '</span>' +
        '</div>';
    } else {
      var u = ultimas[hex];
      if (u) {
        var c2 = aeropuertoCercano(u.lat, u.lon);
        cuerpo = '<div style="font-size:10px;color:#94a3b8;margin-top:6px;">Última posición: ' +
          (c2 ? Math.round(c2.dist) + " NM de " + esc(c2.icao) + " (" + esc(c2.nombre) + ")" : esc(u.lat.toFixed(3) + ", " + u.lon.toFixed(3))) +
          " • " + fechaHora(u.ts) + " (" + hace(Date.now() - u.ts) + ")</div>";
      } else if (cfg.proxy) {
        cuerpo = '<div style="font-size:10px;color:#64748b;margin-top:6px;">Sin registros de posición en este dispositivo.</div>';
      }
    }

    return '<div class="rd-item ' + clase + (hexSeleccionado === hex ? " sel" : "") + '">' +
      '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">' +
        '<div style="min-width:0;">' +
          '<div style="font-weight:900;font-size:15px;color:#f8fafc;">' + esc(a.matricula) +
            ' <span style="font-size:11px;font-weight:600;color:#94a3b8;">' + esc(a.modelo) + (a.serie !== a.modelo ? " • " + esc(a.serie) : "") + '</span></div>' +
          '<div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:4px;">' + pillVivo + pillS3 + '</div>' +
        '</div>' +
        '<button class="rd-btn" data-seguir="' + hex + '" title="Centrar y seguir en el mapa">🎯 Seguir</button>' +
      '</div>' +
      cuerpo +
    '</div>';
  }

  // ---------------------------------------------------------------
  // 9. API PÚBLICA (la usa cambiarVista)
  // ---------------------------------------------------------------
  window.RadarEJC = {
    mostrar: function () {
      visible = true;
      if (!iniciado) {
        inyectarEstilos();
        construir();
        iniciado = true;
      }
      render();
      programarSondeo();
    },
    ocultar: function () {
      visible = false;
      detenerSondeo();
    },
    flota: FLOTA_RADAR
  };

  // Refresca los "hace X s" cada 15 s mientras la pestaña está abierta
  setInterval(function () { if (visible && iniciado) render(); }, 15000);
})();
