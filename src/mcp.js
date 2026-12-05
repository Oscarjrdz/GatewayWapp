/**
 * src/mcp.js  —  MCP server del Gateway de WhatsApp para Grok (xAI)
 *
 * Expone un endpoint único (POST /mcp) que habla el protocolo Model Context
 * Protocol en modo Streamable HTTP *stateless*: cada POST JSON-RPC se contesta
 * con un solo `application/json` (sin SSE, sin sesiones). Grok se conecta a esta
 * URL desde grok.com/connectors (Custom) o vía Remote MCP Tools de la API de xAI.
 *
 * Adaptado del MCP de Candidatic (api/mcp/index.js), pero este Gateway es un
 * Express/CommonJS de larga vida (Railway) SIN Redis: las tools llaman a las
 * funciones de whatsapp.js / store.js EN PROCESO (sin self-fetch) y la config
 * (token + kill switch) vive en data/mcp.json.
 *
 * Seguridad:
 *   - Auth: header `Authorization: Bearer <token>` comparado (tiempo ~constante)
 *     contra el token de config (env MCP_TOKEN gana; si no, el de data/mcp.json).
 *   - Kill switch: `enabled` en la config. Si está apagado → se rechaza todo.
 *
 * Admin (para ver/rotar el token y el switch desde el dashboard o curl):
 *   GET/PUT /admin/mcp/config  protegido por ADMIN_SECRET (mismo patrón que
 *   /admin/:instanceId/credentials).
 *
 * Tools: listar, ver, crear, editar, QR, re-cargar QR (fresh), reconectar,
 * pausar, reanudar y eliminar instancias.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');

const {
    getInstances,
    getInstance,
    updateInstance,
    deleteInstance,
    defaultSettings
} = require('./store');
const {
    createSession,
    deleteSession,
    forceReconnect,
    pauseSession,
    resumeSession,
    getSessionState,
    getSessionQr
} = require('./whatsapp');

// ─────────────────────────────────────────────────────────────────────────────
// Identidad del servidor MCP
// ─────────────────────────────────────────────────────────────────────────────
const SERVER_INFO = {
    name: 'gateway-wpp',
    title: 'Gateway WhatsApp',
    version: '1.0.0'
};
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const PREFERRED_PROTOCOL_VERSION = '2025-06-18';

// ─────────────────────────────────────────────────────────────────────────────
// Config (token + kill switch) persistida en data/mcp.json
// ─────────────────────────────────────────────────────────────────────────────
const CONFIG_FILE = path.resolve(__dirname, '../data/mcp.json');

function newToken() {
    return `gwmcp_${crypto.randomBytes(24).toString('hex')}`;
}

function loadConfig() {
    let cfg = {};
    try {
        if (fs.existsSync(CONFIG_FILE)) {
            cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) || {};
        }
    } catch (_) { cfg = {}; }

    let changed = false;
    if (!cfg.token) { cfg.token = newToken(); changed = true; }
    if (typeof cfg.enabled !== 'boolean') { cfg.enabled = true; changed = true; }
    if (changed) saveConfig(cfg);
    return cfg;
}

function saveConfig(cfg) {
    try {
        const dir = path.dirname(CONFIG_FILE);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
    } catch (err) {
        console.error('[MCP] Failed to write mcp.json:', err.message);
    }
}

// env MCP_TOKEN, si existe, es la autoridad (útil en Railway); si no, el de disco.
function effectiveToken() {
    return process.env.MCP_TOKEN || loadConfig().token;
}

// ─────────────────────────────────────────────────────────────────────────────
// Auth helpers
// ─────────────────────────────────────────────────────────────────────────────
function extractBearer(req) {
    const h = req.headers?.authorization || req.headers?.Authorization || '';
    return String(h).replace(/^Bearer\s+/i, '').trim();
}

// Comparación en tiempo (razonablemente) constante para no filtrar por timing.
function safeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}

// Log de diagnóstico en memoria (ring de 50). Sirve para ver si las peticiones de
// Grok LLEGAN al Gateway cuando algo falla desde su lado.
const _mcpLog = [];
function logMcp(req, info) {
    try {
        const ua = String(req.headers?.['user-agent'] || '').slice(0, 120);
        const ip = String(req.headers?.['x-forwarded-for'] || req.headers?.['x-real-ip'] || req.ip || '').split(',')[0].trim();
        _mcpLog.unshift({ t: new Date().toISOString(), ip, ua, ...info });
        if (_mcpLog.length > 50) _mcpLog.length = 50;
    } catch (_) { /* nunca romper la request por el log */ }
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers de instancia
// ─────────────────────────────────────────────────────────────────────────────
// Grok puede mandar "instance123" o "123"; aceptamos ambos.
function normalizeId(instanceId) {
    let id = String(instanceId || '').trim();
    if (id.startsWith('instance')) id = id.slice('instance'.length);
    return id;
}

