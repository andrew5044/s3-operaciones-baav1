# Rastreo de la flota por mensajes del grupo — Arquitectura

**Sistema:** S-3 Operaciones BAAV1 · pestaña **📡 Radar Flota EJC**
**Objetivo:** ubicar en un mapa de Colombia cada aeronave de la flota a partir de los mensajes operativos del grupo (salidas, posiciones, llegadas, novedades), sin intervención manual, y usar el ADS-B solo como respaldo.

---

## 1. Por qué por mensajes y no solo ADS-B

- Las aeronaves militares no aparecen en Flightradar24 (filtradas) y la cobertura comunitaria sin filtros (adsb.lol, adsb.fi, airplanes.live) en Colombia es escasa. En una muestra del 1-dic-2026 solo había 11 aeronaves visibles en 250 NM alrededor de Bogotá, ninguna de la flota.
- Las APIs ADS-B gratuitas bloquean las consultas hechas desde servidores en la nube (respuestas 403, 429 y 522 desde Cloudflare). Por eso la capa ADS-B queda como **visor incrustado** filtrado por los códigos ICAO24 de la flota.
- La información confiable ya existe en el grupo. El sistema la convierte en datos y calcula una **posición estimada**, que siempre se marca como estimada.

---

## 2. Flujo de datos

```mermaid
flowchart LR
    A[Grupo Telegram<br/>tripulaciones / radioperadores] -- webhook HTTPS --> B
    W[WhatsApp<br/>copiar y pegar en la app] -- POST /api/mensajes --> B
    subgraph Cloudflare Worker  [Cloudflare Worker · plan gratuito]
      B[Recepción<br/>verificación de secreto<br/>filtro de chat · deduplicación] --> C[Claude API<br/>tool_choice forzado<br/>esquema registrar_eventos]
      C --> D[Reglas de estado<br/>nucleo.js]
      D --> E[(KV RASTREO<br/>estado_v1)]
    end
    E -- GET /api/vuelos<br/>cada 20 s --> F[App S-3 · GitHub Pages<br/>pestaña Radar]
    F --> G[Mapa Leaflet<br/>departamentos DANE · 97 aeródromos<br/>posición estimada por interpolación]
    H[ADS-B comunitario<br/>adsb.lol filtrado por ICAO24] -. capa de respaldo .-> F
```

| Etapa | Componente | Archivo |
|---|---|---|
| Fuente automática | Bot de Telegram en el grupo. **Solo lee:** el sistema nunca envía mensajes al grupo | — |
| Fuente manual | Pegar mensajes de WhatsApp en *Radar → 💬 Mensajes* | `rastreo.js` |
| Webhook + API | Cloudflare Worker | `rastreo/worker.js` (generado) |
| Interpretación | Claude (`claude-haiku-5-5` por defecto) con salida forzada a un esquema JSON | `rastreo/prompt-sistema.txt`, `rastreo/esquema-eventos.json` |
| Reglas y cálculo | Núcleo compartido navegador/servidor | `rastreo/nucleo.plantilla.js` → `rastreo/nucleo.js` |
| Base de datos | Cloudflare KV (`RASTREO`, clave `estado_v1`) | — |
| Mapa | Leaflet 1.9.4 + teselas CARTO oscuras + límites DANE | `rastreo.js`, `data/departamentos.geojson` |

### Por qué estas piezas
- **Cloudflare Workers + KV:** ya existe la cuenta, no hay servidor que mantener y el plan gratuito alcanza de sobra para el volumen de un grupo operativo. La clave de Claude queda como secreto del Worker y **nunca llega al teléfono**.
- **Claude con `tool_choice` forzado:** el modelo solo puede responder llamando a la herramienta `registrar_eventos` con el esquema definido. No hay texto libre que analizar y los valores fuera de lista se descartan en las reglas.
- **Núcleo compartido:** el mismo código aplica las reglas en el Worker y en la demo del teléfono. Lo que se prueba en la demo es lo que corre en producción.

---

## 3. Modelo de datos

