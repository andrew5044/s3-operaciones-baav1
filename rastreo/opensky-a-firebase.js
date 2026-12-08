#!/usr/bin/env node
/* =====================================================================
   Flightradar24 (opcional) + adsb.fi + OpenSky Network → filtro estricto de la flota → Firebase
   Corre en GitHub Actions (.github/workflows/rastreo-adsb.yml) en un ciclo
   de hasta ~5 h 40 min; el horario lo vuelve a lanzar.
   - Consulta adsb.fi por los ICAO24 de la flota (sin censura, todo el país) y los
     estados ADS-B de OpenSky sobre Colombia (incluye aeronaves en tierra).
   - Deja pasar SOLO la flota autorizada: ICAO24 exacto, o indicativo
     igual a una matrícula de la lista (nucleo.filtrarADSB).
   - Escribe en Firebase /radar_adsb: lo visto ahora + la última posición
     conocida de cada aeronave.
   Variables de entorno (secretos opcionales del repositorio):
     OPENSKY_CLIENT_ID / OPENSKY_CLIENT_SECRET  cuenta gratuita de OpenSky (más consultas)
     FR24_API_TOKEN    token de PRODUCCIÓN de la API de Flightradar24 (activa esa fuente)
     FR24_INTERVALO_MIN minutos entre consultas a Flightradar24 (por defecto 5; cada una gasta créditos)
     FIREBASE_URL      por defecto la base de la app
     INTERVALO_S       segundos entre consultas (90 con cuenta; 660 sin cuenta: 400 créditos/día, 3 por consulta)
     DURACION_MIN      minutos que dura el ciclo (por defecto 340)
   ===================================================================== */
"use strict";
const path = require("path");
const N = require(path.join(__dirname, "nucleo.js"));

const FIREBASE = (process.env.FIREBASE_URL || "https://baav1-d1225-default-rtdb.firebaseio.com").replace(/\/+$/, "");
const CON_CUENTA = !!(process.env.OPENSKY_CLIENT_ID && process.env.OPENSKY_CLIENT_SECRET);
// Dos zonas: la central (≤25 grados² = 1 crédito) se consulta seguido; todo el país (3 créditos) cada N ciclos.
//   Sin cuenta (400 créditos/día): cada 4 min, país cada 6.º ciclo  → ~330 créditos/día
//   Con cuenta (4.000/día):        cada 60 s, país cada 3.er ciclo   → ~2.400 créditos/día
const INTERVALO_S = Number(process.env.INTERVALO_S) || (CON_CUENTA ? 60 : 240);
const CADA_PAIS = CON_CUENTA ? 3 : 6;
// adsb.fi (gratis, 1 consulta/s) se consulta cada CICLO_S; OpenSky solo cada INTERVALO_S por sus créditos
const CICLO_S = Number(process.env.CICLO_S) || 20;
const RASTRO_MS = 3 * 3600000, RASTRO_MAX = 600;   // trayectorias: últimas 3 h, hasta 600 puntos por aeronave
const MAX_EDAD_MS = 2 * 3600000;        // no se guarda ni se muestra nada visto hace más de 2 h
const VIVO_MS = 15 * 60000;             // visto en los últimos 15 min = en vivo
const DURACION_MS = (Number(process.env.DURACION_MIN) || 340) * 60000;
const ZONA = "lamin=-4.5&lomin=-80&lamax=13.5&lomax=-66.5";   // Colombia (incluye San Andrés)
const ZONA_CENTRAL = "lamin=2.6&lomin=-76.5&lamax=7.5&lomax=-71.5";   // Bogotá, Villavicencio, Yopal, Tolima, Huila norte (24,5 grados²)
const URL_PAIS = "https://opensky-network.org/api/states/all?" + ZONA;
const URL_CENTRAL = "https://opensky-network.org/api/states/all?" + ZONA_CENTRAL;
let numCiclo = 0;
const URL_TOKEN = "https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token";

let token = null, tokenVence = 0;
const dormir = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function obtenerToken() {
  if (!CON_CUENTA) return null;
  if (token && Date.now() < tokenVence - 60000) return token;
  const r = await fetch(URL_TOKEN, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: process.env.OPENSKY_CLIENT_ID, client_secret: process.env.OPENSKY_CLIENT_SECRET })
  });
  if (!r.ok) { log("No se pudo obtener el token de OpenSky:", r.status, "→ se sigue sin cuenta"); return null; }
  const j = await r.json();
  token = j.access_token; tokenVence = Date.now() + (j.expires_in || 1800) * 1000;
  return token;
}

