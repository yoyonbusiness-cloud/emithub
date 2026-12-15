const fs = require('fs');
const path = require('path');
const os = require('os');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');
const multer = require('multer');

const LEGACY_DROP_MAX_BYTES = 1024 * 1024 * 1024;
const CHUNKED_DROP_MAX_BYTES = 50 * 1024 * 1024 * 1024;
const HOSTED_CHUNK_SIZE_BYTES = 16 * 1024 * 1024;
const LEGACY_HOSTED_CHUNK_SIZE_BYTES = 128 * 1024 * 1024;
const MAX_HOSTED_EXPIRY_MS = 48 * 3600000;
const ABANDONED_UPLOAD_TTL_MS = 30 * 60 * 1000;

function ensureOfflineAssets() {
    const requiredAssets = [
        'vendor/qrcode.min.js',
        'vendor/jszip.min.js',
        'vendor/socket.io.min.js',
        'vendor/fontawesome/css/all.min.css',
        'vendor/fontawesome/webfonts/fa-brands-400.woff2',
        'vendor/fontawesome/webfonts/fa-regular-400.woff2',
        'vendor/fontawesome/webfonts/fa-solid-900.woff2',
        'vendor/fontawesome/webfonts/fa-v4compatibility.woff2'
    ];
    const assetsExist = () => requiredAssets.every(asset => fs.existsSync(path.join(__dirname, asset)));
    if (assetsExist()) return;

    console.log('Preparing bundled browser assets...');
    require('./scripts/prepare-offline-assets').prepareOfflineAssets();
    if (!assetsExist()) {
        throw new Error('Bundled browser assets are still missing after preparation.');
    }
}