### 3.1 Salida de Claude (por mensaje)
```json
{
  "es_operativo": true,
  "eventos": [{
    "matricula": "EJC-1120", "indicativo": null,
    "tipo_evento": "DESPEGUE", "estado": "EN_VUELO",
    "origen_icao": "SKBO", "destino_icao": "SKTQ",
    "hora_salida": "08:12", "hora_llegada": null, "eta": "09:35",
    "zona_horaria": "LOCAL", "hora_inferida": false,
    "posicion_reportada": null, "pax": 6, "novedad": null,
    "confianza": 0.95,
    "texto_fuente": "EJC 1120 despegó de Bogotá 0812 con destino Tres Esquinas, ETA 0935, 6 pax"
  }],
  "ambiguedades": []
}
```

### 3.2 Estado guardado (KV `estado_v1`)
```json
{
  "vuelos": {
    "EJC-1120": {
      "matricula": "EJC-1120", "estado": "EN_VUELO",
      "origen": "SKBO", "destino": "SKTQ",
      "salida": "2026-12-02T08:12:00-05:00", "eta": "2026-12-02T09:35:00-05:00",
      "ancla": { "lat": 4.7016, "lon": -74.1469, "t": "2026-12-02T08:12:00-05:00", "icao": "SKBO" },
      "ubicacion": null, "llegada": null, "novedad": null,
      "actualizado": "2026-12-02T08:20:00-05:00", "ultimoMensaje": "…", "fuente": "telegram"
    }
  },
  "eventos": [ { "t": "…", "matricula": "EJC-1120", "tipo": "DESPEGUE", "aplicado": true, "motivo": null, "confianza": 0.95, "texto": "…" } ],
  "actualizado": "2026-12-02T08:20:05-05:00",
  "version": 1
}
```

### 3.3 Reglas de estado (`aplicarEventos`)
| Evento | Efecto |
|---|---|
| DESPEGUE | EN_VUELO. Ancla = aeródromo de origen a la hora de salida. Guarda destino y ETA. Si el mensaje no da origen pero la aeronave estaba en tierra en un aeródromo conocido, usa ese aeródromo |
| EN_RUTA_POSICION | EN_VUELO. Re-ancla en el punto reportado (aeródromo o lat/lon), lo que corrige la estimación |
| ETA_ACTUALIZADA | Reemplaza la ETA |
| ATERRIZAJE | EN_TIERRA en el destino (o en el lugar reportado). Borra ancla y ETA |
| PROGRAMADO / DEMORADO / CANCELADO | Plan del vuelo sin moverla en el mapa |
| NOVEDAD / OTRO | Guarda la novedad; si dice "en tierra", la pasa a tierra |

**Salvaguardas:**
- Una matrícula que no es de la flota no se aplica.
- Una confianza menor a 0,5 no se aplica y queda en el registro "para verificar".
- Un código ICAO que no está en la lista de 97 se ignora.
- Las coordenadas fuera de Colombia se descartan.

### 3.4 Horas
- Se convierten a hora oficial de Colombia (UTC-5, sin horario de verano).
- `Z`, `ZULU` o `UTC` se tratan como UTC.
- Si el mensaje no trae la hora del evento, se usa la hora del mensaje.
- Se elige el día más cercano a la hora del mensaje. Ejemplo: "despegó 2350" leído a las 00:10 se toma como 23:50 del día anterior.

---

## 4. Posición estimada (interpolación)

1. **Ancla:** último punto conocido con su hora (origen al despegar, o el último reporte de posición).
2. **ETA:** la reportada en los mensajes. Si no hay, se calcula: `distancia(ancla→destino) / velocidad crucero del tipo + 10 min` (rodaje, ascenso y aproximación).
   Velocidades: B-350 240 kt · B-200 220 · C-90 200 · TC-690 245 · C-208B 140 · AN-32 230 · C-212 160.
3. **Fracción recorrida:** `f = (ahora − hora_ancla) / (ETA − hora_ancla)`, limitada entre 0 y 1.
4. **Punto:** intermedio sobre el círculo máximo entre ancla y destino.
5. **Departamento:** punto dentro de polígono sobre los límites oficiales del DANE (MGN 2018, 33 departamentos, 47 KB). Fuera de los límites (costa o mar), muestra el aeródromo más cercano.
6. **Alertas:** ETA vencida más de 15 min sin aterrizaje → ámbar. Más de 30 min → rojo "Sin reporte".