async function leerUltimos() {
  try {
    const r = await fetch(FIREBASE + "/radar_adsb/ultimos.json");
    return r.ok ? (await r.json()) || {} : {};
  } catch (e) { return {}; }
}

// adsb.fi: red comunitaria SIN censura (no aplica filtros LADD/militares). Se consulta por
// los ICAO24 de la flota, así que encuentra cada aeronave en cualquier parte del país
// (OpenSky casi no tiene receptores en Colombia y la zona central deja fuera el norte).
// Límite público: 1 consulta/s; aquí se hace 1 por ciclo.
const URL_ADSBFI = "https://opendata.adsb.fi/api/v2/hex/" + N.HEX_AUTORIZADOS.join(",");
// Aeronaves que adsb.fi marca como militares (todo el mundo); se dejan solo las de Colombia
const URL_ADSBFI_MIL = "https://opendata.adsb.fi/api/v2/mil";

// ---- Flightradar24 API (de pago, opcional) ------------------------------------------
// Se activa con el secreto del repositorio FR24_API_TOKEN. Consulta las posiciones en vivo
// de los TIPOS de aeronave de la flota sobre Colombia; cada registro pasa por el mismo
// filtro estricto (ICAO24 o indicativo de la flota). Los que vienen SIN matrícula y no son
// de la flota van a la capa "Otros militares". Cada consulta gasta créditos: por defecto
// se hace cada FR24_INTERVALO_MIN minutos (5).
const FR24_TOKEN = process.env.FR24_API_TOKEN || "";
const FR24_INTERVALO_MS = (Number(process.env.FR24_INTERVALO_MIN) || 5) * 60000;
const FR24_TIPOS = (process.env.FR24_TIPOS || "AN32,AC90,AC95,B350,BE20,BE9L,C208,C212").split(",").map(t => t.trim()).filter(Boolean);
const URL_FR24 = "https://fr24api.flightradar24.com/api/live/flight-positions/full?bounds=13.5,-4.5,-80,-66.5&aircraft=" + FR24_TIPOS.join(",");
let fr24Ultima = 0, fr24Estado = null;

// ---- Otros militares / Fuerza Pública (capa aparte de la flota) ----------------------
// Criterio: marcada como militar por adsb.fi (dbFlags bit 1), o indicativo/matrícula de la
// Fuerza Pública colombiana (FAC, EJC, ARC, PNC). Las de la flota autorizada se excluyen:
// ya salen en su propia capa con su matrícula interna.
const CAJA_COLOMBIA = { latMin: -4.5, latMax: 13.5, lonMin: -80, lonMax: -66.5 };
const PREFIJO_FUERZA_PUBLICA = /^(FAC|EJC|ARC|PNC)[- ]?\d/i;
const MIL_VIGENTE_MS = 15 * 60000;
// "N" suelto es un relleno frecuente de los transpondedores militares, no un indicativo
const limpio = v => { const t = String(v == null ? "" : v).trim(); return !t || /^N$/i.test(t) || N.esValorNulo(t) ? null : t; };
const enColombia = (lat, lon) => typeof lat === "number" && typeof lon === "number" &&
  lat >= CAJA_COLOMBIA.latMin && lat <= CAJA_COLOMBIA.latMax && lon >= CAJA_COLOMBIA.lonMin && lon <= CAJA_COLOMBIA.lonMax;

