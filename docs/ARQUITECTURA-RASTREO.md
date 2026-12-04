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
- **Núcleo compartido:** el mismo código aplica las reglas en el Worker y en el teléfono (modo *Este teléfono*, cuando aún no hay servidor). Las reglas son idénticas en los dos.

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

## 10. Siguientes pasos sugeridos
- Mostrar el **indicativo de radio** (Halcón 21, etc.) cuando se conozca su equivalencia con cada matrícula.
- Guardar el **historial de trayectorias** por día (KV con TTL o D1) para revisar vuelos pasados.
- **Superponer posiciones ADS-B reales** cuando exista una fuente que permita consultas desde el servidor (receptor propio, por ejemplo).

---

## 11. ADS-B en vivo híbrido: filtro estricto y reemplazo de "N/A"

### 11.1 Por qué no Flightradar24 como motor
- FR24 puede **bloquear por completo** las aeronaves militares y gubernamentales. Otras restringidas aparecen anonimizadas por tipo, sin datos identificativos. En ambos casos el ICAO24 no llega al público y no hay nada que emparejar.
- Su flujo de datos para sistemas propios exige un **acuerdo de licencia**. Su mapa incrustado es una página ajena en un marco: el navegador no permite leer ni cambiar sus etiquetas.
- adsb.lol, airplanes.live, adsb.fi y ADS-B Exchange **no filtran** aeronaves militares, y entregan el ICAO24 en bruto. Esas son las fuentes del motor híbrido.

### 11.2 Flujo
```
Fuentes ADS-B (en orden)            Worker /api/adsb                      App (Radar)
 1 receptor propio (aircraft.json) ┐                                    ┌ doble validación por ICAO24
 2 ADS-B Exchange · RapidAPI       ├→ filtrarADSB(): ICAO24 ∈ lista? ───┤ ADS-B manda sobre la estimación
 3 adsb.lol / airplanes.live /     │   sí → reemplaza N/A con base     │ ficha con "Datos internos aplicados"
   adsb.fi                         ┘   no → se descarta (y se cuenta)   └ amarillo = vivo · punteado = estimado
```

### 11.3 Reglas
- **Lista única:** `rastreo/flota-autorizada.json` (20 ICAO24). Al ejecutar `python3 rastreo/construir.py` llega al núcleo, al Worker y a la app.
- **Coincidencia exacta:** solo cuentan 6 dígitos hexadecimales que coinciden exactamente con uno de la lista. Se rechazan las direcciones no ICAO (TIS-B con prefijo `~`), los códigos parecidos y los duplicados.
- **Doble filtro:** el Worker filtra, y el navegador vuelve a validar cada ICAO24 antes de dibujar.
- **Valores considerados nulos:** `N/A`, `NA`, `No aplica`, `No disponible`, `Unknown`, `Desconocido`, `BLOCKED`, `Bloqueado`, `Restricted`, `Private`, `None`, `null`, vacío, `--`, `??`, `000000`.
- **Datos internos:**
  - *Matrícula:* siempre se muestra la de la base interna.
  - *Tipo, indicativo y operador/unidad:* se reemplazan solo cuando la fuente trae un valor nulo.
  - *Registro de cambios:* cada reemplazo queda en `reemplazados[]` y la ficha lo muestra (ej. `Indicativo: N/A → EJC1120`).
- **Prioridad de posición:** un dato ADS-B de menos de 120 s manda sobre la posición estimada por mensajes. Entre consultas se extrapola con rumbo y velocidad durante 60 s, para que el movimiento sea continuo.
- **Formatos aceptados:**
  - ADS-B v2 (`hex, r, t, flight, alt_baro, gs, track…`).
  - Vectores de OpenSky.
  - Objetos con `icao24/reg/type/callsign/altitude/ground_speed…`. Sirve para conectar un flujo con licencia sin reescribir el filtro.

### 11.4 Configuración del Worker
| Variable | Uso |
|---|---|
| `ADSB_FUENTES` | Orden de fuentes. Por defecto `receptor,adsbx,adsblol,airplaneslive,adsbfi` |
| `ADSB_RECEPTOR_URL` | `aircraft.json` de un receptor propio (tar1090/readsb). Es la opción más confiable |
| `ADSBX_RAPIDAPI_KEY` | ADS-B Exchange por RapidAPI. **De pago**; hace una consulta por ICAO24 cada vez que vence la caché |
| `ADSB_CACHE_S` | Segundos de caché de `/api/adsb`. Por defecto 15 |