> La posición es una **estimación**. Desvíos, esperas o cambios de ruta no se reflejan hasta que llegue un nuevo mensaje. Por eso los reportes de posición en ruta mejoran mucho la precisión.

---

## 5. System Prompt exacto

El texto vive en `rastreo/prompt-sistema.txt`. En tiempo de ejecución, el Worker reemplaza `{{FLOTA}}` por las 26 aeronaves (con su código ADS-B) y `{{AERODROMOS}}` por los 97 aeródromos. Ambos se toman de `index.html` al construir, así que nunca quedan desincronizados.

El mensaje de usuario que se envía a Claude es:
```
Fecha y hora de envío del mensaje (Colombia): 2026-12-02T08:20:00-05:00

<mensaje_del_grupo>
…texto del grupo…
</mensaje_del_grupo>
```
Parámetros:
- `temperature: 0`
- `max_tokens: 1500`
- `tools: [registrar_eventos]`
- `tool_choice: {"type":"tool","name":"registrar_eventos"}`

El esquema completo de la herramienta está en `rastreo/esquema-eventos.json`.

---

## 6. Despliegue paso a paso

### 6.1 Construir
```bash
python3 rastreo/construir.py      # genera rastreo/nucleo.js y rastreo/worker.js
```

### 6.2 Cloudflare (gratis)
1. **Workers & Pages → Create → Worker** → nombre `rastreo-s3-baav1` → *Deploy*.
2. **Edit code** → pegar todo `rastreo/worker.js` → *Deploy*.
3. **Storage & Databases → KV → Create** → nombre `RASTREO`.
4. En el Worker: **Settings → Bindings → Add → KV namespace** → variable `RASTREO` → el espacio creado.
5. **Settings → Variables and Secrets** (tipo *Secret*):
   - `ANTHROPIC_API_KEY`: clave creada en console.anthropic.com. Requiere cuenta con saldo: la API de Claude se cobra por uso.
   - `TELEGRAM_SECRET`: texto aleatorio largo.
   - `INGEST_TOKEN`: texto aleatorio. Es la clave para enviar mensajes desde la app.
   - `READ_TOKEN`: texto aleatorio. Es la clave para leer el mapa (recomendado).
   - `TELEGRAM_CHAT_IDS`: id del grupo, por ejemplo `-1001234567890` (recomendado).
6. Probar: `https://rastreo-s3-baav1.<usuario>.workers.dev/salud` debe responder `{"ok":true,…,"kv":true,"claude":true}`.

### 6.3 Telegram
1. Con **@BotFather**: `/newbot` → guardar el token del bot.
2. `/setprivacy` → elegir el bot → **Disable**. Sin esto, el bot no recibe los mensajes normales del grupo.
3. Agregar el bot al grupo de coordinación.
4. Obtener el id del grupo: enviar un mensaje en el grupo y abrir `https://api.telegram.org/bot<TOKEN>/getUpdates` (hacerlo **antes** de activar el webhook).
5. Activar el webhook:
   ```
   https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://rastreo-s3-baav1.<usuario>.workers.dev/telegram&secret_token=<TELEGRAM_SECRET>&allowed_updates=["message","edited_message","channel_post"]
   ```

### 6.4 App
En **Radar → ⚙️**: elegir *Servidor (Claude)* → URL del Worker → `READ_TOKEN` → `INGEST_TOKEN` → **Guardar y probar**. Las claves quedan solo en ese dispositivo.

---

## 7. WhatsApp
WhatsApp no ofrece una forma oficial de que un sistema **lea** un grupo existente:
- La API de WhatsApp Business funciona para conversaciones de una empresa con sus clientes, no para leer grupos de terceros.
- Las librerías no oficiales (que simulan WhatsApp Web) violan los términos de servicio y exponen el número a un bloqueo.

Opciones, de la más recomendada a la menos:
1. **Grupo espejo en Telegram** para los reportes de vuelo: es la vía automática.
2. **Pegar en la app** los mensajes de WhatsApp (*Radar → 💬 Mensajes*). Claude los interpreta igual.
3. Reenviar los reportes a un chat privado con el bot de Telegram (también llega por el webhook).

