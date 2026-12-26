const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion, makeCacheableSignalKeyStore, downloadMediaMessage } = require('@whiskeysockets/baileys');
const pino = require('pino');
const NodeCache = require('node-cache');
const path = require('path');
const fs = require('fs');
const qrcode = require('qrcode');
const crypto = require('crypto');
const { SocksProxyAgent } = require('socks-proxy-agent');
const { getInstances, updateInstance, isManualPresence, isAutoReadDisabled } = require('./store');
const { sendWebhook } = require('./webhook');
const { setFirstConnected, skipWarmup, recordMessageReceived, recordKnownContact } = require('./antiban');

const sessions = {};
const msgRetryCounterCache = new NodeCache();
// ADD userDevicesCache to prevent querying device lists unnecessarily (Anti-Ban)
// TTL=300s (5min) and useClones=false matches Evolution API's production config
const userDevicesCache = new NodeCache({ stdTTL: 300, useClones: false });

// ─── Anti-Loop Protection ────────────────────────────────────────────────────
// Prevents the bot from processing the same message twice or entering response loops
const processedMessages = new NodeCache({ stdTTL: 120, checkperiod: 60 }); // 2-min TTL

// ─── Reconnection Backoff ────────────────────────────────────────────────────
const retryCounters = {};  // { instanceId: retryCount }

function getBackoffDelay(instanceId) {
    const retries = retryCounters[instanceId] || 0;
    // Exponential: 5s → 10s → 20s → 40s → 80s → max 300s (5 min)
    const delay = Math.min(5000 * Math.pow(2, retries), 300000);
    // Add jitter (±20%) to avoid thundering herd
    const jitter = delay * (0.8 + Math.random() * 0.4);
    retryCounters[instanceId] = retries + 1;
    return Math.round(jitter);
}



const logger = pino({ level: 'silent' });

const getSessionState = (id) => {
    // A paused instance keeps its credentials on disk but has no live socket;
    // report it as 'paused' so the dashboard/MCP can distinguish it from a
    // number that simply dropped offline and is trying to reconnect.
    if (getInstances()[id]?.paused) return 'paused';
    if (!sessions[id]) return 'disconnected';
    return sessions[id].status;
};

const getSessionQr = (id) => {
    if (!sessions[id]) return null;
    return sessions[id].qr;
};

const getSocket = (id) => {
    return sessions[id]?.sock;
};

const loadSessions = async () => {
    const instances = getInstances();
    for (const id of Object.keys(instances)) {
        // Existing sessions are established numbers — skip warm-up
        skipWarmup(id);
        try {
            await createSession(id);
        } catch (err) {
            console.error(`[${id}] Failed to create session on startup (will retry via reconnect):`, err.message);
        }
    }
};

