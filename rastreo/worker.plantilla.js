/* =====================================================================
   WORKER DE RASTREO POR MENSAJES — S-3 BAAV1 (Cloudflare Workers)
   Flujo: Grupo Telegram → webhook → Claude (esquema JSON forzado) → KV → mapa
   ARCHIVO GENERADO por rastreo/construir.py — edita las plantillas, no este archivo.

   Rutas:
     POST /telegram            Webhook del bot (cabecera X-Telegram-Bot-Api-Secret-Token)
     POST /api/mensajes        Ingesta manual (Authorization: Bearer INGEST_TOKEN)  {texto, fecha?}
     GET  /api/vuelos          Estado para el mapa (?token=READ_TOKEN si está configurado)
     GET  /api/adsb?hex=a,b,c  ADS-B sin censura (adsb.fi → airplanes.live → adsb.lol), misma clave de lectura
     POST /api/reiniciar       Borra el estado (Authorization: Bearer INGEST_TOKEN)
     GET  /salud               Comprobación rápida

   Variables (Settings → Variables and Secrets):
     ANTHROPIC_API_KEY  (secreto)  clave de la API de Claude
     TELEGRAM_SECRET    (secreto)  el mismo valor que se pasa como secret_token en setWebhook
     INGEST_TOKEN       (secreto)  clave para enviar mensajes desde la app
     READ_TOKEN         (opcional) clave para leer el estado desde la app
     TELEGRAM_CHAT_IDS  (opcional) ids de chat permitidos, separados por coma
     ORIGEN_PERMITIDO   (opcional) por defecto https://andrew5044.github.io
     MODELO             (opcional) por defecto claude-haiku-5-5
   Enlace KV: RASTREO
   El bot NUNCA escribe en el grupo: solo lee.
   ===================================================================== */

/*__NUCLEO__*/

const N = globalThis.RastreoNucleo;
const PROMPT_SISTEMA_PLANTILLA = /*__PROMPT__*/"";
const HERRAMIENTA = /*__ESQUEMA__*/{};
const CLAVE_ESTADO = "estado_v1";

function promptSistema() {
  const flota = N.FLOTA.map(a => `  - ${a.matricula} (${a.modelo}${a.hex ? ", ADS-B " + a.hex : ""})`).join("\n");
  const aer = Object.keys(N.AERODROMOS).map(c => `${c}=${N.AERODROMOS[c].nombre}`).join("; ");
  return PROMPT_SISTEMA_PLANTILLA.replace("{{FLOTA}}", flota).replace("{{AERODROMOS}}", "  " + aer);
}

function cabecerasCors(env, req) {
  const origenPermitido = env.ORIGEN_PERMITIDO || "https://andrew5044.github.io";
  const origen = req.headers.get("Origin") || "";
  return {
    "Access-Control-Allow-Origin": origen === origenPermitido ? origenPermitido : "null",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Vary": "Origin"
  };
}
const json = (obj, h, status = 200) => new Response(JSON.stringify(obj), { status, headers: h });

function tokenValido(req, esperado) {
  if (!esperado) return false;
  const a = req.headers.get("Authorization") || "";
  return a === "Bearer " + esperado;
}

// ---- ADS-B sin censura -------------------------------------------------
// adsb.fi no envía cabeceras CORS, así que el navegador no puede llamarlo
// directo: el Worker hace de puente. Respuesta guardada 10 s en la caché del
// borde para no pasar de ~1 consulta/segundo aunque haya varios teléfonos.
const ADSB_CENTRO = { lat: 4.7016, lon: -74.1469, nm: 250 };   // SKBO, 250 NM
const ADSB_FUENTES = [
  { nombre: "adsb.fi", punto: c => `https://opendata.adsb.fi/api/v2/lat/${c.lat}/lon/${c.lon}/dist/${c.nm}`, hex: l => `https://opendata.adsb.fi/api/v2/hex/${l}` },
  { nombre: "airplanes.live", punto: c => `https://api.airplanes.live/v2/point/${c.lat}/${c.lon}/${c.nm}`, hex: l => `https://api.airplanes.live/v2/hex/${l}` },
  { nombre: "adsb.lol", punto: c => `https://api.adsb.lol/v2/point/${c.lat}/${c.lon}/${c.nm}`, hex: l => `https://api.adsb.lol/v2/icao/${l}` }
];
const pausa = ms => new Promise(ok => setTimeout(ok, ms));