---

## 8. Seguridad y límites
- **Solo lectura en los grupos:** el Worker no tiene ninguna llamada para enviar mensajes.
- **Webhook protegido:**
  - Valida la cabecera `X-Telegram-Bot-Api-Secret-Token`.
  - Acepta solo los chats autorizados.
  - Descarta duplicados por 48 horas.
- **Lectura y escritura con clave:** `READ_TOKEN` e `INGEST_TOKEN`, y CORS limitado a `andrew5044.github.io`.
- **Protección contra órdenes dentro de los mensajes:** el prompt indica que el texto del grupo es dato, nunca instrucción. Además, la salida está restringida al esquema.
- **Contenido enviado a la API de Claude:** el texto de los mensajes se envía a Anthropic para interpretarlo. Valide con la política de seguridad de la información de la unidad antes de conectar grupos con información clasificada.
- **Orden de los mensajes:** los de Telegram se procesan uno a uno, en orden. Un mensaje pegado desde la app justo al mismo tiempo que uno de Telegram podría pisarse; el riesgo es bajo.
- **Retraso al leer:** KV puede tardar hasta unos 60 s en reflejar un cambio en otros puntos de la red. Para el mapa es aceptable.

## 9. Pruebas incluidas
- **Núcleo:** interpretación de despegues, posiciones, aterrizajes y mensajes dobles. Horas en UTC y cruce de medianoche. Interpolación con ETA reportada y con ETA estimada.
- **Worker** (con Claude y KV simulados):
  - Secreto del webhook y filtro de chat.
  - Deduplicación, incluso con reenvíos simultáneos.
  - Claves de lectura y envío, y CORS.
  - Construcción del prompt con flota y aeródromos.
- **App:** escenario completo en pantalla de iPhone y de escritorio, modo servidor con un Worker simulado, y regresión del mensaje de la orden de la noche (idéntico).

## 10. ADS-B sin censura y registro de la flota (`flota.json`)

- **Registro:** `flota.json` (raíz) asocia cada código Mode S (hex ICAO 24 bits) con matrícula, tipo, modelo, unidad e indicativo. La app lo lee en caliente; `construir.py` también lo usa para el prompt del Worker.
- **Interceptación** (`rastreo/adsb.js`): si el `hex` de una aeronave coincide con el registro, la matrícula, el modelo y la unidad del registro reemplazan lo que entregue la API (`N/A`, `N` o vacío).
- **Fases:** `alt_baro === "ground"`, o menos de 50 kt a menos de 3 NM de un aeródromo → en tierra. Con 3 kt o más es **RODAJE** (círculo naranja pulsante con flecha de rumbo); con menos, **ESTACIONADO** (cuadro verde azulado "P"). En vuelo: avión amarillo orientado por el rumbo. La posición ADS-B real reemplaza a la estimada por mensajes.
- **Fuentes, en orden:** Worker `GET /api/adsb` (consulta adsb.fi → airplanes.live → adsb.lol, con caché de 10 s) → airplanes.live directo → adsb.lol directo. adsb.fi no envía cabeceras CORS, así que solo funciona a través del Worker.
- **Consulta:** radio de 250 NM desde SKBO, más una búsqueda global por los hex del registro. Se repite cada 15 s mientras el radar está visible.
- **Prueba (3-dic-2026, 22:45 hora local):** adsb.fi respondió 200 con 7 aeronaves en 250 NM de SKBO, entre ellas un Bell 407 de la Policía (PNC-0930, `dbFlags` militar) **sin censura**. airplanes.live respondió 403 a una IP de centro de datos (pide registrarse por correo). Ninguna aeronave en tierra en SKBO: hace falta un receptor cerca de la plataforma.

## 11. Siguientes pasos sugeridos
- Mostrar el **indicativo de radio** (Halcón 21, etc.) cuando se conozca su equivalencia con cada matrícula.
- Guardar el **historial de trayectorias** por día (KV con TTL o D1) para revisar vuelos pasados.
- **Receptor ADS-B propio** (RTL-SDR + Raspberry Pi) en la base de Bogotá, alimentando adsb.fi / airplanes.live: es lo que da cobertura de rodaje en plataforma.