/** Normaliza un registro de adsb.fi (formato readsb) o un vector de OpenSky. Devuelve null si no es militar. */
function militarDe(crudo, fuente, ahora) {
  let r = crudo;
  if (Array.isArray(crudo)) {   // vector de estado de OpenSky
    r = { hex: crudo[0], flight: crudo[1], lon: crudo[5], lat: crudo[6], alt_baro: crudo[8] ? "ground" : (crudo[7] != null ? crudo[7] * 3.28084 : null),
          gs: crudo[9] != null ? crudo[9] * 1.94384 : null, track: crudo[10], squawk: crudo[14], seen: crudo[4] ? Math.max(0, ahora / 1000 - crudo[4]) : 0 };
  }
  const hex = N.hexNormalizado(r.hex);
  if (!hex || N.esHexAutorizado(hex) || !enColombia(r.lat, r.lon)) return null;
  const cs = limpio(r.flight), reg = limpio(r.r);
  const marcada = (Number(r.dbFlags) & 1) === 1;
  const prefijo = [cs, reg].some(v => v && PREFIJO_FUERZA_PUBLICA.test(v.replace(/\s+/g, "")));
  if (!marcada && !prefijo) return null;
  // Una flota con otro hex pero indicativo EJC de la lista ya la toma filtrarADSB: no se duplica
  if (N.filtrarADSB([r], fuente).aeronaves.length) return null;
  const enTierra = r.alt_baro === "ground";
  const visto = ahora - (Number(r.seen_pos ?? r.seen) || 0) * 1000;
  return {
    hex: hex.toUpperCase(), callsign: cs, matricula: reg, tipo: limpio(r.t), descripcion: limpio(r.desc), operador: limpio(r.ownOp),
    lat: r.lat, lon: r.lon, enTierra,
    altitudFt: enTierra ? 0 : (typeof r.alt_baro === "number" ? Math.round(r.alt_baro) : null),
    velocidadKt: typeof r.gs === "number" ? Math.round(r.gs) : null,
    rumbo: typeof r.track === "number" ? r.track : null,
    squawk: limpio(r.squawk), vistoMs: visto, fuente,
    motivo: marcada ? "militar (adsb.fi)" : "indicativo Fuerza Pública"
  };
}
const militares = {};   // por hex, se conserva 15 min tras la última señal

// ---- Todo el tráfico (capa "Todo el tráfico" de la app, con filtro) -------------------
// adsb.fi por zonas circulares (máx. 250 NM), una zona por ciclo para respetar 1 consulta/s,
// más los vectores de OpenSky. Se excluyen la flota y los militares (tienen su propia capa).
const ZONAS_TRAFICO = [[4.6, -74.1], [10.2, -75.0], [6.8, -76.6], [2.0, -76.8], [3.5, -71.0], [7.2, -71.5], [12.5, -81.7]];
let zonaTrafico = 0;
const trafico = {};
const TRAFICO_VIGENTE_MS = 6 * 60000;   // > intervalo de OpenSky (4 min sin cuenta) para que no parpadeen
function traficoDe(r, fuente, ahora) {
  if (Array.isArray(r)) r = { hex: r[0], flight: r[1], lon: r[5], lat: r[6], alt_baro: r[8] ? "ground" : (r[7] != null ? r[7] * 3.28084 : null),
    gs: r[9] != null ? r[9] * 1.94384 : null, track: r[10], seen: r[4] ? Math.max(0, ahora / 1000 - r[4]) : 0 };
  const hex = N.hexNormalizado(r.hex);
  if (!hex || N.esHexAutorizado(hex) || typeof r.lat !== "number" || typeof r.lon !== "number") return null;
  if (!enColombia(r.lat, r.lon) && !(r.lat > 11.5 && r.lat < 13.8 && r.lon > -82 && r.lon < -80)) return null;   // + San Andrés
  if (N.filtrarADSB([r], fuente).aeronaves.length) return null;
  const tierra = r.alt_baro === "ground";
  return [hex.toUpperCase(), limpio(r.flight), limpio(r.r), limpio(r.t), +r.lat.toFixed(4), +r.lon.toFixed(4),
    tierra ? 0 : (typeof r.alt_baro === "number" ? Math.round(r.alt_baro) : null), typeof r.gs === "number" ? Math.round(r.gs) : null,
    typeof r.track === "number" ? Math.round(r.track) : null, tierra ? 1 : 0, Math.round(ahora - (Number(r.seen_pos ?? r.seen) || 0) * 1000), fuente === "adsb.fi" ? "A" : "O"];
}
async function consultarTraficoZona() {
  await dormir(2300);   // después de /hex y /mil: sigue 1 consulta por segundo
  const [la, lo] = ZONAS_TRAFICO[zonaTrafico++ % ZONAS_TRAFICO.length];
  const cab = { headers: { "User-Agent": "s3-baav1-radar", "Accept": "application/json" } };
  // adsb.fi y adsb.lol: redes distintas de receptores; se suman (6-dic: adsb.lol veía aviones que adsb.fi no)
  const [fi, lol] = await Promise.all([
    fetch(`https://opendata.adsb.fi/api/v2/lat/${la}/lon/${lo}/dist/250`, cab).then(r => r.ok ? r.json() : null).catch(() => null),
    fetch(`https://api.adsb.lol/v2/point/${la}/${lo}/250`, cab).then(r => r.ok ? r.json() : null).catch(() => null)
  ]);
  return [].concat((fi && (fi.ac || fi.aircraft)) || [], (lol && (lol.ac || lol.aircraft)) || []);
}