async function consultarADSB(hexes) {
  const intentos = [];
  for (const f of ADSB_FUENTES) {
    const urls = [f.punto(ADSB_CENTRO)].concat(hexes.length ? [f.hex(hexes.join(","))] : []);
    const respuestas = [];
    try {
      for (let i = 0; i < urls.length; i++) {
        if (i) await pausa(1100);
        const r = await fetch(urls[i], { headers: { "User-Agent": "s3-baav1-radar", "Accept": "application/json" }, cf: { cacheTtl: 0 } });
        if (!r.ok) throw new Error("HTTP " + r.status);
        respuestas.push(await r.json());
      }
      return { fuente: f.nombre, respuestas, intentos };
    } catch (e) {
      intentos.push(f.nombre + ": " + e.message);
      if (respuestas.length) return { fuente: f.nombre + " (parcial)", respuestas, intentos };
    }
  }
  return { error: "Ninguna fuente ADS-B respondió", intentos };
}

async function leerEstado(env) {
  const e = await env.RASTREO.get(CLAVE_ESTADO, "json");
  return e || N.estadoVacio();
}
async function guardarEstado(env, estado) {
  await env.RASTREO.put(CLAVE_ESTADO, JSON.stringify(estado));
}

/** Llama a Claude y obliga a responder con la herramienta registrar_eventos */
async function interpretarConClaude(env, texto, refMs) {
  const cuerpo = {
    model: env.MODELO || "claude-haiku-5-5",
    max_tokens: 1500,
    temperature: 0,
    system: promptSistema(),
    tools: [HERRAMIENTA],
    tool_choice: { type: "tool", name: HERRAMIENTA.name },
    messages: [{
      role: "user",
      content: "Fecha y hora de envío del mensaje (Colombia): " + N.isoColombia(refMs) +
               "\n\n<mensaje_del_grupo>\n" + String(texto).slice(0, 4000) + "\n</mensaje_del_grupo>"
    }]
  };
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json"
    },
    body: JSON.stringify(cuerpo)
  });
  if (!r.ok) throw new Error("Claude respondió " + r.status + ": " + (await r.text()).slice(0, 300));
  const j = await r.json();
  const uso = (j.content || []).find(b => b.type === "tool_use" && b.name === HERRAMIENTA.name);
  if (!uso) throw new Error("Claude no devolvió la herramienta esperada");
  return uso.input;
}

