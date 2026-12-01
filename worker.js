/* =====================================================================
   ENLACE DE DATOS — RADAR FLOTA EJC (Cloudflare Worker, plan gratuito)
   Las APIs públicas de ADS-B no permiten consultas directas desde otra
   página web (CORS). Este Worker hace la consulta por la app y
   devuelve SOLO las 20 aeronaves autorizadas de la flota.
   Plan gratuito de Cloudflare Workers: 100.000 consultas/día, sin tarjeta.
   ===================================================================== */

// Única página autorizada a usar este enlace
const ORIGEN_PERMITIDO = "https://andrew5044.github.io";

// Lista única permitida (ICAO24 en minúsculas)
const PERMITIDOS = new Set([
  "0aca53", "0aca88", "0ac9c6", "0ac9fc", "0aca87",
  "0ac40a", "0ac0f1", "0aca4e", "0aca4b", "0ac10b",
  "0aca48", "0aca47", "0ac74f", "0ac74e", "0ac74d",
  "0ac74c", "0ac343", "0ac385", "0ac74a", "0ac749"
]);

// Fuentes en orden de prioridad: si una falla, se usa la siguiente
const FUENTES = [
  "https://api.adsb.lol/v2/hex/",
  "https://api.airplanes.live/v2/hex/",
  "https://opendata.adsb.fi/api/v2/hex/"
];

function cabeceras(origen) {
  return {
    "Access-Control-Allow-Origin": origen === ORIGEN_PERMITIDO ? ORIGEN_PERMITIDO : "null",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Vary": "Origin"
  };
}

export default {
  async fetch(request) {
    const origen = request.headers.get("Origin") || "";
    const h = cabeceras(origen);

    if (request.method === "OPTIONS") return new Response(null, { headers: h });
    if (request.method !== "GET") return new Response('{"error":"Método no permitido"}', { status: 405, headers: h });

    const url = new URL(request.url);
    const pedidos = (url.searchParams.get("hex") || "")
      .toLowerCase().split(",").map(s => s.trim()).filter(x => PERMITIDOS.has(x));
    const lista = pedidos.length ? pedidos : Array.from(PERMITIDOS);

    for (const base of FUENTES) {
      try {
        const r = await fetch(base + lista.join(","), {
          headers: { "User-Agent": "S3-BAAV1-Radar/1.0", "Accept": "application/json" }
        });
        if (!r.ok) continue;
        const j = await r.json();
        const ac = (j.ac || j.aircraft || []).filter(a =>
          PERMITIDOS.has(String(a.hex || "").toLowerCase().replace(/^~/, ""))
        );
        return new Response(JSON.stringify({
          fuente: new URL(base).hostname,
          now: j.now || Date.now(),
          total: ac.length,
          ac
        }), { headers: h });
      } catch (e) {
        // probar con la siguiente fuente
      }
    }
    return new Response('{"error":"Ninguna fuente ADS-B respondió","ac":[]}', { status: 502, headers: h });
  }
};
