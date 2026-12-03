/* =====================================================================
   WORKER DE RASTREO POR MENSAJES — S-3 BAAV1 (Cloudflare Workers)
   Flujo: Grupo Telegram → webhook → Claude (esquema JSON forzado) → KV → mapa
   ARCHIVO GENERADO por rastreo/construir.py — edita las plantillas, no este archivo.

   Rutas:
     POST /telegram            Webhook del bot (cabecera X-Telegram-Bot-Api-Secret-Token)
     POST /api/mensajes        Ingesta manual (Authorization: Bearer INGEST_TOKEN)  {texto, fecha?}
     GET  /api/vuelos          Estado para el mapa (?token=READ_TOKEN si está configurado)
     GET  /api/adsb            ADS-B en vivo SOLO de la flota autorizada, con "N/A" reemplazados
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
     ADSB_FUENTES       (opcional) orden de fuentes: receptor,adsbx,adsblol,airplaneslive,adsbfi
     ADSB_RECEPTOR_URL  (opcional) aircraft.json de un receptor propio (tar1090/readsb)
     ADSBX_RAPIDAPI_KEY (opcional, secreto) clave de ADS-B Exchange en RapidAPI (de pago)
     ADSB_CACHE_S       (opcional) segundos de caché de /api/adsb, por defecto 15
   Enlace KV: RASTREO
   El bot NUNCA escribe en el grupo: solo lee.
   ===================================================================== */

/*__NUCLEO__*/

const N = globalThis.RastreoNucleo;
const PROMPT_SISTEMA_PLANTILLA = /*__PROMPT__*/"";
const HERRAMIENTA = /*__ESQUEMA__*/{};
const CLAVE_ESTADO = "estado_v1";

function promptSistema() {
  const flota = N.FLOTA.map(a => `  - ${a.matricula} (${a.modelo}${a.hex ? ", ADS-B " + a.hex : ""}${a.callsign ? ", indicativo " + a.callsign : ""}${a.unidad ? ", unidad " + a.unidad : ""})`).join("\n");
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

// ---------------------------------------------------------------
// ADS-B HÍBRIDO: varias fuentes en cadena, filtro estricto por ICAO24
// y sobrescritura de "N/A" con la base interna (nucleo.filtrarADSB)
// ---------------------------------------------------------------
const FUENTES_ADSB = {
  // Receptor propio (tar1090/readsb): la opción más confiable para cobertura militar.
  receptor: env => env.ADSB_RECEPTOR_URL ? [{ url: env.ADSB_RECEPTOR_URL, headers: {} }] : null,
  // ADS-B Exchange vía RapidAPI (de pago, sí acepta consultas desde servidores). Una consulta por hex.
  adsbx: env => env.ADSBX_RAPIDAPI_KEY ? N.HEX_AUTORIZADOS.map(h => ({
    url: "https://adsbexchange-com1.p.rapidapi.com/v2/hex/" + h + "/",
    headers: { "X-RapidAPI-Key": env.ADSBX_RAPIDAPI_KEY, "X-RapidAPI-Host": "adsbexchange-com1.p.rapidapi.com" }
  })) : null,
  // Redes comunitarias sin filtro militar (suelen bloquear consultas desde la nube).
  adsblol: () => [{ url: "https://api.adsb.lol/v2/hex/" + N.HEX_AUTORIZADOS.join(","), headers: {} }],
  airplaneslive: () => [{ url: "https://api.airplanes.live/v2/hex/" + N.HEX_AUTORIZADOS.join(","), headers: {} }],
  adsbfi: () => [{ url: "https://opendata.adsb.fi/api/v2/hex/" + N.HEX_AUTORIZADOS.join(","), headers: {} }]
};

async function consultarADSB(env) {
  const orden = (env.ADSB_FUENTES || "receptor,adsbx,adsblol,airplaneslive,adsbfi").split(",").map(s => s.trim()).filter(Boolean);
  const fallos = [];
  for (const nombre of orden) {
    const peticiones = FUENTES_ADSB[nombre] && FUENTES_ADSB[nombre](env);
    if (!peticiones) continue;
    try {
      const respuestas = await Promise.all(peticiones.map(p => fetch(p.url, { headers: Object.assign({ "Accept": "application/json", "User-Agent": "S3-BAAV1-Radar/2.0" }, p.headers) })));
      const malas = respuestas.filter(r => !r.ok);
      if (malas.length === respuestas.length) { fallos.push(nombre + " " + malas[0].status); continue; }
      let crudos = [];
      for (const r of respuestas) {
        if (!r.ok) continue;
        const j = await r.json();
        crudos = crudos.concat(j.ac || j.aircraft || j.states || j.data || []);
      }
      const { aeronaves, descartadas } = N.filtrarADSB(crudos, nombre);
      return { fuente: nombre, consultado: new Date().toISOString(), total: aeronaves.length, descartadas, aeronaves, fallos };
    } catch (e) { fallos.push(nombre + " " + e.message); }
  }
  return { fuente: null, consultado: new Date().toISOString(), total: 0, descartadas: 0, aeronaves: [], fallos };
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

      // ---- ADS-B híbrido filtrado (con caché corta para no saturar las fuentes) --
      if (url.pathname === "/api/adsb" && req.method === "GET") {
        if (env.READ_TOKEN && url.searchParams.get("token") !== env.READ_TOKEN && !tokenValido(req, env.READ_TOKEN)) {
          return json({ error: "no autorizado" }, h, 401);
        }
        const cache = typeof caches !== "undefined" ? caches.default : null;
        const clave = new Request("https://cache.interno/api/adsb");
        if (cache) {
          const guardado = await cache.match(clave);
          if (guardado) return new Response(guardado.body, { headers: h });
        }
        const datos = await consultarADSB(env);
        if (cache) ctx.waitUntil(cache.put(clave, new Response(JSON.stringify(datos), { headers: { "Cache-Control": "max-age=" + (Number(env.ADSB_CACHE_S) || 15) } })));
        return json(datos, h);
      }

      if (url.pathname === "/api/reiniciar" && req.method === "POST") {
        if (!tokenValido(req, env.INGEST_TOKEN)) return json({ error: "no autorizado" }, h, 401);
        await guardarEstado(env, N.estadoVacio());
        return json({ ok: true }, h);
      }

      if (url.pathname === "/salud") return json({ ok: true, modelo: env.MODELO || "claude-haiku-5-5", kv: !!env.RASTREO, claude: !!env.ANTHROPIC_API_KEY, adsb: { receptor: !!env.ADSB_RECEPTOR_URL, adsbx: !!env.ADSBX_RAPIDAPI_KEY } }, h);
      return json({ error: "ruta no encontrada" }, h, 404);
    } catch (err) {
      return json({ error: err.message }, h, 500);
    }
  }
};
