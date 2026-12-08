'use strict';

// Ghostfile signaling server.
// Serves the static page, creates rooms, keeps the list of peers and announced
// files in memory, and relays WebRTC signaling messages between peers of the
// same room. File contents never go through this server.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');

const PUBLIC_DIR = path.join(__dirname, 'public');
const WORDS = require('./shared/words.json');

const LIMITS = {
  roomsPerHourPerIp: 10,
  aliasLookupsPerMinute: 60,
  messagesPerSecond: 50,
  peersPerRoom: 100,
  filesPerPeer: 500,
  emptyRoomTtlMs: 24 * 60 * 60 * 1000,
  kickBanMs: 24 * 60 * 60 * 1000,
  maxPayload: 64 * 1024,
  heartbeatMs: 30 * 1000,
};

const DEFAULT_ICE_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

const ID_ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 57 symbols, no look-alikes

function randomId(length) {
  // Rejection sampling so every symbol is equally likely.
  const limit = 256 - (256 % ID_ALPHABET.length);
  let out = '';
  while (out.length < length) {
    for (const byte of crypto.randomBytes(length * 2)) {
      if (byte < limit && out.length < length) out += ID_ALPHABET[byte % ID_ALPHABET.length];
    }
  }
  return out;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function safeEqualHex(a, b) {
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function cleanString(value, maxLength) {
  if (typeof value !== 'string') return null;
  // Drop control characters; display is always done as text on the client.
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned || cleaned.length > maxLength) return null;
  return cleaned;
}

const isShortId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(value);

// Room aliases: a second, easy-to-share name for a room (?r=<alias>).
// Lowercase letters, digits and inner hyphens, 3 to 32 characters.
function normalizeAlias(value) {
  if (typeof value !== 'string') return null;
  const alias = value.trim().toLowerCase();
  return /^[a-z0-9](?:[a-z0-9-]{1,30})[a-z0-9]$/.test(alias) && !alias.includes('--') ? alias : null;
}

function randomWord() {
  return WORDS[crypto.randomInt(WORDS.length)];
}

function createServer(options = {}) {
  const trustProxy = options.trustProxy ?? process.env.TRUST_PROXY === '1';
  const iceServers = options.iceServers ?? parseIceServers(process.env.ICE_SERVERS) ?? DEFAULT_ICE_SERVERS;
  const limits = { ...LIMITS, ...(options.limits || {}) };
  const now = options.now || Date.now;

  /** @type {Map<string, Room>} */
  const rooms = new Map();
  const closedRooms = new Map(); // roomId -> closedAt
  const creationsByIp = new Map(); // ip -> [timestamps]
  const aliases = new Map(); // alias -> roomId
  const lookupsByIp = new Map(); // ip -> [timestamps]

  function canLookUp(ip) {
    const minuteAgo = now() - 60 * 1000;
    const recent = (lookupsByIp.get(ip) || []).filter((t) => t > minuteAgo);
    const allowed = recent.length < limits.aliasLookupsPerMinute;
    if (allowed) recent.push(now());
    lookupsByIp.set(ip, recent);
    return allowed;
  }

  // A free dictionary word, or word-NN when many are taken.
  function pickAlias() {
    for (let i = 0; i < 20; i++) {
      const word = randomWord();
      if (!aliases.has(word)) return word;
    }
    for (;;) {
      const alias = `${randomWord()}-${crypto.randomInt(10, 1000)}`;
      if (!aliases.has(alias)) return alias;
    }
  }

  function releaseAlias(room) {
    if (room.alias && aliases.get(room.alias) === room.id) aliases.delete(room.alias);
  }

  function clientIp(req) {
    if (trustProxy) {
      const forwarded = req.headers['x-forwarded-for'];
      if (forwarded) return String(forwarded).split(',')[0].trim();
    }
    return req.socket.remoteAddress || 'unknown';
  }

  function canCreateRoom(ip) {
    const hourAgo = now() - 60 * 60 * 1000;
    const recent = (creationsByIp.get(ip) || []).filter((t) => t > hourAgo);
    if (recent.length >= limits.roomsPerHourPerIp) {
      creationsByIp.set(ip, recent);
      return false;
    }
    recent.push(now());
    creationsByIp.set(ip, recent);
    return true;
  }

  function createRoom() {
    let id;
    do id = randomId(10);
    while (rooms.has(id) || closedRooms.has(id));
    const ownerToken = crypto.randomBytes(16).toString('base64url'); // 128 bits
    const alias = pickAlias();
    aliases.set(alias, id);
    rooms.set(id, {
      id,
      alias,
      ownerTokenHash: hashToken(ownerToken),
      createdAt: now(),
      emptySince: now(),
      peers: new Map(), // peerId -> { id, nick, ws, clientId, isOwner }
      files: new Map(), // fileId -> { fileId, name, size, mime, ownerPeerId }
      bans: new Map(), // clientId -> until
    });
    return { roomId: id, ownerToken, alias };
  }

  // ---------- HTTP ----------

  function securityHeaders(res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; media-src 'self' blob:; style-src 'self'; script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
  }

  function sendJson(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  function serveFile(res, filePath) {
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[path.extname(filePath)] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      res.end(data);
    });
  }

  const server = http.createServer((req, res) => {
    securityHeaders(res);
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;

    if (pathname === '/api/rooms') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method_not_allowed' });
      if (!canCreateRoom(clientIp(req))) return sendJson(res, 429, { error: 'rate_limited' });
      return sendJson(res, 201, createRoom());
    }
    if (pathname === '/api/alias') {
      // Is this alias valid and free? Which room does it open?
      if (!canLookUp(clientIp(req))) return sendJson(res, 429, { error: 'rate_limited' });
      const alias = normalizeAlias(url.searchParams.get('name'));
      if (!alias) return sendJson(res, 200, { valid: false, available: false });
      const roomId = aliases.get(alias);
      return sendJson(res, 200, roomId ? { alias, valid: true, available: false, roomId } : { alias, valid: true, available: true });
    }
    if (pathname === '/api/config') {
      return sendJson(res, 200, { iceServers });
    }
    if (pathname === '/healthz') {
      return sendJson(res, 200, { ok: true, rooms: rooms.size });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'method_not_allowed' });
    }
    const legacyRoom = pathname.match(/^\/s\/([A-Za-z0-9]{1,40})\/?$/);
    if (legacyRoom) {
      // Old /s/<id> links: rooms now live at /?s=<id>, like the PHP version.
      res.writeHead(302, { Location: `/?s=${legacyRoom[1]}` });
      return res.end();
    }
    if (pathname === '/' || pathname === '/index.html') {
      return serveFile(res, path.join(PUBLIC_DIR, 'index.html'));
    }
    const resolved = path.normalize(path.join(PUBLIC_DIR, pathname));
    if (!resolved.startsWith(PUBLIC_DIR + path.sep)) {
      res.writeHead(404);
      return res.end();
    }
    return serveFile(res, resolved);
  });

  // ---------- WebSocket ----------

  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: limits.maxPayload });

  function send(ws, message) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
  }

  function broadcast(room, message, exceptPeerId) {
    for (const peer of room.peers.values()) {
      if (peer.id !== exceptPeerId) send(peer.ws, message);
    }
  }

  function publicPeer(peer) {
    return { peerId: peer.id, nick: peer.nick, isOwner: peer.isOwner };
  }

  function publicFile(file) {
    return { fileId: file.fileId, name: file.name, size: file.size, mime: file.mime, ownerPeerId: file.ownerPeerId };
  }

  function error(ws, code, message) {
    send(ws, { type: 'error', code, message });
  }

  function removeFile(room, fileId) {
    if (room.files.delete(fileId)) broadcast(room, { type: 'file_removed', fileId });
  }

  function leave(room, peer) {
    if (!room.peers.has(peer.id)) return;
    room.peers.delete(peer.id);
    for (const file of [...room.files.values()]) {
      if (file.ownerPeerId === peer.id) room.files.delete(file.fileId);
    }
    broadcast(room, { type: 'peer_left', peerId: peer.id, nick: peer.nick });
    if (room.peers.size === 0) room.emptySince = now();
  }

  function closeRoom(room) {
    rooms.delete(room.id);
    releaseAlias(room);
    closedRooms.set(room.id, now());
    for (const peer of room.peers.values()) {
      error(peer.ws, 'room_closed', 'The owner closed this room.');
      peer.ws.close(4000, 'room_closed');
    }
    room.peers.clear();
  }

  wss.on('connection', (ws) => {
    let room = null;
    let peer = null;
    let windowStart = now();
    let windowCount = 0;
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    ws.on('message', (raw, isBinary) => {
      const t = now();
      if (t - windowStart >= 1000) { windowStart = t; windowCount = 0; }
      if (++windowCount > limits.messagesPerSecond) {
        error(ws, 'rate_limited', 'Too many messages.');
        ws.close(4029, 'rate_limited');
        return;
      }
      if (isBinary) return;
      let msg;
      try { msg = JSON.parse(raw.toString('utf8')); } catch { return error(ws, 'bad_request', 'Invalid JSON.'); }
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return error(ws, 'bad_request', 'Missing type.');

      if (msg.type === 'join') {
        if (room) return error(ws, 'bad_request', 'Already joined.');
        const roomId = typeof msg.roomId === 'string' ? msg.roomId : '';
        if (closedRooms.has(roomId)) { error(ws, 'room_closed', 'This room was closed.'); return ws.close(4000, 'room_closed'); }
        const target = rooms.get(roomId);
        if (!target) { error(ws, 'room_not_found', 'This room does not exist.'); return ws.close(4004, 'room_not_found'); }
        const clientId = isShortId(msg.clientId) ? msg.clientId : null;
        const banUntil = clientId && target.bans.get(clientId);
        if (banUntil && banUntil > now()) { error(ws, 'kicked', 'You were removed from this room.'); return ws.close(4003, 'kicked'); }
        if (target.peers.size >= limits.peersPerRoom) { error(ws, 'room_full', 'This room is full.'); return ws.close(4008, 'room_full'); }
        const isOwner = typeof msg.ownerToken === 'string' && msg.ownerToken.length <= 64
          && safeEqualHex(hashToken(msg.ownerToken), target.ownerTokenHash);
        room = target;
        peer = {
          id: randomId(12),
          nick: cleanString(msg.nick, 32) || 'Guest',
          ws,
          clientId,
          isOwner,
        };
        room.peers.set(peer.id, peer);
        room.emptySince = null;
        send(ws, {
          type: 'welcome',
          roomId: room.id,
          alias: room.alias,
          peerId: peer.id,
          isOwner,
          peers: [...room.peers.values()].map(publicPeer),
          files: [...room.files.values()].map(publicFile),
        });
        broadcast(room, { type: 'peer_joined', ...publicPeer(peer) }, peer.id);
        return;
      }

      if (!room || !peer) return error(ws, 'not_joined', 'Join a room first.');

      switch (msg.type) {
        case 'announce': {
          const name = cleanString(msg.name, 255);
          const size = Number.isSafeInteger(msg.size) && msg.size >= 0 ? msg.size : null;
          const mime = typeof msg.mime === 'string' && msg.mime.length <= 127 ? msg.mime : '';
          if (!isShortId(msg.fileId) || !name || size === null) return error(ws, 'bad_request', 'Invalid file.');
          if (room.files.has(msg.fileId)) return error(ws, 'bad_request', 'Duplicate file id.');
          let mine = 0;
          for (const f of room.files.values()) if (f.ownerPeerId === peer.id) mine++;
          if (mine >= limits.filesPerPeer) return error(ws, 'too_many_files', 'Too many files.');
          const file = { fileId: msg.fileId, name, size, mime, ownerPeerId: peer.id };
          room.files.set(file.fileId, file);
          broadcast(room, { type: 'file_added', ...publicFile(file) });
          return;
        }
        case 'unannounce': {
          const file = room.files.get(msg.fileId);
          if (file && file.ownerPeerId === peer.id) removeFile(room, file.fileId);
          return;
        }
        case 'signal': {
          const target = room.peers.get(msg.to);
          if (!target || target.id === peer.id) return error(ws, 'peer_gone', 'That person left the room.');
          if (!isShortId(msg.transferId) || !isShortId(msg.fileId)) return error(ws, 'bad_request', 'Invalid signal.');
          send(target.ws, { type: 'signal', from: peer.id, transferId: msg.transferId, fileId: msg.fileId, data: msg.data });
          return;
        }
        case 'rename': {
          const nick = cleanString(msg.nick, 32);
          if (!nick) return error(ws, 'bad_request', 'Invalid nickname.');
          peer.nick = nick;
          broadcast(room, { type: 'peer_renamed', peerId: peer.id, nick });
          return;
        }
        case 'remove_file': {
          if (!peer.isOwner) return error(ws, 'forbidden', 'Only the room owner can do that.');
          removeFile(room, msg.fileId);
          return;
        }
        case 'kick': {
          if (!peer.isOwner) return error(ws, 'forbidden', 'Only the room owner can do that.');
          const target = room.peers.get(msg.peerId);
          if (!target || target.id === peer.id) return;
          if (target.clientId) room.bans.set(target.clientId, now() + limits.kickBanMs);
          leave(room, target);
          error(target.ws, 'kicked', 'You were removed from this room.');
          target.ws.close(4003, 'kicked');
          return;
        }
        case 'set_alias': {
          if (!peer.isOwner) return error(ws, 'forbidden', 'Only the room owner can do that.');
          const alias = normalizeAlias(msg.alias);
          if (!alias) return error(ws, 'alias_invalid', 'Use 3 to 32 letters, digits or hyphens.');
          if (alias === room.alias) return send(ws, { type: 'alias_changed', alias });
          if (aliases.has(alias)) return error(ws, 'alias_taken', 'This alias is already used by another room.');
          releaseAlias(room);
          room.alias = alias;
          aliases.set(alias, room.id);
          broadcast(room, { type: 'alias_changed', alias });
          return;
        }
        case 'close_room': {
          if (!peer.isOwner) return error(ws, 'forbidden', 'Only the room owner can do that.');
          const closing = room;
          room = null;
          closeRoom(closing);
          return;
        }
        case 'ping':
          return send(ws, { type: 'pong' });
        default:
          return error(ws, 'bad_request', 'Unknown message type.');
      }
    });

    ws.on('close', () => {
      if (room && peer) leave(room, peer);
      room = null;
    });
    ws.on('error', () => {});
  });

  // Heartbeat: drop dead sockets so their files disappear from the list.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, limits.heartbeatMs);
  heartbeat.unref();

  // Cleanup: rooms empty for 24 h, old closed-room markers, old rate-limit entries.
  const cleanup = setInterval(() => {
    const t = now();
    for (const room of rooms.values()) {
      if (room.peers.size === 0 && room.emptySince && t - room.emptySince > limits.emptyRoomTtlMs) {
        rooms.delete(room.id);
        releaseAlias(room);
      }
      for (const [clientId, until] of room.bans) if (until <= t) room.bans.delete(clientId);
    }
    for (const [id, closedAt] of closedRooms) if (t - closedAt > 7 * limits.emptyRoomTtlMs) closedRooms.delete(id);
    for (const [ip, stamps] of lookupsByIp) {
      if (!stamps.some((s) => s > t - 60 * 1000)) lookupsByIp.delete(ip);
    }
    for (const [ip, stamps] of creationsByIp) {
      const recent = stamps.filter((s) => s > t - 60 * 60 * 1000);
      if (recent.length) creationsByIp.set(ip, recent); else creationsByIp.delete(ip);
    }
  }, 10 * 60 * 1000);
  cleanup.unref();

  server.on('close', () => {
    clearInterval(heartbeat);
    clearInterval(cleanup);
    for (const ws of wss.clients) ws.terminate();
  });

  return { server, wss, rooms };
}

function parseIceServers(value) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    console.error('ICE_SERVERS is not valid JSON, using the default STUN servers.');
    return null;
  }
}

module.exports = { createServer, randomId, normalizeAlias, LIMITS };

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '0.0.0.0';
  const { server } = createServer();
  server.listen(port, host, () => {
    console.log(`Ghostfile listening on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  });
}