function requireInstance(instanceId) {
    const id = normalizeId(instanceId);
    if (!id) throw new Error('Falta instance_id');
    const inst = getInstance(id);
    if (!inst) throw new Error(`Instancia no encontrada: ${instanceId}`);
    return { id, inst };
}

// Vista pública de una instancia (nunca expone el token salvo al crearla).
function publicView(id) {
    const inst = getInstance(id) || {};
    return {
        instance_id: `instance${id}`,
        id,
        instance_name: inst.instance_name || '',
        status: getSessionState(id),
        paused: !!inst.paused,
        has_qr: !!getSessionQr(id),
        webhook_url: inst.webhook_url || '',
        webhook_message_received: !!inst.webhook_message_received,
        messages_sent: inst.messages_sent || 0,
        messages_received: inst.messages_received || 0
    };
}

// QR almacenado como data URL (data:image/png;base64,...). Lo convertimos a un
// bloque de contenido MCP de tipo image para que Grok pueda mostrarlo.
function qrImageContent(qr) {
    if (!qr || typeof qr !== 'string') return null;
    const m = qr.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.*)$/);
    if (!m) return null;
    return { type: 'image', data: m[2], mimeType: m[1] };
}

// Espera (poll corto) a que aparezca un QR nuevo o la instancia quede conectada.
async function waitForQr(id, timeoutMs = 9000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const st = getSessionState(id);
        if (st === 'authenticated') return { status: st, qr: null };
        const qr = getSessionQr(id);
        if (qr) return { status: getSessionState(id), qr };
        await new Promise(r => setTimeout(r, 500));
    }
    return { status: getSessionState(id), qr: getSessionQr(id) };
}

// Construye la respuesta de las tools de QR: JSON + (si hay) imagen del QR.
function qrResponse(id, note) {
    const qr = getSessionQr(id);
    const status = getSessionState(id);
    const img = qrImageContent(qr);
    const value = {
        instance_id: `instance${id}`,
        status,
        has_qr: !!qr,
        note: note || (status === 'authenticated'
            ? 'La instancia ya está conectada; no se requiere QR.'
            : qr ? 'Escanea el QR adjunto desde WhatsApp → Dispositivos vinculados.'
                 : 'Aún no hay QR disponible; vuelve a pedir get_qr en unos segundos.')
    };
    if (img) value.__content = [img];
    return value;
}

// ─────────────────────────────────────────────────────────────────────────────
// Registro de TOOLS
// Cada tool: { description, inputSchema, handler(args) -> any }
// ─────────────────────────────────────────────────────────────────────────────
const INSTANCE_ARG = {
    instance_id: { type: 'string', description: 'ID de la instancia, p. ej. "instance1a2b3c" o "1a2b3c".' }
};