function startServer(port = 3000) {
    ensureOfflineAssets();
    const dataDir = process.env.EMIT_DATA_DIR || __dirname;
    const tempDir = process.env.EMIT_TEMP_DIR || os.tmpdir();
    const DROPS_DIR = path.join(tempDir, 'drops');
    if (!fs.existsSync(DROPS_DIR)) fs.mkdirSync(DROPS_DIR, { recursive: true });
    const PROFILES_DIR = path.join(dataDir, 'profiles_data');
    const PROFILES_JSON_DIR = path.join(PROFILES_DIR, 'profiles');
    const AVATARS_DIR = path.join(PROFILES_DIR, 'avatars');
    const FOREVER_FILES_DIR = path.join(PROFILES_DIR, 'forever_files');
    const COMMENTS_DIR = path.join(PROFILES_DIR, 'comments');
    const CHATS_DIR = path.join(PROFILES_DIR, 'chats');
    const PUBKEYS_DIR = path.join(PROFILES_DIR, 'pubkeys');
    [PROFILES_DIR, PROFILES_JSON_DIR, AVATARS_DIR, FOREVER_FILES_DIR, COMMENTS_DIR, CHATS_DIR, PUBKEYS_DIR].forEach(dir => {
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    });

    // Admin/backdoor profile creation removed.
    const DROP_TTL_MS = 60 * 60 * 1000;
    const dropMeta = new Map();
    const uploadSessions = new Map();
    const nearbyGroups = new Map();

    function generateDropToken() {
        return crypto.randomBytes(8).toString('base64url');
    }

    function isSafeToken(token) {
        return typeof token === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(token);
    }

    function parseAccessWindow(start, end) {
        if (!start && !end) return { window: null };
        const timePattern = /^([01]\d|2[0-3]):([0-5]\d)$/;
        const startMatch = typeof start === 'string' && start.match(timePattern);
        const endMatch = typeof end === 'string' && end.match(timePattern);
        if (!startMatch || !endMatch) return { error: 'Both timed-window values must use HH:MM.' };

        const startMinutes = Number(startMatch[1]) * 60 + Number(startMatch[2]);
        const endMinutes = Number(endMatch[1]) * 60 + Number(endMatch[2]);
        const durationMinutes = (endMinutes - startMinutes + 1440) % 1440;
        if (durationMinutes === 0 || durationMinutes > 240) {
            return { error: 'Timed window must be between 1 minute and 4 hours.' };
        }
        return { window: { start, end } };
    }

    function isAccessWindowOpen(accessWindow, now = new Date()) {
        if (!accessWindow) return true;
        const [startHour, startMinute] = accessWindow.start.split(':').map(Number);
        const [endHour, endMinute] = accessWindow.end.split(':').map(Number);
        const currentMinutes = now.getHours() * 60 + now.getMinutes();
        const startMinutes = startHour * 60 + startMinute;
        const endMinutes = endHour * 60 + endMinute;
        return startMinutes < endMinutes
            ? currentMinutes >= startMinutes && currentMinutes < endMinutes
            : currentMinutes >= startMinutes || currentMinutes < endMinutes;
    }

    function denyClosedAccessWindow(res, accessWindow) {
        return res.status(423).json({
            error: `This download is available daily from ${accessWindow.start} to ${accessWindow.end} (server time).`,
            accessWindow
        });
    }

    const storage = multer.diskStorage({
        destination: (req, file, cb) => cb(null, DROPS_DIR),
        filename: (req, file, cb) => {
            const token = generateDropToken();
            req._dropToken = token;
            cb(null, token);
        }
    });
    const upload = multer({ storage, limits: { fileSize: LEGACY_DROP_MAX_BYTES } });

    function safeParseInt(val) {
        const n = parseInt(val, 10);
        return Number.isFinite(n) ? n : null;
    }

    function isRecord(value) {
        return value !== null && typeof value === 'object' && !Array.isArray(value);
    }

    function sanitizeText(value, maxLength) {
        if (typeof value !== 'string') return '';
        return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLength);
    }

    function sanitizeDisplayName(value) {
        const sanitized = sanitizeText(value, 32).replace(/[<>&]/g, '').trim();
        if (!sanitized) return '';
        if (/(?:\bon[a-z]+\s*=|\bjavascript\s*:|(?:^|\s)(?:svg|script|img)\b)/i.test(sanitized)) {
            return '';
        }
        return sanitized.slice(0, 32);
    }

    function escapeHtmlText(value) {
        return value.replace(/[&<>"']/g, character => ({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;'
        })[character]);
    }

    function sanitizeFilename(value) {
        if (value == null) return 'file';
        if (typeof value !== 'string') return null;
        return sanitizeText(value, 255).replace(/[<>]/g, '').slice(0, 255) || 'file';
    }

    function hashCreatorToken(token) {
        return crypto.createHash('sha256').update(token).digest();
    }

    function hasCreatorToken(room, token) {
        if (!room?.creatorTokenHash || typeof token !== 'string' || token.length > 128) return false;
        const candidate = hashCreatorToken(token);
        return candidate.length === room.creatorTokenHash.length
            && crypto.timingSafeEqual(candidate, room.creatorTokenHash);
    }

    function getLegacyMetaPath(token) {
        return path.join(DROPS_DIR, `${token}.meta.json`);
    }

    function readJsonFile(filePath) {
        try {
            if (!fs.existsSync(filePath)) return null;
            return JSON.parse(fs.readFileSync(filePath, 'utf8'));
        } catch {
            return null;
        }
    }

    function persistLegacyDropMeta(token, meta) {
        try {
            fs.writeFileSync(getLegacyMetaPath(token), JSON.stringify({ ...meta, mode: 'legacy' }));
        } catch {
        }
    }

    function cleanupDropOnDisk(token) {
        const basePath = path.join(DROPS_DIR, token);
        const legacyMetaPath = getLegacyMetaPath(token);
        try {
            if (fs.existsSync(basePath)) {
                const stat = fs.lstatSync(basePath);
                if (stat.isDirectory()) fs.rmSync(basePath, { recursive: true, force: true });
                else fs.unlinkSync(basePath);
            }
        } catch {
        }
        try {
            if (fs.existsSync(legacyMetaPath)) fs.unlinkSync(legacyMetaPath);
        } catch {
        }
    }

    function hydrateHostedDropsFromDisk() {
        let entries = [];
        try {
            entries = fs.readdirSync(DROPS_DIR);
        } catch {
            return;
        }

        const now = Date.now();
        for (const entry of entries) {
            const entryPath = path.join(DROPS_DIR, entry);
            let stat;
            try {
                stat = fs.lstatSync(entryPath);
            } catch {
                continue;
            }

            if (stat.isDirectory()) {
                if (entry.startsWith('preparing-')) {
                    if (now > stat.mtimeMs + ABANDONED_UPLOAD_TTL_MS) {
                        fs.rmSync(entryPath, { recursive: true, force: true });
                    }
                    continue;
                }

                const manifest = readJsonFile(path.join(entryPath, 'manifest.json'));
                if (manifest) {
                    if (manifest.expires && now <= manifest.expires) {
                        dropMeta.set(entry, { ...manifest, mode: 'chunked' });
                    } else {
                        cleanupDropOnDisk(entry);
                    }
                    continue;
                }

                if (now > stat.mtimeMs + ABANDONED_UPLOAD_TTL_MS) {
                    cleanupDropOnDisk(entry);
                }
                continue;
            }

            if (!stat.isFile() || entry.endsWith('.meta.json')) continue;

            const legacyMeta = readJsonFile(getLegacyMetaPath(entry));
            if (legacyMeta && legacyMeta.expires && now <= legacyMeta.expires) {
                dropMeta.set(entry, { ...legacyMeta, mode: 'legacy' });
                continue;
            }

            const hasExpiredMeta = !!(legacyMeta && legacyMeta.expires && now > legacyMeta.expires);
            const isStaleOrphan = now > stat.mtimeMs + MAX_HOSTED_EXPIRY_MS;
            if (hasExpiredMeta || isStaleOrphan) {
                cleanupDropOnDisk(entry);
            }
        }
    }

    function hydrateForeverDrops() {
        if (!fs.existsSync(FOREVER_FILES_DIR)) return;
        try {
            const entries = fs.readdirSync(FOREVER_FILES_DIR);
            for (const entry of entries) {
                const entryPath = path.join(FOREVER_FILES_DIR, entry);
                let stat;
                try { stat = fs.lstatSync(entryPath); } catch { continue; }
                if (stat.isDirectory()) {
                    const manifest = readJsonFile(path.join(entryPath, 'manifest.json'));
                    if (manifest) {
                        dropMeta.set(entry, { ...manifest, mode: 'chunked', expires: null });
                    }
                } else if (stat.isFile() && !entry.endsWith('.meta.json')) {
                    const legacyMetaPath = path.join(FOREVER_FILES_DIR, `${entry}.meta.json`);
                    const legacyMeta = readJsonFile(legacyMetaPath);
                    if (legacyMeta) {
                        dropMeta.set(entry, { ...legacyMeta, mode: 'legacy', expires: null });
                    }
                }
            }
        } catch (e) {
        }
    }

    hydrateHostedDropsFromDisk();
    hydrateForeverDrops();

    setInterval(() => {
        const now = Date.now();
        for (const [token, meta] of dropMeta) {
            if (meta.expires && now > meta.expires) {
                cleanupDropOnDisk(token);
                dropMeta.delete(token);
            }
        }

        for (const [token, session] of uploadSessions) {
            if (nowExpired(session)) {
                cleanupDropOnDisk(token);
                uploadSessions.delete(token);
            }
        }
    }, 60 * 1000);

    const SERVER_SALT = crypto.randomBytes(32).toString('hex');

    function hashId(rawId) {
        if (!rawId) return null;
        return crypto.createHash('sha256').update(rawId + SERVER_SALT).digest('hex');
    }

    function getVisiblePeers(room) {
        return Object.values(room?.peers || {}).filter(peer => !peer.isShadowTab);
    }

    function getDestroyVoteState(room) {
        const visiblePeers = getVisiblePeers(room);
        const acceptedNames = visiblePeers.filter(peer => room.destructionVotes?.has(peer.id)).map(peer => peer.name);
        const pendingNames = visiblePeers.filter(peer => !room.destructionVotes?.has(peer.id)).map(peer => peer.name);
        return {
            requiredVotes: Math.max(1, visiblePeers.length),
            acceptedNames,
            pendingNames
        };
    }

    function emitDestructionRequest(room, requesterId, requesterName, requesterPersistentId) {
        for (const peer of getVisiblePeers(room)) {
            if (peer.id === requesterId) continue;
            io.to(peer.id).emit('destruction-requested', requesterName, requesterPersistentId);
        }
    }

    function cancelDestructionVote(room, privateHash, reason = 'membership-changed') {
        if (!room?.destructionVotes?.size) return false;
        room.destructionVotes = null;
        room.destructionRequesterSocketId = null;
        room.destructionRequesterPersistentId = null;
        room.destructionRequesterName = null;
        io.to(privateHash).emit('destruction-vote-cancelled', { reason });
        return true;
    }

    function createRateLimiter(windowMs, maxRequests) {
        const hits = new Map();
        return (req, res, next) => {
            const ip = req.ip || req.socket.remoteAddress || 'unknown';
            const now = Date.now();
            const record = hits.get(ip) || { count: 0, resetAt: now + windowMs };
            if (now > record.resetAt) {
                record.count = 0;
                record.resetAt = now + windowMs;
            }
            record.count++;
            hits.set(ip, record);
            if (record.count > maxRequests) {
                return res.status(429).json({ error: 'Too many requests. Please slow down.' });
            }
            if (hits.size > 10000) {
                for (const [k, v] of hits) {
                    if (now > v.resetAt) hits.delete(k);
                }
            }
            next();
        };
    }

    const feedbackLimiter = createRateLimiter(60 * 1000, 5);
    const dropUploadLimiter = createRateLimiter(60 * 1000, 30);
    const chunkUploadLimiter = createRateLimiter(60 * 1000, 240);

    const app = express();
    const trustProxySetting = process.env.EMIT_TRUST_PROXY;
    if (trustProxySetting) {
        const value = trustProxySetting.trim();
        if (/^\d+$/.test(value)) {
            app.set('trust proxy', Number(value));
        } else {
            const trustedProxies = value.split(',').map(entry => entry.trim()).filter(Boolean);
            if (!trustedProxies.length) throw new Error('EMIT_TRUST_PROXY must be a hop count or comma-separated proxy addresses.');
            app.set('trust proxy', trustedProxies);
        }
    }
    const configuredCorsOrigin = process.env.EMIT_CORS_ORIGIN
        ? process.env.EMIT_CORS_ORIGIN.split(',').map(s => s.trim()).filter(Boolean)
        : '*';
    const allowAllCors = configuredCorsOrigin === '*' || configuredCorsOrigin.includes('*');
    const corsOrigin = allowAllCors ? '*' : configuredCorsOrigin;
    app.use((req, res, next) => {
        const origin = req.headers.origin;
        const allowed = allowAllCors || corsOrigin.includes(origin);
        if (origin && allowed) {
            res.setHeader('Access-Control-Allow-Origin', allowAllCors ? '*' : origin);
            if (!allowAllCors) res.setHeader('Vary', 'Origin');
        }
        if (req.method === 'OPTIONS' && origin && allowed) {
            res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
            res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || 'Content-Type');
            if (req.headers['access-control-request-private-network'] === 'true') {
                res.setHeader('Access-Control-Allow-Private-Network', 'true');
            }
            return res.status(204).end();
        }
        next();
    });
    const turnUrls = (process.env.TURN_URLS || '').split(',').map(value => value.trim()).filter(Boolean);
    const turnUsername = process.env.TURN_USERNAME || '';
    const turnCredential = process.env.TURN_CREDENTIAL || '';
    const turnEnabled = turnUrls.length > 0 && Boolean(turnUsername) && Boolean(turnCredential);
    const offlineLan = process.env.EMIT_OFFLINE_LAN === '1';
    const iceServers = offlineLan ? [] : [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' }
    ];
    if (turnEnabled && !offlineLan) {
        iceServers.push({ urls: turnUrls, username: turnUsername, credential: turnCredential });
    }
    app.disable('x-powered-by');
    app.use((req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
        res.setHeader('X-Frame-Options', 'SAMEORIGIN');
        res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=()');
        next();
    });
    app.use(express.json({ limit: '10mb' }));
    app.use(express.urlencoded({ extended: true, limit: '10mb' }));
    app.get('/api/ice-servers', (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.json({ iceServers, turnEnabled, offlineLan });
    });
    const publicStaticFiles = new Set([
        '/', '/index.html', '/drop.html', '/patch-notes.html',
        '/styles.css', '/dialog-components.css', '/app.js', '/shared.js', '/webrtc.js', '/hosted-drop.js',
        '/activity-tracker.js', '/lofi-radio.js', '/sw.js',
        '/manifest.json', '/favicon.png', '/icon-192.png', '/icon-512.png', '/robots.txt',
        '/vendor/qrcode.min.js', '/vendor/jszip.min.js', '/vendor/socket.io.min.js',
        '/vendor/fontawesome/css/all.min.css',
        '/vendor/fontawesome/webfonts/fa-brands-400.woff2',
        '/vendor/fontawesome/webfonts/fa-regular-400.woff2',
        '/vendor/fontawesome/webfonts/fa-solid-900.woff2',
        '/vendor/fontawesome/webfonts/fa-v4compatibility.woff2'
    ]);
    const staticFiles = express.static(__dirname, { dotfiles: 'deny' });
    app.use((req, res, next) => {
        if (publicStaticFiles.has(req.path)) return staticFiles(req, res, next);
        next();
    });

    let server;
    const isAzure = !!(process.env.WEBSITE_SITE_NAME || process.env.WEBSITE_INSTANCE_ID);
    if (!isAzure && fs.existsSync(path.join(__dirname, 'server.pfx'))) {
        server = require('https').createServer({
            pfx: fs.readFileSync(path.join(__dirname, 'server.pfx')),
            passphrase: 'password'
        }, app);
    } else {
        server = http.createServer(app);
    }
    const io = new Server(server, {
        cors: {
            origin: corsOrigin,
            methods: ["GET", "POST"]
        },
        transports: ['websocket', 'polling'],
        pingTimeout: 60000,
        pingInterval: 25000,
        maxHttpBufferSize: 1e6
    });

    const activeRooms = new Map();
    const ROOM_TIMEOUT_MS = 60 * 60 * 1000;
    const DISCONNECT_GRACE_MS = 60000;
    const INACTIVITY_IDLE_TRIGGER_MS = 2 * 60 * 1000;
    const PASSPHRASE_ATTEMPT_LIMIT = 5;
    const PASSPHRASE_LOCKOUT_MS = 15 * 60 * 1000;

    function getPassphraseFailureState(room, socket, now = Date.now()) {
        room.passphraseFailures = room.passphraseFailures || new Map();
        const deviceKey = socket.persistentId || socket.handshake?.address || socket.id;
        const record = room.passphraseFailures.get(deviceKey);
        if (record && record.lockedUntil > now) {
            return { record, locked: true, deviceKey };
        }
        if (record && record.windowResetAt <= now) {
            room.passphraseFailures.delete(deviceKey);
        }
        return { record: null, locked: false, deviceKey };
    }

    function registerPassphraseFailure(room, socket) {
        const now = Date.now();
        room.passphraseFailures = room.passphraseFailures || new Map();
        const deviceKey = socket.persistentId || socket.handshake?.address || socket.id;
        const existing = room.passphraseFailures.get(deviceKey);
        const record = existing && existing.windowResetAt > now
            ? existing
            : { count: 0, windowResetAt: now + PASSPHRASE_LOCKOUT_MS, lockedUntil: 0 };
        record.count += 1;
        if (record.count >= PASSPHRASE_ATTEMPT_LIMIT) {
            record.lockedUntil = now + PASSPHRASE_LOCKOUT_MS;
        }
        room.passphraseFailures.set(deviceKey, record);
        return {
            locked: record.lockedUntil > now,
            retryAfterSeconds: record.lockedUntil > now
                ? Math.ceil((record.lockedUntil - now) / 1000)
                : 0,
            attemptsRemaining: Math.max(0, PASSPHRASE_ATTEMPT_LIMIT - record.count)
        };
    }

    function broadcastPublicRooms() {
        const publicList = [];
        for (const [, r] of activeRooms.entries()) {
            if (r.isPublic) {
                publicList.push({
                    id: r.publicRoomId,
                    roomId: r.publicRoomId,
                    name: r.publicRoomName || '',
                    desc: r.publicRoomDesc || '',
                    peerCount: r.participants || 0,
                    scheduleOpen: r.scheduleOpen || null,
                    scheduleClose: r.scheduleClose || null
                });
            }
        }
        io.emit('public-rooms-list', publicList);
    }

    function emitRoomMetadata(room, privateHash) {
        if (!room || !privateHash) return;
        let inactivityWarningAt = null;
        let inactivityExpiresAt = null;
        if (room.inactivityTimeoutMs > 0 && room.lastInactivityResetAt) {
            inactivityWarningAt = room.lastInactivityResetAt + INACTIVITY_IDLE_TRIGGER_MS;
            inactivityExpiresAt = inactivityWarningAt + room.inactivityTimeoutMs;
        }
        io.to(privateHash).emit('room-metadata', {
            expiresAt: room.expiresAt,
            inactivityWarningAt,
            inactivityExpiresAt,
            isSafetyTimer: !!room.isSafetyTimer,
            serverTime: Date.now()
        });
    }

    function clearRoomTimers(room) {
        if (!room) return;
        if (room.timeoutId) clearTimeout(room.timeoutId);
        if (room.inactivityTimerId) clearTimeout(room.inactivityTimerId);
        if (room.inactivityWarningId) clearTimeout(room.inactivityWarningId);
        if (room.disconnectTimeouts) {
            for (const timeoutId of room.disconnectTimeouts.values()) {
                clearTimeout(timeoutId);
            }
            room.disconnectTimeouts.clear();
        }
    }

    function destroyActiveRoom(privateHash, { notify = true } = {}) {
        const room = activeRooms.get(privateHash);
        if (!room) return;
        clearRoomTimers(room);
        activeRooms.delete(privateHash);
        if (notify) io.to(privateHash).emit('peer-destroyed-room');
        broadcastPublicRooms();
    }

    function resetInactivityTimer(room, publicHash, privateHash) {
        if (!room.inactivityTimeoutMs || room.inactivityTimeoutMs <= 0) return;
        if (room.inactivityTimerId) clearTimeout(room.inactivityTimerId);
        if (room.inactivityWarningId) clearTimeout(room.inactivityWarningId);

        room.lastInactivityResetAt = Date.now();
        emitRoomMetadata(room, privateHash);

        room.inactivityWarningId = setTimeout(() => {
            if (activeRooms.has(privateHash)) {
                io.to(privateHash).emit('inactivity-warning', room.inactivityTimeoutMs);
                emitRoomMetadata(room, privateHash);
            }
        }, INACTIVITY_IDLE_TRIGGER_MS);

        room.inactivityTimerId = setTimeout(() => {
            destroyActiveRoom(privateHash);
        }, INACTIVITY_IDLE_TRIGGER_MS + room.inactivityTimeoutMs);
    }

    let globalStats = {
        bytesTransferred: 0,
        filesTransferred: 0
    };

    app.get('/h/:token', (req, res) => {
        res.sendFile(path.join(__dirname, 'drop.html'));
    });

    app.post('/upload', dropUploadLimiter, upload.single('file'), (req, res) => {
        if (!req.file || !req._dropToken) return res.status(400).json({ error: 'No file' });
        const token = req._dropToken;
        const originalName = sanitizeFilename(req.body.name);
        if (originalName === null) return res.status(400).json({ error: 'Invalid filename' });

        let durationMs = DROP_TTL_MS;
        if (req.body.expiry) {
            const requested = parseInt(req.body.expiry);
            if (!isNaN(requested) && requested >= 60000 && requested <= MAX_HOSTED_EXPIRY_MS) {
                durationMs = requested;
            }
        }

        const expires = Date.now() + durationMs;
        const meta = { filename: originalName, expires, size: req.file.size, mode: 'legacy' };
        dropMeta.set(token, meta);
        persistLegacyDropMeta(token, meta);
        res.json({ token, expires, maxBytes: LEGACY_DROP_MAX_BYTES });
    });

    app.post('/upload-session', dropUploadLimiter, multer().none(), (req, res) => {
        const originalName = sanitizeFilename(req.body.name);
        if (originalName === null) return res.status(400).json({ error: 'Invalid filename' });
        const size = safeParseInt(req.body.size);
        const expiryMs = safeParseInt(req.body.expiry);
        const accessWindowResult = parseAccessWindow(req.body.accessWindowStart, req.body.accessWindowEnd);

        if (!size || size <= 0) return res.status(400).json({ error: 'Invalid size' });
        if (size > CHUNKED_DROP_MAX_BYTES) return res.status(400).json({ error: 'File too large for hosted drop (chunked)' });
        if (!expiryMs || expiryMs < 60000 || expiryMs > MAX_HOSTED_EXPIRY_MS) return res.status(400).json({ error: 'Invalid expiry' });
        if (accessWindowResult.error) return res.status(400).json({ error: accessWindowResult.error });

        let token = req.body.token;
        if (token && !isSafeToken(token)) return res.status(400).json({ error: 'Invalid token' });
        let ownerSecret;
        let existingSession = null;
        if (token) {
            if (dropMeta.has(token)) {
                return res.status(409).json({ error: 'Drop token already finalized' });
            }
            existingSession = uploadSessions.get(token);
            if (existingSession) {
                if (nowExpired(existingSession)) {
                    return res.status(410).json({ error: 'Session expired' });
                }
                if (existingSession.ownerSecret && req.body.ownerSecret !== existingSession.ownerSecret) {
                    return res.status(403).json({ error: 'Unauthorized session token' });
                }
                ownerSecret = existingSession.ownerSecret || crypto.randomBytes(24).toString('hex');
            } else {
                const candidateDropPath = path.join(DROPS_DIR, token);
                const candidatePartsDir = path.join(DROPS_DIR, token, 'parts');
                if (fs.existsSync(candidateDropPath) && !fs.existsSync(candidatePartsDir)) {
                    return res.status(409).json({ error: 'Upload token already exists' });
                }
                ownerSecret = crypto.randomBytes(24).toString('hex');
            }
        } else {
            token = generateDropToken();
            while (uploadSessions.has(token) || dropMeta.has(token)) {
                token = generateDropToken();
            }
            ownerSecret = crypto.randomBytes(24).toString('hex');
        }
        const requestedResumeChunkSize = safeParseInt(req.body.resumeChunkSize);
        const legacyResumeLayout = requestedResumeChunkSize === LEGACY_HOSTED_CHUNK_SIZE_BYTES;
        const chunkSize = existingSession?.chunkSize
            || (legacyResumeLayout ? LEGACY_HOSTED_CHUNK_SIZE_BYTES : HOSTED_CHUNK_SIZE_BYTES);
        const chunkCount = Math.ceil(size / chunkSize);

        const basePath = path.join(DROPS_DIR, token);
        const partsDir = path.join(basePath, 'parts');
        fs.mkdirSync(partsDir, { recursive: true });

        const partsReceived = new Set();
        if (req.body.token) {
            try {
                if (fs.existsSync(partsDir)) {
                    const files = fs.readdirSync(partsDir);
                    files.forEach(f => {
                        const idx = parseInt(f);
                        if (!isNaN(idx)) partsReceived.add(idx);
                    });
                }
            } catch (e) { console.error('Error scanning existing chunks', e); }
        }

        uploadSessions.set(token, {
            filename: originalName,
            expiryMs,
            size,
            chunkSize,
            chunkCount,
            accessWindow: accessWindowResult.window,
            ownerSecret,
            expires: Date.now() + ABANDONED_UPLOAD_TTL_MS,
            activeUploads: 0,
            partsReceived: partsReceived
        });

        res.json({
            token,
            ownerSecret,
            expires: null,
            maxBytes: CHUNKED_DROP_MAX_BYTES,
            chunkSize,
            chunkCount,
            partsReceived: Array.from(partsReceived)
        });
    });

    function uploadChunkError(statusCode, message) {
        const error = new Error(message);
        error.statusCode = statusCode;
        return error;
    }

    const chunkStorage = multer.diskStorage({
        destination: (req, file, cb) => {
            const token = req.body.token;
            if (!isSafeToken(token)) return cb(uploadChunkError(400, 'Invalid token'));
            const session = uploadSessions.get(token);
            if (!session) return cb(uploadChunkError(404, 'Upload session not found'));
            if (nowExpired(session)) return cb(uploadChunkError(410, 'Session expired'));
            const index = safeParseInt(req.body.index);
            if (index === null || index < 0 || index >= session.chunkCount) {
                return cb(uploadChunkError(400, 'Chunk index out of range'));
            }
            const basePath = path.join(DROPS_DIR, token);
            const partsDir = path.join(basePath, 'parts');
            session.activeUploads = (session.activeUploads || 0) + 1;
            req._uploadSessionToken = token;
            fs.mkdirSync(partsDir, { recursive: true });
            cb(null, partsDir);
        },
        filename: (req, file, cb) => {
            const index = safeParseInt(req.body.index);
            if (index === null) return cb(uploadChunkError(400, 'Invalid chunk index'));
            cb(null, String(index));
        }
    });

    const chunkUpload = multer({
        storage: chunkStorage,
        limits: { fileSize: LEGACY_HOSTED_CHUNK_SIZE_BYTES + 1024 * 1024 }
    });

    function receiveChunk(req, res, next) {
        chunkUpload.single('chunk')(req, res, (error) => {
            if (req._uploadSessionToken) {
                const session = uploadSessions.get(req._uploadSessionToken);
                if (session) {
                    session.activeUploads = Math.max(0, (session.activeUploads || 1) - 1);
                    if (!error) session.expires = Date.now() + ABANDONED_UPLOAD_TTL_MS;
                }
            }
            if (!error) return next();
            const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : (error.statusCode || 400);
            res.status(status).json({ error: status === 413 ? 'Chunk is too large' : error.message });
        });
    }

    function rejectUploadedChunk(req, res, status, message) {
        if (req.file?.path) {
            try {
                fs.unlinkSync(req.file.path);
            } catch (error) {
                if (error.code !== 'ENOENT') console.error('Failed to remove rejected upload chunk:', error);
            }
        }
        return res.status(status).json({ error: message });
    }

    app.post('/upload-chunk', chunkUploadLimiter, receiveChunk, (req, res) => {
        const token = req.body.token;
        const index = safeParseInt(req.body.index);

        if (!isSafeToken(token) || index === null) return rejectUploadedChunk(req, res, 400, 'Invalid token/index');
        const session = uploadSessions.get(token);
        if (!session) return rejectUploadedChunk(req, res, 404, 'Upload session not found');
        if (index < 0 || index >= session.chunkCount) return rejectUploadedChunk(req, res, 400, 'Chunk index out of range');
        if (!req.file) return rejectUploadedChunk(req, res, 400, 'No chunk file');
        if (nowExpired(session)) return rejectUploadedChunk(req, res, 410, 'Session expired');

        const isLast = index === session.chunkCount - 1;
        const plainSize = isLast ? (session.size - (session.chunkSize * (session.chunkCount - 1))) : session.chunkSize;
        const expectedCipherSize = plainSize + 16;

        if (typeof expectedCipherSize === 'number' && req.file.size !== expectedCipherSize) {
            return rejectUploadedChunk(req, res, 400, 'Chunk size mismatch');
        }

        session.partsReceived.add(index);
        res.json({ ok: true });
    });

    function nowExpired(session) {
        return !session.activeUploads && !!session.expires && Date.now() > session.expires;
    }

    app.post('/upload-finalize', dropUploadLimiter, multer().none(), (req, res) => {
        const token = req.body.token;
        if (!isSafeToken(token)) return res.status(400).json({ error: 'Invalid token' });

        const session = uploadSessions.get(token);
        if (!session) return res.status(404).json({ error: 'Upload session not found' });
        if (nowExpired(session)) return res.status(410).json({ error: 'Session expired' });

        const basePath = path.join(DROPS_DIR, token);
        const partsDir = path.join(basePath, 'parts');

        for (let i = 0; i < session.chunkCount; i++) {
            const partPath = path.join(partsDir, String(i));
            if (!fs.existsSync(partPath)) return res.status(400).json({ error: `Missing chunk ${i}` });
        }

        const expires = Date.now() + session.expiryMs;
        const isCollection = req.body.isCollection === 'true' || req.body.isCollection === true;
        const burnOnDownload = req.body.burnOnDownload === 'true' || req.body.burnOnDownload === true;
        const totalSize = req.body.totalSize ? parseInt(req.body.totalSize) : null;
        if (req.body.displayName != null && typeof req.body.displayName !== 'string') {
            return res.status(400).json({ error: 'Invalid display name' });
        }
        const displayName = sanitizeText(req.body.displayName, 100).replace(/[<>]/g, '') || null;
        const manifest = {
            mode: 'chunked',
            filename: session.filename,
            size: session.size,
            expires,
            chunkSize: session.chunkSize,
            chunkCount: session.chunkCount,
            isCollection: isCollection,
            totalSize: totalSize,
            displayName: displayName,
            burnOnDownload: burnOnDownload,
            accessWindow: session.accessWindow,
            ownerSecret: session.ownerSecret || null
        };

        fs.writeFileSync(path.join(basePath, 'manifest.json'), JSON.stringify(manifest));

        dropMeta.set(token, { ...manifest });
        uploadSessions.delete(token);
        broadcastLiveStats();

        res.json({ ok: true, token, expires });
    });

    app.post('/drop-cancel', multer().none(), (req, res) => {
        const token = req.body.token;
        if (!isSafeToken(token)) return res.status(400).json({ error: 'Invalid token' });

        const meta = dropMeta.get(token);
        const session = uploadSessions.get(token);
        const expectedSecret = meta?.ownerSecret || session?.ownerSecret || null;
        if (expectedSecret && req.body.ownerSecret !== expectedSecret) {
            return res.status(403).json({ error: 'Unauthorized' });
        }

        if (dropMeta.has(token)) {
            dropMeta.delete(token);
        }
        if (uploadSessions.has(token)) {
            uploadSessions.delete(token);
        }

        cleanupDropOnDisk(token);

        io.to(`drop:${token}`).emit('drop-cancelled', token);
        broadcastLiveStats();
        res.json({ ok: true });
    });

    app.post('/drop-burn', multer().none(), (req, res) => {
        const token = req.body.token;
        if (!isSafeToken(token)) return res.status(400).json({ error: 'Invalid token' });

        const meta = dropMeta.get(token);
        if (meta) {
            const ownerAuthorized = meta.ownerSecret && req.body.ownerSecret === meta.ownerSecret;
            if (!meta.burnOnDownload && !ownerAuthorized) {
                return res.status(403).json({ error: 'Unauthorized' });
            }
            dropMeta.delete(token);
            cleanupDropOnDisk(token);
            io.to(`drop:${token}`).emit('drop-cancelled', token);
            broadcastLiveStats();
        }
        res.json({ ok: true });
    });

    app.get('/drop-info/:token', (req, res) => {
        if (!isSafeToken(req.params.token)) return res.status(400).json({ error: 'Invalid token' });
        let meta = dropMeta.get(req.params.token);
        if (!meta) {
            const session = uploadSessions.get(req.params.token);
            if (session) {
                return res.json({
                    filename: session.filename,
                    size: session.size,
                    expires: session.expires || null,
                    mode: 'chunked',
                    status: 'uploading',
                    chunkCount: session.chunkCount,
                    chunkSize: session.chunkSize
                });
            }
            return res.status(404).json({ error: 'Drop token not found', token: req.params.token });
        }
        if (meta.expires && Date.now() > meta.expires) return res.status(410).json({ error: 'Drop expired', token: req.params.token });
        if (meta.mode === 'chunked') {
            res.json({
                mode: 'chunked',
                status: 'ready',
                filename: meta.filename,
                size: meta.size,
                expires: meta.expires,
                chunkSize: meta.chunkSize,
                chunkCount: meta.chunkCount,
                burnOnDownload: !!meta.burnOnDownload,
                isCollection: !!meta.isCollection,
                totalSize: meta.totalSize || null,
                displayName: meta.displayName || null,
                accessWindow: meta.accessWindow || null,
                downloadAvailable: isAccessWindowOpen(meta.accessWindow)
            });
            return;
        }
        res.json({ filename: meta.filename, size: meta.size, expires: meta.expires, mode: meta.mode || 'legacy', burnOnDownload: !!meta.burnOnDownload, status: 'ready', accessWindow: meta.accessWindow || null, downloadAvailable: isAccessWindowOpen(meta.accessWindow) });
    });

    app.get('/download-chunk/:token/:index', (req, res) => {
        if (!isSafeToken(req.params.token)) return res.status(400).send('Invalid token');
        const meta = dropMeta.get(req.params.token);
        if (!meta) return res.status(404).send(`Drop token not found: ${req.params.token}`);
        if (meta.expires && Date.now() > meta.expires) return res.status(410).send(`Drop expired: ${req.params.token}`);
        if (meta.mode !== 'chunked') return res.status(400).send('Not a chunked drop');
        if (!isAccessWindowOpen(meta.accessWindow)) return denyClosedAccessWindow(res, meta.accessWindow);

        const index = safeParseInt(req.params.index);
        if (index === null || index < 0 || index >= meta.chunkCount) return res.status(400).send(`Chunk index out of range: ${req.params.index}`);

        let partPath = path.join(DROPS_DIR, req.params.token, 'parts', String(index));
        if (!fs.existsSync(partPath)) {
            partPath = path.join(FOREVER_FILES_DIR, req.params.token, 'parts', String(index));
        }
        if (!fs.existsSync(partPath)) return res.status(404).send(`Chunk file missing: ${partPath}`);

        const stat = fs.statSync(partPath);
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Length', stat.size);
        fs.createReadStream(partPath).pipe(res);
    });

    app.get('/download/:token', (req, res) => {
        if (!isSafeToken(req.params.token)) return res.status(400).send('Invalid token');
        const meta = dropMeta.get(req.params.token);
        if (!meta || (meta.expires && Date.now() > meta.expires)) return res.status(404).send('Drop expired or not found');
        if (meta.mode === 'chunked') return res.status(400).send('Chunked drop: use /download-chunk');
        if (!isAccessWindowOpen(meta.accessWindow)) return denyClosedAccessWindow(res, meta.accessWindow);
        let fpath = path.join(DROPS_DIR, req.params.token);
        if (!fs.existsSync(fpath)) {
            fpath = path.join(FOREVER_FILES_DIR, req.params.token);
        }
        if (!fs.existsSync(fpath)) return res.status(404).send('File missing');
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(meta.filename)}.enc"`);
        res.setHeader('Content-Length', meta.size);
        fs.createReadStream(fpath).pipe(res);
    });

    const FEEDBACK_DIR = path.join(PROFILES_DIR, 'feedback');
    if (!fs.existsSync(FEEDBACK_DIR)) fs.mkdirSync(FEEDBACK_DIR, { recursive: true });

    app.post('/api/feedback', feedbackLimiter, (req, res) => {
        const { type, message, contact, senderName } = req.body || {};
        if (typeof message !== 'string' || !message.trim()) return res.status(400).json({ error: 'Message cannot be empty.' });
        const feedbackId = Date.now() + '-' + crypto.randomBytes(4).toString('hex');
        const feedbackEntry = {
            id: feedbackId,
            type: type || 'bug',
            message: String(message).trim().substring(0, 4000),
            contact: contact ? String(contact).trim().substring(0, 100) : '',
            senderName: senderName ? String(senderName).trim().substring(0, 50) : 'Anonymous',
            createdAt: Date.now(),
            ip: req.ip || req.socket.remoteAddress || 'unknown'
        };
        try {
            fs.writeFileSync(path.join(FEEDBACK_DIR, `${feedbackId}.json`), JSON.stringify(feedbackEntry, null, 2));
        } catch (e) {
            console.error('Error saving feedback:', e);
        }
        res.json({ ok: true, id: feedbackId });
    });




    function broadcastLiveStats() {
        const connectedUsers = io.sockets.sockets.size;
        const activeHostedLinks = dropMeta.size;
        io.emit('live-stats-updated', { connectedUsers, activeHostedLinks });
    }

    io.on('connection', (socket) => {
        socket.on('error', (error) => {
            console.error(`Socket ${socket.id} error:`, error);
        });

        let socketWindowStart = Date.now();
        let socketEventCount = 0;
        const eventRates = new Map();
        socket.onAny(() => {
            const now = Date.now();
            if (now - socketWindowStart >= 60000) {
                socketWindowStart = now;
                socketEventCount = 0;
            }
            socketEventCount++;
            if (socketEventCount > 300) socket.disconnect(true);
        });

        function allowSocketEvent(eventName, maxEvents, windowMs = 60000) {
            const now = Date.now();
            let rate = eventRates.get(eventName);
            if (!rate || now >= rate.resetAt) {
                rate = { count: 0, resetAt: now + windowMs };
                eventRates.set(eventName, rate);
            }
            rate.count++;
            if (rate.count <= maxEvents) return true;
            socket.emit('socket-rate-limit', { event: eventName });
            return false;
        }

        function rejectSocketPayload(eventName) {
            socket.emit('socket-payload-error', { event: eventName, error: 'Invalid request payload.' });
        }

        socket.emit('ice-server-config', { iceServers, turnEnabled, offlineLan });
        socket.on('join-drop-room', (token) => {
            socket.join(`drop:${token}`);
        });

        socket.on('cancel-drop', (payload) => {
            const token = typeof payload === 'string' ? payload : payload?.token;
            const ownerSecret = typeof payload === 'object' ? payload?.ownerSecret : null;
            if (!isSafeToken(token)) return;
            const meta = dropMeta.get(token);
            const session = uploadSessions.get(token);
            const expectedSecret = meta?.ownerSecret || session?.ownerSecret || null;
            if (expectedSecret && ownerSecret !== expectedSecret) return;
            io.to(`drop:${token}`).emit('drop-cancelled', token);
        });

        socket.emit('global-stats-updated', globalStats);
        socket.emit('live-stats-updated', { connectedUsers: io.sockets.sockets.size, activeHostedLinks: dropMeta.size });
        broadcastLiveStats();

        const initPublicList = [];
        for (const [, r] of activeRooms.entries()) {
            if (r.isPublic) {
                initPublicList.push({
                    id: r.publicRoomId,
                    roomId: r.publicRoomId,
                    name: r.publicRoomName || '',
                    desc: r.publicRoomDesc || '',
                    peerCount: r.participants || 0
                });
            }
        }
        socket.emit('public-rooms-list', initPublicList);

        function getNearbyNetworkGroup(socket) {
            let raw = socket.handshake.address || '';

            let ip = String(raw).trim();
            if (!ip) return 'nearby:default';

            const bracketMatch = ip.match(/^\[([a-fA-F0-9:]+)\](?::\d+)?$/);
            if (bracketMatch) {
                ip = bracketMatch[1];
            } else {
                const ipv4PortMatch = ip.match(/^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})(?::\d+)?$/);
                if (ipv4PortMatch) {
                    ip = ipv4PortMatch[1];
                }
            }

            ip = ip.replace(/^::ffff:/i, '').trim();

            const isLoopback = ip === '::1' || ip === '127.0.0.1' || ip === 'localhost';
            const isPrivateIpv4 = /^(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3})$/.test(ip);
            const isPrivateIpv6 = /^(fe80:|fc|fd)/i.test(ip);

            if (isLoopback || isPrivateIpv4 || isPrivateIpv6) {
                return 'nearby:local-lan';
            }

            if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) {
                return `nearby:${ip}`;
            }

            if (ip.includes(':')) {
                const parts = ip.split(':');
                if (parts.length >= 4) {
                    return `nearby:${parts.slice(0, 4).join(':')}`;
                }
            }

            return `nearby:${ip}`;
        }

        socket.on('nearby-announce', (info) => {
            if (!allowSocketEvent('nearby-announce', 20)) return;
            if (!isRecord(info)) return rejectSocketPayload('nearby-announce');
            const networkGroup = getNearbyNetworkGroup(socket);
            socket.nearbyNetworkGroup = networkGroup;
            const deviceId = typeof info.deviceId === 'string' && info.deviceId.length <= 64
                ? info.deviceId
                : socket.id;
            socket.nearbyDeviceId = deviceId;
            socket.nearbyInfo = {
                id: socket.id,
                deviceId: deviceId,
                name: sanitizeDisplayName(info.name).slice(0, 24) || 'Nearby Device',
                deviceType: info.deviceType === 'mobile' ? 'mobile' : 'desktop',
                directToDiskSupported: info.directToDiskSupported === true
            };
            socket.join(networkGroup);

            if (!nearbyGroups.has(networkGroup)) {
                nearbyGroups.set(networkGroup, new Map());
            }
            const group = nearbyGroups.get(networkGroup);
            const isNewDevice = !group.has(deviceId);

            if (group.has(deviceId)) {
                const existing = group.get(deviceId);
                existing.id = socket.id;
                existing.socket = socket;
                existing.info = socket.nearbyInfo;
            } else {
                group.set(deviceId, {
                    id: socket.id,
                    deviceId: deviceId,
                    socket: socket,
                    info: socket.nearbyInfo
                });
            }

            const peers = [];
            for (const [devId, peer] of group.entries()) {
                if (devId !== deviceId && peer.info) {
                    peers.push(peer.info);
                }
            }

            socket.emit('nearby-peers-list', peers);
            if (isNewDevice) {
                socket.to(networkGroup).emit('nearby-peer-joined', socket.nearbyInfo);
            }
        });

        socket.on('nearby-leave', () => {
            if (socket.nearbyNetworkGroup && socket.nearbyDeviceId) {
                const group = nearbyGroups.get(socket.nearbyNetworkGroup);
                if (group) {
                    const peer = group.get(socket.nearbyDeviceId);
                    if (peer?.id === socket.id) {
                        group.delete(socket.nearbyDeviceId);
                        if (group.size === 0) nearbyGroups.delete(socket.nearbyNetworkGroup);
                        socket.to(socket.nearbyNetworkGroup).emit('nearby-peer-left', socket.nearbyDeviceId);
                    }
                }
                socket.leave(socket.nearbyNetworkGroup);
                socket.nearbyNetworkGroup = null;
                socket.nearbyDeviceId = null;
                socket.nearbyInfo = null;
            }
        });

        socket.on('nearby-send-request', (targetId, fileManifest) => {
            if (!allowSocketEvent('nearby-send-request', 20)) return;
            if (typeof targetId !== 'string'
                || targetId.length > 128
                || !Array.isArray(fileManifest)
                || fileManifest.length > 100
                || !fileManifest.every(file => isRecord(file)
                    && typeof file.name === 'string'
                    && file.name.length <= 255
                    && Number.isSafeInteger(file.size)
                    && file.size >= 0)) return rejectSocketPayload('nearby-send-request');
            let targetPeer = null;
            if (socket.nearbyNetworkGroup) {
                const group = nearbyGroups.get(socket.nearbyNetworkGroup);
                if (group) {
                    targetPeer = group.get(targetId) || Array.from(group.values()).find(p => p.id === targetId || p.deviceId === targetId);
                }
            }
            if (targetPeer?.socket?.connected) {
                const autoRoomCode = 'AIR-' + crypto.randomBytes(3).toString('hex').toUpperCase();
                targetPeer.socket.emit('nearby-incoming-request', {
                    fromSocketId: socket.id,
                    fromDeviceId: socket.nearbyDeviceId,
                    fromName: sanitizeDisplayName(socket.nearbyInfo?.name).slice(0, 24) || 'Nearby Device',
                    fileManifest: fileManifest.map(file => ({
                        name: sanitizeFilename(file.name) || 'file',
                        size: file.size,
                        type: typeof file.type === 'string' ? sanitizeText(file.type, 128) : ''
                    })),
                    autoRoomCode
                });
            } else {
                if (targetPeer && socket.nearbyNetworkGroup) {
                    const group = nearbyGroups.get(socket.nearbyNetworkGroup);
                    if (group?.get(targetPeer.deviceId) === targetPeer) {
                        group.delete(targetPeer.deviceId);
                        if (group.size === 0) nearbyGroups.delete(socket.nearbyNetworkGroup);
                        io.to(socket.nearbyNetworkGroup).emit('nearby-peer-left', targetPeer.deviceId);
                    }
                }
                socket.emit('nearby-request-failed', 'Peer is no longer nearby or available.');
            }
        });

        socket.on('nearby-accept-request', (payload) => {
            if (!allowSocketEvent('nearby-accept-request', 20)) return;
            if (!isRecord(payload)
                || typeof payload.autoRoomCode !== 'string'
                || !/^AIR-[A-F0-9]{6}$/i.test(payload.autoRoomCode)
                || (payload.fromSocketId != null && (typeof payload.fromSocketId !== 'string' || payload.fromSocketId.length > 128))
                || (payload.fromDeviceId != null && (typeof payload.fromDeviceId !== 'string' || payload.fromDeviceId.length > 64))
                || (!payload.fromSocketId && !payload.fromDeviceId)) return rejectSocketPayload('nearby-accept-request');
            const { fromSocketId, fromDeviceId, autoRoomCode } = payload;
            let sender = fromSocketId ? io.sockets.sockets.get(fromSocketId) : null;
            if (!sender && fromDeviceId) {
                if (socket.nearbyNetworkGroup) {
                    const group = nearbyGroups.get(socket.nearbyNetworkGroup);
                    if (group) {
                        const p = group.get(fromDeviceId);
                        if (p && p.socket && p.socket.connected) {
                            sender = p.socket;
                        }
                    }
                }
            }
            if (sender && sender.nearbyNetworkGroup !== socket.nearbyNetworkGroup) sender = null;
            if (sender) {
                const roomHash = hashId(autoRoomCode);
                if (!activeRooms.has(roomHash)) {
                    const expiresAt = Date.now() + ROOM_TIMEOUT_MS;
                    const timeout = setTimeout(() => {
                        if (activeRooms.has(roomHash)) {
                            io.to(roomHash).emit('peer-destroyed-room');
                            activeRooms.delete(roomHash);
                        }
                    }, ROOM_TIMEOUT_MS);
                    activeRooms.set(roomHash, {
                        timeoutId: timeout,
                        expiresAt,
                        locked: false,
                        participants: 0,
                        signalingId: roomHash,
                        publicRoomId: autoRoomCode,
                        peers: {},
                        chatHistory: [],
                        inactivityTimeoutMs: 0
                    });
                }
                sender.emit('nearby-request-accepted', { targetSocketId: socket.id, autoRoomCode });
                socket.emit('nearby-pair-ready', { autoRoomCode });
            } else {
                socket.emit('nearby-request-failed', 'Sender is no longer connected.');
            }
        });

        socket.on('nearby-reject-request', (payload) => {
            if (!allowSocketEvent('nearby-reject-request', 20)) return;
            if (!isRecord(payload)
                || typeof payload.fromSocketId !== 'string'
                || payload.fromSocketId.length > 128) return rejectSocketPayload('nearby-reject-request');
            const { fromSocketId } = payload;
            const sender = io.sockets.sockets.get(fromSocketId);
            if (sender && sender.nearbyNetworkGroup === socket.nearbyNetworkGroup) {
                sender.emit('nearby-request-rejected', { fromName: socket.nearbyInfo?.name || 'Nearby Device' });
            }
        });

        socket.on('nearby-send-hosted-file', (payload) => {
            if (!allowSocketEvent('nearby-send-hosted-file', 20)) return;
            if (!isRecord(payload)
                || typeof payload.targetSocketId !== 'string'
                || typeof payload.dropUrl !== 'string'
                || payload.dropUrl.length > 2048
                || typeof payload.filename !== 'string'
                || payload.filename.length > 255
                || !Number.isSafeInteger(payload.size)
                || payload.size < 0
                || !isSafeToken(payload.token)) return rejectSocketPayload('nearby-send-hosted-file');
            const { targetSocketId, dropUrl, filename, size, token } = payload;
            const group = nearbyGroups.get(socket.nearbyNetworkGroup);
            let targetPeer = null;
            if (group) {
                targetPeer = group.get(targetSocketId) || Array.from(group.values()).find(p => p.id === targetSocketId);
            }
            if (targetPeer && targetPeer.socket) {
                targetPeer.socket.emit('nearby-incoming-hosted-file', {
                    fromName: socket.nearbyInfo?.name || 'Nearby Device',
                    fromDeviceId: socket.nearbyDeviceId,
                    dropUrl,
                    filename,
                    size,
                    token
                });
            }
        });

        socket.on('create-room', (rawId) => {
            if (!allowSocketEvent('create-room', 10)) return;
            if (typeof rawId !== 'string' || rawId.length === 0 || rawId.length > 256) {
                return rejectSocketPayload('create-room');
            }
            const hashedId = hashId(rawId);
            const expiresAt = Date.now() + ROOM_TIMEOUT_MS;
            const timeout = setTimeout(() => {
                if (activeRooms.has(hashedId)) {
                    io.to(hashedId).emit('peer-destroyed-room');
                    activeRooms.delete(hashedId);
                    broadcastPublicRooms();
                }
            }, ROOM_TIMEOUT_MS);

            activeRooms.set(hashedId, {
                timeoutId: timeout,
                expiresAt,
                locked: false,
                participants: 0,
                signalingId: hashedId,
                peers: {},
                inactivityTimeoutMs: 0
            });
            socket.join(hashedId);
            socket.publicHash = hashedId;
            socket.privateHash = hashedId;
        });

        socket.on('join-room', async (signalingId, isCreator, userData) => {
            if (!allowSocketEvent('join-room', 20)) return;
            if (typeof signalingId !== 'string'
                || signalingId.length === 0
                || signalingId.length > 256
                || typeof isCreator !== 'boolean'
                || (userData != null && !isRecord(userData))) {
                return rejectSocketPayload('join-room');
            }
            const stringFields = ['name', 'persistentId', 'tabSessionId', 'roomName', 'roomDesc', 'scheduleOpen', 'scheduleClose'];
            if (userData && stringFields.some(field => userData[field] != null && typeof userData[field] !== 'string')) {
                return rejectSocketPayload('join-room');
            }
            if (userData?.creatorToken != null
                && (typeof userData.creatorToken !== 'string' || userData.creatorToken.length > 128)) {
                return rejectSocketPayload('join-room');
            }
            const booleanFields = ['isPublic', 'isSpectator', 'forceSpectator'];
            if (userData && booleanFields.some(field => userData[field] != null && typeof userData[field] !== 'boolean')) {
                return rejectSocketPayload('join-room');
            }
            if (userData && userData.inactivity != null
                && typeof userData.inactivity !== 'string'
                && typeof userData.inactivity !== 'number') {
                return rejectSocketPayload('join-room');
            }
            userData = {
                ...(userData || {}),
                name: sanitizeDisplayName(userData?.name) || `User ${socket.id.substring(0, 4)}`,
                persistentId: sanitizeText(userData?.persistentId, 128) || null,
                tabSessionId: sanitizeText(userData?.tabSessionId, 128) || null,
                roomName: sanitizeText(userData?.roomName, 30),
                roomDesc: sanitizeText(userData?.roomDesc, 100),
                scheduleOpen: typeof userData?.scheduleOpen === 'string' && /^\d{2}:\d{2}$/.test(userData.scheduleOpen) ? userData.scheduleOpen : null,
                scheduleClose: typeof userData?.scheduleClose === 'string' && /^\d{2}:\d{2}$/.test(userData.scheduleClose) ? userData.scheduleClose : null
            };
            const requestedInactivity = safeParseInt(userData.inactivity);
            userData.inactivity = requestedInactivity === null ? 0 : Math.min(Math.max(requestedInactivity, 0), 1440);

            const publicCode = signalingId.split(':')[0];
            const privateHash = hashId(signalingId);

            let existingRoomEntry = null;
            for (const [hash, r] of activeRooms.entries()) {
                if (r.publicRoomId === publicCode) {
                    existingRoomEntry = { hash, room: r };
                    break;
                }
            }

            let room;
            let authorizedCreator = false;
            let newCreatorToken = null;
            if (existingRoomEntry) {
                if (existingRoomEntry.hash !== privateHash) {
                    if (!isCreator) {
                        const passphraseState = getPassphraseFailureState(existingRoomEntry.room, socket);
                        if (passphraseState.locked) {
                            socket.emit('passcode-lockout', {
                                retryAfterSeconds: Math.ceil((passphraseState.record.lockedUntil - Date.now()) / 1000)
                            });
                        } else {
                            socket.persistentId = userData.persistentId || null;
                            const failure = registerPassphraseFailure(existingRoomEntry.room, socket);
                            if (failure.locked) {
                                socket.emit('passcode-lockout', {
                                    retryAfterSeconds: failure.retryAfterSeconds
                                });
                            } else {
                                socket.emit('secret-mismatch', {
                                    attemptsRemaining: failure.attemptsRemaining
                                });
                            }
                        }
                    } else {
                        socket.emit('room-locked');
                    }
                    return;
                }
                room = existingRoomEntry.room;
                authorizedCreator = hasCreatorToken(room, userData.creatorToken);
            } else {
                if (!isCreator && !publicCode.startsWith('AIR-')) {
                    socket.emit('room-not-found');
                    return;
                }
                if (isCreator) {
                    newCreatorToken = crypto.randomBytes(32).toString('base64url');
                    authorizedCreator = true;
                }
                const expiresAt = Date.now() + ROOM_TIMEOUT_MS;
                const timeout = setTimeout(() => {
                    if (activeRooms.has(privateHash)) {
                        io.to(privateHash).emit('peer-destroyed-room');
                        activeRooms.delete(privateHash);
                        broadcastPublicRooms();
                    }
                }, ROOM_TIMEOUT_MS);
                room = {
                    timeoutId: timeout,
                    expiresAt,
                    locked: false,
                    participants: 0,
                    signalingId: privateHash,
                    creatorTokenHash: newCreatorToken ? hashCreatorToken(newCreatorToken) : null,
                    peers: {},
                    chatHistory: [],
                    inactivityTimeoutMs: (userData && userData.inactivity) ? (parseInt(userData.inactivity) * 60 * 1000) : 0,
                    isPublic: !!(userData && userData.isPublic),
                    publicRoomId: publicCode,
                    publicRoomName: (userData && userData.roomName) ? userData.roomName.substring(0, 30) : '',
                    publicRoomDesc: (userData && userData.roomDesc) ? userData.roomDesc.substring(0, 100) : '',
                    scheduleOpen: (userData && userData.scheduleOpen) ? userData.scheduleOpen : null,
                    scheduleClose: (userData && userData.scheduleClose) ? userData.scheduleClose : null,
                    forceSpectatorOnly: !!(userData && userData.forceSpectator)
                };
                if (room.inactivityTimeoutMs > 0) resetInactivityTimer(room, privateHash, privateHash);
                activeRooms.set(privateHash, room);

                if (room.isPublic) {
                    broadcastPublicRooms();
                }
            }

            const visiblePeerIdsBeforeJoin = new Set(getVisiblePeers(room).map(peer => peer.id));

            if (socket.privateHash && socket.privateHash !== privateHash) {
                const oldRoom = activeRooms.get(socket.privateHash);
                if (oldRoom) {
                    oldRoom.participants = Math.max(0, oldRoom.participants - 1);
                    delete oldRoom.peers[socket.id];
                    cancelDestructionVote(oldRoom, socket.privateHash);
                    socket.leave(socket.privateHash);
                    io.to(socket.privateHash).emit('user-left', socket.id);
                }
            }

            let isReconnect = false;
            let existingId = null;
            let isDuplicateTab = false;
            if (userData && userData.persistentId) {
                if (room.disconnectTimeouts && room.disconnectTimeouts.has(userData.persistentId)) {
                    clearTimeout(room.disconnectTimeouts.get(userData.persistentId));
                    room.disconnectTimeouts.delete(userData.persistentId);
                }
                existingId = Object.keys(room.peers).find(pid => {
                    const peer = room.peers[pid];
                    if (!peer || peer.persistentId !== userData.persistentId) return false;
                    if (!userData.tabSessionId || !peer.tabSessionId) return false;
                    return peer.tabSessionId === userData.tabSessionId;
                });
                if (existingId && existingId !== socket.id) {
                    isReconnect = true;
                    const existingPeer = room.peers[existingId];
                    const existingSocket = io.sockets.sockets.get(existingId);
                    isDuplicateTab = !!existingSocket && existingSocket.connected;
                    if (!isDuplicateTab) {
                        room.participants = Math.max(0, room.participants - 1);
                        delete room.peers[existingId];
                        cancelDestructionVote(room, privateHash);
                        io.to(privateHash).emit('user-left', existingId, 'reconnect');
                    }
                    if (isDuplicateTab && existingPeer) {
                        socket.emit('duplicate-tab-joined', {
                            name: existingPeer.name,
                            persistentId: existingPeer.persistentId,
                            primarySocketId: existingId
                        });
                    }
                }
            }

            const isSpectator = !!(userData && userData.isSpectator);

            if (!room.peers[socket.id]) {
                if (isSpectator) {
                    const spectatorCount = Object.values(room.peers).filter(p => p.isSpectator).length;
                    if (spectatorCount >= 5) {
                        socket.emit('room-locked');
                        return;
                    }
                } else {
                    if (room.participants >= 5) {
                        socket.emit('room-locked');
                        return;
                    }
                    room.participants += 1;
                }
            }

            if (!room.isSafetyTimer) {
                clearTimeout(room.timeoutId);
                room.expiresAt = null;
            }

            const metadata = {
                id: socket.id,
                name: userData ? userData.name : `User ${socket.id.substring(0, 4)}`,
                persistentId: userData ? userData.persistentId : null,
                tabSessionId: userData ? userData.tabSessionId : null,
                isReconnect: isReconnect,
                isShadowTab: isDuplicateTab,
                primarySocketId: isDuplicateTab ? existingId : null,
                isSpectator: isSpectator
            };
            socket.isSpectator = isSpectator;
            socket.isCreator = authorizedCreator;
            room.peers[socket.id] = metadata;
            const visiblePeerIdsAfterJoin = new Set(getVisiblePeers(room).map(peer => peer.id));
            if (visiblePeerIdsBeforeJoin.size !== visiblePeerIdsAfterJoin.size
                || [...visiblePeerIdsBeforeJoin].some(id => !visiblePeerIdsAfterJoin.has(id))) {
                cancelDestructionVote(room, privateHash);
            }

            activeRooms.set(privateHash, room);
            await socket.join(privateHash);
            socket.publicHash = publicCode;
            socket.privateHash = privateHash;
            socket.persistentId = userData ? userData.persistentId : null;

            socket.userName = metadata.name;
            if (newCreatorToken) {
                socket.emit('room-owner-token', { roomId: publicCode, token: newCreatorToken });
            }

            const currentExpiresAt = room.expiresAt;
            let inactivityWarningAt = null;
            let inactivityExpiresAt = null;
            if (room.inactivityTimeoutMs > 0 && room.lastInactivityResetAt) {
                inactivityWarningAt = room.lastInactivityResetAt + INACTIVITY_IDLE_TRIGGER_MS;
                inactivityExpiresAt = inactivityWarningAt + room.inactivityTimeoutMs;
            }

            io.to(privateHash).emit('room-metadata', {
                expiresAt: currentExpiresAt,
                inactivityWarningAt,
                inactivityExpiresAt,
                isSafetyTimer: !!room.isSafetyTimer,
                serverTime: Date.now()
            });

            if (room.inactivityTimeoutMs > 0) resetInactivityTimer(room, privateHash, privateHash);

            if (!metadata.isShadowTab) {
                socket.to(privateHash).emit('user-joined', metadata);
            }
            io.to(privateHash).emit('peer-list', getVisiblePeers(room));

            if (room.chatHistory.length > 0) {
                socket.emit('chat-history', room.chatHistory);
            }

            if (room.isPublic) {
                broadcastPublicRooms();
            }

            if (authorizedCreator) {
                socket.emit('room-settings', {
                    forceSpectatorOnly: !!room.forceSpectatorOnly
                });
            } else if (room.forceSpectatorOnly && !isSpectator) {
                socket.emit('force-spectator-mode');
            }
        });

        socket.on('name-change', (newName) => {
            if (!allowSocketEvent('name-change', 20)) return;
            const safeName = sanitizeDisplayName(newName);
            if (!safeName) return rejectSocketPayload('name-change');
            const privateHash = socket.privateHash;
            if (privateHash && activeRooms.has(privateHash)) {
                const room = activeRooms.get(privateHash);
                if (room.peers[socket.id]) {
                    room.peers[socket.id].name = safeName;
                    socket.userName = safeName;
                    if (room.inactivityTimeoutMs > 0) {
                        resetInactivityTimer(room, privateHash, privateHash);
                    }
                    io.to(privateHash).emit('peer-list', getVisiblePeers(room));
                }
            }
        });

        socket.on('offer', (offer, rawId, targetId) => {
            if (targetId) {
                io.to(targetId).emit('offer', offer, socket.id, socket.userName);
            } else {
                socket.to(hashId(rawId)).emit('offer', offer, socket.id, socket.userName);
            }
        });

        socket.on('answer', (answer, rawId, targetId) => {
            if (targetId) {
                io.to(targetId).emit('answer', answer, socket.id);
            } else {
                socket.to(hashId(rawId)).emit('answer', answer, socket.id);
            }
        });

        socket.on('ice-candidate', (candidate, rawId, targetId) => {
            const privateHash = socket.privateHash;
            if (privateHash && activeRooms.has(privateHash)) {
                resetInactivityTimer(activeRooms.get(privateHash), privateHash, privateHash);
            }
            if (targetId) {
                io.to(targetId).emit('ice-candidate', candidate, socket.id);
            } else {
                socket.to(hashId(rawId)).emit('ice-candidate', candidate, socket.id);
            }
        });

        socket.on('chat-envelope', (payload, rawId, targetId) => {
            if (socket.isSpectator) return;
            const privateHash = socket.privateHash;
            if (privateHash && activeRooms.has(privateHash)) {
                resetInactivityTimer(activeRooms.get(privateHash), privateHash, privateHash);
            }
            if (targetId) {
                io.to(targetId).emit('chat-envelope', payload, socket.id);
            } else {
                socket.to(hashId(rawId)).emit('chat-envelope', payload, socket.id);
            }
        });

        socket.on('transfer-complete', (data) => {
            if (data && typeof data.bytes === 'number') {
                globalStats.bytesTransferred += data.bytes;
                globalStats.filesTransferred += 1;
                const privateHash = socket.privateHash;
                if (privateHash && activeRooms.has(privateHash)) {
                    resetInactivityTimer(activeRooms.get(privateHash), privateHash, privateHash);
                }
                io.emit('global-stats-updated', globalStats);
            }
        });

        socket.on('record-stat', (data) => {
            if (data && typeof data.bytes === 'number') {
                globalStats.bytesTransferred += data.bytes;
                globalStats.filesTransferred += 1;
                const privateHash = socket.privateHash;
                if (privateHash && activeRooms.has(privateHash)) {
                    resetInactivityTimer(activeRooms.get(privateHash), privateHash, privateHash);
                }
                io.emit('global-stats-updated', globalStats);
            }
        });

        socket.on('peer-destroy-request', (rawId, acknowledge) => {
            const privateHash = socket.privateHash;
            const rejectRequest = (message) => {
                if (typeof acknowledge === 'function') acknowledge({ ok: false, error: message });
            };
            if (!privateHash || typeof rawId !== 'string' || hashId(rawId) !== privateHash) {
                rejectRequest('The workspace identity did not match this connection.');
                return;
            }
            const room = activeRooms.get(privateHash);
            if (!room || !room.peers[socket.id] || room.peers[socket.id].isShadowTab) {
                rejectRequest('You are no longer an active workspace member.');
                return;
            }
            room.destructionVotes = new Set([socket.id]);
            room.destructionRequesterSocketId = socket.id;
            room.destructionRequesterPersistentId = socket.persistentId;
            room.destructionRequesterName = socket.userName;
            const { requiredVotes, acceptedNames, pendingNames } = getDestroyVoteState(room);
            if (requiredVotes === 1) {
                destroyActiveRoom(privateHash);
                io.emit('global-stats-updated', globalStats);
                if (typeof acknowledge === 'function') acknowledge({ ok: true, destroyed: true });
                return;
            }
            emitDestructionRequest(room, socket.id, socket.userName, socket.persistentId);
            io.to(privateHash).emit('destruction-vote-update', {
                accepted: room.destructionVotes.size,
                required: requiredVotes,
                requesterName: socket.userName,
                acceptedNames,
                pendingNames
            });
            if (typeof acknowledge === 'function') acknowledge({ ok: true });
        });

        socket.on('reset-inactivity', () => {
            const privateHash = socket.privateHash;
            if (privateHash && activeRooms.has(privateHash)) {
                const room = activeRooms.get(privateHash);
                if (room.inactivityTimeoutMs > 0) {
                    resetInactivityTimer(room, privateHash, privateHash);
                }
            }
        });

        socket.on('list-public-rooms', () => {
            const list = [];
            for (const [hash, r] of activeRooms.entries()) {
                if (r.isPublic) {
                    list.push({
                        id: r.publicRoomId,
                        roomId: r.publicRoomId,
                        name: r.publicRoomName || '',
                        desc: r.publicRoomDesc || '',
                        peerCount: r.participants || 0
                    });
                }
            }
            socket.emit('public-rooms-list', list);
        });

        socket.on('request-destruction', (persistentId) => {
            const privateHash = socket.privateHash;
            if (privateHash && activeRooms.has(privateHash)) {
                const room = activeRooms.get(privateHash);
                room.destructionVotes = new Set([socket.id]);
                room.destructionRequesterSocketId = socket.id;
                room.destructionRequesterPersistentId = persistentId;
                room.destructionRequesterName = socket.userName;
                const { requiredVotes, acceptedNames, pendingNames } = getDestroyVoteState(room);
                emitDestructionRequest(room, socket.id, socket.userName, persistentId);
                io.to(privateHash).emit('destruction-vote-update', {
                    accepted: room.destructionVotes.size,
                    required: requiredVotes,
                    requesterName: socket.userName,
                    acceptedNames,
                    pendingNames
                });
            }
        });

        socket.on('peer-destroy-accept', (rawId) => {
            const privateHash = socket.privateHash || (rawId ? hashId(rawId) : null);
            if (privateHash && activeRooms.has(privateHash)) {
                const room = activeRooms.get(privateHash);
                if (!room.destructionVotes?.size) return;
                if (!room.peers[socket.id] || room.peers[socket.id].isShadowTab) return;

                room.destructionVotes.add(socket.id);

                const { requiredVotes, acceptedNames, pendingNames } = getDestroyVoteState(room);
                io.to(privateHash).emit('destruction-vote-update', {
                    accepted: room.destructionVotes.size,
                    required: requiredVotes,
                    requesterName: room.destructionRequesterName || socket.userName,
                    acceptedNames,
                    pendingNames
                });

                if (room.destructionVotes.size >= requiredVotes) {
                    destroyActiveRoom(privateHash);
                    io.emit('global-stats-updated', globalStats);
                }
            }
        });

        socket.on('peer-destroy-reject', () => {
            const privateHash = socket.privateHash;
            if (privateHash && activeRooms.has(privateHash)) {
                const room = activeRooms.get(privateHash);
                if (!room.destructionVotes?.size || !room.peers[socket.id] || room.peers[socket.id].isShadowTab) return;
                room.destructionVotes = null;
                const requesterCancelled = room.destructionRequesterSocketId === socket.id;
                room.destructionRequesterSocketId = null;
                room.destructionRequesterPersistentId = null;
                room.destructionRequesterName = null;
                io.to(privateHash).emit('peer-destroy-reject', socket.userName, requesterCancelled);
            }
        });

        socket.on('chat-message', (msg) => {
            if (!allowSocketEvent('chat-message', 60)) return;
            if (!isRecord(msg)
                || typeof msg.text !== 'string'
                || Buffer.byteLength(msg.text, 'utf8') > 4096
                || (msg.msgId != null && (typeof msg.msgId !== 'string' || msg.msgId.length > 128))) {
                return rejectSocketPayload('chat-message');
            }
            if (socket.isSpectator) return;
            const privateHash = socket.privateHash;
            if (privateHash && activeRooms.has(privateHash)) {
                const room = activeRooms.get(privateHash);
                const chatMsg = {
                    senderId: socket.id,
                    senderName: sanitizeDisplayName(socket.userName) || 'Peer',
                    text: escapeHtmlText(msg.text),
                    textEscaped: true,
                    timestamp: Date.now(),
                    ephemeral: msg.ephemeral === true,
                    msgId: typeof msg.msgId === 'string' ? msg.msgId : null
                };
                if (!msg.ephemeral) {
                    room.chatHistory.push(chatMsg);
                    if (room.chatHistory.length > 50) room.chatHistory.shift();
                }
                if (room.inactivityTimeoutMs > 0) {
                    resetInactivityTimer(room, privateHash, privateHash);
                }
                socket.to(privateHash).emit('chat-message', chatMsg);
            }
        });

        socket.on('message-read', (msgId) => {
            const privateHash = socket.privateHash;
            if (privateHash) {
                socket.to(privateHash).emit('message-read', msgId);
            }
        });

        socket.on('typing-start', () => {
            const privateHash = socket.privateHash;
            if (socket.isSpectator || !privateHash) return;
            socket.to(privateHash).emit('typing-start', socket.id, socket.userName);
        });

        socket.on('typing-stop', () => {
            const privateHash = socket.privateHash;
            if (!privateHash) return;
            socket.to(privateHash).emit('typing-stop', socket.id);
        });

        socket.on('destroy-room', (signalingId) => {
            const privateHash = hashId(signalingId);
            const room = activeRooms.get(privateHash);
            if (!privateHash || socket.privateHash !== privateHash || !room?.peers[socket.id]) return;
            const visiblePeerCount = Object.values(room.peers).filter(peer => !peer.isShadowTab).length;
            if (visiblePeerCount > 1) return;
            destroyActiveRoom(privateHash);
        });

        socket.on('set-force-spectator', (enabled) => {
            const privateHash = socket.privateHash;
            if (privateHash && activeRooms.has(privateHash) && socket.isCreator) {
                const room = activeRooms.get(privateHash);
                room.forceSpectatorOnly = !!enabled;
                io.to(privateHash).emit('room-settings-update', { forceSpectatorOnly: room.forceSpectatorOnly });
                if (room.isPublic) broadcastPublicRooms();
            }
        });

        socket.on('leave-room', (signalingId, options = {}) => {
            const privateHash = hashId(signalingId);
            const room = activeRooms.get(privateHash);
            if (!room) return;
            if (!isRecord(options)) return rejectSocketPayload('leave-room');
            const peer = room.peers && room.peers[socket.id];
            if (!peer || socket.privateHash !== privateHash) return;
            const isRoomCreator = socket.isCreator === true;

            if (!peer.isShadowTab) {
                room.participants = Math.max(0, room.participants - 1);
            }
            delete room.peers[socket.id];
            cancelDestructionVote(room, privateHash);

            if (options.reason === 'kicked') socket.wasKicked = true;

            io.to(privateHash).emit('user-left', socket.id, options.reason);
            io.to(privateHash).emit('peer-list', getVisiblePeers(room));

            socket.publicHash = null;
            socket.privateHash = null;
            if (options.strategy === 'on-peer-exit' && isRoomCreator) {
                clearTimeout(room.timeoutId);
                room.expiresAt = null;
                room.isSafetyTimer = false;
                activeRooms.set(privateHash, room);
                io.to(privateHash).emit('room-metadata', { expiresAt: null, isSafetyTimer: false, serverTime: Date.now() });
            } else if (options.strategy === 'timer'
                && isRoomCreator
                && Number.isSafeInteger(options.duration)
                && options.duration >= 60 * 1000
                && options.duration <= 60 * 60 * 1000) {
                clearTimeout(room.timeoutId);
                const expiresAt = Date.now() + options.duration;
                room.expiresAt = expiresAt;
                room.isSafetyTimer = true;
                room.timeoutId = setTimeout(() => {
                    destroyActiveRoom(privateHash);
                }, options.duration);
                activeRooms.set(privateHash, room);
                io.to(privateHash).emit('room-metadata', { expiresAt, isSafetyTimer: true, serverTime: Date.now() });
            } else if (room.participants === 0) {
                if (!room.isSafetyTimer) {
                    clearTimeout(room.timeoutId);
                    room.timeoutId = setTimeout(() => {
                        if (activeRooms.has(privateHash) && activeRooms.get(privateHash).participants === 0) {
                            destroyActiveRoom(privateHash, { notify: false });
                        }
                    }, ROOM_TIMEOUT_MS);
                }
            }

            socket.leave(privateHash);
        });

        socket.on('ecdh-public-key', (jwkPublicKey, rawId, targetId) => {
            if (targetId) {
                io.to(targetId).emit('ecdh-public-key', jwkPublicKey, socket.id);
            } else {
                socket.to(hashId(rawId)).emit('ecdh-public-key', jwkPublicKey, socket.id);
            }
        });

        socket.on('disconnect', () => {
            if (socket.privateHash && activeRooms.has(socket.privateHash)) {
                const privateHash = socket.privateHash;
                const room = activeRooms.get(privateHash);
                const persistentId = socket.persistentId;
                cancelDestructionVote(room, privateHash);

                if (persistentId) {
                    room.disconnectTimeouts = room.disconnectTimeouts || new Map();
                    if (room.disconnectTimeouts.has(persistentId)) {
                        clearTimeout(room.disconnectTimeouts.get(persistentId));
                    }
                    if (room.peers[socket.id]) {
                        room.peers[socket.id].reconnecting = true;
                    }
                    io.to(privateHash).emit('peer-list', getVisiblePeers(room));
                    const timeoutId = setTimeout(() => {
                        room.disconnectTimeouts.delete(persistentId);
                        if (room.peers[socket.id]) {
                            if (!room.peers[socket.id].isShadowTab) {
                                room.participants = Math.max(0, room.participants - 1);
                            }
                            delete room.peers[socket.id];
                            cancelDestructionVote(room, privateHash);
                        }
                        io.to(privateHash).emit('user-left', socket.id);
                        io.to(privateHash).emit('peer-list', getVisiblePeers(room));

                        if (room.participants === 0) {
                            clearTimeout(room.timeoutId);
                            room.timeoutId = setTimeout(() => {
                                if (activeRooms.has(privateHash) && activeRooms.get(privateHash).participants === 0) {
                                    activeRooms.delete(privateHash);
                                }
                            }, ROOM_TIMEOUT_MS);
                        }
                    }, 15000);
                    room.disconnectTimeouts.set(persistentId, timeoutId);
                } else {
                    if (!room.peers[socket.id]?.isShadowTab) {
                        room.participants = Math.max(0, room.participants - 1);
                    }
                    if (room.peers) delete room.peers[socket.id];
                    cancelDestructionVote(room, privateHash);

                    const reason = socket.wasKicked ? 'kicked' : null;
                    io.to(privateHash).emit('user-left', socket.id, reason);
                    io.to(privateHash).emit('peer-list', getVisiblePeers(room));

                    if (room.participants === 0) {
                        clearTimeout(room.timeoutId);
                        room.timeoutId = setTimeout(() => {
                            if (activeRooms.has(privateHash) && activeRooms.get(privateHash).participants === 0) {
                                activeRooms.delete(privateHash);
                            }
                        }, ROOM_TIMEOUT_MS);
                    }
                }
            }
            if (socket.nearbyNetworkGroup && socket.nearbyDeviceId) {
                const group = nearbyGroups.get(socket.nearbyNetworkGroup);
                const networkGroup = socket.nearbyNetworkGroup;
                const deviceId = socket.nearbyDeviceId;
                if (group && group.has(deviceId)) {
                    const peer = group.get(deviceId);
                    if (peer.id === socket.id) {
                        group.delete(deviceId);
                        if (group.size === 0) nearbyGroups.delete(networkGroup);
                        io.to(networkGroup).emit('nearby-peer-left', deviceId);
                    }
                }
            }
            broadcastLiveStats();
        });
    });

    function makeForever(fileToken) {
        const srcPath = path.join(DROPS_DIR, fileToken);
        const destPath = path.join(FOREVER_FILES_DIR, fileToken);
        if (fs.existsSync(srcPath)) {
            fs.cpSync(srcPath, destPath, { recursive: true });
            try {
                const stat = fs.lstatSync(srcPath);
                if (stat.isDirectory()) fs.rmSync(srcPath, { recursive: true, force: true });
                else fs.unlinkSync(srcPath);
            } catch (e) { }
        }
        const srcMeta = getLegacyMetaPath(fileToken);
        const destMeta = path.join(FOREVER_FILES_DIR, `${fileToken}.meta.json`);
        if (fs.existsSync(srcMeta)) {
            fs.cpSync(srcMeta, destMeta);
            try { fs.unlinkSync(srcMeta); } catch (e) { }
        }
    }




    app.get('/drop.html', (req, res) => {
        res.sendFile(path.join(__dirname, 'drop.html'));
    });

    app.use((req, res) => res.status(404).end());

    if (isNaN(port)) {
        server.listen(port, () => {
            const protocol = fs.existsSync(path.join(__dirname, 'server.pfx')) ? 'https' : 'http';
            console.log(`Server running on ${protocol} pipe ${port}`);
        });
    } else {
        server.listen(port, '0.0.0.0', () => {
            const protocol = fs.existsSync(path.join(__dirname, 'server.pfx')) ? 'https' : 'http';
            console.log(`Server running on ${protocol}://localhost:${port}`);
        });
    }

    return server;
}

if (require.main === module) {
    startServer(process.env.PORT || 3000);
}

module.exports = { startServer };
