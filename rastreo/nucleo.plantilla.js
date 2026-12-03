/* =====================================================================
   NÚCLEO DE RASTREO POR MENSAJES — S-3 BAAV1
   Código compartido por el mapa (navegador) y el Worker (servidor):
   - Catálogos de flota y aeródromos
   - Conversión de horas del mensaje a fecha/hora real (Colombia UTC-5)
   - Reglas de estado (despegue, posición, aterrizaje, novedad…)
   - Posición estimada por interpolación (tiempo transcurrido / velocidad)
   - Intérprete local de mensajes (modo "Este teléfono", sin servidor)
   ARCHIVO GENERADO por rastreo/construir.py a partir de esta plantilla.
   ===================================================================== */
(function (raiz) {
  "use strict";

  var FLOTA = /*__FLOTA__*/[];
  var AERODROMOS = /*__AERODROMOS__*/{};
  var VELOCIDAD_KT = { "B-350": 240, "B-200": 220, "C-90": 200, "TC-690": 245, "C-208B": 140, "AN-32": 230, "C-212": 160 };
  var MINUTOS_EXTRA_POR_TRAMO = 10;   // rodaje, ascenso y aproximación
  var MS_MIN = 60000;
  var OFFSET_COL_MS = -5 * 60 * MS_MIN; // Colombia no tiene horario de verano

  var TIPOS_EVENTO = ["DESPEGUE", "EN_RUTA_POSICION", "ETA_ACTUALIZADA", "ATERRIZAJE", "PROGRAMADO", "DEMORADO", "CANCELADO", "NOVEDAD", "OTRO"];
  var ESTADOS = ["EN_VUELO", "EN_TIERRA", "DESCONOCIDO"];

  // ---------------------------------------------------------------
  // Utilidades
  // ---------------------------------------------------------------
  function normalizar(s) {
    return String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().trim();
  }
  function pad(n) { return (n < 10 ? "0" : "") + n; }

  var MAPA_MATRICULAS = {};
  FLOTA.forEach(function (a) { MAPA_MATRICULAS[a.matricula.replace(/\D/g, "")] = a; });

  /** "EJC1101", "ejc 1101", "1101", "la 1101" → "EJC-1101" (solo si existe en la flota) */
  function normalizarMatricula(txt) {
    if (!txt) return null;
    var m = String(txt).match(/(\d{4})/);
    if (!m) return null;
    var a = MAPA_MATRICULAS[m[1]];
    return a ? a.matricula : null;
  }
  function aeronave(matricula) {
    var n = normalizarMatricula(matricula);
    return n ? MAPA_MATRICULAS[n.replace(/\D/g, "")] : null;
  }
  function icaoValido(icao) {
    var c = normalizar(icao);
    return AERODROMOS[c] ? c : null;
  }

  /** Fecha/hora local de Colombia en texto ISO con -05:00 */
  function isoColombia(ms) {
    var d = new Date(ms + OFFSET_COL_MS);
    return d.getUTCFullYear() + "-" + pad(d.getUTCMonth() + 1) + "-" + pad(d.getUTCDate()) + "T" +
      pad(d.getUTCHours()) + ":" + pad(d.getUTCMinutes()) + ":00-05:00";
  }

  /**
   * Convierte "HH:MM" (local o UTC) a milisegundos, eligiendo el día más
   * cercano a la hora del mensaje (soporta mensajes que cruzan medianoche).
   */
  function horaAMs(hhmm, zona, refMs) {
    if (!hhmm) return null;
    var m = String(hhmm).match(/^(\d{1,2})[:.hH]?(\d{2})$/);
    if (!m) return null;
    var h = parseInt(m[1], 10), mi = parseInt(m[2], 10);
    if (h > 23 || mi > 59) return null;
    var ref = new Date(refMs + (zona === "UTC" ? 0 : OFFSET_COL_MS));
    var base = Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate(), h, mi) - (zona === "UTC" ? 0 : OFFSET_COL_MS);
    var mejor = base, dif = Math.abs(base - refMs);
    [-1, 1].forEach(function (d) {
      var c = base + d * 24 * 60 * MS_MIN;
      if (Math.abs(c - refMs) < dif) { mejor = c; dif = Math.abs(c - refMs); }
    });
    return mejor;
  }

  // ---------------------------------------------------------------
  // Geometría
  // ---------------------------------------------------------------
  var R_NM = 3440.065;
  function rad(g) { return g * Math.PI / 180; }
  function grados(r) { return r * 180 / Math.PI; }
  function distanciaNM(lat1, lon1, lat2, lon2) {
    var dLat = rad(lat2 - lat1), dLon = rad(lon2 - lon1);
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R_NM * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }
  function rumbo(lat1, lon1, lat2, lon2) {
    var y = Math.sin(rad(lon2 - lon1)) * Math.cos(rad(lat2));
    var x = Math.cos(rad(lat1)) * Math.sin(rad(lat2)) - Math.sin(rad(lat1)) * Math.cos(rad(lat2)) * Math.cos(rad(lon2 - lon1));
    return (grados(Math.atan2(y, x)) + 360) % 360;
  }
  /** Punto intermedio sobre el círculo máximo (f entre 0 y 1) */
  function puntoIntermedio(lat1, lon1, lat2, lon2, f) {
    var p1 = rad(lat1), l1 = rad(lon1), p2 = rad(lat2), l2 = rad(lon2);
    var d = distanciaNM(lat1, lon1, lat2, lon2) / R_NM;
    if (d < 1e-9) return { lat: lat1, lon: lon1 };
    var A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
    var x = A * Math.cos(p1) * Math.cos(l1) + B * Math.cos(p2) * Math.cos(l2);
    var y = A * Math.cos(p1) * Math.sin(l1) + B * Math.cos(p2) * Math.sin(l2);
    var z = A * Math.sin(p1) + B * Math.sin(p2);
    return { lat: grados(Math.atan2(z, Math.sqrt(x * x + y * y))), lon: grados(Math.atan2(y, x)) };
  }

  function minutosVuelo(matricula, distNM) {
    var a = aeronave(matricula);
    var vel = (a && VELOCIDAD_KT[a.tipo]) || 200;
    return Math.round(distNM / vel * 60 + MINUTOS_EXTRA_POR_TRAMO);
  }

  /**
   * Posición estimada de un vuelo en curso.
   * Usa la ETA reportada si existe; si no, la velocidad crucero del tipo.
   * El "ancla" es el último punto conocido (origen o posición reportada).
   */
  function posicionEstimada(v, ahoraMs) {
    if (!v || v.estado !== "EN_VUELO" || !v.ancla) return null;
    var dest = v.destino && AERODROMOS[v.destino];
    var ancla = v.ancla;
    var t0 = Date.parse(ancla.t);
    if (!dest) {
      return { lat: ancla.lat, lon: ancla.lon, fraccion: null, etaMs: null, etaFuente: null, rumbo: null, sinDestino: true, minutosDesdeAncla: Math.round((ahoraMs - t0) / MS_MIN) };
    }
    var dist = distanciaNM(ancla.lat, ancla.lon, dest.lat, dest.lon);
    var etaMs = v.eta ? Date.parse(v.eta) : null;
    var etaFuente = "reportada";
    if (!etaMs || etaMs <= t0) { etaMs = t0 + minutosVuelo(v.matricula, dist) * MS_MIN; etaFuente = "estimada"; }
    var f = (ahoraMs - t0) / (etaMs - t0);
    var fr = Math.max(0, Math.min(1, f));
    var p = puntoIntermedio(ancla.lat, ancla.lon, dest.lat, dest.lon, fr);
    return {
      lat: p.lat, lon: p.lon, fraccion: fr, etaMs: etaMs, etaFuente: etaFuente,
      rumbo: rumbo(ancla.lat, ancla.lon, dest.lat, dest.lon),
      distanciaTotalNM: Math.round(dist), restanteNM: Math.round(dist * (1 - fr)),
      atrasadoMin: f > 1 ? Math.round((ahoraMs - etaMs) / MS_MIN) : 0
    };
  }

  // ---------------------------------------------------------------
  // Reglas de estado: aplica los eventos interpretados al estado global
  // ---------------------------------------------------------------
  function estadoVacio() { return { vuelos: {}, eventos: [], actualizado: null, version: 1 }; }

  function puntoDe(icao, latlon) {
    if (icao && AERODROMOS[icao]) return { lat: AERODROMOS[icao].lat, lon: AERODROMOS[icao].lon, icao: icao };
    if (latlon && typeof latlon.lat === "number" && typeof latlon.lon === "number" &&
        latlon.lat > -5 && latlon.lat < 14 && latlon.lon > -83 && latlon.lon < -66) return { lat: latlon.lat, lon: latlon.lon, icao: null };
    return null;
  }

  /**
   * @param estado   estado actual (se modifica y se devuelve)
   * @param salida   salida del intérprete (Claude o local): {es_operativo, eventos[], ambiguedades[]}
   * @param ctx      {refMs: hora del mensaje, texto, fuente, id}
   */
  function aplicarEventos(estado, salida, ctx) {
    estado = estado || estadoVacio();
    var refMs = ctx.refMs || Date.now();
    var aplicados = [];
    if (!salida || !salida.es_operativo || !Array.isArray(salida.eventos)) {
      estado.actualizado = isoColombia(Date.now());
      return { estado: estado, aplicados: aplicados };
    }

    salida.eventos.forEach(function (e) {
      var mat = normalizarMatricula(e.matricula);
      var registro = {
        t: isoColombia(refMs), id: ctx.id || null, fuente: ctx.fuente || "manual",
        matricula: mat, tipo: e.tipo_evento, estado: e.estado || "DESCONOCIDO",
        origen: icaoValido(e.origen_icao), destino: icaoValido(e.destino_icao),
        confianza: typeof e.confianza === "number" ? e.confianza : null,
        novedad: e.novedad || null, texto: (e.texto_fuente || ctx.texto || "").slice(0, 400), aplicado: false, motivo: null
      };

      if (!mat) { registro.motivo = "Aeronave no identificada o fuera de la flota"; estado.eventos.unshift(registro); aplicados.push(registro); return; }
      if (registro.confianza !== null && registro.confianza < 0.5) { registro.motivo = "Confianza baja: requiere verificación"; estado.eventos.unshift(registro); aplicados.push(registro); return; }

      var v = estado.vuelos[mat] || { matricula: mat, estado: "DESCONOCIDO" };
      var zona = e.zona_horaria === "UTC" ? "UTC" : "LOCAL";
      var tSalida = horaAMs(e.hora_salida, zona, refMs);
      var tLlegada = horaAMs(e.hora_llegada, zona, refMs);
      var tEta = horaAMs(e.eta, zona, refMs);
      var pos = e.posicion_reportada ? puntoDe(icaoValido(e.posicion_reportada.icao), e.posicion_reportada) : null;

      switch (e.tipo_evento) {
        case "DESPEGUE": {
          var origen = registro.origen || (v.estado === "EN_TIERRA" ? v.ubicacion : null) || null;
          var t = tSalida || refMs;
          v.estado = "EN_VUELO";
          v.origen = origen;
          v.destino = registro.destino || null;
          v.salida = isoColombia(t);
          v.eta = tEta ? isoColombia(tEta) : null;
          v.ancla = origen ? { lat: AERODROMOS[origen].lat, lon: AERODROMOS[origen].lon, t: v.salida, icao: origen } : null;
          v.ubicacion = null; v.llegada = null;
          if (!origen) registro.motivo = "Despegue sin aeródromo de origen reconocido: no se puede ubicar en el mapa";
          break;
        }
        case "EN_RUTA_POSICION": {
          v.estado = "EN_VUELO";
          if (registro.destino) v.destino = registro.destino;
          if (registro.origen && !v.origen) v.origen = registro.origen;
          if (pos) v.ancla = { lat: pos.lat, lon: pos.lon, t: isoColombia(tSalida || refMs), icao: pos.icao, reportada: true, descripcion: (e.posicion_reportada && e.posicion_reportada.descripcion) || null };
          if (tEta) v.eta = isoColombia(tEta);
          if (!v.salida) v.salida = isoColombia(refMs);
          break;
        }
        case "ETA_ACTUALIZADA": {
          if (tEta) v.eta = isoColombia(tEta);
          if (registro.destino) v.destino = registro.destino;
          break;
        }
        case "ATERRIZAJE": {
          v.estado = "EN_TIERRA";
          v.ubicacion = registro.destino || (pos && pos.icao) || v.destino || null;
          v.llegada = isoColombia(tLlegada || refMs);
          v.ancla = null; v.eta = null;
          break;
        }
        case "PROGRAMADO": {
          if (v.estado !== "EN_VUELO") v.estado = "EN_TIERRA";
          v.plan = { origen: registro.origen, destino: registro.destino, salida: tSalida ? isoColombia(tSalida) : null };
          if (registro.origen && v.estado === "EN_TIERRA" && !v.ubicacion) v.ubicacion = registro.origen;
          break;
        }
        case "DEMORADO": {
          if (v.plan && tSalida) v.plan.salida = isoColombia(tSalida);
          break;
        }
        case "CANCELADO": {
          v.plan = null;
          if (v.estado !== "EN_VUELO") v.estado = "EN_TIERRA";
          break;
        }
        default: {
          if (e.estado === "EN_TIERRA" && v.estado !== "EN_TIERRA") {
            v.estado = "EN_TIERRA"; v.ancla = null;
            v.ubicacion = registro.origen || registro.destino || (pos && pos.icao) || v.ubicacion || null;
          }
        }
      }
      if (registro.novedad) v.novedad = registro.novedad;
      else if (e.tipo_evento === "DESPEGUE" || e.tipo_evento === "ATERRIZAJE") v.novedad = null;
      v.actualizado = isoColombia(refMs);
      v.ultimoMensaje = registro.texto;
      v.fuente = registro.fuente;
      estado.vuelos[mat] = v;
      registro.aplicado = true;
      estado.eventos.unshift(registro);
      aplicados.push(registro);
    });

    estado.eventos = estado.eventos.slice(0, 150);
    estado.actualizado = isoColombia(Date.now());
    return { estado: estado, aplicados: aplicados };
  }

  // ---------------------------------------------------------------
  // Intérprete LOCAL (modo "Este teléfono", sin servidor): reglas simples.
  // En producción lo reemplaza Claude, que entiende redacción libre.
  // ---------------------------------------------------------------
  var NOMBRES_A_ICAO = [];
  Object.keys(AERODROMOS).forEach(function (c) {
    NOMBRES_A_ICAO.push({ n: normalizar(AERODROMOS[c].nombre), c: c });
  });
  NOMBRES_A_ICAO.push({ n: "EL DORADO", c: "SKBO" }, { n: "CATAM", c: "SKBO" }, { n: "BOGOTA", c: "SKBO" });
  NOMBRES_A_ICAO.sort(function (a, b) { return b.n.length - a.n.length; });

  function buscarAerodromos(textoNorm) {
    var hallados = [];
    var re = /\bSK[A-Z]{2}\b/g, m;
    while ((m = re.exec(textoNorm))) if (AERODROMOS[m[0]]) hallados.push({ c: m[0], i: m.index });
    NOMBRES_A_ICAO.forEach(function (x) {
      var i = textoNorm.indexOf(x.n);
      if (i !== -1 && !hallados.some(function (h) { return i >= h.i && i < h.i + 4; })) hallados.push({ c: x.c, i: i });
    });
    hallados.sort(function (a, b) { return a.i - b.i; });
    var vistos = {};
    return hallados.filter(function (h) { if (vistos[h.c + h.i]) return false; vistos[h.c + h.i] = 1; return true; });
  }

  function interpretarLocal(texto) {
    var lineas = String(texto || "").split(/\n+|(?<=\.)\s+(?=EJC|\d{4}\b)/i).map(function (s) { return s.trim(); }).filter(Boolean);
    var eventos = [];
    lineas.forEach(function (lin) {
      var t = normalizar(lin);
      var mats = [];
      var re = /(?:EJC[\s-]?)?\b(11\d{2})\b/g, m;
      while ((m = re.exec(t))) { var n = normalizarMatricula(m[1]); if (n && mats.indexOf(n) === -1) mats.push(n); }
      if (!mats.length) return;

      var tipo = "NOVEDAD", estado = "DESCONOCIDO";
      if (/DESPEG|DECOL|AIRBORNE|SALIO|SALIDA DE|EN VUELO|AL AIRE/.test(t)) { tipo = "DESPEGUE"; estado = "EN_VUELO"; }
      if (/ATERRIZ|LLEGO|LLEGADA A|EN TIERRA|ON BLOCK|EN PLATAFORMA|CORTE DE MOTORES|APAGADO/.test(t)) { tipo = "ATERRIZAJE"; estado = "EN_TIERRA"; }
      if (/\bSOBRE\b|PASANDO|POSICION|NOTIFICA|REPORTA .* (SOBRE|PASANDO)/.test(t) && tipo === "NOVEDAD") { tipo = "EN_RUTA_POSICION"; estado = "EN_VUELO"; }
      if (/CANCEL/.test(t)) { tipo = "CANCELADO"; estado = "EN_TIERRA"; }
      else if (/DEMOR|RETRAS|APLAZ/.test(t)) tipo = "DEMORADO";
      else if (/PROGRAMAD|SALDRA|PLAN DE VUELO/.test(t) && tipo === "NOVEDAD") tipo = "PROGRAMADO";

      var zona = /\d\s?Z\b|ZULU|UTC/.test(t) ? "UTC" : "LOCAL";
      var horas = [];
      var rh = /\b([01]?\d|2[0-3])[:.H]?([0-5]\d)\s?(?:Z|L|HRS?|HORAS)?\b/g, mh;
      while ((mh = rh.exec(t))) { if (/^11\d{2}$/.test(mh[0].replace(/\D/g, "")) && mats.some(function (x) { return x.indexOf(mh[0].replace(/\D/g, "")) !== -1; })) continue; horas.push({ h: pad(parseInt(mh[1], 10)) + ":" + mh[2], i: mh.index }); }
      var etaM = t.match(/(?:ETA|ESTIMA(?:NDO|DO)?|ESTIMADA?|LLEGADA ESTIMADA)\D{0,28}([01]?\d|2[0-3])[:.H]?([0-5]\d)/);
      var eta = etaM ? pad(parseInt(etaM[1], 10)) + ":" + etaM[2] : null;
      var horaEvento = horas.length ? horas[0].h : null;
      if (eta && horaEvento === eta) horaEvento = horas.length > 1 ? horas[1].h : null;

      var aes = buscarAerodromos(t);
      var origen = null, destino = null, posicion = null;
      var idxDest = t.search(/DESTINO|HACIA|RUMBO A|CON DESTINO|ESTIMANDO|PARA\s|➔|->|\bA\s+SK/);
      aes.forEach(function (a) {
        if (idxDest !== -1 && a.i > idxDest && !destino) destino = a.c;
      });
      if (tipo === "DESPEGUE") {
        var antes = aes.filter(function (a) { return idxDest === -1 || a.i < idxDest; });
        origen = antes.length ? antes[0].c : null;
        if (!destino && aes.length > 1) destino = aes[aes.length - 1].c;
        if (origen === destino) destino = null;
      } else if (tipo === "ATERRIZAJE") {
        destino = destino || (aes.length ? aes[aes.length - 1].c : null);
      } else if (tipo === "EN_RUTA_POSICION") {
        var sobre = t.search(/SOBRE|PASANDO|POSICION/);
        var cand = aes.filter(function (a) { return a.i > sobre && a.c !== destino; });
        posicion = cand.length ? { icao: cand[0].c, lat: null, lon: null, descripcion: null } : null;
      } else if (aes.length) {
        origen = aes[0].c; destino = aes.length > 1 ? aes[aes.length - 1].c : null;
      }
      var paxM = t.match(/(\d{1,2})\s*PAX|PAX\D{0,3}(\d{1,2})/);

      mats.forEach(function (mat) {
        eventos.push({
          matricula: mat, indicativo: null, tipo_evento: tipo, estado: estado,
          origen_icao: origen, destino_icao: destino,
          hora_salida: tipo === "DESPEGUE" || tipo === "PROGRAMADO" || tipo === "DEMORADO" || tipo === "EN_RUTA_POSICION" ? horaEvento : null,
          hora_llegada: tipo === "ATERRIZAJE" ? horaEvento : null,
          eta: eta, zona_horaria: zona, hora_inferida: !horaEvento,
          posicion_reportada: posicion, pax: paxM ? parseInt(paxM[1] || paxM[2], 10) : null,
          novedad: tipo === "NOVEDAD" || tipo === "DEMORADO" || tipo === "CANCELADO" ? lin.slice(0, 160) : null,
          confianza: 0.7, texto_fuente: lin
        });
      });
    });
    return { es_operativo: eventos.length > 0, eventos: eventos, ambiguedades: [] };
  }


  // ---------------------------------------------------------------
  // ADS-B: FILTRO ESTRICTO POR ICAO24 + SOBRESCRITURA DE "N/A"
  // Solo pasan los hex de rastreo/flota-autorizada.json. Cualquier
  // valor vacío o del tipo "N/A", "No aplica", "BLOCKED"… se reemplaza
  // con los datos internos (matrícula, serie, unidad, indicativo).
  // ---------------------------------------------------------------
  var POR_HEX = {};
  FLOTA.forEach(function (a) { if (a.hex) POR_HEX[a.hex.toLowerCase()] = a; });
  var HEX_AUTORIZADOS = Object.keys(POR_HEX);
  var VALOR_NULO = /^(n\s*\/\s*a|na|no\s+aplica|no\s+disponible|not\s+available|unknown|desconocid[oa]|blocked|bloquead[oa]|restricted|restringid[oa]|private|privad[oa]|none|null|undefined|sin\s+datos|-+|\?+|0{6})$/i;

  function esValorNulo(v) {
    if (v === null || v === undefined) return true;
    var s = String(v).trim();
    return s === "" || VALOR_NULO.test(s);
  }
  /** ICAO24 válido de 6 dígitos hex. Las direcciones no ICAO (TIS-B "~xxxxxx") se rechazan. */
  function hexNormalizado(h) {
    var s = String(h == null ? "" : h).trim().toLowerCase();
    if (s.charAt(0) === "~") return null;
    return /^[0-9a-f]{6}$/.test(s) ? s : null;
  }
  function esHexAutorizado(h) { var x = hexNormalizado(h); return !!(x && POR_HEX[x]); }
  function primero(obj, claves) {
    for (var i = 0; i < claves.length; i++) if (obj[claves[i]] !== undefined && obj[claves[i]] !== null && obj[claves[i]] !== "") return obj[claves[i]];
    return null;
  }
  function numero(v) { var n = Number(v); return v === null || v === undefined || v === "" || isNaN(n) ? null : n; }

  /**
   * Convierte un registro de cualquier fuente (ADS-B v2 de adsb.lol / airplanes.live /
   * adsb.fi / ADS-B Exchange, vector de OpenSky o un objeto con campos tipo reg/type/callsign)
   * a un formato único, SOLO si su ICAO24 está autorizado. Devuelve null en caso contrario.
   */
  function enriquecerADSB(crudo, fuente) {
    if (!crudo) return null;
    var r = crudo;
    if (Array.isArray(crudo)) { // OpenSky state vector
      r = { hex: crudo[0], flight: crudo[1], lon: crudo[5], lat: crudo[6], alt_baro: crudo[8] ? "ground" : (crudo[7] != null ? crudo[7] * 3.28084 : null),
            gs: crudo[9] != null ? crudo[9] * 1.94384 : null, track: crudo[10], baro_rate: crudo[11] != null ? crudo[11] * 196.85 : null, squawk: crudo[14], seen: crudo[4] ? Math.max(0, Date.now() / 1000 - crudo[4]) : null };
    }
    var hex = hexNormalizado(primero(r, ["hex", "icao24", "icao", "mode_s", "modeS", "hex_ident", "addr"]));
    if (!hex) return null;
    var a = POR_HEX[hex], coincidencia = "icao24";
    if (!a) {
      // Segunda vía, también estricta: el indicativo transmitido es EXACTAMENTE una matrícula
      // de la lista (EJC1124, EJC-1124). Cubre aeronaves cuyo ICAO24 en la tabla no coincide.
      var csCrudo = String(primero(r, ["flight", "callsign", "call_sign", "cs"]) || "").trim().toUpperCase();
      var m = csCrudo.match(/^EJC-?(\d{4})$/);
      var cand = m ? MAPA_MATRICULAS[m[1]] : null;
      if (!cand || !cand.hex) return null;             // FILTRO ESTRICTO: ni código ni matrícula
      a = cand; coincidencia = "indicativo";
    }

    var regFuente = primero(r, ["r", "reg", "registration", "matricula"]);
    var tipoFuente = primero(r, ["t", "type", "aircraft_type", "typecode", "ac_type"]);
    var csFuente = primero(r, ["flight", "callsign", "call_sign", "cs"]);
    var opFuente = primero(r, ["ownOp", "operator", "airline", "op"]);
    var altRaw = primero(r, ["alt_baro", "alt", "altitude", "baro_altitude"]);
    var enTierra = altRaw === "ground" || r.on_ground === true || r.gnd === true || r.ground === true;
    var reemplazados = [];
    function interno(campo, valorFuente, valorInterno) {
      if (esValorNulo(valorFuente)) { if (valorInterno) reemplazados.push({ campo: campo, fuente: valorFuente == null ? "" : String(valorFuente), interno: valorInterno }); return valorInterno; }
      return String(valorFuente).trim();
    }
    if (esValorNulo(regFuente)) reemplazados.push({ campo: "Matrícula", fuente: regFuente == null ? "" : String(regFuente), interno: a.matricula });
    var lat = numero(primero(r, ["lat", "latitude"])), lon = numero(primero(r, ["lon", "lng", "longitude"]));
    if ((lat === null || lon === null) && r.lastPosition) { lat = numero(r.lastPosition.lat); lon = numero(r.lastPosition.lon); }

    return {
      hex: hex.toUpperCase(),
      hexTabla: a.hex ? a.hex.toUpperCase() : null,
      coincidencia: coincidencia,                                   // "icao24" o "indicativo"
      hexDistinto: !!(a.hex && a.hex.toLowerCase() !== hex),        // el avión transmite otro código
      matricula: a.matricula,                                       // la base interna manda siempre
      registroFuente: esValorNulo(regFuente) ? null : String(regFuente).trim(),
      serie: interno("Tipo", tipoFuente, a.serie || a.modelo),
      modelo: a.modeloRadar || a.modelo,
      callsign: interno("Indicativo", csFuente, a.callsign || a.matricula.replace("-", "")),
      unidad: interno("Operador / unidad", opFuente, a.unidad ? "Ejército Nacional · " + a.unidad : "Ejército Nacional de Colombia"),
      lat: lat, lon: lon,
      altitudFt: enTierra ? 0 : (numero(altRaw) !== null ? Math.round(numero(altRaw)) : null),
      enTierra: !!enTierra,
      velocidadKt: numero(primero(r, ["gs", "gspeed", "ground_speed", "speed", "velocity"])),
      rumbo: numero(primero(r, ["track", "true_heading", "heading", "trak"])),
      vsFpm: numero(primero(r, ["baro_rate", "geom_rate", "vspeed", "vertical_rate"])),
      squawk: esValorNulo(primero(r, ["squawk", "sqk"])) ? null : String(primero(r, ["squawk", "sqk"])),
      emergencia: r.emergency && r.emergency !== "none" ? String(r.emergency) : null,
      segundosDesdeContacto: numero(primero(r, ["seen_pos", "seen", "age"])),
      mlat: Array.isArray(r.mlat) ? r.mlat.length > 0 : !!r.mlat,
      fuente: fuente || primero(r, ["fuente", "source", "src"]) || "ADS-B",
      reemplazados: reemplazados
    };
  }

  /** ¿Un registro ya enriquecido pertenece a la flota autorizada? (doble validación) */
  function esRegistroAutorizado(x) {
    if (!x) return false;
    if (esHexAutorizado(x.hex)) return true;
    var n = normalizarMatricula(x.matricula);
    var cs = String(x.callsign || "").toUpperCase().replace(/[\s-]/g, "");
    return !!(n && x.coincidencia === "indicativo" && cs === n.replace("-", "") && aeronave(n) && aeronave(n).hex);
  }

  /** Aplica el filtro estricto a una lista; devuelve aceptadas y cuántas se descartaron. */
  function filtrarADSB(lista, fuente) {
    var aceptadas = [], descartadas = 0, vistos = {};
    (lista || []).forEach(function (x) {
      var e = enriquecerADSB(x, fuente);
      if (!e) { descartadas++; return; }
      if (vistos[e.matricula]) return;
      vistos[e.matricula] = 1;
      aceptadas.push(e);
    });
    return { aeronaves: aceptadas, descartadas: descartadas };
  }

  var api = {
    FLOTA: FLOTA, AERODROMOS: AERODROMOS, VELOCIDAD_KT: VELOCIDAD_KT, TIPOS_EVENTO: TIPOS_EVENTO, ESTADOS: ESTADOS,
    normalizarMatricula: normalizarMatricula, aeronave: aeronave, icaoValido: icaoValido,
    isoColombia: isoColombia, horaAMs: horaAMs, distanciaNM: distanciaNM, puntoIntermedio: puntoIntermedio,
    minutosVuelo: minutosVuelo, posicionEstimada: posicionEstimada,
    estadoVacio: estadoVacio, aplicarEventos: aplicarEventos, interpretarLocal: interpretarLocal,
    HEX_AUTORIZADOS: HEX_AUTORIZADOS, esValorNulo: esValorNulo, hexNormalizado: hexNormalizado,
    esHexAutorizado: esHexAutorizado, enriquecerADSB: enriquecerADSB, filtrarADSB: filtrarADSB,
    esRegistroAutorizado: esRegistroAutorizado
  };
  raiz.RastreoNucleo = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : (typeof self !== "undefined" ? self : this));