> Prueba real del 1-dic-2026 desde Cloudflare: adsb.lol respondió 429, airplanes.live y adsb.fi 403, y OpenSky no aceptó la conexión (522). Sin receptor propio ni ADS-B Exchange de pago, `/api/adsb` probablemente vendrá vacío. El mapa sigue funcionando con la posición estimada por mensajes.

> **3-dic-2026 · adsb.fi en GitHub Actions.** El proceso `rastreo/opensky-a-firebase.js` consulta en cada ciclo, además de OpenSky, `opendata.adsb.fi/api/v2/hex/<ICAO24 de la flota>`. adsb.fi es una red comunitaria **sin censura LADD/militar**, y la búsqueda por hex cubre todo el país sin depender de la zona de OpenSky. Ese día, el EJC-1108 (0ACA88) que Flightradar24 mostraba como «N/A» cerca de Sucre lo tenía adsb.fi con indicativo `EJC1108`, y OpenSky no (además, la zona central de OpenSky deja fuera el norte). Cada fuente se consulta por separado: si una falla, la otra sigue. Por matrícula gana la posición más reciente.

> **4-dic-2026 · Capa «Otros militares».** El proceso también guarda en `radar_adsb.militares` las aeronaves sobre Colombia que adsb.fi marca como militares (`/api/v2/mil`, bit 1 de `dbFlags`) o cuyo indicativo o matrícula es de la Fuerza Pública (`FAC`, `EJC`, `ARC`, `PNC`, también en los vectores de OpenSky). La flota autorizada se excluye porque tiene su propia capa. Cada aeronave se conserva 15 min tras su última señal. En la app aparece en verde, con etiqueta fija y una ventana de detalles, y se activa o desactiva desde el menú de capas (*Otros militares*). El tráfico civil nunca se muestra.

> **4-dic-2026 · Flightradar24 (de pago, opcional).** Con el secreto del repositorio `FR24_API_TOKEN` (token de **producción** de fr24api.flightradar24.com), el proceso consulta cada 5 min (`FR24_INTERVALO_MIN`) las posiciones en vivo de los tipos de la flota (`AN32, AC90, AC95, B350, BE20, BE9L, C208, C212`) sobre Colombia. Cada registro pasa por el mismo filtro estricto: si su `hex` está en `flota-autorizada.json`, se muestra con la matrícula interna aunque Flightradar24 la entregue como «N/A». Los que vienen sin matrícula y no son de la flota van a «Otros militares». Si el token es de pruebas (sandbox), la API devuelve vuelos ficticios fuera de Colombia: el proceso lo detecta, los descarta y lo marca en `radar_adsb.fr24.muestra`.

### 11.5 Unidad e indicativo
En `rastreo/flota-autorizada.json`, llena `unidad` (escuadrón o unidad) y `callsign` (indicativo de radio) para cada aeronave. Luego ejecuta `python3 rastreo/construir.py`. Con esos datos:
- La ficha muestra la unidad y el indicativo reales.
- Claude puede reconocer los indicativos de radio en los mensajes del grupo.

> **4-dic-2026 · Aeronaves anónimas de Flightradar24.** Con el token de producción, FR24 sí entrega posición, tipo, altitud y velocidad de las aeronaves bloqueadas, pero **sin hex, matrícula ni indicativo**. No se pueden emparejar con certeza. El proceso las guarda en `radar_adsb.militares` con id `FR24-<fr24_id>` (contador en `radar_adsb.fr24.sinIdentificar`), y la app las muestra en verde como «`<tipo>` · sin identificar». Si hay **una sola** anónima de un tipo y **una sola** aeronave de la flota de ese tipo en vuelo (según los mensajes del grupo o su última señal ADS-B en vuelo de los últimos 90 min, y sin señal ADS-B vigente), la etiqueta pasa a «¿EJC-xxxx?». La ventana advierte que es una inferencia **no confirmada**. La identificación exacta solo es posible con receptores ADS-B propios.

> **4-dic-2026 · Flightradar24 directo en la app.** La API de FR24 permite llamadas desde el navegador (CORS), así que no hace falta el secreto de GitHub. En **⚙️ Ajustes → Token de Flightradar24** se pega el token una vez. Queda guardado solo en ese dispositivo (`localStorage`, nunca en el repositorio). Mientras el radar está abierto, la app consulta FR24 cada 60 s (`FR24_CADA_MS`) con los tipos de la flota sobre Colombia. Aplica el mismo filtro estricto por hex y une el resultado con lo que llega de Firebase (por matrícula gana la señal más reciente). Las aeronaves anónimas van a la capa verde.