async function consultarOpenSky() {
  const t = await obtenerToken();
  const pais = numCiclo++ % CADA_PAIS === 0;
  const r = await fetch(pais ? URL_PAIS : URL_CENTRAL, { headers: t ? { Authorization: "Bearer " + t } : {} });
  const restantes = r.headers.get("x-rate-limit-remaining");
  if (r.status === 429) {
    const espera = Number(r.headers.get("x-rate-limit-retry-after-seconds")) || 900;
    log("Límite de OpenSky alcanzado; esperar", espera, "s");
    return { ok: false, esperaExtra: Math.min(espera, 3600) * 1000 };
  }
  if (!r.ok) { log("OpenSky respondió", r.status); return { ok: false, esperaExtra: 60000 }; }
  const j = await r.json();
  const estados = j.states || [];
  const { aeronaves, descartadas } = N.filtrarADSB(estados, "OpenSky Network");
  return { ok: true, esperaExtra: 0, aeronaves, descartadas, estados, total: estados.length, zona: pais ? "Colombia" : "zona central", restantes: restantes ? Number(restantes) : null };
}

async function consultarAdsbFi() {
  const r = await fetch(URL_ADSBFI, { headers: { "User-Agent": "s3-baav1-radar", "Accept": "application/json" } });
  if (!r.ok) { log("adsb.fi respondió", r.status); return { ok: false }; }
  const j = await r.json();
  const lista = j.ac || j.aircraft || [];
  const { aeronaves, descartadas } = N.filtrarADSB(lista, "adsb.fi");
  return { ok: true, aeronaves, descartadas, total: lista.length };
}

// adsb.lol: otra red de receptores (8-dic-2026). Militares (/v2/mil) + la flota se busca en sus zonas.
async function consultarAdsbLolMil() {
  await dormir(600);
  const r = await fetch("https://api.adsb.lol/v2/mil", { headers: { "User-Agent": "s3-baav1-radar", "Accept": "application/json" } });
  if (!r.ok) { log("adsb.lol /mil respondió", r.status); return []; }
  const j = await r.json();
  return (j.ac || j.aircraft || []).filter(x => typeof x.lat === "number" && enColombia(x.lat, x.lon));
}

async function consultarAdsbFiMil() {
  await dormir(1100);   // límite público de adsb.fi: 1 consulta por segundo
  const r = await fetch(URL_ADSBFI_MIL, { headers: { "User-Agent": "s3-baav1-radar", "Accept": "application/json" } });
  if (!r.ok) { log("adsb.fi /mil respondió", r.status); return []; }
  const j = await r.json();
  return j.ac || j.aircraft || [];
}

/** Registro de Flightradar24 → formato que entiende N.filtrarADSB */
function fr24AFormato(f, ahora) {
  const ts = f.timestamp ? Date.parse(f.timestamp) : ahora;
  const enTierra = (f.alt === 0 || f.alt === null) && (Number(f.gspeed) || 0) < 50;
  return { id: f.fr24_id, hex: f.hex, flight: f.callsign, r: f.reg, t: f.type, lat: f.lat, lon: f.lon,
           alt_baro: enTierra ? "ground" : f.alt, gs: f.gspeed, track: f.track, baro_rate: f.vspeed, squawk: f.squawk && Number(f.squawk) !== 0 ? String(f.squawk) : null,
           seen: Math.max(0, (ahora - ts) / 1000) };
}

