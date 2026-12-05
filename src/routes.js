const express = require('express');
const { getInstances, updateInstance, deleteInstance, defaultSettings } = require('./store');
const { createSession, getSessionState, getSessionQr, getSocket, deleteSession, forceReconnect } = require('./whatsapp');
const { v4: uuidv4 } = require('uuid');
const { sendSafe, canSendNow, getHealthReport, calculateRiskScore, getMetrics, skipWarmup, getQueue, humanize, humanizeAfter, fingerprintText, recordMessageSent } = require('./antiban');
const { registerMcpRoutes } = require('./mcp');

const requireAuth = (req, res, next) => {
    let instanceId = req.params.instanceId;
    // support both /instance123/ and /123/
    if (instanceId.startsWith('instance')) {
        instanceId = instanceId.replace('instance', '');
    }
    
    // Check token in body or query
    const token = req.body?.token || req.query?.token;
    if (!token) return res.status(401).json({ error: 'Token is required' });
    
    const instances = getInstances();
    const instance = instances[instanceId];
    
    if (!instance) return res.status(404).json({ error: 'Instance not found' });
    if (instance.token !== token) return res.status(403).json({ error: 'Invalid token' });
    
    req.instanceId = instanceId;
    req.instance = instance;
    next();
};

const formatJid = (number) => {
    if (!number) return '';
    let numStr = number.toString();
    if (numStr.includes('@c.us')) numStr = numStr.replace('@c.us', '@s.whatsapp.net');

    let parts = numStr.split('@');
    let bare = parts[0].replace(/[^0-9]/g, '');
    let domain = parts[1] || (bare.length > 18 ? 'g.us' : 's.whatsapp.net');
    return `${bare}@${domain}`;
};

// ─── WhatsApp Status (Stories) — Anti-Ban Helpers ────────────────────────────
// A status is a SINGLE message to status@broadcast carrying a participant list
// (statusJidList). The ban risk is NOT the post itself but: (a) a huge list
// (2000-3000 JIDs = bot pattern), (b) invalid/group JIDs in the list,
// (c) posting from a datacenter IP with no warmup, and (d) rapid re-posting.
// See Baileys issue #2309. We mitigate all four below.

// Cap the audience well under the ~2k that trips WhatsApp's spam heuristics.
const STATUS_MAX_AUDIENCE = 500;
// Minimum seconds between two status posts on the same instance (anti-accidental-spam).
const STATUS_MIN_INTERVAL_MS = 30000;
// Last-post timestamp per instance (in-memory; resets on restart).
const _lastStatusPostAt = {};

// Normalize any input to a canonical personal-user JID, or null if it is not
// a valid status recipient (groups, newsletters, status itself, empty → dropped).
const normalizeUserJid = (input) => {
    if (!input) return null;
    const jid = formatJid(input);
    if (!jid || !jid.endsWith('@s.whatsapp.net')) return null; // drops @g.us / @newsletter
    const bare = jid.split('@')[0];
    if (!bare || bare.length < 8) return null; // not a plausible phone number
    return jid;
};

/**
 * Build the ban-safe audience (statusJidList) for a status post.
 * - If the caller passes `contacts`, we use (and validate) that list.
 * - If not, we default to the instance's REAL known contacts (people who have
 *   messaged this number) — the way a real phone behaves — instead of nobody.
 * - Always includes the bot's own JID (so the post shows on the linked phone).
 * - Dedupes and caps at STATUS_MAX_AUDIENCE.
 * Returns { jidList, total, truncated, source }.
 */
const buildStatusAudience = (sock, instanceId, contacts) => {
    const set = new Set();
    let source;

    if (Array.isArray(contacts) && contacts.length > 0) {
        source = 'explicit';
        for (const c of contacts) {
            const jid = normalizeUserJid(c);
            if (jid) set.add(jid);
        }
    } else {
        // Default audience: real contacts who have interacted with this number.
        source = 'known-contacts';
        const known = getMetrics(instanceId)?.knownContacts;
        if (known) {
            for (const c of known) {
                const jid = normalizeUserJid(c);
                if (jid) set.add(jid);
            }
        }
    }

    // Always include the linked phone so the status is visible on the device.
    const botJid = sock.user?.id ? sock.user.id.split(':')[0] + '@s.whatsapp.net' : null;
    if (botJid) set.add(botJid);

    let jidList = Array.from(set);
    const total = jidList.length;
    const truncated = total > STATUS_MAX_AUDIENCE;
    if (truncated) jidList = jidList.slice(0, STATUS_MAX_AUDIENCE);

    return { jidList, total, truncated, source };
};