/** Procesa un mensaje: dedup → Claude → reglas de estado → KV */
async function procesarMensaje(env, { texto, refMs, fuente, id }) {
  if (!texto || !texto.trim()) return { omitido: "sin texto" };
  if (id) {
    const visto = await env.RASTREO.get("msg:" + id);
    if (visto) return { omitido: "duplicado" };
    // Se marca ANTES de llamar a Claude para que un reenvío inmediato no se procese dos veces
    await env.RASTREO.put("msg:" + id, "1", { expirationTtl: 60 * 60 * 48 });
  }
  const salida = await interpretarConClaude(env, texto, refMs);
  const estado = await leerEstado(env);
  const { estado: nuevo, aplicados } = N.aplicarEventos(estado, salida, { refMs, texto, fuente, id });
  await guardarEstado(env, nuevo);
  return { interpretacion: salida, aplicados };
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const h = cabecerasCors(env, req);
    if (req.method === "OPTIONS") return new Response(null, { headers: h });

    try {
      // ---- Webhook de Telegram -------------------------------------------
      if (url.pathname === "/telegram" && req.method === "POST") {
        if (!env.TELEGRAM_SECRET || req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.TELEGRAM_SECRET) {
          return new Response("no autorizado", { status: 401 });
        }
        const upd = await req.json();
        const m = upd.message || upd.channel_post || upd.edited_message || upd.edited_channel_post;
        const texto = m && (m.text || m.caption);
        if (!m || !texto) return new Response("ok");
        const permitidos = (env.TELEGRAM_CHAT_IDS || "").split(",").map(s => s.trim()).filter(Boolean);
        if (permitidos.length && permitidos.indexOf(String(m.chat.id)) === -1) return new Response("ok");
        const editado = !!(upd.edited_message || upd.edited_channel_post);
        const id = "tg:" + m.chat.id + ":" + m.message_id + (editado ? ":e" + (m.edit_date || "") : "");
        const refMs = ((editado && m.edit_date) || m.date) * 1000;
        // Se procesa ANTES de responder: Telegram no envía la siguiente actualización hasta
        // recibir esta respuesta, así los mensajes se aplican en orden y sin pisarse.
        // Siempre se responde 200 para que Telegram no reintente en bucle si Claude falla.
        try { await procesarMensaje(env, { texto, refMs, fuente: "telegram", id }); }
        catch (err) { console.error("procesar:", err.message); }
        return new Response("ok");
      }

      // ---- Ingesta manual desde la app (pegar mensajes de WhatsApp, etc.) --
      if (url.pathname === "/api/mensajes" && req.method === "POST") {
        if (!tokenValido(req, env.INGEST_TOKEN)) return json({ error: "no autorizado" }, h, 401);
        const b = await req.json();
        const refMs = b.fecha ? Date.parse(b.fecha) : Date.now();
        const r = await procesarMensaje(env, { texto: b.texto, refMs: isNaN(refMs) ? Date.now() : refMs, fuente: b.fuente || "manual", id: b.id || null });
        return json(r, h);
      }

      // ---- Lectura del estado para el mapa --------------------------------
      if (url.pathname === "/api/vuelos" && req.method === "GET") {
        if (env.READ_TOKEN && url.searchParams.get("token") !== env.READ_TOKEN && !tokenValido(req, env.READ_TOKEN)) {
          return json({ error: "no autorizado" }, h, 401);
        }
        return json(await leerEstado(env), h);
      }

      // ---- ADS-B sin censura (puente) --------------------------------------
      if (url.pathname === "/api/adsb" && req.method === "GET") {
        if (env.READ_TOKEN && url.searchParams.get("token") !== env.READ_TOKEN && !tokenValido(req, env.READ_TOKEN)) {
          return json({ error: "no autorizado" }, h, 401);
        }
        const hexes = [...new Set((url.searchParams.get("hex") || "").toLowerCase().split(",")
          .map(x => x.trim()).filter(x => /^[0-9a-f]{6}$/.test(x)))].sort().slice(0, 100);
        const clave = new Request("https://cache.interna/adsb?hex=" + hexes.join(","));
        const cache = typeof caches !== "undefined" ? caches.default : null;
        let cuerpo = cache ? await cache.match(clave).then(r => r && r.text()) : null;
        if (!cuerpo) {
          const r = await consultarADSB(hexes);
          r.consultado = new Date().toISOString();
          cuerpo = JSON.stringify(r);
          if (cache && !r.error) ctx.waitUntil(cache.put(clave, new Response(cuerpo, { headers: { "Cache-Control": "max-age=10" } })));
        }
        return new Response(cuerpo, { status: 200, headers: h });
      }

      if (url.pathname === "/api/reiniciar" && req.method === "POST") {
        if (!tokenValido(req, env.INGEST_TOKEN)) return json({ error: "no autorizado" }, h, 401);
        await guardarEstado(env, N.estadoVacio());
        return json({ ok: true }, h);
      }

      if (url.pathname === "/salud") return json({ ok: true, modelo: env.MODELO || "claude-haiku-5-5", kv: !!env.RASTREO, claude: !!env.ANTHROPIC_API_KEY }, h);
      return json({ error: "ruta no encontrada" }, h, 404);
    } catch (err) {
      return json({ error: err.message }, h, 500);
    }
  }
};