async function consultarFR24(ahora) {
  if (!FR24_TOKEN) return { ok: false, inactivo: true };
  if (ahora - fr24Ultima < FR24_INTERVALO_MS) return { ok: false, omitido: true };
  fr24Ultima = ahora;
  const r = await fetch(URL_FR24, { headers: { Authorization: "Bearer " + FR24_TOKEN, "Accept-Version": "v1", Accept: "application/json" } });
  if (r.status === 401 || r.status === 403) { log("Flightradar24: token rechazado (" + r.status + ")"); return { ok: false, error: "token rechazado" }; }
  if (r.status === 402 || r.status === 429) { log("Flightradar24: sin créditos o límite (" + r.status + ")"); return { ok: false, error: "sin créditos/límite" }; }
  if (!r.ok) { log("Flightradar24 respondió", r.status); return { ok: false, error: "HTTP " + r.status }; }
  const lista = (await r.json()).data || [];
  const formato = lista.map(f => fr24AFormato(f, ahora));
  const dentro = formato.filter(x => enColombia(x.lat, x.lon));
  // Token de pruebas (sandbox): responde vuelos ficticios fuera de la zona pedida
  const muestra = lista.length > 0 && dentro.length === 0;
  if (muestra) log("Flightradar24 devolvió datos de MUESTRA fuera de Colombia: el token parece de pruebas (sandbox); se descartan");
  const { aeronaves } = N.filtrarADSB(dentro, "Flightradar24");
  // Sin matrícula en FR24 y no es de la flota → posible militar/bloqueada
  const sinMatricula = dentro.filter(x => !N.esHexAutorizado(x.hex) && !limpio(x.r) && !N.filtrarADSB([x], "Flightradar24").aeronaves.length)
    .map(x => Object.assign({ dbFlags: 1 }, x)).map(x => militarDe(x, "Flightradar24", ahora)).filter(Boolean)
    .map(m => Object.assign(m, { motivo: "sin matrícula (Flightradar24)" }));
  // Bloqueadas: FR24 oculta hex, matrícula e indicativo. Se muestran como "sin identificar"
  // con su tipo; la app sugiere cuál de la flota podría ser (nunca lo afirma).
  const anonimos = dentro.filter(x => !N.hexNormalizado(x.hex)).map(x => ({
    id: "FR24-" + (x.id || (x.lat.toFixed(3) + "," + x.lon.toFixed(3))), hex: null,
    callsign: limpio(x.flight), matricula: limpio(x.r), tipo: limpio(x.t), descripcion: null, operador: null,
    lat: x.lat, lon: x.lon, enTierra: x.alt_baro === "ground",
    altitudFt: x.alt_baro === "ground" ? 0 : (typeof x.alt_baro === "number" ? Math.round(x.alt_baro) : null),
    velocidadKt: typeof x.gs === "number" ? Math.round(x.gs) : null, rumbo: typeof x.track === "number" ? x.track : null,
    squawk: limpio(x.squawk), vistoMs: ahora - (x.seen || 0) * 1000, fuente: "Flightradar24",
    motivo: "sin identificar (Flightradar24 oculta hex y matrícula)"
  }));
  return { ok: true, aeronaves, sinMatricula: sinMatricula.concat(anonimos), anonimos: anonimos.length, total: lista.length, enColombia: dentro.length, muestra };
}

let osSiguiente = 0, osUltimo = null, rastrosCambio = false;
const rastros = {};
function anotarRastro(clave, a, t) {
  if (!clave || typeof a.lat !== "number" || typeof a.lon !== "number" || !t) return;
  const r = rastros[clave] = rastros[clave] || [], u = r[r.length - 1];
  if (u && t <= u[3]) return;
  if (u && Math.abs(u[0] - a.lat) < 1e-5 && Math.abs(u[1] - a.lon) < 1e-5) return;
  r.push([+a.lat.toFixed(5), +a.lon.toFixed(5), a.enTierra ? 0 : (typeof a.altitudFt === "number" ? Math.round(a.altitudFt) : null), t]);
  while (r.length && (r[0][3] < t - RASTRO_MS || r.length > RASTRO_MAX)) r.shift();
  rastrosCambio = true;
}

