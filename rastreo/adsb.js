/* =====================================================================
   ADS-B SIN CENSURA — S-3 BAAV1
   - Consulta redes ADS-B comunitarias que NO filtran tráfico militar ni
     gubernamental (LADD/PIA): airplanes.live, adsb.fi y adsb.lol.
   - Intercepta cada aeronave por su código Mode S (hex ICAO 24 bits) y,
     si está en flota.json, le asigna la matrícula, el modelo y la unidad
     reales, ignorando "N/A", "N" o campos vacíos de la API.
   - Clasifica la fase: VUELO, RODAJE (en tierra moviéndose) o ESTACIONADO.

   Orden de fuentes:
     1. Worker propio  GET {url}/api/adsb   (recomendado: adsb.fi no envía
        cabeceras CORS, así que el navegador no puede llamarlo directo)
     2. airplanes.live directo desde el navegador
     3. adsb.lol directo desde el navegador
   Se usa la primera que responda; el resultado indica cuál fue.
   ===================================================================== */
(function (raiz) {
  "use strict";

  // Centro de la consulta por radio: SKBO, 250 NM (máximo que aceptan las APIs).
  // Cubre la región Andina, el piedemonte llanero y el Magdalena Medio.
  var CENTRO = { lat: 4.7016, lon: -74.1469, radioNM: 250 };

  var VALORES_VACIOS = { "": 1, "N": 1, "NA": 1, "N/A": 1, "NONE": 1, "NULL": 1, "UNKNOWN": 1, "?": 1, "-": 1, "--": 1, "0": 1, "00000000": 1, "@@@@@@@@": 1 };

  // Umbrales para decidir si está en tierra cuando la API no dice "ground"
  var GS_MAX_TIERRA_KT = 50;      // ningún avión de la flota vuela a menos de 50 kt
  var DIST_MAX_AERO_NM = 3;       // a menos de 3 NM de un aeródromo conocido
  var GS_MIN_RODAJE_KT = 3;       // por debajo: estacionado
  var SEG_MAX_SIN_SENAL = 60;     // más viejo que esto se descarta

  // ---------------------------------------------------------------
  // Utilidades
  // ---------------------------------------------------------------
  function limpiar(v) {
    if (v == null) return null;
    var s = String(v).trim();
    return VALORES_VACIOS[s.toUpperCase()] ? null : s;
  }
  function normalizarHex(h) {
    if (!h) return null;
    var s = String(h).trim().toLowerCase().replace(/^~/, "");
    return /^[0-9a-f]{6}$/.test(s) ? s : null;
  }
  function distanciaNM(lat1, lon1, lat2, lon2) {
    var R = 3440.065, r = Math.PI / 180;
    var dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }
  function aerodromoCercano(lat, lon, aerodromos) {
    var mejor = null;
    if (!aerodromos) return null;
    Object.keys(aerodromos).forEach(function (c) {
      var a = aerodromos[c], d = distanciaNM(lat, lon, a.lat, a.lon);
      if (!mejor || d < mejor.dist) mejor = { icao: c, nombre: a.nombre, dist: d };
    });
    return mejor;
  }

  // ---------------------------------------------------------------
  // Registro local (flota.json)
  // ---------------------------------------------------------------
  /** Convierte el contenido de flota.json en un índice { hex: entrada } */
  function indexarRegistro(doc) {
    var lista = Array.isArray(doc) ? doc : (doc && Array.isArray(doc.aeronaves) ? doc.aeronaves : []);
    var idx = {}, errores = [];
    lista.forEach(function (e, i) {
      var h = normalizarHex(e && e.hex);
      if (!h) { errores.push("Línea " + (i + 1) + ": hex inválido «" + (e && e.hex) + "»"); return; }
      if (!limpiar(e.matricula)) { errores.push("Línea " + (i + 1) + ": falta la matrícula del hex " + h.toUpperCase()); return; }
      if (idx[h]) errores.push("Hex " + h.toUpperCase() + " repetido (" + idx[h].matricula + " y " + e.matricula + "); se usa el último");
      idx[h] = {
        hex: h, matricula: String(e.matricula).trim(), tipo: limpiar(e.tipo), modelo: limpiar(e.modelo),
        unidad: limpiar(e.unidad), indicativo: limpiar(e.indicativo)
      };
    });
    return { indice: idx, total: Object.keys(idx).length, errores: errores };
  }

  // ---------------------------------------------------------------
  // Normalización e interceptación
  // ---------------------------------------------------------------
  /** Fase de la aeronave: VUELO, RODAJE o ESTACIONADO */
  function clasificarFase(ac, aerodromos) {
    var gs = typeof ac.gs === "number" ? ac.gs : null;
    var enTierra = ac.alt_baro === "ground";
    var cerca = (typeof ac.lat === "number") ? aerodromoCercano(ac.lat, ac.lon, aerodromos) : null;
    // Muchas aeronaves no envían el bit de "en tierra". Si va muy lento y está
    // encima de un aeródromo, se considera en tierra (SKBO está a 8.360 ft, así
    // que la altitud absoluta sola no sirve).
    if (!enTierra && gs !== null && gs < GS_MAX_TIERRA_KT && cerca && cerca.dist <= DIST_MAX_AERO_NM) enTierra = true;
    if (!enTierra) return { fase: "VUELO", aerodromo: cerca && cerca.dist <= DIST_MAX_AERO_NM ? cerca : null };
    return { fase: gs !== null && gs >= GS_MIN_RODAJE_KT ? "RODAJE" : "ESTACIONADO", aerodromo: cerca && cerca.dist <= DIST_MAX_AERO_NM * 2 ? cerca : null };
  }

  /**
   * Toma una aeronave tal como la entrega la API (formato readsb/tar1090) y
   * devuelve un objeto normalizado. Si su hex está en el registro, la
   * matrícula, el modelo y la unidad del registro SIEMPRE ganan.
   */
  function interceptar(ac, registro, aerodromos) {
    var hex = normalizarHex(ac.hex);
    if (!hex || typeof ac.lat !== "number" || typeof ac.lon !== "number") return null;
    var reg = registro && registro[hex];
    var fase = clasificarFase(ac, aerodromos);
    var callsignApi = limpiar(ac.flight);
    return {
      hex: hex,
      flota: !!reg,
      matricula: reg ? reg.matricula : (limpiar(ac.r) || null),
      indicativo: (reg && reg.indicativo) || callsignApi,
      tipo: reg ? (reg.tipo || limpiar(ac.t)) : limpiar(ac.t),
      modelo: reg ? (reg.modelo || reg.tipo || limpiar(ac.desc) || limpiar(ac.t)) : (limpiar(ac.desc) || limpiar(ac.t)),
      unidad: reg ? reg.unidad : null,
      // Lo que entregó la API, para mostrar que venía censurado
      apiMatricula: limpiar(ac.r), apiIndicativo: callsignApi,
      lat: ac.lat, lon: ac.lon,
      altFt: typeof ac.alt_baro === "number" ? ac.alt_baro : (typeof ac.alt_geom === "number" ? ac.alt_geom : null),
      gs: typeof ac.gs === "number" ? Math.round(ac.gs) : null,
      rumbo: typeof ac.track === "number" ? ac.track : (typeof ac.true_heading === "number" ? ac.true_heading : (typeof ac.mag_heading === "number" ? ac.mag_heading : 0)),
      vs: typeof ac.baro_rate === "number" ? ac.baro_rate : (typeof ac.geom_rate === "number" ? ac.geom_rate : null),
      squawk: limpiar(ac.squawk),
      fase: fase.fase,
      aerodromo: fase.aerodromo,
      militar: !!(ac.dbFlags & 1),
      vistoSeg: typeof ac.seen_pos === "number" ? ac.seen_pos : (typeof ac.seen === "number" ? ac.seen : null),
      mlat: Array.isArray(ac.mlat) && ac.mlat.length > 0
    };
  }

  /** Une varias respuestas, quita duplicados (gana la posición más reciente) e intercepta */
  function procesarRespuestas(respuestas, registro, aerodromos) {
    var porHex = {};
    respuestas.forEach(function (r) {
      var lista = (r && (r.ac || r.aircraft)) || [];
      lista.forEach(function (ac) {
        var h = normalizarHex(ac.hex); if (!h) return;
        var visto = typeof ac.seen_pos === "number" ? ac.seen_pos : (ac.seen || 0);
        if (visto > SEG_MAX_SIN_SENAL) return;
        var prev = porHex[h];
        var vistoPrev = prev ? (typeof prev.seen_pos === "number" ? prev.seen_pos : (prev.seen || 0)) : Infinity;
        if (!prev || visto < vistoPrev) porHex[h] = ac;
      });
    });
    var salida = [];
    Object.keys(porHex).forEach(function (h) {
      var n = interceptar(porHex[h], registro, aerodromos);
      if (n) salida.push(n);
    });
    salida.sort(function (a, b) { return (b.flota - a.flota) || String(a.matricula || a.hex).localeCompare(String(b.matricula || b.hex)); });
    return salida;
  }

  // ---------------------------------------------------------------
  // Fuentes
  // ---------------------------------------------------------------
  function fuentesDirectas(hexes) {
    var lista = hexes.join(",");
    var c = CENTRO;
    return [
      { nombre: "airplanes.live", urls: [
        "https://api.airplanes.live/v2/point/" + c.lat + "/" + c.lon + "/" + c.radioNM
      ].concat(hexes.length ? ["https://api.airplanes.live/v2/hex/" + lista] : []) },
      { nombre: "adsb.lol", urls: [
        "https://api.adsb.lol/v2/point/" + c.lat + "/" + c.lon + "/" + c.radioNM
      ].concat(hexes.length ? ["https://api.adsb.lol/v2/icao/" + lista] : []) }
    ];
  }

  function obtenerJSON(url, ms, cabeceras) {
    var ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var t = ctl ? setTimeout(function () { ctl.abort(); }, ms) : null;
    return fetch(url, { cache: "no-store", headers: cabeceras || {}, signal: ctl ? ctl.signal : undefined })
      .then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      })
      .finally(function () { if (t) clearTimeout(t); });
  }
  function esperar(ms) { return new Promise(function (ok) { setTimeout(ok, ms); }); }

  /**
   * Consulta ADS-B en vivo.
   * @param {object} op { worker: "https://…workers.dev", token: "READ_TOKEN", hexes: ["0aca4e", …] }
   * @returns Promise<{ fuente, respuestas, intentos }>
   */
  function consultar(op) {
    op = op || {};
    var hexes = (op.hexes || []).map(normalizarHex).filter(Boolean).slice(0, 100);
    var intentos = [];
    var cadena = Promise.reject(new Error("inicio"));

    if (op.worker) {
      cadena = cadena.catch(function () {
        var u = op.worker.replace(/\/+$/, "") + "/api/adsb?hex=" + hexes.join(",") + (op.token ? "&token=" + encodeURIComponent(op.token) : "");
        return obtenerJSON(u, 15000).then(function (j) {
          if (j.error) throw new Error(j.error);
          return { fuente: "Worker → " + (j.fuente || "?"), respuestas: j.respuestas || [] };
        }).catch(function (e) { intentos.push("Worker: " + e.message); throw e; });
      });
    }
    fuentesDirectas(hexes).forEach(function (f) {
      cadena = cadena.catch(function () {
        var resp = [];
        // Las APIs públicas permiten ~1 consulta por segundo: se hacen en serie.
        return f.urls.reduce(function (p, u, i) {
          return p.then(function () { return i ? esperar(1100) : null; })
                  .then(function () { return obtenerJSON(u, 12000); })
                  .then(function (j) { resp.push(j); });
        }, Promise.resolve()).then(function () {
          return { fuente: f.nombre, respuestas: resp };
        }).catch(function (e) {
          intentos.push(f.nombre + ": " + (e.name === "TypeError" ? "bloqueado por CORS o sin conexión" : e.message));
          if (resp.length) return { fuente: f.nombre + " (parcial)", respuestas: resp };
          throw e;
        });
      });
    });
    return cadena.then(function (r) { r.intentos = intentos; return r; }, function () {
      var e = new Error("Ninguna fuente ADS-B respondió"); e.intentos = intentos; throw e;
    });
  }

  var API = {
    CENTRO: CENTRO,
    limpiar: limpiar,
    normalizarHex: normalizarHex,
    indexarRegistro: indexarRegistro,
    clasificarFase: clasificarFase,
    interceptar: interceptar,
    procesarRespuestas: procesarRespuestas,
    consultar: consultar
  };
  raiz.ADSBEJC = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