const createSession = async (id) => {
    // Honor the pause flag: a paused instance must never (re)spawn a socket,
    // even if a backoff timer or loadSessions fires while it is paused.
    if (getInstances()[id]?.paused) {
        console.log(`[${id}] Instance is paused; skipping session creation.`);
        return;
    }

    if (sessions[id] && sessions[id].status !== 'disconnected') {
        // If session has been stuck in 'loading' for > 60s, treat as dead
        const stuckThreshold = 60000;
        if (sessions[id].status === 'loading' && sessions[id]._loadingSince) {
            if (Date.now() - sessions[id]._loadingSince > stuckThreshold) {
                console.log(`[${id}] Session stuck in 'loading' for >${stuckThreshold/1000}s. Killing stale session.`);
                try { sessions[id].sock?.end(undefined); } catch (_) {}
                sessions[id].status = 'disconnected';
            } else {
                return; // Still within grace period
            }
        } else {
            return;
        }
    }

    const sessionDir = path.resolve(__dirname, `../data/sessions/${id}`);
    if (!fs.existsSync(sessionDir)) {
        fs.mkdirSync(sessionDir, { recursive: true });
    }

    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);

    // ─── WhatsApp Web Version (LIVE) ──────────────────────────────────────────
    // fetchLatestBaileysVersion() returns a hard-coded/cached WA Web version that
    // goes stale and gets rejected by WhatsApp with HTTP 405 (handshake refused
    // BEFORE the QR is emitted → "disconnected, no QR" loop). Query the live WA
    // Web version instead, falling back to the Baileys-bundled one if the live
    // lookup fails. (Outage observed 2026-11-30/12-01.)
    let version;
    try {
        ({ version } = await fetchLatestWaWebVersion({}));
        console.log(`[${id}] Using LIVE WA Web version: ${JSON.stringify(version)}`);
    } catch (err) {
        ({ version } = await fetchLatestBaileysVersion());
        console.log(`[${id}] Live WA version lookup failed (${err.message}); falling back to Baileys version: ${JSON.stringify(version)}`);
    }

    // ─── Residential Proxy Support ───────────────────────────────────────────
    // Set PROXY_URL env var in Railway to route through your home IP
    // Example: socks5://user:pass@your-home-ip:1080
    let proxyOptions = {};
    if (process.env.PROXY_URL) {
        try {
            const agent = new SocksProxyAgent(process.env.PROXY_URL);
            proxyOptions = { agent, fetchAgent: agent };
            console.log(`[${id}] Using proxy: ${process.env.PROXY_URL.replace(/\/\/.*@/, '//***@')}`);
        } catch (err) {
            console.error(`[${id}] Proxy config failed, connecting without proxy:`, err.message);
        }
    }

    const sock = makeWASocket({
        ...proxyOptions, // Spread proxy agent if configured
        version,
        logger,
        printQRInTerminal: false,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger),
        },
        // ─── Anti-Ban & Session Stability (Enterprise-grade, Evolution API-proven) ───
        browser: ['Mac OS', 'Chrome', '133.0.0.0'], // Fingerprint as legitimate desktop Chrome
        markOnlineOnConnect: false, // Don't broadcast online status immediately to avoid spam flags
        syncFullHistory: false, // Prevent overloading the session socket on startup
        receivePendingRequests: false, // Delay heavy processing
        generateHighQualityLinkPreview: false, // False prevents Node.js HTTP leaks displaying "axios/node" as User-Agent to external URLs
        msgRetryCounterCache,
        userDevicesCache, // Essential to prevent requerying WhatsApp servers for keys every message
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 30000, // 30s keep-alive (Evolution API standard — less aggressive than 15s)

        // ─── Evolution API configs (battle-tested with thousands of instances) ───
        emitOwnEvents: false, // Don't re-emit our own sent messages as events (prevents self-response loops)
        retryRequestDelayMs: 350, // 350ms between failed request retries (prevents hammering WhatsApp servers)
        maxMsgRetryCount: 4, // Max 4 decrypt retries per message (prevents infinite loops on corrupt msgs)
        fireInitQueries: true, // Execute initial profile/contacts queries on connect (looks like real session)
        connectTimeoutMs: 30000, // 30s connection timeout
        qrTimeout: 45000, // 45s QR code timeout before regenerating
        transactionOpts: { maxCommitRetries: 10, delayBetweenTriesMs: 3000 }, // Signal Protocol crypto retry config (prevents session corruption)
        shouldIgnoreJid: (jid) => {
            // Filter out newsletters and broadcasts at transport level (before our handler)
            // This reduces processing load and prevents unnecessary interactions
            const isNewsletter = jid?.endsWith('@newsletter');
            const isBroadcast = jid === 'status@broadcast';
            return isNewsletter || isBroadcast;
        },
        getMessage: async (key) => {
            // Needed to prevent crashing on quoted messages WhatsApp forces us to decrypt
            return { conversation: '' };
        }
    });

    // Automatically reject incoming voice/video calls and reply via chat
    sock.ev.on('call', async (calls) => {
        for (const call of calls) {
            if (call.status === 'offer') {
                // 1. Rechazar la llamada
                try {
                    await sock.rejectCall(call.id, call.from);
                    console.log(`[${id}] Auto-rejected call from ${call.from}`);
                } catch (err) {
                    console.log(`[${id}] Failed to reject call:`, err);
                }

                // 2. Responder por chat directo con Baileys (maneja @lid nativamente)
                try {
                    await sock.sendMessage(call.from, {
                        text: '📵 ¡Hola! Por el momento no recibimos llamadas por esta línea 🙏\n\n💬 Pero con gusto te ayudamos por aquí en el chat, escríbenos lo que necesitas y te atendemos al instante ⚡\n\n¡Gracias por comunicarte con *El Diablito* 😈!'
                    });
                    console.log(`[${id}] Sent call auto-reply to ${call.from}`);
                } catch (err) {
                    console.log(`[${id}] Failed to send call reply:`, err);
                }

                // 3. Notificar al webhook (para logs/registro)
                try {
                    await sendWebhook(id, 'call', {
                        from: call.from,
                        id: call.id,
                        type: call.isVideo ? 'video' : 'audio',
                        status: call.status
                    });
                } catch (err) {}
            }
        }
    });

    sessions[id] = { sock, status: 'loading', qr: null, credsPath: sessionDir, _loadingSince: Date.now() };

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            sessions[id].qr = await qrcode.toDataURL(qr);
            sessions[id].status = 'qr';
            console.log(`[${id}] QR string generated`);
        }

        if (connection === 'close') {
            const reason = lastDisconnect?.error?.output?.statusCode;
            console.log(`[${id}] Connection closed. Reason: ${reason}`);
            

            
            if (sessions[id]) {
                sessions[id].status = 'disconnected';
            }
            
            if (reason === DisconnectReason.loggedOut) {
                console.log(`[${id}] Logged out. Deleting session files...`);
                if (fs.existsSync(sessionDir)) {
                    fs.rmSync(sessionDir, { recursive: true, force: true });
                }
                delete sessions[id];
                delete retryCounters[id]; // Clean up
            }
            
            const instances = getInstances();
            if (instances[id] && !instances[id].paused) {
                const delay = getBackoffDelay(id);
                console.log(`[${id}] Reconnecting in ${Math.round(delay/1000)}s (attempt ${retryCounters[id]})...`);
                setTimeout(() => createSession(id), delay);
            } else {
                console.log(`[${id}] Instance ${instances[id] ? 'paused' : 'removed from store'}. Stopping reconnection.`);
                delete retryCounters[id];
            }
        } else if (connection === 'open') {
            console.log(`[${id}] Connection opened!`);
            sessions[id].status = 'authenticated';
            sessions[id].qr = null;
            // Reset retry counter on successful connection
            retryCounters[id] = 0;
            // Track first connection for warm-up protocol (new numbers)
            setFirstConnected(id);
            // Go online on connect
            try { sock.sendPresenceUpdate('available'); } catch (_) {}
        }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        // Diagnostic (self-chat-enabled instances only): log EVERY upsert before
        // the notify filter, to see if API-sent / self-chat messages arrive and
        // with which type (notify vs append).
        if (getInstances()[id]?.webhook_self_chat) {
            try {
                const dbg = (messages || []).map(m => `${m.key?.fromMe ? 'me' : 'in'}:${m.key?.remoteJid}:${m.key?.id}`).join(' | ');
                console.log(`[${id}] UPSERT | type=${type} | n=${messages?.length} | ${dbg}`);
            } catch (_) {}
        }
        if (type !== 'notify') return;
        
        // AUTO-READ: Mark incoming messages as "seen" (anti-ban: simulates real user behavior)
        // Whapi recommends: "Send read confirmation ('seen') to appear as an active, real account"
        // EXCEPTION: Manual-presence instances (Candidatic Door) and auto-read-disabled
        // instances (e.g. DIABLITO PUNTOS) handle read receipts themselves on demand.
        if (!isAutoReadDisabled(id)) {
            const readKeys = messages
                .filter(m => !m.key.fromMe && m.key.remoteJid !== 'status@broadcast')
                .map(m => m.key);
            if (readKeys.length > 0) {
                try { await sock.readMessages(readKeys); } catch (_) {}
            }
        }
        
        const instances = getInstances();
        let currentReceived = instances[id]?.messages_received || 0;

        for (const msg of messages) {
            // ── Anti-Loop Protection ─────────────────────────────────────────
            // 1. Skip if we already processed this exact message ID
            const msgId = msg.key.id;
            if (processedMessages.get(msgId)) {
                continue;
            }
            processedMessages.set(msgId, true);
            
            // 2. Skip our own outgoing messages (prevent self-response loops).
            //    EXCEPTION: if webhook_self_chat is enabled AND this is a message
            //    to your OWN number (self-chat), let it flow to the webhook.
            //    Normal outgoing messages to OTHER contacts stay filtered.
            if (msg.key.fromMe) {
                // Self-chat detection must handle BOTH addressing schemes:
                //  - phone JID (@s.whatsapp.net / @c.us): compare last 10 digits
                //    (immune to MX 52 vs 521 quirk)
                //  - LID (@lid): a separate number space, compare against the
                //    bot's own LID (sock.user.lid) exactly.
                const digitsOf = (jid) => (jid || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
                const tail10 = (d) => (d.length >= 10 ? d.slice(-10) : d);

                const selfPhone = tail10(digitsOf(sock.user?.id));
                const selfLid = digitsOf(sock.user?.lid);

                // A self-chat may be addressed by phone or LID; check remoteJid
                // and its alternate form.
                const candidates = [msg.key.remoteJid, msg.key.remoteJidAlt].filter(Boolean);
                const isSelfChat = candidates.some(jid => {
                    const d = digitsOf(jid);
                    if (String(jid).includes('@lid')) return !!selfLid && d === selfLid;
                    return !!selfPhone && tail10(d) === selfPhone;
                });

                const selfChatEnabled = !!instances[id]?.webhook_self_chat;
                const allow = isSelfChat && selfChatEnabled;

                if (selfChatEnabled) {
                    console.log(`[${id}] fromMe msg | rjid=${msg.key.remoteJid} alt=${msg.key.remoteJidAlt} | selfPhone=${selfPhone} selfLid=${selfLid} | isSelfChat=${isSelfChat} -> ${allow ? 'FORWARD' : 'SKIP'}`);
                }

                if (!allow) {
                    continue;
                }
            }
            
            // ─────────────────────────────────────────────────────────────────

            currentReceived += 1;
            
            // Anti-Ban v2: Track received messages and known contacts
            recordMessageReceived(id);
            // Track this sender as a known contact (not groups, not status)
            const senderJid = msg.key.remoteJid;
            if (senderJid && !senderJid.includes('@g.us') && senderJid !== 'status@broadcast') {
                recordKnownContact(id, senderJid);
            }
            
            // UltraMsg Drop-In Replacement Adapter
            let bodyText = msg.message?.conversation || msg.message?.extendedTextMessage?.text || msg.message?.imageMessage?.caption || msg.message?.videoMessage?.caption || msg.message?.documentMessage?.caption || "";
            let msgType = "chat";
            let orderData = undefined;
            if (msg.message?.orderMessage) {
                msgType = "order";
                const om = msg.message.orderMessage;
                bodyText = om.message || `Pedido de ${om.itemCount || 0} producto(s)`;
                orderData = {
                    orderId: om.orderId || '',
                    itemCount: om.itemCount || 0,
                    status: om.status || 'INQUIRY',
                    surface: om.surface || 'CATALOG',
                    message: om.message || '',
                    orderTitle: om.orderTitle || '',
                    sellerJid: om.sellerJid || '',
                    token: om.token || '',
                    totalAmount1000: om.totalAmount1000 || 0,
                    totalCurrencyCode: om.totalCurrencyCode || 'MXN'
                };
            } else if (msg.message?.imageMessage) msgType = "image";
            else if (msg.message?.documentMessage) msgType = "document";
            else if (msg.message?.audioMessage) msgType = "audio";
            else if (msg.message?.videoMessage) msgType = "video";
            else if (msg.message?.stickerMessage) msgType = "sticker";
            else if (msg.message?.reactionMessage) msgType = "reaction";

            // RESOLVER PROBLEMA DE @LID (Solución Definitiva usando llave interna de Multi-Device)
            let fromCus = "";
            let author = undefined;
            const isGroup = msg.key.remoteJid && msg.key.remoteJid.includes('@g.us');

            if (isGroup) {
                fromCus = msg.key.remoteJid;
                author = msg.key.participant || msg.key.remoteJidAlt || "";
                if (author.includes('@s.whatsapp.net')) author = author.replace('@s.whatsapp.net', '@c.us');
            } else {
                const realJid = msg.key.remoteJidAlt || msg.key.participant || msg.key.remoteJid || "";
                fromCus = String(realJid);
                if (fromCus.includes('@s.whatsapp.net')) {
                    fromCus = fromCus.replace('@s.whatsapp.net', '@c.us');
                }
            }
            
            let botNumber = "";
            if (sock.user && sock.user.id) {
                botNumber = sock.user.id.split(':')[0] + '@c.us';
            }

            // AUTO-DESCARGA Y PUBLICACIÓN MULTIMEDIA CRIPTOGRÁFICA (Issue 2)
            let mediaUrl = undefined;
            let mediaData = undefined;
            if (msgType !== "chat" && msgType !== "reaction") {
                try {
                    const buffer = await downloadMediaMessage(msg, 'buffer', { }, { 
                        logger,
                        reuploadRequest: sock.updateMediaMessage
                    });
                    
                    if (buffer) {
                        if (msgType === "sticker") {
                            const mime = msg.message?.stickerMessage?.mimetype || 'image/webp';
                            mediaData = `data:${mime};base64,${buffer.toString('base64')}`;
                        } else {
                            const mediaDir = path.resolve(__dirname, '../data/media');
                            if (!fs.existsSync(mediaDir)) {
                                fs.mkdirSync(mediaDir, { recursive: true });
                            }
                            
                            let ext = "bin";
                            const mime = msg.message[`${msgType}Message`]?.mimetype || "";
                            if (mime.includes('jpeg') || mime.includes('jpg')) ext = 'jpg';
                            else if (mime.includes('png')) ext = 'png';
                            else if (mime.includes('pdf')) ext = 'pdf';
                            else if (mime.includes('mp4')) ext = 'mp4';
                            else if (mime.includes('ogg')) ext = 'ogg';

                            const fileName = `${crypto.randomUUID()}.${ext}`;
                            fs.writeFileSync(path.join(mediaDir, fileName), buffer);
                            
                            // URL pública inyectada
                            const serverUrl = process.env.SERVER_URL || 'https://gatewaywapp-production.up.railway.app';
                            mediaUrl = `${serverUrl}/media/${fileName}`;
                        }
                    }
                } catch (err) {
                    console.error(`[${id}] Failed to decrypt or download media for ${msgType}: `, err.message);
                }
            }

            const adapterPayload = {
                id: msg.key.id,
                from: fromCus,
                to: botNumber,
                author: author, // Quien mandó el mensaje en el grupo (si es grupo)
                pushName: msg.pushName || "",
                body: bodyText,
                type: msgType,
                fromMe: msg.key.fromMe || false,
                timestamp: msg.messageTimestamp,
                contextInfo: msg.message?.extendedTextMessage?.contextInfo || msg.message?.imageMessage?.contextInfo || msg.message?.videoMessage?.contextInfo,
                __raw: msg
            };

            if (mediaUrl) {
                adapterPayload.media = mediaUrl;
            } else if (mediaData) {
                adapterPayload.media = mediaData;
            }

            if (msgType === "reaction" && msg.message?.reactionMessage) {
                adapterPayload.reaction = {
                    text: msg.message.reactionMessage.text || "",
                    stanzaId: msg.message.reactionMessage.key.id
                };
            }

            if (msgType === "order" && orderData) {
                adapterPayload.order = orderData;
            }

            await sendWebhook(id, 'message_received', adapterPayload);
            if (global.io) {
                global.io.emit('whatsapp_message_upsert', {
                    event_type: 'message_received',
                    instanceId: id,
                    data: adapterPayload
                });
            }
        }
        
        updateInstance(id, { messages_received: currentReceived });
    });

    sock.ev.on('messages.update', async (updates) => {
        for (const update of updates) {
            // Check if it's a status notification (delivery/read)
            if (update.update && update.update.status) {
                const statusMap = {
                    2: "sent",
                    3: "delivered",
                    4: "read"
                };
                const stringStatus = statusMap[update.update.status] || "unknown";
                
                let botNumber = "";
                if (sock.user && sock.user.id) {
                    botNumber = sock.user.id.split(':')[0] + '@c.us';
                }
                
                const ackPayload = {
                    id: update.key.id,
                    status: stringStatus,
                    to: botNumber,
                    __raw: update
                };
                await sendWebhook(id, 'message_ack', ackPayload);
                if (global.io) {
                    global.io.emit('whatsapp_message_update', {
                        event_type: 'message_ack',
                        instanceId: id,
                        data: ackPayload
                    });
                }
            } else {
                // Fallback for generic updates
                await sendWebhook(id, 'message_update', update);
                if (global.io) {
                    global.io.emit('whatsapp_message_update', {
                        event_type: 'message_update',
                        instanceId: id,
                        data: update
                    });
                }
            }
        }
    });

    // Catch Story views (read receipts on status@broadcast usually come directly here)
    sock.ev.on('message-receipt.update', async (updates) => {
        for (const update of updates) {
            let botNumber = "";
            if (sock.user && sock.user.id) {
                botNumber = sock.user.id.split(':')[0] + '@c.us';
            }
            
            // Format raw to match the client's expected nested key->participant object
            const rawFormatted = {
                key: {
                    id: update.key?.id || '',
                    remoteJid: update.key?.remoteJid || '',
                    participant: update.receipt?.userJid || update.key?.participant || ''
                },
                receipt: update.receipt
            };
            
            const ackPayload = {
                id: update.key?.id || '',
                status: "read",
                to: botNumber,
                __raw: rawFormatted
            };
            
            console.log(`[${id}] WEBHOOK POST message_ack (View) for ID: ${rawFormatted.key.id} from: ${rawFormatted.key.participant}`);
            await sendWebhook(id, 'message_ack', ackPayload);
            if (global.io) {
                global.io.emit('whatsapp_message_update', {
                    event_type: 'message_ack',
                    instanceId: id,
                    data: ackPayload
                });
            }
        }
    });

    sock.ev.on('presence.update', async (update) => {
        const presencePayload = {
            id: update.id,
            presences: update.presences,
            __raw: update
        };
        await sendWebhook(id, 'presence_update', presencePayload);
        if (global.io) {
            global.io.emit('whatsapp_presence_update', {
                event_type: 'presence_update',
                instanceId: id,
                data: presencePayload
            });
        }
    });

    const instanceInfo = getInstances()[id];
    if (instanceInfo) {
        sessions[id].token = instanceInfo.token;
    }
    
    return sessions[id];
};