const initRoutes = (app) => {
    // MCP server para Grok (POST /mcp) + panel admin (/admin/mcp/config).
    // Se monta primero; sus rutas son literales y no chocan con /:instanceId/*.
    registerMcpRoutes(app);

    // Generate new instance
    app.post('/instances', async (req, res) => {
        const id = uuidv4().replace(/-/g, '').substring(0, 10);
        const token = uuidv4().replace(/-/g, '');
        
        updateInstance(id, { ...defaultSettings, token });
        await createSession(id);
        
        res.json({ instance_id: `instance${id}`, token });
    });

    // Get System/Network Info (Proxy Details)
    app.get('/system/info', async (req, res) => {
        try {
            const axios = require('axios');
            const { SocksProxyAgent } = require('socks-proxy-agent');
            let options = { timeout: 10000 };
            const proxyUrl = process.env.PROXY_URL;
            if (proxyUrl) {
                const agent = new SocksProxyAgent(proxyUrl);
                options.httpAgent = agent;
                options.httpsAgent = agent;
            }
            // ip-api.com is an open JSON IP lookup API
            const response = await axios.get('http://ip-api.com/json', options);
            res.json({
                success: true,
                using_proxy: !!proxyUrl,
                proxy_url: proxyUrl ? proxyUrl.replace(/\/\/[^@]*@/, '//***@') : null,
                network: {
                    ip: response.data.query,
                    country: response.data.country,
                    countryCode: response.data.countryCode,
                    city: response.data.city,
                    isp: response.data.isp,
                    org: response.data.org
                }
            });
        } catch (err) {
            res.json({
                success: false,
                using_proxy: !!process.env.PROXY_URL,
                error: 'Fallo al resolver IP externa',
                details: err.message
            });
        }
    });

    // List all instances (Personal Dashboard Only)
    app.get('/instances', (req, res) => {
        const instances = getInstances();
        const list = Object.keys(instances).map(id => ({
            instance_id: `instance${id}`,
            status: getSessionState(id),
            webhook_url: instances[id].webhook_url || '',
            webhook_message_received: instances[id].webhook_message_received || false,
            messages_sent: instances[id].messages_sent || 0,
            messages_received: instances[id].messages_received || 0,
            instance_name: instances[id].instance_name || ''
        }));
        res.json(list);
    });

    // Admin: resolve an instance's token using the master secret.
    // Lets the Master Dashboard open any instance (and show its QR) without
    // typing the per-instance token. Protected by ADMIN_SECRET (defaults to the
    // same master password already baked into the frontend).
    app.get('/admin/:instanceId/credentials', (req, res) => {
        const ADMIN_SECRET = process.env.ADMIN_SECRET || '8116038195';
        const secret = req.query.secret || req.headers['x-admin-secret'];
        if (secret !== ADMIN_SECRET) return res.status(403).json({ error: 'Forbidden' });

        let id = req.params.instanceId;
        if (id.startsWith('instance')) id = id.replace('instance', '');

        const instances = getInstances();
        const instance = instances[id];
        if (!instance) return res.status(404).json({ error: 'Instance not found' });

        res.json({ instance_id: `instance${id}`, token: instance.token });
    });

    // Get Status
    app.get('/:instanceId/status', requireAuth, async (req, res) => {
        const status = getSessionState(req.instanceId);
        res.json({ 
            instanceId: req.instanceId, 
            status,
            webhook_url: req.instance.webhook_url,
            webhook_auth_header: req.instance.webhook_auth_header || '',
            webhook_auth_value: req.instance.webhook_auth_value || '',
            webhook_self_chat: req.instance.webhook_self_chat || false,
            webhook_message_received: req.instance.webhook_message_received,
            messages_sent: req.instance.messages_sent || 0,
            messages_received: req.instance.messages_received || 0,
            instance_name: req.instance.instance_name || ''
        });
    });

    // Get QR
    app.get('/:instanceId/qr', requireAuth, async (req, res) => {
        const qr = getSessionQr(req.instanceId);
        res.json({ instanceId: req.instanceId, qr });
    });

    // Logout
    app.post('/:instanceId/logout', requireAuth, async (req, res) => {
        try {
            await deleteSession(req.instanceId);
        } catch (err) {
            console.error(`[${req.instanceId}] Error during session deletion: ${err.message}`);
        }
        // Always remove from store, even if session cleanup failed
        deleteInstance(req.instanceId);
        res.json({ success: true, message: 'Instance deleted' });
    });

    // Reconnect (supports ?force=true or body { force: true } to wipe credentials)
    app.post('/:instanceId/reconnect', requireAuth, async (req, res) => {
        try {
            const force = req.body?.force === true || req.query?.force === 'true';
            if (force) {
                await forceReconnect(req.instanceId);
                res.json({ success: true, message: 'Force reconnection triggered — check /qr for the new QR code' });
            } else {
                await createSession(req.instanceId);
                res.json({ success: true, message: 'Reconnection triggered' });
            }
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Send Text Message (Anti-Ban Protected)
    app.post('/:instanceId/messages/chat', requireAuth, async (req, res) => {
        const { to, body, priority, referenceId, contextInfo } = req.body;
        
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            let jid = formatJid(to);
            
            // Auto-resolve JID against WhatsApp database to fix Mexico 52 vs 521 or invalid numbers
            if (!jid.includes('@g.us')) {
                const [result] = await sock.onWhatsApp(jid);
                if (result && result.exists) {
                    jid = result.jid;
                } else {
                    return res.status(400).json({ error: 'El número no existe en WhatsApp' });
                }
            }

            // Route through Anti-Ban Shield
            const isReply = priority === 'reply';
            const msgContent = { text: body || '' };
            
            if (contextInfo) {
                msgContent.contextInfo = contextInfo;
            } else if (referenceId) {
                // Retrocompatibility for UltraMsg's referenceId style
                msgContent.contextInfo = {
                    stanzaId: referenceId,
                    participant: jid,
                    quotedMessage: { conversation: '' }
                };
            }

            const msg = await sendSafe(req.instanceId, sock, jid, msgContent, { isReply });

            // Increment Sent
            const currentSent = req.instance.messages_sent || 0;
            updateInstance(req.instanceId, { messages_sent: currentSent + 1 });
            
            res.json({ messageId: msg.key.id, status: 'sent', id: msg.key.id });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Send Image Message (Anti-Ban Protected)
    app.post('/:instanceId/messages/image', requireAuth, async (req, res) => {
        const { to, image, caption } = req.body;
        
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            let jid = formatJid(to);
            if (!jid.includes('@g.us')) {
                const [result] = await sock.onWhatsApp(jid);
                if (result && result.exists) jid = result.jid;
                else return res.status(400).json({ error: 'El número no existe en WhatsApp' });
            }

            let mediaTypeOptions = {};
            if (image.startsWith('http')) {
                mediaTypeOptions = { url: image };
            } else {
                mediaTypeOptions = Buffer.from(image, 'base64');
            }

            const msg = await sendSafe(req.instanceId, sock, jid, { image: mediaTypeOptions, caption: caption || '' });

            const currentSent = req.instance.messages_sent || 0;
            updateInstance(req.instanceId, { messages_sent: currentSent + 1 });
            
            res.json({ messageId: msg.key.id, status: 'sent', id: msg.key.id });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Send Document Message
    app.post('/:instanceId/messages/document', requireAuth, async (req, res) => {
        const { to, document, filename } = req.body;
        
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            let jid = formatJid(to);
            if (!jid.includes('@g.us')) {
                const [result] = await sock.onWhatsApp(jid);
                if (result && result.exists) jid = result.jid;
                else return res.status(400).json({ error: 'El número no existe en WhatsApp' });
            }

            let mediaTypeOptions = {};
            if (document.startsWith('http')) {
                mediaTypeOptions = { url: document };
            } else {
                mediaTypeOptions = Buffer.from(document, 'base64');
            }

            const msg = await sock.sendMessage(jid, { 
                document: mediaTypeOptions, 
                fileName: filename || 'document',
                mimetype: 'application/octet-stream' 
            });

            const currentSent = req.instance.messages_sent || 0;
            updateInstance(req.instanceId, { messages_sent: currentSent + 1 });
            
            res.json({ messageId: msg.key.id, status: 'sent', id: msg.key.id });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Send Audio / Voice Note Message
    app.post('/:instanceId/messages/audio', requireAuth, async (req, res) => {
        const { to, audio, ptt } = req.body;
        
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            let jid = formatJid(to);
            if (!jid.includes('@g.us')) {
                const [result] = await sock.onWhatsApp(jid);
                if (result && result.exists) jid = result.jid;
                else return res.status(400).json({ error: 'El número no existe en WhatsApp' });
            }

            let mediaTypeOptions = {};
            if (audio.startsWith('http')) {
                mediaTypeOptions = { url: audio };
            } else {
                mediaTypeOptions = Buffer.from(audio, 'base64');
            }

            const msg = await sock.sendMessage(jid, { 
                audio: mediaTypeOptions, 
                mimetype: 'audio/mp4',
                ptt: ptt === true || ptt === 'true' // if true, it renders as a voice note
            });

            const currentSent = req.instance.messages_sent || 0;
            updateInstance(req.instanceId, { messages_sent: currentSent + 1 });
            
            res.json({ messageId: msg.key.id, status: 'sent', id: msg.key.id });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Send Sticker Message
    app.post('/:instanceId/messages/sticker', requireAuth, async (req, res) => {
        const { to, sticker } = req.body;
        
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            let jid = formatJid(to);
            if (!jid.includes('@g.us')) {
                const [result] = await sock.onWhatsApp(jid);
                if (result && result.exists) jid = result.jid;
                else return res.status(400).json({ error: 'El número no existe en WhatsApp' });
            }

            let mediaTypeOptions = {};
            if (sticker.startsWith('http')) {
                mediaTypeOptions = { url: sticker };
            } else {
                mediaTypeOptions = Buffer.from(sticker, 'base64');
            }

            const msg = await sock.sendMessage(jid, { 
                sticker: mediaTypeOptions
            });

            const currentSent = req.instance.messages_sent || 0;
            updateInstance(req.instanceId, { messages_sent: currentSent + 1 });
            
            res.json({ messageId: msg.key.id, status: 'sent', id: msg.key.id });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Send Location Message
    app.post('/:instanceId/messages/location', requireAuth, async (req, res) => {
        const { to, lat, lng, name, address } = req.body;
        
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        if (lat === undefined || lng === undefined) {
            return res.status(400).json({ error: 'lat and lng are required' });
        }

        try {
            let jid = formatJid(to);
            if (!jid.includes('@g.us')) {
                const [result] = await sock.onWhatsApp(jid);
                if (result && result.exists) jid = result.jid;
                else return res.status(400).json({ error: 'El número no existe en WhatsApp' });
            }

            const msg = await sock.sendMessage(jid, { 
                location: { 
                    degreesLatitude: lat, 
                    degreesLongitude: lng,
                    name: name || undefined,
                    address: address || undefined
                }
            });
            
            const currentSent = req.instance.messages_sent || 0;
            updateInstance(req.instanceId, { messages_sent: currentSent + 1 });
            
            res.json({ messageId: msg.key.id, status: 'sent', id: msg.key.id });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Send Presence (Typing, Recording, Online)
    app.post('/:instanceId/presence', requireAuth, async (req, res) => {
        const { to, status } = req.body;
        // status options: 'available', 'unavailable', 'composing', 'recording', 'paused'
        
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            let jid = formatJid(to);
            if (!jid.includes('@g.us')) {
                const [result] = await sock.onWhatsApp(jid);
                if (result && result.exists) jid = result.jid;
                else return res.status(400).json({ error: 'El número no existe en WhatsApp' });
            }

            await sock.sendPresenceUpdate(status || 'composing', jid);
            res.json({ success: true, status: status || 'composing', jid });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Publish WhatsApp Status (Story) — Anti-Ban Protected
    app.post('/:instanceId/stories', requireAuth, async (req, res) => {
        const { type, text, image, video, caption, color, font, contacts, ptt } = req.body;
        // type: 'text' | 'image' | 'video' | 'audio'

        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        // ── Guard 1: cooldown — prevents accidental rapid re-posting ──
        const lastAt = _lastStatusPostAt[req.instanceId] || 0;
        const sinceLast = Date.now() - lastAt;
        if (sinceLast < STATUS_MIN_INTERVAL_MS) {
            return res.status(429).json({
                error: 'Status cooldown active',
                reason: `Wait ${Math.ceil((STATUS_MIN_INTERVAL_MS - sinceLast) / 1000)}s before posting another status.`,
                retryAfterMs: STATUS_MIN_INTERVAL_MS - sinceLast
            });
        }

        try {
            let mediaTypeOptions = null;

            // Clean Base64 Data URI if present
            const cleanBase64 = (str) => {
                if (typeof str === 'string' && str.includes('base64,')) {
                    return str.split('base64,')[1];
                }
                return str;
            };

            let parsedColor = 0xFF5733; // Default color
            if (color) {
                if (typeof color === 'number' || /^\d{9,10}$/.test(String(color))) {
                    parsedColor = Number(color);
                } else {
                    const hexDigits = String(color).replace(/[^0-9A-Fa-f]/g, '');
                    const cleanHex = hexDigits.length === 6 ? 'FF' + hexDigits : hexDigits;
                    parsedColor = parseInt(cleanHex, 16) || 0xFF5733;
                }
            }

            if (type === 'text' && text) {
                mediaTypeOptions = {
                    text: text,
                    backgroundColor: parsedColor,
                    font: font || 1
                };
            } else if (type === 'image' && image) {
                const imgStr = typeof image === 'string' ? image : '';
                const buf = imgStr.startsWith('http') ? { url: imgStr } : Buffer.from(cleanBase64(imgStr), 'base64');
                mediaTypeOptions = { image: buf, caption: caption || '' };
            } else if (type === 'video' && video) {
                const vidStr = typeof video === 'string' ? video : '';
                const buf = vidStr.startsWith('http') ? { url: vidStr } : Buffer.from(cleanBase64(vidStr), 'base64');
                mediaTypeOptions = { video: buf, caption: caption || '' };
            } else {
                return res.status(400).json({ error: "Missing required payload: text, image or video depending on the 'type'." });
            }

            // ── Guard 2: build a validated, capped, real audience ──
            const audience = buildStatusAudience(sock, req.instanceId, contacts);
            if (audience.jidList.length === 0) {
                return res.status(400).json({
                    error: 'Empty audience',
                    reason: 'No valid recipients. Pass a "contacts" array of phone numbers, or wait until this number has known contacts (people who have messaged it).'
                });
            }

            const msg = await sock.sendMessage('status@broadcast', mediaTypeOptions, {
                statusJidList: audience.jidList,
                broadcast: true
            });

            // Record the post: cooldown clock + anti-ban metrics + counter.
            _lastStatusPostAt[req.instanceId] = Date.now();
            try { recordMessageSent(req.instanceId, 'status@broadcast'); } catch (_) {}
            const currentSent = req.instance.messages_sent || 0;
            updateInstance(req.instanceId, { messages_sent: currentSent + 1 });

            res.json({
                success: true,
                status: 'published',
                id: msg?.key?.id,
                type,
                audience: {
                    sentTo: audience.jidList.length,
                    source: audience.source,      // 'explicit' | 'known-contacts'
                    truncated: audience.truncated, // true if list exceeded the safe cap
                    cap: STATUS_MAX_AUDIENCE
                }
            });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Delete WhatsApp Status (Story)
    app.delete('/:instanceId/stories/:statusId', requireAuth, async (req, res) => {
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        const { statusId } = req.params;
        const { contacts } = req.body || {}; // Axios and Fetch allow body in DELETE

        try {
            // For the revoke to reach the phone and the contacts, the audience must
            // match the one used at creation — reuse the same validated builder.
            const audience = buildStatusAudience(sock, req.instanceId, contacts);

            await sock.sendMessage('status@broadcast', {
                delete: {
                    remoteJid: 'status@broadcast',
                    id: statusId,
                    fromMe: true
                }
            }, {
                statusJidList: audience.jidList,
                broadcast: true
            });
            
            res.json({ success: true, action: 'deleted', id: statusId });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // ─── WhatsApp Channels (Newsletters) ────────────────────────────────────────

    // Create a new WhatsApp Channel
    app.post('/:instanceId/channels', requireAuth, async (req, res) => {
        const { name, description } = req.body;
        if (!name) return res.status(400).json({ error: 'name is required' });

        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            const channel = await sock.newsletterCreate(name, description || '');
            res.json({ success: true, channel });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Get Channel Metadata (by JID or invite link)
    app.get('/:instanceId/channels/:channelId', requireAuth, async (req, res) => {
        const { channelId } = req.params;
        // channelId can be a full JID (xxx@newsletter) or an invite code
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            const type = channelId.includes('@newsletter') ? 'jid' : 'invite';
            const metadata = await sock.newsletterMetadata(type, channelId);
            if (!metadata) return res.status(404).json({ error: 'Channel not found' });
            res.json(metadata);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Get Channel Subscribers
    app.get('/:instanceId/channels/:channelId/subscribers', requireAuth, async (req, res) => {
        const { channelId } = req.params;
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            const result = await sock.newsletterSubscribers(channelId);
            res.json(result);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Update Channel (name, description, or picture)
    app.patch('/:instanceId/channels/:channelId', requireAuth, async (req, res) => {
        const { channelId } = req.params;
        const { name, description, picture } = req.body;
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            if (name) await sock.newsletterUpdateName(channelId, name);
            if (description) await sock.newsletterUpdateDescription(channelId, description);
            if (picture) {
                const buf = picture.startsWith('http') ? { url: picture } : Buffer.from(picture, 'base64');
                await sock.newsletterUpdatePicture(channelId, buf);
            }
            res.json({ success: true, message: 'Channel updated' });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Send a Message to a Channel
    app.post('/:instanceId/channels/:channelId/messages', requireAuth, async (req, res) => {
        const { channelId } = req.params;
        const { type, text, image, video, caption } = req.body;
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            let content = null;
            if (type === 'text' || (!type && text)) {
                content = { text: text || '' };
            } else if (type === 'image' && image) {
                const buf = image.startsWith('http') ? { url: image } : Buffer.from(image, 'base64');
                content = { image: buf, caption: caption || '' };
            } else if (type === 'video' && video) {
                const buf = video.startsWith('http') ? { url: video } : Buffer.from(video, 'base64');
                content = { video: buf, caption: caption || '' };
            } else {
                return res.status(400).json({ error: "Missing required content: text, image, or video." });
            }

            const jid = channelId.includes('@newsletter') ? channelId : `${channelId}@newsletter`;
            const msg = await sock.sendMessage(jid, content);

            const currentSent = req.instance.messages_sent || 0;
            updateInstance(req.instanceId, { messages_sent: currentSent + 1 });

            res.json({ success: true, id: msg?.key?.id, status: 'sent' });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Follow a Channel
    app.post('/:instanceId/channels/:channelId/follow', requireAuth, async (req, res) => {
        const { channelId } = req.params;
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });
        try {
            await sock.newsletterFollow(channelId);
            res.json({ success: true, message: 'Channel followed' });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Unfollow a Channel
    app.post('/:instanceId/channels/:channelId/unfollow', requireAuth, async (req, res) => {
        const { channelId } = req.params;
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });
        try {
            await sock.newsletterUnfollow(channelId);
            res.json({ success: true, message: 'Channel unfollowed' });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Delete a Channel (only owner)
    app.delete('/:instanceId/channels/:channelId', requireAuth, async (req, res) => {
        const { channelId } = req.params;
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });
        try {
            await sock.newsletterDelete(channelId);
            res.json({ success: true, message: 'Channel deleted' });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // ────────────────────────────────────────────────────────────────────────────

    // ─── WhatsApp Groups ─────────────────────────────────────────────────────────

    // Create a new Group
    app.post('/:instanceId/groups', requireAuth, async (req, res) => {
        const { name, participants } = req.body;
        if (!name) return res.status(400).json({ error: 'name is required' });
        if (!participants || !Array.isArray(participants) || participants.length === 0)
            return res.status(400).json({ error: 'participants[] with at least 1 member is required' });
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });
        try {
            const group = await sock.groupCreate(name, participants.map(formatJid));
            res.json({ success: true, group });
        } catch (err) { res.status(500).json({ error: err.message }); }
    });

    // Get All Groups (where this number participates)
    app.get('/:instanceId/groups', requireAuth, async (req, res) => {
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });
        try {
            const groups = await sock.groupFetchAllParticipating();
            res.json(groups);
        } catch (err) { res.status(500).json({ error: err.message }); }
    });

    // Get Group Metadata
    app.get('/:instanceId/groups/:groupId', requireAuth, async (req, res) => {
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });
        try {
            const metadata = await sock.groupMetadata(formatJid(req.params.groupId));
            res.json(metadata);
        } catch (err) { res.status(500).json({ error: err.message }); }
    });

    // Manage Participants (add / remove / promote / demote)
    app.post('/:instanceId/groups/:groupId/participants', requireAuth, async (req, res) => {
        const { action, participants } = req.body;
        if (!action || !participants || !Array.isArray(participants))
            return res.status(400).json({ error: 'action and participants[] are required' });
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });
        try {
            const result = await sock.groupParticipantsUpdate(formatJid(req.params.groupId), participants.map(formatJid), action);
            res.json({ success: true, result });
        } catch (err) { res.status(500).json({ error: err.message }); }
    });

    // Update Group (name / description / picture)
    app.patch('/:instanceId/groups/:groupId', requireAuth, async (req, res) => {
        const { name, description, picture } = req.body;
        const jid = formatJid(req.params.groupId);
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });
        try {
            if (name) await sock.groupUpdateSubject(jid, name);
            if (description !== undefined) await sock.groupUpdateDescription(jid, description);
            if (picture) {
                const buf = picture.startsWith('http') ? { url: picture } : Buffer.from(picture, 'base64');
                await sock.updateProfilePicture(jid, buf);
            }
            res.json({ success: true, message: 'Group updated' });
        } catch (err) { res.status(500).json({ error: err.message }); }
    });

    // Get Group Invite Link
    app.get('/:instanceId/groups/:groupId/invite', requireAuth, async (req, res) => {
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });
        try {
            const code = await sock.groupInviteCode(formatJid(req.params.groupId));
            res.json({ invite_link: `https://chat.whatsapp.com/${code}`, code });
        } catch (err) { res.status(500).json({ error: err.message }); }
    });

    // Revoke Group Invite Link
    app.post('/:instanceId/groups/:groupId/invite/revoke', requireAuth, async (req, res) => {
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });
        try {
            const code = await sock.groupRevokeInvite(formatJid(req.params.groupId));
            res.json({ success: true, new_invite_link: `https://chat.whatsapp.com/${code}` });
        } catch (err) { res.status(500).json({ error: err.message }); }
    });

    // Join Group by Invite Code
    app.post('/:instanceId/groups/join', requireAuth, async (req, res) => {
        const { code } = req.body;
        if (!code) return res.status(400).json({ error: 'code is required' });
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });
        try {
            const groupJid = await sock.groupAcceptInvite(code);
            res.json({ success: true, group_jid: groupJid });
        } catch (err) { res.status(500).json({ error: err.message }); }
    });

    // Leave Group
    app.post('/:instanceId/groups/:groupId/leave', requireAuth, async (req, res) => {
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });
        try {
            await sock.groupLeave(formatJid(req.params.groupId));
            res.json({ success: true, message: 'Left the group' });
        } catch (err) { res.status(500).json({ error: err.message }); }
    });

    // Update Group Settings (announcements / lock)
    app.post('/:instanceId/groups/:groupId/settings', requireAuth, async (req, res) => {
        const { setting } = req.body;
        // setting: 'announcement' | 'not_announcement' | 'locked' | 'unlocked'
        if (!setting) return res.status(400).json({ error: 'setting is required' });
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });
        try {
            await sock.groupSettingUpdate(formatJid(req.params.groupId), setting);
            res.json({ success: true, setting });
        } catch (err) { res.status(500).json({ error: err.message }); }
    });

    // ────────────────────────────────────────────────────────────────────────────

    // ─── WhatsApp Business Catalog ──────────────────────────────────────────────

    // Helper: normalize JID for catalog (strip multi-device :N suffix)
    const catalogJid = (sock, overrideJid) => {
        if (overrideJid) return overrideJid;
        // sock.user.id = "5218126001944:3@s.whatsapp.net" → "5218126001944@s.whatsapp.net"
        const raw = sock.user.id;
        return raw.replace(/:\d+@/, '@');
    };

    // Get Catalog (own catalog or from another business number)
    app.get('/:instanceId/catalog', requireAuth, async (req, res) => {
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            const jid = catalogJid(sock, req.query.jid);
            const limit = parseInt(req.query.limit) || 100;
            const cursor = req.query.cursor || undefined;

            console.log(`[Catalog][GET] Fetching catalog for JID: ${jid} (raw: ${sock.user.id})`);

            const result = await sock.getCatalog({ jid, limit, cursor });

            console.log(`[Catalog][GET] Got ${result.products.length} products`);

            res.json({
                success: true,
                jid,
                count: result.products.length,
                nextPageCursor: result.nextPageCursor || null,
                products: result.products
            });
        } catch (err) {
            console.error(`[Catalog][GET] Error:`, err.message);
            res.status(500).json({ error: err.message });
        }
    });

    // Get a specific product by ID
    app.get('/:instanceId/catalog/:productId', requireAuth, async (req, res) => {
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            const jid = catalogJid(sock, req.query.jid);
            const { productId } = req.params;

            const result = await sock.getCatalog({ jid, limit: 100 });
            const product = result.products.find(p => p.id === productId);

            if (!product) return res.status(404).json({ error: 'Product not found in catalog' });

            res.json({ success: true, product });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Create a new product in your catalog
    app.post('/:instanceId/catalog', requireAuth, async (req, res) => {
        const { name, description, price, currency, images, retailerId, url, isHidden } = req.body;
        if (!name) return res.status(400).json({ error: 'name is required' });

        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            const createPayload = {
                name,
                description: description || '',
                price: price || 0,
                currencyCode: currency || 'MXN',
                images: (images || []).map(img => ({ url: img })),
                retailerId: retailerId || undefined,
                url: url || undefined,
                isHidden: isHidden || false
            };

            console.log(`[Catalog][CREATE] Creating product: ${name}`);
            const product = await sock.productCreate(createPayload);
            console.log(`[Catalog][CREATE] Product created:`, product?.id || 'no id');
            res.json({ success: true, product });
        } catch (err) {
            console.error(`[Catalog][CREATE] Error:`, err.message, err.stack?.split('\n').slice(0, 3).join(' | '));
            // If Baileys crashes parsing the response, the product may still have been created
            if (err.message.includes("Cannot read properties of undefined")) {
                res.status(500).json({
                    error: 'El producto pudo haberse creado pero WhatsApp no confirmó correctamente. Recarga el catálogo.',
                    baileys_error: err.message
                });
            } else {
                res.status(500).json({ error: err.message });
            }
        }
    });

    // Update an existing product
    app.patch('/:instanceId/catalog/:productId', requireAuth, async (req, res) => {
        const { name, description, price, currency, images, retailerId, url, isHidden } = req.body;
        const { productId } = req.params;

        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            const updatePayload = {};
            if (name !== undefined) updatePayload.name = name;
            if (description !== undefined) updatePayload.description = description;
            if (price !== undefined) updatePayload.price = price;
            if (currency !== undefined) updatePayload.currencyCode = currency;
            if (images !== undefined) updatePayload.images = images.map(img => ({ url: img }));
            if (retailerId !== undefined) updatePayload.retailerId = retailerId;
            if (url !== undefined) updatePayload.url = url;
            if (isHidden !== undefined) updatePayload.isHidden = isHidden;

            console.log(`[Catalog][UPDATE] Updating product ${productId}`);
            const product = await sock.productUpdate(productId, updatePayload);
            res.json({ success: true, product });
        } catch (err) {
            console.error(`[Catalog][UPDATE] Error:`, err.message);
            res.status(500).json({ error: err.message });
        }
    });

    // Delete products by IDs
    app.delete('/:instanceId/catalog', requireAuth, async (req, res) => {
        const { productIds } = req.body;
        if (!productIds || !Array.isArray(productIds) || productIds.length === 0)
            return res.status(400).json({ error: 'productIds[] array is required' });

        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            console.log(`[Catalog][DELETE] Deleting ${productIds.length} products`);
            const result = await sock.productDelete(productIds);
            res.json({ success: true, deleted: result.deleted });
        } catch (err) {
            console.error(`[Catalog][DELETE] Error:`, err.message);
            res.status(500).json({ error: err.message });
        }
    });

    // Get Order Details (individual products in a cart order)
    app.get('/:instanceId/order/:orderId', requireAuth, async (req, res) => {
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            const { orderId } = req.params;
            const token = req.query.orderToken || req.query.order_token || '';

            console.log(`[Order][GET] Fetching order details for orderId: ${orderId}`);
            const details = await sock.getOrderDetails(orderId, token);
            console.log(`[Order][GET] Got ${details.products?.length || 0} products`);

            res.json({ success: true, order: details });
        } catch (err) {
            console.error(`[Order][GET] Error:`, err.message);
            res.status(500).json({ error: err.message });
        }
    });

    // ────────────────────────────────────────────────────────────────────────────

    // ─── Broadcast / Lista de Difusión (Anti-Ban Protected) ──────────────────────

    // Send broadcast message to multiple numbers (routed through Anti-Ban queue)
    app.post('/:instanceId/broadcast', requireAuth, async (req, res) => {
        const { recipients, type, body, image, video, audio, document, caption, filename } = req.body;
        if (!recipients || !Array.isArray(recipients) || recipients.length === 0)
            return res.status(400).json({ error: 'recipients[] array is required' });

        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        // Pre-flight: check if we can even start
        const preflight = canSendNow(req.instanceId);
        if (!preflight.allowed) {
            return res.status(429).json({
                error: 'Rate limit active',
                reason: preflight.reason,
                retryAfterMs: preflight.waitMs,
                queueSize: preflight.queueSize
            });
        }

        // Queue all messages with BROADCAST priority (lowest)
        const promises = [];
        const failedNumbers = [];

        for (const number of recipients) {
            try {
                let jid = formatJid(number);
                // Resolve JID first (this is fast and doesn't count as a message)
                const [result] = await sock.onWhatsApp(jid);
                if (!result?.exists) {
                    failedNumbers.push({ to: number, status: 'failed', error: 'Number not on WhatsApp' });
                    continue;
                }
                jid = result.jid;

                let content = {};
                if (type === 'image' && image) {
                    const buf = image.startsWith('http') ? { url: image } : Buffer.from(image, 'base64');
                    content = { image: buf, caption: caption || '' };
                } else if (type === 'video' && video) {
                    const buf = video.startsWith('http') ? { url: video } : Buffer.from(video, 'base64');
                    content = { video: buf, caption: caption || '' };
                } else if (type === 'audio' && audio) {
                    const buf = audio.startsWith('http') ? { url: audio } : Buffer.from(audio, 'base64');
                    content = { audio: buf, mimetype: 'audio/mp4', ptt: false };
                } else if (type === 'document' && document) {
                    const buf = document.startsWith('http') ? { url: document } : Buffer.from(document, 'base64');
                    content = { document: buf, fileName: filename || 'file', mimetype: 'application/octet-stream' };
                } else {
                    content = { text: body || '' };
                }

                // Enqueue with broadcast priority — the queue handles delays, typing, fingerprinting
                promises.push(
                    sendSafe(req.instanceId, sock, jid, content, { isBroadcast: true })
                        .then(msg => ({ to: number, status: 'queued', id: msg.key.id }))
                        .catch(err => ({ to: number, status: 'failed', error: err.message }))
                );
            } catch (err) {
                failedNumbers.push({ to: number, status: 'failed', error: err.message });
            }
        }

        // Respond immediately — messages are being sent through the safe queue
        const queueSize = getQueue(req.instanceId).getQueueSize();
        res.json({
            success: true,
            queued: promises.length,
            failed: failedNumbers.length,
            total: recipients.length,
            failedNumbers,
            message: `${promises.length} messages queued for safe delivery. Monitor via /antiban/health.`,
            queueSize,
            estimatedDeliveryMinutes: Math.round((promises.length * 6) / 60) // ~6s avg per message
        });

        // Process results in background and update counters
        Promise.allSettled(promises).then(results => {
            const successCount = results.filter(r => r.status === 'fulfilled' && r.value?.status === 'queued').length;
            const currentSent = req.instance.messages_sent || 0;
            updateInstance(req.instanceId, { messages_sent: currentSent + successCount });
            console.log(`[AntiBan][${req.instanceId}] 📊 Broadcast complete: ${successCount}/${recipients.length} delivered`);
        });
    });

    // ─── Contacts ────────────────────────────────────────────────────────────────

    // Add or Edit a Contact (saves to WhatsApp contact list)
    app.post('/:instanceId/contacts', requireAuth, async (req, res) => {
        const { number, firstName, lastName } = req.body;
        if (!number || !firstName) return res.status(400).json({ error: 'number and firstName are required' });

        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            const jid = formatJid(number);
            await sock.addOrEditContact(jid, {
                fullName: `${firstName}${lastName ? ' ' + lastName : ''}`,
                firstName,
                lastName: lastName || undefined
            });
            res.json({ success: true, jid, name: `${firstName}${lastName ? ' ' + lastName : ''}` });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Remove a Contact
    app.delete('/:instanceId/contacts/:number', requireAuth, async (req, res) => {
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });
        try {
            const jid = formatJid(req.params.number);
            await sock.removeContact(jid);
            res.json({ success: true, message: 'Contact removed' });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Block or Unblock a Contact
    app.post('/:instanceId/contacts/block', requireAuth, async (req, res) => {
        const { number, action } = req.body; // action: 'block' or 'unblock'
        if (!number || (action !== 'block' && action !== 'unblock')) {
            return res.status(400).json({ error: 'number and specific action (block/unblock) are required' });
        }

        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            let jid = formatJid(number);
            try {
                const [result] = await sock.onWhatsApp(jid);
                if (result?.exists) jid = result.jid;
            } catch (_) {}
            await sock.updateBlockStatus(jid, action);
            res.json({ success: true, jid, action });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Save / Edit a Contact
    app.post('/:instanceId/contacts/save', requireAuth, async (req, res) => {
        const { number, fullName, firstName } = req.body;
        if (!number || !fullName) {
            return res.status(400).json({ error: 'number and fullName are required' });
        }

        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            let jid = formatJid(number);
            try {
                const [result] = await sock.onWhatsApp(jid);
                if (result?.exists) jid = result.jid;
            } catch (_) {}
            await sock.addOrEditContact(jid, {
                fullName,
                ...(firstName ? { firstName } : {})
            });
            res.json({ success: true, jid, fullName });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // ─── Reactions ───────────────────────────────────────────────────────────────

    // React to a Message with an emoji
    app.post('/:instanceId/messages/react', requireAuth, async (req, res) => {
        const { to, messageId, emoji } = req.body;
        // emoji: any emoji string like '❤️', '👍', '😂', or '' to remove reaction
        if (!to || !messageId) return res.status(400).json({ error: 'to and messageId are required' });

        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            let jid = formatJid(to);
            if (!jid.includes('@g.us')) {
                const [result] = await sock.onWhatsApp(jid);
                if (result?.exists) jid = result.jid;
                else return res.status(400).json({ error: 'El número no existe en WhatsApp' });
            }

            const msg = await sock.sendMessage(jid, {
                react: {
                    text: emoji || '',  // '' removes the reaction
                    key: { remoteJid: jid, id: messageId }
                }
            });

            res.json({ success: true, id: msg?.key?.id, emoji: emoji || '(removed)' });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // ─── Labels / Etiquetas ──────────────────────────────────────────────────────

    // Add Label to a Chat
    app.post('/:instanceId/labels/chat', requireAuth, async (req, res) => {
        const { to, labelId } = req.body;
        if (!to || !labelId) return res.status(400).json({ error: 'to and labelId are required' });

        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            const jid = formatJid(to);
            await sock.addChatLabel(jid, labelId);
            res.json({ success: true, message: 'Label added to chat' });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Remove Label from a Chat
    app.delete('/:instanceId/labels/chat', requireAuth, async (req, res) => {
        const { to, labelId } = req.body;
        if (!to || !labelId) return res.status(400).json({ error: 'to and labelId are required' });

        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            const jid = formatJid(to);
            await sock.removeChatLabel(jid, labelId);
            res.json({ success: true, message: 'Label removed from chat' });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Add Label to a specific Message
    app.post('/:instanceId/labels/message', requireAuth, async (req, res) => {
        const { to, messageId, labelId } = req.body;
        if (!to || !messageId || !labelId) return res.status(400).json({ error: 'to, messageId and labelId are required' });

        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            const jid = formatJid(to);
            await sock.addMessageLabel(jid, messageId, labelId);
            res.json({ success: true, message: 'Label added to message' });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Remove Label from a specific Message
    app.delete('/:instanceId/labels/message', requireAuth, async (req, res) => {
        const { to, messageId, labelId } = req.body;
        if (!to || !messageId || !labelId) return res.status(400).json({ error: 'to, messageId and labelId are required' });

        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            const jid = formatJid(to);
            await sock.removeMessageLabel(jid, messageId, labelId);
            res.json({ success: true, message: 'Label removed from message' });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // ────────────────────────────────────────────────────────────────────────────

    // Mark Messages as Read (Blue Ticks)


    app.post('/:instanceId/messages/read', requireAuth, async (req, res) => {
        const { messageId, to } = req.body;
        
        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });
        if (!messageId || !to) return res.status(400).json({ error: 'messageId and to are required' });

        try {
            let jid = formatJid(to);
            if (!jid.includes('@g.us')) {
                const [result] = await sock.onWhatsApp(jid);
                if (result && result.exists) jid = result.jid;
                else return res.status(400).json({ error: 'El número no existe en WhatsApp' });
            }

            await sock.readMessages([{ remoteJid: jid, id: messageId }]);
            res.json({ success: true, status: 'read', messageId });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });
    
    // Get WhatsApp Profile Picture
    app.get('/:instanceId/contacts/profile-picture', requireAuth, async (req, res) => {
        const { to } = req.query;
        if (!to) return res.status(400).json({ error: 'Phone number (to) is required' });

        const sock = getSocket(req.instanceId);
        if (!sock) return res.status(400).json({ error: 'Session not active' });

        try {
            let jid = formatJid(to);
            if (!jid.includes('@g.us')) {
                const [result] = await sock.onWhatsApp(jid);
                if (result && result.exists) jid = result.jid;
                else return res.status(400).json({ error: 'El número no existe en WhatsApp' });
            }

            // profilePictureUrl fetches the high-res link if possible
            const ppUrl = await sock.profilePictureUrl(jid, 'image'); 
            res.json({ jid, profile_picture: ppUrl });
        } catch (err) {
            // usually throws if user has privacy settings preventing access or no picture
            console.error(err);
            res.status(404).json({ error: 'No profile picture found or privacy settings prevent access' });
        }
    });

    // Settings Webhook
    app.post('/:instanceId/settings/webhook', requireAuth, (req, res) => {
        const { webhook_url, webhook_auth_header, webhook_auth_value, webhook_self_chat, webhook_message_received, webhook_message_ack, instance_name } = req.body;

        const updateData = {
            webhook_url: webhook_url !== undefined ? webhook_url : req.instance.webhook_url,
            webhook_auth_header: webhook_auth_header !== undefined ? webhook_auth_header : req.instance.webhook_auth_header,
            webhook_auth_value: webhook_auth_value !== undefined ? webhook_auth_value : req.instance.webhook_auth_value,
            webhook_self_chat: webhook_self_chat !== undefined ? (webhook_self_chat === 'true' || webhook_self_chat === true) : req.instance.webhook_self_chat,
            webhook_message_received: webhook_message_received !== undefined ? (webhook_message_received === 'true' || webhook_message_received === true) : req.instance.webhook_message_received,
            webhook_message_ack: webhook_message_ack !== undefined ? (webhook_message_ack === 'true' || webhook_message_ack === true) : req.instance.webhook_message_ack,
        };
        
        if (instance_name !== undefined) {
            updateData.instance_name = instance_name;
        }

        updateInstance(req.instanceId, updateData);
        
        res.json({ success: true, message: 'Settings saved' });
    });

    // ─── Deploy / Version Health ─────────────────────────────────────────────────
    // Endpoint publico (sin auth) para VERIFICAR que un deploy aterrizo: expone
    // uptime del proceso + version de Baileys instalada. Los contadores de mensajes
    // se persisten a disco (store.js) y NO se reinician, por lo que no servian como
    // senal de reinicio. uptime bajo aqui = contenedor recien arrancado.
    app.get('/health', (req, res) => {
        let baileysVersion = 'unknown';
        try { baileysVersion = require('@whiskeysockets/baileys/package.json').version; } catch { /* noop */ }
        res.json({
            ok: true,
            uptime_seconds: Math.round(process.uptime()),
            started_at: new Date(Date.now() - process.uptime() * 1000).toISOString(),
            baileys_version: baileysVersion,
            node_version: process.version
        });
    });

    // ─── Anti-Ban Health Monitor ─────────────────────────────────────────────────

    // Get real-time anti-ban health status for all instances
    app.get('/antiban/health', (req, res) => {
        const report = getHealthReport();
        res.json(report);
    });

    // Get health for specific instance
    app.get('/antiban/health/:instanceId', (req, res) => {
        let instanceId = req.params.instanceId;
        if (instanceId.startsWith('instance')) {
            instanceId = instanceId.replace('instance', '');
        }
        const report = getHealthReport(instanceId);
        res.json(report);
    });

    // Get risk score (Safety Meter) for specific instance
    app.get('/antiban/risk/:instanceId', (req, res) => {
        let instanceId = req.params.instanceId;
        if (instanceId.startsWith('instance')) {
            instanceId = instanceId.replace('instance', '');
        }
        const risk = calculateRiskScore(instanceId);
        res.json(risk);
    });

    // Skip warm-up for an established number
    app.post('/antiban/skip-warmup/:instanceId', (req, res) => {
        let instanceId = req.params.instanceId;
        if (instanceId.startsWith('instance')) {
            instanceId = instanceId.replace('instance', '');
        }
        skipWarmup(instanceId);
        res.json({ success: true, message: `Warm-up skipped for ${instanceId}` });
    });

    // Pause/Resume queue for an instance
    app.post('/antiban/queue/:instanceId/:action', (req, res) => {
        let instanceId = req.params.instanceId;
        if (instanceId.startsWith('instance')) {
            instanceId = instanceId.replace('instance', '');
        }
        const { action } = req.params;
        const queue = getQueue(instanceId);
        
        if (action === 'pause') {
            queue.pause();
            res.json({ success: true, message: 'Queue paused', queueSize: queue.getQueueSize() });
        } else if (action === 'resume') {
            queue.resume();
            res.json({ success: true, message: 'Queue resumed', queueSize: queue.getQueueSize() });
        } else if (action === 'clear') {
            queue.clear();
            res.json({ success: true, message: 'Queue cleared' });
        } else {
            res.status(400).json({ error: 'Invalid action. Use: pause, resume, or clear' });
        }
    });
};

module.exports = { initRoutes };
