#!/usr/bin/env node
/* =====================================================================
   OpenSky Network → filtro estricto de la flota → Firebase
   Corre en GitHub Actions (.github/workflows/rastreo-adsb.yml) en un ciclo
   de hasta ~5 h 40 min; el horario lo vuelve a lanzar.
   - Consulta los estados ADS-B sobre Colombia (incluye aeronaves en tierra).
   - Deja pasar SOLO la flota autorizada: ICAO24 exacto, o indicativo
     igual a una matrícula de la lista (nucleo.filtrarADSB).
   - Escribe en Firebase /radar_adsb: lo visto ahora + la última posición
     conocida de cada aeronave.
   Variables de entorno (secretos opcionales del repositorio):
     OPENSKY_CLIENT_ID / OPENSKY_CLIENT_SECRET  cuenta gratuita de OpenSky (más consultas)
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

async function ciclo(ultimos) {
  const t = await obtenerToken();
  const pais = numCiclo++ % CADA_PAIS === 0;
  const r = await fetch(pais ? URL_PAIS : URL_CENTRAL, { headers: t ? { Authorization: "Bearer " + t } : {} });
  const restantes = r.headers.get("x-rate-limit-remaining");
  if (r.status === 429) {
    const espera = Number(r.headers.get("x-rate-limit-retry-after-seconds")) || 900;
    log("Límite de OpenSky alcanzado; esperar", espera, "s");
    return { esperaExtra: Math.min(espera, 3600) * 1000 };
  }
  if (!r.ok) { log("OpenSky respondió", r.status); return { esperaExtra: 60000 }; }
  const j = await r.json();
  const estados = j.states || [];
  const { aeronaves, descartadas } = N.filtrarADSB(estados, "OpenSky Network");
  const ahora = Date.now();
  aeronaves.forEach(a => { ultimos[a.matricula.replace(/\W/g, "")] = Object.assign({}, a, { vistoMs: ahora - (a.segundosDesdeContacto || 0) * 1000 }); });
  Object.keys(ultimos).forEach(k => { if (!ultimos[k].vistoMs || ahora - ultimos[k].vistoMs > MAX_EDAD_MS) delete ultimos[k]; });
  const vivos = Object.values(ultimos).filter(u => ahora - u.vistoMs <= VIVO_MS);
  const datos = {
    fuente: "OpenSky Network",
    consultadoMs: ahora,
    actualizado: N.isoColombia(ahora),
    totalRegion: estados.length,
    zona: pais ? "Colombia" : "zona central",
    descartadas,
    conCuenta: CON_CUENTA,
    creditosRestantes: restantes ? Number(restantes) : null,
    aeronaves: vivos,
    ultimos
  };
  const w = await fetch(FIREBASE + "/radar_adsb.json", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(datos) });
  log(`${pais ? "PAÍS   " : "CENTRAL"} ${estados.length} aeronaves · flota ${aeronaves.length} (${aeronaves.map(a => a.matricula + (a.hexDistinto ? "*" : "")).join(", ") || "ninguna"}) · descartadas ${descartadas} · créditos ${restantes ?? "?"} · Firebase ${w.status}`);
  return { esperaExtra: 0 };
}

(async () => {
  const inicio = Date.now();
  // Limpia entradas guardadas con una tabla anterior: solo quedan las que hoy siguen autorizadas
  const crudos = await leerUltimos(), ultimos = {};
  Object.values(crudos).forEach(u => {
    const r = N.filtrarADSB([{ hex: u.hex, flight: u.callsign, lat: u.lat, lon: u.lon, alt_baro: u.enTierra ? "ground" : u.altitudFt, gs: u.velocidadKt, track: u.rumbo }], "OpenSky Network").aeronaves[0];
    if (r) ultimos[r.matricula.replace(/\W/g, "")] = Object.assign({}, u, r, { vistoMs: u.vistoMs });
  });
  log(`Inicio · ${CON_CUENTA ? "con cuenta OpenSky" : "sin cuenta (anónimo)"} · cada ${INTERVALO_S} s (país cada ${CADA_PAIS}) · ${N.HEX_AUTORIZADOS.length} ICAO24 autorizados`);
  while (Date.now() - inicio < DURACION_MS) {
    let extra = 0;
    try { extra = (await ciclo(ultimos)).esperaExtra; } catch (e) { log("Error:", e.message); extra = 30000; }
    await dormir(INTERVALO_S * 1000 + extra);
  }
  log("Fin del ciclo; el horario lanza el siguiente.");
})();