const deleteSession = async (id) => {
    // Clean up retry counters to prevent memory leaks
    delete retryCounters[id];
    
    if (sessions[id]) {
        if (sessions[id].sock) {
            try {
                await sessions[id].sock.logout();
            } catch (err) {
                console.log(`[${id}] Logout failed (may already be disconnected): ${err.message}`);
            }
            try {
                sessions[id].sock.end(undefined);
            } catch (err) {
                // Silent — socket may already be closed
            }
        }
        const sessionDir = path.resolve(__dirname, `../data/sessions/${id}`);
        if (fs.existsSync(sessionDir)) {
            fs.rmSync(sessionDir, { recursive: true, force: true });
        }
        delete sessions[id];
    }
};

// Force-reconnect: wipes credentials and forces a fresh QR code
const forceReconnect = async (id) => {
    console.log(`[${id}] FORCE RECONNECT: Wiping session to generate fresh QR...`);

    // 0. Clear the pause flag. A force-reconnect is an explicit "revive this
    //    instance" action, but createSession() bails out early when paused:true
    //    — so without this a paused instance would get its credentials wiped and
    //    never spawn a socket (no QR, bricked). Mirrors the MCP tool behavior.
    if (getInstances()[id]?.paused) {
        updateInstance(id, { paused: false });
    }

    // 1. Stop backoff timers
    delete retryCounters[id];

    // 2. Kill existing socket (without calling logout — we want to keep the instance)
    if (sessions[id]) {
        if (sessions[id].sock) {
            try { sessions[id].sock.end(undefined); } catch (_) {}
        }
        delete sessions[id];
    }
    
    // 3. Delete session credential files to force QR generation
    const sessionDir = path.resolve(__dirname, `../data/sessions/${id}`);
    if (fs.existsSync(sessionDir)) {
        fs.rmSync(sessionDir, { recursive: true, force: true });
        console.log(`[${id}] Session files deleted: ${sessionDir}`);
    }
    
    // 4. Create fresh session (will generate QR since no creds exist)
    await createSession(id);
    console.log(`[${id}] Fresh session created. QR should be available now.`);
};

// Pause: take the instance offline (close the socket) WITHOUT deleting its
// credentials, and set a persisted `paused` flag so it will not auto-reconnect
// (see the close handler and createSession guard). The linked phone stays
// paired — resumeSession reconnects without a new QR.
const pauseSession = async (id) => {
    console.log(`[${id}] PAUSE: taking instance offline (credentials kept).`);
    updateInstance(id, { paused: true });   // set BEFORE ending the socket so the
    delete retryCounters[id];                 // close handler sees it and skips reconnect
    if (sessions[id]) {
        if (sessions[id].sock) {
            try { sessions[id].sock.end(undefined); } catch (_) {}
        }
        delete sessions[id];
    }
    return { paused: true };
};

// Resume a paused instance: clear the flag and reconnect using the stored
// credentials (no QR needed unless the pairing expired meanwhile).
const resumeSession = async (id) => {
    console.log(`[${id}] RESUME: bringing instance back online.`);
    updateInstance(id, { paused: false });
    delete retryCounters[id];
    await createSession(id);
    return { paused: false };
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

module.exports = {
    loadSessions,
    createSession,
    deleteSession,
    forceReconnect,
    pauseSession,
    resumeSession,
    getSessionState,
    getSessionQr,
    getSocket,
    formatJid
};