> **4-dic-2026 · Trayectoria y movimiento continuo.** Al tocar una aeronave (de la flota o verde), el mapa dibuja su recorrido, coloreado por altitud: amarillo en tierra, verde bajo, azul y violeta alto. Si viene de Flightradar24, se pide **una vez** su recorrido completo desde el despegue (`/api/flight-tracks?flight_id=…`, unos 40 créditos) y luego se alarga con cada señal nueva. Si viene de otra fuente, se arma con las señales recibidas mientras la app está abierta. Las aeronaves verdes ahora avanzan entre consultas según su velocidad y rumbo, como ya lo hacía la flota. FR24 se consulta cada 60 s, o cada 30 s mientras hay una aeronave seleccionada, y de inmediato al volver a la app.

> **4-dic-2026 · Tiempo real.** El proceso automático consulta adsb.fi cada 20 s (`CICLO_S`). OpenSky sigue cada 240 s por sus créditos. Cada aeronave vista suma un punto a `radar_rastros/<clave>`: matrícula sin guiones para la flota, hex o `FR24-<id>` para las demás. Se guardan las últimas 3 h, hasta 600 puntos. La app solo descarga esa ruta al tocar una aeronave, y une ese recorrido con el de FR24 (`flight-tracks`) y con las señales recibidas en la app. Con una aeronave tocada, la app pide su posición a FR24 cada 15 s con `flight-positions/light` en una zona de ±0,7°. El mapa se redibuja cada 2 s, avanzando cada avión según velocidad y rumbo. Si FR24 responde «límite de consultas» (429), se conserva el último dato y se pausa 60 s. **Auto-actualización:** `version.json` debe coincidir con `VERSION_APP` en `rastreo.js` y con el `?v=` de `index.html`. Si la app publicada es más nueva, la página se recarga sola, como máximo una vez cada 10 min por versión.

> **4-dic-2026 · Asignar matrícula a las ocultas.** En la ventana de una aeronave verde que viene de FR24 sin hex hay un botón **«Es de la BAAV1: asignar matrícula»**. Pide el número (ej. 1147) y guarda `radar_asignaciones/<fr24_id> = { matricula, ms }` en Firebase, así que la ven todos los teléfonos. Vale mientras dure ese vuelo, porque FR24 cambia el `fr24_id` en cada vuelo, y como máximo 24 h. La aeronave pasa a la capa de la flota con su matrícula, su trayectoria y la etiqueta «ASIGNADA A MANO». Desde la ficha se puede **Quitar**. También existe la identificación automática por tipo exclusivo (`TIPOS_EXCLUSIVOS`), que solo aplica si la flota tiene **una sola** aeronave de ese tipo. Hoy no aplica a los AN-32, porque hay dos (EJC-1146 y EJC-1147).

> **4-dic-2026 · Solo Flightradar24 + despegues y aterrizajes automáticos.** A pedido del dueño, el mapa usa solo FR24 (`SOLO_FR24 = true` en `rastreo.js`). Se quitó el horario del proceso de OpenSky/adsb.fi (`rastreo-adsb.yml` solo arranca a mano), y las trayectorias salen de `flight-tracks` de FR24.
> **Eventos automáticos** (`radar_eventos/<fr24_id>_<DESPEGUE|ATERRIZAJE>`, compartidos entre teléfonos):
> - **Despegue:** cuando una aeronave de la flota (identificada por hex o asignada) aparece en el aire, se pide su recorrido completo. El despegue es el primer punto en el aire después de uno en tierra, y el origen es el aeródromo a ≤ 8 km de ese punto. Si FR24 la vio ya en el aire, se toma el aeródromo a ≤ 20 km del primer punto si iba bajo (< 6.000 ft), y se marca como probable.
> - **Aterrizaje:** FR24 la muestra en tierra después de volar, en el aeródromo a ≤ 10 km. **Aterrizaje probable:** pierde la señal (> 3 min) descendiendo (< −150 ft/min) por debajo de 12.000 ft y a ≤ 30 km de un aeródromo.
> - Cada evento se aplica al estado de la flota (en vuelo / en tierra, origen, destino, horas) igual que un mensaje del grupo. Si hay un reporte del grupo posterior, manda el reporte. Los eventos de menos de 30 min muestran un aviso.