async function ciclo(ultimos) {
  const ahora = Date.now();
  const fr = await consultarFR24(ahora).catch(e => { log("Flightradar24 error:", e.message); return { ok: false, error: e.message }; });
  if (!fr.omitido) fr24Estado = fr.inactivo ? null : { ok: fr.ok, flota: fr.ok ? fr.aeronaves.length : 0, sinIdentificar: fr.anonimos || 0, enColombia: fr.enColombia || 0, total: fr.total || 0, muestra: !!fr.muestra, error: fr.error || null, consultadoMs: ahora };
  // Cada fuente por separado: si una falla o llega a su límite, la otra sigue alimentando el radar
  const [os, fi, mil, zonaAc, milLol] = await Promise.all([
    ahora < osSiguiente ? Promise.resolve({ ok: false, omitido: true }) : consultarOpenSky().catch(e => { log("OpenSky error:", e.message); return { ok: false, esperaExtra: 30000 }; }),
    consultarAdsbFi().catch(e => { log("adsb.fi error:", e.message); return { ok: false }; }),
    consultarAdsbFiMil().catch(e => { log("adsb.fi /mil error:", e.message); return []; }),
    consultarTraficoZona().catch(e => { log("adsb.fi zona error:", e.message); return []; }),
    consultarAdsbLolMil().catch(e => { log("adsb.lol /mil error:", e.message); return []; })
  ]);
  // La flota también se busca en lo que ven adsb.fi/adsb.lol por zonas y en /mil de adsb.lol (por código o por indicativo EJC)
  const otras = N.filtrarADSB([].concat(zonaAc, milLol), "adsb.lol / adsb.fi").aeronaves;
  if (!os.omitido) osSiguiente = ahora + INTERVALO_S * 1000 + (os.ok ? 0 : (os.esperaExtra || 0));
  if (os.ok) osUltimo = os;
  // Otros militares: adsb.fi /mil + vectores de OpenSky con indicativo de la Fuerza Pública
  [].concat(mil.map(x => militarDe(x, "adsb.fi", ahora)), milLol.map(x => militarDe(x, "adsb.lol", ahora)), (os.ok ? os.estados : []).map(x => militarDe(x, "OpenSky Network", ahora)), fr.ok ? fr.sinMatricula : [])
    .filter(Boolean)
    .forEach(m => { const k = m.hex || m.id; if (!militares[k] || m.vistoMs >= militares[k].vistoMs) militares[k] = m; });
  Object.keys(militares).forEach(h => { if (ahora - militares[h].vistoMs > MIL_VIGENTE_MS) delete militares[h]; });
  // Todo el tráfico (sin flota ni militares)
  [].concat(zonaAc.map(x => traficoDe(x, "adsb.fi", ahora)), (os.ok ? os.estados : []).map(x => traficoDe(x, "OpenSky Network", ahora)))
    .filter(Boolean).forEach(t => { if (militares[t[0]]) return; if (!trafico[t[0]] || t[10] >= trafico[t[0]][10]) trafico[t[0]] = t; });
  Object.keys(trafico).forEach(h => { if (ahora - trafico[h][10] > TRAFICO_VIGENTE_MS || militares[h]) delete trafico[h]; });
  const wt = await fetch(FIREBASE + "/radar_trafico.json", { method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ms: ahora, campos: "hex,indicativo,matricula,tipo,lat,lon,altFt,velKt,rumbo,tierra,vistoMs,fuente", ac: Object.values(trafico) }) }).catch(e => ({ status: e.message }));
  if (!os.ok && !fi.ok && !fr.ok && !otras.length) return { esperaExtra: 30000 };

  // Une las fuentes: por matrícula gana la posición más reciente
  const vistas = [].concat(fr.ok ? fr.aeronaves : [], fi.ok ? fi.aeronaves : [], os.ok ? os.aeronaves : [], otras);
  const recientes = {};
  vistas.forEach(a => {
    const k = a.matricula.replace(/\W/g, "");
    const visto = ahora - (a.segundosDesdeContacto || 0) * 1000;
    if (!recientes[k] || visto > recientes[k].vistoMs) recientes[k] = Object.assign({}, a, { vistoMs: visto });
  });
  Object.keys(recientes).forEach(k => {
    if (!ultimos[k] || recientes[k].vistoMs >= (ultimos[k].vistoMs || 0)) ultimos[k] = recientes[k];
    anotarRastro(k, recientes[k], recientes[k].vistoMs);
  });
  Object.keys(militares).forEach(k => anotarRastro(k.replace(/[.#$\/\[\]]/g, "_"), militares[k], militares[k].vistoMs));
  Object.keys(rastros).forEach(k => { const r = rastros[k]; if (!r.length || ahora - r[r.length - 1][3] > RASTRO_MS) { delete rastros[k]; rastrosCambio = true; } });
  Object.keys(ultimos).forEach(k => { if (!ultimos[k].vistoMs || ahora - ultimos[k].vistoMs > MAX_EDAD_MS) delete ultimos[k]; });
  const vivos = Object.values(ultimos).filter(u => ahora - u.vistoMs <= VIVO_MS);
  const osV = os.ok ? os : (osUltimo && ahora - osSiguiente < 0 ? osUltimo : null);   // último dato de OpenSky mientras no toca consultar
  const fuentes = [fr24Estado && fr24Estado.ok && !fr24Estado.muestra ? "Flightradar24" : null, fi.ok ? "adsb.fi" : null, (zonaAc.length || milLol.length) ? "adsb.lol" : null, osV ? "OpenSky Network" : null].filter(Boolean);
  const datos = {
    fuente: fuentes.join(" + "),
    consultadoMs: ahora,
    actualizado: N.isoColombia(ahora),
    totalRegion: osV ? osV.total : null,
    zona: osV ? osV.zona : null,
    descartadas: osV ? osV.descartadas : 0,
    conCuenta: CON_CUENTA,
    creditosRestantes: osV ? osV.restantes : null,
    adsbfi: fi.ok ? { flota: fi.aeronaves.length, total: fi.total } : null,
    fr24: fr24Estado,
    militares: Object.values(militares),
    aeronaves: vivos,
    ultimos
  };
  const w = await fetch(FIREBASE + "/radar_adsb.json", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(datos) });
  // Trayectorias en una ruta aparte: la app solo la descarga al tocar una aeronave
  if (rastrosCambio) {
    const wr = await fetch(FIREBASE + "/radar_rastros.json", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(rastros) }).catch(e => ({ status: e.message }));
    if (wr.status === 200) rastrosCambio = false;
  }
  const nombres = l => l.map(a => a.matricula + (a.hexDistinto ? "*" : "")).join(", ") || "ninguna";
  log(`FR24 ${!FR24_TOKEN ? "inactivo" : fr.omitido ? "(espera)" : fr.ok ? (fr.muestra ? "MUESTRA" : "flota " + fr.aeronaves.length + " (" + nombres(fr.aeronaves) + ") · sin identificar " + fr.anonimos + " · sin matrícula " + (fr.sinMatricula.length - fr.anonimos)) : "error"} · ` +
      `adsb.fi ${fi.ok ? "flota " + fi.aeronaves.length + " (" + nombres(fi.aeronaves) + ")" : "sin datos"} · ` +
      `militares ${Object.keys(militares).length} · tráfico ${Object.keys(trafico).length} (zona +${zonaAc.length}, Firebase ${wt.status}) · OpenSky ${os.omitido ? "(espera)" : os.ok ? (os.zona === "Colombia" ? "PAÍS " : "CENTRAL ") + os.total + " aeronaves · flota " + os.aeronaves.length + " (" + nombres(os.aeronaves) + ") · créditos " + (os.restantes ?? "?") : "sin datos"} · Firebase ${w.status}`);
  return { esperaExtra: 0 };
}

if (process.env.SOLO_FUNCIONES) { module.exports = { militarDe, fr24AFormato, traficoDe }; return; }

(async () => {
  const inicio = Date.now();
  // Limpia entradas guardadas con una tabla anterior: solo quedan las que hoy siguen autorizadas
  const crudos = await leerUltimos(), ultimos = {};
  Object.values(crudos).forEach(u => {
    const r = N.filtrarADSB([{ hex: u.hex, flight: u.callsign, lat: u.lat, lon: u.lon, alt_baro: u.enTierra ? "ground" : u.altitudFt, gs: u.velocidadKt, track: u.rumbo }], u.fuente || "ADS-B").aeronaves[0];
    if (r) ultimos[r.matricula.replace(/\W/g, "")] = Object.assign({}, u, r, { vistoMs: u.vistoMs });
  });
  try {   // continúa las trayectorias de la ejecución anterior
    const r = await fetch(FIREBASE + "/radar_rastros.json");
    const j = r.ok ? await r.json() : null;
    if (j && typeof j === "object") Object.keys(j).forEach(k => { if (Array.isArray(j[k])) rastros[k] = j[k].filter(q => Array.isArray(q) && q.length === 4); });
  } catch (e) {}
  log(`Inicio · adsb.fi + ${CON_CUENTA ? "con cuenta OpenSky" : "sin cuenta (anónimo)"} · adsb.fi cada ${CICLO_S} s · OpenSky cada ${INTERVALO_S} s (país cada ${CADA_PAIS}) · ${N.HEX_AUTORIZADOS.length} ICAO24 autorizados`);
  while (Date.now() - inicio < DURACION_MS) {
    let extra = 0;
    try { extra = (await ciclo(ultimos)).esperaExtra; } catch (e) { log("Error:", e.message); extra = 30000; }
    await dormir(CICLO_S * 1000 + extra);
  }
  log("Fin del ciclo; el horario lanza el siguiente.");
})();
