# Estados (Stories) y Perfil Anti-Ban

Documentación de dos cosas que van de la mano:

1. **Publicar Estados de WhatsApp** como proveedor de gateway (endpoint `/stories`).
2. **Perfil anti-ban** del gateway (cómo protege al número), con todas las perillas.

> Contexto: Baileys se conecta como **dispositivo vinculado** (companion de WhatsApp
> Web), no como el teléfono. Por eso el número es más vulnerable que el móvil y hay
> que comportarse como un cliente legítimo de bajo perfil. El `browser: [...]` solo
> cambia el nombre que aparece en "Dispositivos vinculados"; no engaña al protocolo.

---

## 1. Estados / Stories

Un Estado es **un solo mensaje** enviado a `status@broadcast` con una lista de
destinatarios (`statusJidList`). El riesgo de baneo **no es el estado en sí**, sino:

- `statusJidList` gigante (2000–3000 JIDs) → patrón de bot.
- JIDs inválidos en la lista (grupos, números que no existen).
- Publicar desde IP de datacenter sin warmup.
- Re-publicar muy seguido.

Ref: [Baileys issue #2309](https://github.com/WhiskeySockets/Baileys/issues/2309).

### Publicar un Estado

```
POST /:instanceId/stories
```

Body:

```jsonc
{
  "token": "TU_TOKEN",
  "type": "text",            // 'text' | 'image' | 'video'
  "text": "¡Promo hoy! 🍕",  // requerido si type=text
  "color": "#6C63FF",        // opcional (solo text): fondo hex o ARGB numérico
  "font": 1,                 // opcional (solo text): 0–4
  "image": "https://... | base64", // requerido si type=image
  "video": "https://... | base64", // requerido si type=video
  "caption": "pie de foto",  // opcional (image/video)
  "contacts": ["528110000000", "528120000000"] // opcional — ver Audiencia
}
```

Respuesta:

```jsonc
{
  "success": true,
  "status": "published",
  "id": "3EB0...",
  "type": "text",
  "audience": {
    "sentTo": 42,              // destinatarios reales tras validar/limitar
    "source": "known-contacts", // 'explicit' (mandaste contacts) | 'known-contacts'
    "truncated": false,         // true si la lista superó el tope y se recortó
    "cap": 500
  }
}
```

### Audiencia (clave anti-ban)

- **Sin `contacts`** → el estado se publica a tus **contactos reales** (quienes ya le
  han escrito al número; se toman del registro `knownContacts` del anti-ban). Así se
  comporta un teléfono normal. Antes quedaba solo tu propio número → **nadie lo veía**.
- **Con `contacts`** → solo esos números lo ven.
- La lista siempre se **valida** (descarta grupos `@g.us`, newsletters, vacíos e
  inválidos), se **deduplica**, se incluye el propio número vinculado y se **limita a
  500** destinatarios (`STATUS_MAX_AUDIENCE`). Si se recorta, `truncated: true`.

### Protecciones del endpoint

- **Cooldown de 30 s** entre estados por instancia (`STATUS_MIN_INTERVAL_MS`). Si lo
  violas responde `429` con `retryAfterMs`.
- **Audiencia vacía** → `400` (no publica "al vacío").
- Registra el envío en las métricas anti-ban (`recordMessageSent`).

### Borrar un Estado

```
DELETE /:instanceId/stories/:statusId
Body: { "token": "TU_TOKEN", "contacts": [...] }
```

La revocación usa la **misma audiencia validada** que al publicar, para que llegue a
los mismos contactos.

### Código

- Endpoint y helpers: [`src/routes.js`](../src/routes.js) (`buildStatusAudience`,
  `normalizeUserJid`, `POST/DELETE /stories`).

---

## 2. Perfil Anti-Ban

El motor vive en [`src/antiban.js`](../src/antiban.js). Toda salida de mensajes del
gateway pasa por `sendSafe()` → cola → rate-limit → delay humano → typing → envío.

Los valores por defecto **emulan los perfiles probados de
[baileys-antiban](https://github.com/kobie3717/baileys-antiban) y Evolution API**,
pero ajustados para **no romper bots interactivos** (respuestas ágiles, sin pausas de
minutos). **Todo es configurable por variable de entorno y reversible sin tocar
código.**

### Qué hace (capas activas)

| Capa | Comportamiento | Default |
|---|---|---|
| **Warmup 7 días** | Número NUEVO sube gradual: 20→36→65→117→210→378→680/día, luego libre. Los existentes se saltan el warmup al arrancar. | ON |
| **Delay entre mensajes** | Jitter Gaussian; es el que marca el ritmo humano real. | 1200–4000 ms |
| **"Escribiendo…"** | Indicador `composing` + espera proporcional al largo (~45 WPM). | 900–4000 ms |
| **Penalización chat nuevo** | Espera extra antes del 1er mensaje a un JID desconocido. | +2500 ms |
| **Burst allowance** | Los primeros N mensajes de una ráfaga salen instantáneos (respuestas ágiles). | 3 |
| **Techo anti-fuga** | Tope por hora/día. No descarta: la cola **espera**. | 500/h, 5000/día |
| **Pausas de fatiga** | Pausas largas cada N mensajes. OFF por defecto (colgarían un bot de soporte). | OFF |

### Protecciones para no romper producción

- **Instancias de presencia manual** (Candidatic Door, ver `MANUAL_PRESENCE_INSTANCES`
  en `store.js`): la cola **no les añade delay** ni typing; manejan su propio timing.
- **Techo alto**: el delay ya pacea; el techo solo atrapa fugas reales.
- **Warmup solo para números nuevos**: los existentes quedan intactos.

### Variables de entorno (Railway)

| Variable | Default | Para qué |
|---|---|---|
| `ANTIBAN_MIN_DELAY` | `1200` | Delay mínimo entre mensajes (ms) |
| `ANTIBAN_MAX_DELAY` | `4000` | Delay máximo entre mensajes (ms) |
| `ANTIBAN_TYPING_MS_PER_CHAR` | `60` | ms de "escribiendo" por carácter |
| `ANTIBAN_TYPING_MIN_MS` | `900` | Mínimo de "escribiendo" (ms) |
| `ANTIBAN_TYPING_MAX_MS` | `4000` | Máximo de "escribiendo" (ms); `0` lo apaga |
| `ANTIBAN_NEW_CHAT_PENALTY_MS` | `2500` | Penalización a chat nuevo (ms) |
| `ANTIBAN_BURST_ALLOWANCE` | `3` | Mensajes instantáneos por ráfaga |
| `ANTIBAN_BURST_WINDOW_MS` | `60000` | Idle que reinicia la ráfaga (ms) |
| `ANTIBAN_MAX_PER_HOUR` | `500` | Techo por hora |
| `ANTIBAN_MAX_PER_DAY` | `5000` | Techo por día |
| `ANTIBAN_WARMUP_OFF` | — | `true` desactiva el warmup |
| `ANTIBAN_WARMUP_D1` | `20` | Límite del día 1 del warmup |
| `ANTIBAN_BURST_PAUSE_MIN_MS` / `_MAX_MS` | `0` | Pausa de fatiga corta (opt-in) |
| `ANTIBAN_LONG_BREAK_MIN_MS` / `_MAX_MS` | `0` | Pausa de fatiga larga (opt-in) |

### Revertir al modo anterior (instantáneo / monitor-only)

```
ANTIBAN_MIN_DELAY=0
ANTIBAN_MAX_DELAY=0
ANTIBAN_TYPING_MAX_MS=0
ANTIBAN_WARMUP_OFF=true
```

### Monitoreo

- `GET /antiban/health` y `/antiban/health/:instanceId` — uso, ritmo, tasa de respuesta.
- `GET /antiban/risk/:instanceId` — Safety Meter (lifetime / respuesta / contactos).
- `POST /antiban/skip-warmup/:instanceId` — liberar warmup de un número establecido.
- `POST /antiban/queue/:instanceId/:action` — `pause` | `resume` | `clear`.

---

## El lever #1 que NO está en el código: IP residencial

Ningún delay compensa enviar/publicar desde una IP de datacenter (Railway). El gateway
soporta proxy vía `PROXY_URL` (ver `src/whatsapp.js`):

```
PROXY_URL=socks5://user:pass@ip-residencial:1080
```

Para los números que cargan más peso (sobre todo si publican Estados seguido),
enrútalos por un proxy **residencial del país del número**. Esto es lo que más reduce
baneos.