const TOOLS = {
    list_instances: {
        description: 'Lista TODAS las instancias de WhatsApp del Gateway con su estado (authenticated/qr/paused/disconnected/connecting), si tienen QR pendiente y sus contadores de mensajes.',
        inputSchema: { type: 'object', properties: {} },
        handler: async () => {
            const ids = Object.keys(getInstances());
            return { count: ids.length, instances: ids.map(publicView) };
        }
    },

    get_instance: {
        description: 'Devuelve el detalle y estado de una instancia: estado de conexión, si está pausada, si hay QR pendiente, su webhook y contadores.',
        inputSchema: { type: 'object', properties: { ...INSTANCE_ARG }, required: ['instance_id'] },
        handler: async (args) => {
            const { id } = requireInstance(args.instance_id);
            return publicView(id);
        }
    },

    create_instance: {
        description: 'Crea una NUEVA instancia de WhatsApp. Devuelve su instance_id y token (guárdalo: es el único momento en que se muestra) e intenta devolver el QR inicial para vincular el teléfono.',
        inputSchema: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'Nombre opcional para identificar la instancia (instance_name).' }
            }
        },
        handler: async (args) => {
            const id = uuidv4().replace(/-/g, '').substring(0, 10);
            const token = uuidv4().replace(/-/g, '');
            const patch = { ...defaultSettings, token };
            if (args?.name) patch.instance_name = String(args.name);
            updateInstance(id, patch);
            await createSession(id);

            const { qr, status } = await waitForQr(id);
            const value = {
                instance_id: `instance${id}`,
                id,
                token,
                instance_name: patch.instance_name || '',
                status,
                has_qr: !!qr,
                note: qr
                    ? 'Instancia creada. Escanea el QR adjunto para vincular el teléfono. El token solo se muestra ahora.'
                    : 'Instancia creada. El QR aún no está listo; pide get_qr en unos segundos. El token solo se muestra ahora.'
            };
            const img = qrImageContent(qr);
            if (img) value.__content = [img];
            return value;
        }
    },

    update_instance: {
        description: 'Edita la configuración de una instancia: nombre y ajustes de webhook. Solo cambia los campos que envíes; no toca el token ni la sesión de WhatsApp.',
        inputSchema: {
            type: 'object',
            properties: {
                ...INSTANCE_ARG,
                name: { type: 'string', description: 'Nuevo nombre (instance_name).' },
                webhook_url: { type: 'string', description: 'URL del webhook (string vacío para desactivar).' },
                webhook_auth_header: { type: 'string', description: 'Nombre del header de auth del webhook, p. ej. "Authorization".' },
                webhook_auth_value: { type: 'string', description: 'Valor del header de auth, p. ej. "Bearer xxx".' },
                webhook_self_chat: { type: 'boolean', description: 'Emitir también eventos del chat consigo mismo.' },
                webhook_message_received: { type: 'boolean', description: 'Emitir webhook al recibir mensajes.' },
                webhook_message_create: { type: 'boolean', description: 'Emitir webhook al crear/enviar mensajes.' },
                webhook_message_ack: { type: 'boolean', description: 'Emitir webhook en ACKs (entregado/leído).' }
            },
            required: ['instance_id']
        },
        handler: async (args) => {
            const { id } = requireInstance(args.instance_id);
            // Lista blanca: nunca permitimos editar token ni contadores desde aquí.
            const allowed = {
                name: 'instance_name',
                webhook_url: 'webhook_url',
                webhook_auth_header: 'webhook_auth_header',
                webhook_auth_value: 'webhook_auth_value',
                webhook_self_chat: 'webhook_self_chat',
                webhook_message_received: 'webhook_message_received',
                webhook_message_create: 'webhook_message_create',
                webhook_message_ack: 'webhook_message_ack'
            };
            const patch = {};
            for (const [argKey, storeKey] of Object.entries(allowed)) {
                if (args[argKey] !== undefined) patch[storeKey] = args[argKey];
            }
            if (Object.keys(patch).length === 0) {
                throw new Error('No enviaste ningún campo editable (name, webhook_url, webhook_*).');
            }
            updateInstance(id, patch);
            return { updated: Object.keys(patch), instance: publicView(id) };
        }
    },

    get_qr: {
        description: 'Devuelve el QR ACTUAL de una instancia (como imagen) para vincular el teléfono, sin reiniciar nada. Si ya está conectada, lo indica.',
        inputSchema: { type: 'object', properties: { ...INSTANCE_ARG }, required: ['instance_id'] },
        handler: async (args) => {
            const { id } = requireInstance(args.instance_id);
            return qrResponse(id);
        }
    },

    refresh_qr: {
        description: 'Fuerza un QR NUEVO: borra las credenciales y regenera el emparejamiento (úsalo cuando el QR caducó o la vinculación se rompió). Devuelve el QR fresco como imagen. ⚠ Desvincula el teléfono actual.',
        inputSchema: { type: 'object', properties: { ...INSTANCE_ARG }, required: ['instance_id'] },
        handler: async (args) => {
            const { id } = requireInstance(args.instance_id);
            // forceReconnect ignora el flag paused: reactivamos la instancia primero.
            if (getInstance(id)?.paused) updateInstance(id, { paused: false });
            await forceReconnect(id);
            await waitForQr(id);
            return qrResponse(id, 'Credenciales reiniciadas. Escanea el QR adjunto para re-vincular el teléfono.');
        }
    },

    reconnect_instance: {
        description: 'Reconecta una instancia usando sus credenciales existentes (NO borra la vinculación). Útil si quedó caída. Usa refresh_qr si lo que necesitas es un QR nuevo.',
        inputSchema: { type: 'object', properties: { ...INSTANCE_ARG }, required: ['instance_id'] },
        handler: async (args) => {
            const { id } = requireInstance(args.instance_id);
            if (getInstance(id)?.paused) updateInstance(id, { paused: false });
            await createSession(id);
            const { status } = await waitForQr(id, 6000);
            return { instance_id: `instance${id}`, status, has_qr: !!getSessionQr(id), note: 'Reconexión disparada.' };
        }
    },

    pause_instance: {
        description: 'Pausa una instancia: la desconecta de WhatsApp SIN borrar su vinculación y evita que se auto-reconecte. El teléfono sigue emparejado; usa resume_instance para reactivarla sin escanear QR.',
        inputSchema: { type: 'object', properties: { ...INSTANCE_ARG }, required: ['instance_id'] },
        handler: async (args) => {
            const { id } = requireInstance(args.instance_id);
            await pauseSession(id);
            return { instance_id: `instance${id}`, status: getSessionState(id), paused: true, note: 'Instancia pausada (credenciales conservadas).' };
        }
    },

    resume_instance: {
        description: 'Reanuda una instancia pausada: la vuelve a conectar usando sus credenciales guardadas (normalmente sin QR).',
        inputSchema: { type: 'object', properties: { ...INSTANCE_ARG }, required: ['instance_id'] },
        handler: async (args) => {
            const { id } = requireInstance(args.instance_id);
            await resumeSession(id);
            const { status } = await waitForQr(id, 6000);
            return qrResponse(id, status === 'authenticated'
                ? 'Instancia reanudada y conectada.'
                : 'Instancia reanudada; reconectando. Si pide QR, escanéalo.');
        }
    },

    delete_instance: {
        description: 'ELIMINA una instancia permanentemente: cierra sesión en WhatsApp, borra sus credenciales y la quita del Gateway. Requiere confirm:true. No se puede deshacer.',
        inputSchema: {
            type: 'object',
            properties: {
                ...INSTANCE_ARG,
                confirm: { type: 'boolean', description: 'Debe ser true para confirmar la eliminación permanente.' }
            },
            required: ['instance_id', 'confirm']
        },
        handler: async (args) => {
            const { id } = requireInstance(args.instance_id);
            if (args.confirm !== true) {
                throw new Error('Eliminación no confirmada: envía confirm:true para borrar la instancia.');
            }
            try {
                await deleteSession(id);
            } catch (err) {
                console.error(`[${id}] MCP delete: session cleanup failed: ${err.message}`);
            }
            deleteInstance(id);
            return { deleted: true, instance_id: `instance${id}` };
        }
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// JSON-RPC
// ─────────────────────────────────────────────────────────────────────────────
function rpcResult(id, result) { return { jsonrpc: '2.0', id, result }; }
function rpcError(id, code, message) { return { jsonrpc: '2.0', id, error: { code, message } }; }

function toolList() {
    return Object.entries(TOOLS).map(([name, def]) => ({
        name,
        description: def.description,
        inputSchema: def.inputSchema
    }));
}

async function handleRpc(msg) {
    const isNotification = msg == null || msg.id === undefined || msg.id === null;
    const id = isNotification ? null : msg.id;
    const method = msg?.method;

    if (method === 'initialize') {
        const requested = msg?.params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : PREFERRED_PROTOCOL_VERSION;
        return rpcResult(id, {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO
        });
    }

    if (method === 'ping') return rpcResult(id, {});

    // Notificaciones del ciclo de vida (initialized, cancelled, etc.) → 202 sin cuerpo.
    if (isNotification || String(method || '').startsWith('notifications/')) {
        return null;
    }

    if (method === 'tools/list') {
        return rpcResult(id, { tools: toolList() });
    }

    if (method === 'tools/call') {
        const name = msg?.params?.name;
        const def = TOOLS[name];
        if (!def) return rpcError(id, -32602, `Tool desconocida: ${name}`);
        try {
            const value = await def.handler(msg?.params?.arguments || {});
            // Si la tool devolvió bloques de contenido extra (p. ej. imagen del QR),
            // se adjuntan después del texto JSON. __content no viaja en el JSON.
            const extra = value && value.__content;
            const clean = value && typeof value === 'object' ? { ...value } : value;
            if (clean && typeof clean === 'object') delete clean.__content;
            const content = [{ type: 'text', text: JSON.stringify(clean) }];
            if (Array.isArray(extra)) content.push(...extra);
            return rpcResult(id, { content });
        } catch (e) {
            console.error(`[MCP] tool ${name} failed:`, e.message);
            return rpcResult(id, {
                content: [{ type: 'text', text: `Error: ${e.message}` }],
                isError: true
            });
        }
    }

    return rpcError(id, -32601, `Método no soportado: ${method}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Handlers HTTP (montados por registerMcpRoutes)
// ─────────────────────────────────────────────────────────────────────────────
async function mcpHandler(req, res) {
    if (req.method === 'OPTIONS') return res.status(200).end();

    // Streamable HTTP admite GET para abrir SSE; este server es stateless → 405.
    if (req.method === 'GET') {
        return res.status(405).json({ error: 'Este MCP es stateless; usa POST.' });
    }
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    const cfg = loadConfig();
    const expected = effectiveToken();
    const presented = extractBearer(req);
    if (!expected || !presented || !safeEqual(presented, expected)) {
        logMcp(req, { status: 401, reason: 'auth_fail', hasAuth: !!presented });
        return res.status(401).json({ error: 'No autorizado' });
    }
    if (!cfg.enabled) {
        logMcp(req, { status: 403, reason: 'disabled' });
        return res.status(403).json({ error: 'El MCP está apagado en el Gateway.' });
    }

    let body = req.body;
    if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch { return res.status(400).json(rpcError(null, -32700, 'JSON inválido')); }
    }

    const methods = Array.isArray(body)
        ? body.map(m => m?.method).filter(Boolean).join(',')
        : (body?.method || '?');
    const toolName = !Array.isArray(body) && body?.method === 'tools/call' ? body?.params?.name : undefined;

    try {
        if (Array.isArray(body)) {
            const out = [];
            for (const msg of body) {
                const r = await handleRpc(msg);
                if (r) out.push(r);
            }
            logMcp(req, { status: out.length ? 200 : 202, reason: 'ok', method: methods });
            if (!out.length) return res.status(202).end();
            return res.status(200).json(out);
        }

        const result = await handleRpc(body);
        logMcp(req, { status: result ? 200 : 202, reason: 'ok', method: methods, tool: toolName });
        if (!result) return res.status(202).end();
        return res.status(200).json(result);
    } catch (e) {
        logMcp(req, { status: 500, reason: 'error', method: methods, error: e.message });
        return res.status(200).json(rpcError(body?.id ?? null, -32603, `Error interno: ${e.message}`));
    }
}

// Panel admin: ver/rotar token y encender/apagar el MCP. Protegido por ADMIN_SECRET
// (mismo default que /admin/:instanceId/credentials).
function mcpConfigHandler(req, res) {
    const ADMIN_SECRET = process.env.ADMIN_SECRET || '8116038195';
    const secret = req.query.secret || req.headers['x-admin-secret'];
    if (secret !== ADMIN_SECRET) return res.status(403).json({ error: 'Forbidden' });

    const cfg = loadConfig();
    const envToken = !!process.env.MCP_TOKEN;

    if (req.method === 'GET') {
        return res.json({
            enabled: cfg.enabled,
            token: effectiveToken(),
            token_source: envToken ? 'env (MCP_TOKEN)' : 'file',
            path: '/mcp',
            recentLog: _mcpLog.slice(0, 25)
        });
    }

    if (req.method === 'PUT') {
        const { enabled, action } = req.body || {};
        if (action === 'rotate') {
            if (envToken) {
                return res.status(409).json({ error: 'El token viene de la env MCP_TOKEN; rótalo cambiando esa variable.' });
            }
            cfg.token = newToken();
            saveConfig(cfg);
            return res.json({ success: true, token: cfg.token });
        }
        if (typeof enabled === 'boolean') {
            cfg.enabled = enabled;
            saveConfig(cfg);
            return res.json({ success: true, enabled: cfg.enabled });
        }
        return res.status(400).json({ error: 'Nada que actualizar (enabled:boolean o action:"rotate").' });
    }

    return res.status(405).json({ error: 'Method not allowed' });
}

function registerMcpRoutes(app) {
    // Asegura que la config exista y loguea dónde conectar al arrancar.
    loadConfig();
    app.options('/mcp', mcpHandler);
    app.get('/mcp', mcpHandler);
    app.post('/mcp', mcpHandler);
    app.get('/admin/mcp/config', mcpConfigHandler);
    app.put('/admin/mcp/config', mcpConfigHandler);
    console.log('[MCP] Endpoint listo en POST /mcp (token en data/mcp.json o env MCP_TOKEN).');
}

module.exports = { registerMcpRoutes };
