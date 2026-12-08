'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { createServer } = require('../server');

async function start(options) {
  const app = createServer({ iceServers: [{ urls: 'stun:example.org' }], ...options });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  app.base = `http://127.0.0.1:${port}`;
  app.wsUrl = `ws://127.0.0.1:${port}/ws`;
  return app;
}

function stop(app) {
  return new Promise((resolve) => app.server.close(resolve));
}

async function createRoom(app) {
  const res = await fetch(`${app.base}/api/rooms`, { method: 'POST' });
  assert.equal(res.status, 201);
  return res.json();
}

// A WebSocket client that records every message and lets tests wait for one.
function client(app) {
  const ws = new WebSocket(app.wsUrl);
  const inbox = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    const i = waiters.findIndex((w) => w.match(msg));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
    else inbox.push(msg);
  });
  const c = {
    ws,
    inbox,
    closed: new Promise((resolve) => ws.on('close', (code) => resolve(code))),
    opened: new Promise((resolve) => ws.on('open', resolve)),
    send: (m) => ws.send(JSON.stringify(m)),
    next(type, pred = () => true) {
      const match = (m) => m.type === type && pred(m);
      const i = inbox.findIndex(match);
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), 2000);
        waiters.push({ match, resolve: (m) => { clearTimeout(timer); resolve(m); } });
      });
    },
    async join(roomId, extra = {}) {
      await c.opened;
      c.send({ type: 'join', roomId, nick: extra.nick || 'Tester', ...extra });
      return c.next('welcome');
    },
  };
  return c;
}

test('serves the page for / and /s/<id>, and the config', async () => {
  const app = await start();
  try {
    for (const p of ['/', '/s/abcDEF2345']) {
      const res = await fetch(app.base + p);
      assert.equal(res.status, 200);
      assert.match(await res.text(), /<title>Ghostfile<\/title>/);
      assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
    }
    const js = await fetch(`${app.base}/app.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);
    assert.equal((await fetch(`${app.base}/../server.js`)).status, 404);
    assert.equal((await fetch(`${app.base}/%2e%2e/server.js`)).status, 404);
    const config = await (await fetch(`${app.base}/api/config`)).json();
    assert.deepEqual(config.iceServers, [{ urls: 'stun:example.org' }]);
  } finally {
    await stop(app);
  }
});

test('creates a room and recognises the owner by token', async () => {
  const app = await start();
  try {
    const { roomId, ownerToken } = await createRoom(app);
    assert.match(roomId, /^[A-Za-z0-9]{10}$/);
    assert.ok(ownerToken.length >= 22);

    const owner = client(app);
    const w1 = await owner.join(roomId, { ownerToken });
    assert.equal(w1.isOwner, true);

    const guest = client(app);
    const w2 = await guest.join(roomId, { ownerToken: 'wrong' });
    assert.equal(w2.isOwner, false);
    assert.equal(w2.peers.length, 2);

    const joined = await owner.next('peer_joined');
    assert.equal(joined.peerId, w2.peerId);
    owner.ws.close();
    guest.ws.close();
  } finally {
    await stop(app);
  }
});

test('rejects unknown rooms', async () => {
  const app = await start();
  try {
    const c = client(app);
    await c.opened;
    c.send({ type: 'join', roomId: 'nope', nick: 'x' });
    const err = await c.next('error');
    assert.equal(err.code, 'room_not_found');
    assert.equal(await c.closed, 4004);
  } finally {
    await stop(app);
  }
});

test('announces files, removes them when their owner leaves', async () => {
  const app = await start();
  try {
    const { roomId } = await createRoom(app);
    const a = client(app);
    const b = client(app);
    const wa = await a.join(roomId, { nick: 'Alice' });
    await b.join(roomId, { nick: 'Bob' });

    a.send({ type: 'announce', fileId: 'f1', name: 'photo.jpg', size: 1234, mime: 'image/jpeg' });
    const added = await b.next('file_added');
    assert.deepEqual(added, { type: 'file_added', fileId: 'f1', name: 'photo.jpg', size: 1234, mime: 'image/jpeg', ownerPeerId: wa.peerId });

    // A late joiner sees the file in its welcome.
    const c = client(app);
    const wc = await c.join(roomId);
    assert.equal(wc.files.length, 1);

    // Bob cannot unannounce Alice's file.
    b.send({ type: 'unannounce', fileId: 'f1' });
    a.send({ type: 'announce', fileId: 'f2', name: 'b.txt', size: 1, mime: '' });
    await b.next('file_added', (m) => m.fileId === 'f2');

    a.ws.close();
    const left = await b.next('peer_left');
    assert.equal(left.peerId, wa.peerId);
    const d = client(app);
    const wd = await d.join(roomId);
    assert.equal(wd.files.length, 0);
    for (const x of [b, c, d]) x.ws.close();
  } finally {
    await stop(app);
  }
});

test('relays signal messages only to peers of the same room', async () => {
  const app = await start();
  try {
    const r1 = await createRoom(app);
    const r2 = await createRoom(app);
    const a = client(app);
    const b = client(app);
    const outsider = client(app);
    const wa = await a.join(r1.roomId);
    const wb = await b.join(r1.roomId);
    await outsider.join(r2.roomId);

    a.send({ type: 'signal', to: wb.peerId, transferId: 't1', fileId: 'f1', data: { sdp: { type: 'offer', sdp: 'x' } } });
    const sig = await b.next('signal');
    assert.equal(sig.from, wa.peerId);
    assert.deepEqual(sig.data, { sdp: { type: 'offer', sdp: 'x' } });

    outsider.send({ type: 'signal', to: wb.peerId, transferId: 't2', fileId: 'f1', data: {} });
    const err = await outsider.next('error');
    assert.equal(err.code, 'peer_gone');
    for (const x of [a, b, outsider]) x.ws.close();
  } finally {
    await stop(app);
  }
});

test('owner can remove files, kick and close; guests cannot', async () => {
  const app = await start();
  try {
    const { roomId, ownerToken } = await createRoom(app);
    const owner = client(app);
    const guest = client(app);
    await owner.join(roomId, { ownerToken });
    const wg = await guest.join(roomId, { clientId: 'guest-browser-1' });

    guest.send({ type: 'kick', peerId: 'whatever' });
    assert.equal((await guest.next('error')).code, 'forbidden');

    guest.send({ type: 'announce', fileId: 'g1', name: 'g.txt', size: 3, mime: 'text/plain' });
    await owner.next('file_added');
    owner.send({ type: 'remove_file', fileId: 'g1' });
    assert.equal((await guest.next('file_removed')).fileId, 'g1');

    owner.send({ type: 'kick', peerId: wg.peerId });
    assert.equal((await guest.next('error')).code, 'kicked');
    assert.equal(await guest.closed, 4003);

    // Same browser comes back: still banned.
    const again = client(app);
    await again.opened;
    again.send({ type: 'join', roomId, nick: 'x', clientId: 'guest-browser-1' });
    assert.equal((await again.next('error')).code, 'kicked');

    const other = client(app);
    await other.join(roomId);
    owner.send({ type: 'close_room' });
    assert.equal((await other.next('error')).code, 'room_closed');
    assert.equal(await other.closed, 4000);

    const late = client(app);
    await late.opened;
    late.send({ type: 'join', roomId, nick: 'x' });
    assert.equal((await late.next('error')).code, 'room_closed');
  } finally {
    await stop(app);
  }
});

test('rate limits room creation and messages', async () => {
  const app = await start({ limits: { roomsPerHourPerIp: 2, messagesPerSecond: 5 } });
  try {
    await createRoom(app);
    await createRoom(app);
    const res = await fetch(`${app.base}/api/rooms`, { method: 'POST' });
    assert.equal(res.status, 429);

    const c = client(app);
    await c.opened;
    for (let i = 0; i < 10; i++) c.send({ type: 'ping' });
    assert.equal(await c.closed, 4029);
  } finally {
    await stop(app);
  }
});

test('rejects invalid announcements and renames', async () => {
  const app = await start();
  try {
    const { roomId } = await createRoom(app);
    const a = client(app);
    const b = client(app);
    await a.join(roomId);
    const wb = await b.join(roomId);
    a.send({ type: 'announce', fileId: 'bad id!', name: 'x', size: 1 });
    assert.equal((await a.next('error')).code, 'bad_request');
    a.send({ type: 'announce', fileId: 'ok', name: 'x', size: -1 });
    assert.equal((await a.next('error')).code, 'bad_request');
    b.send({ type: 'rename', nick: '  Zoé  ' });
    const renamed = await a.next('peer_renamed');
    assert.deepEqual(renamed, { type: 'peer_renamed', peerId: wb.peerId, nick: 'Zoé' });
    a.ws.close();
    b.ws.close();
  } finally {
    await stop(app);
  }
});

test('aliases: default word, lookup, change, release', async () => {
  const words = require('../shared/words.json');
  const app = await start();
  try {
    const { roomId, ownerToken, alias } = await createRoom(app);
    assert.ok(words.includes(alias), alias);
    const lookup = async (name) => (await fetch(`${app.base}/api/alias?name=${encodeURIComponent(name)}`)).json();
    assert.deepEqual(await lookup(alias), { alias, valid: true, available: false, roomId });
    assert.deepEqual(await lookup('a'), { valid: false, available: false });

    const owner = client(app);
    const w = await owner.join(roomId, { ownerToken });
    assert.equal(w.alias, alias);
    const guest = client(app);
    await guest.join(roomId);
    guest.send({ type: 'set_alias', alias: 'hacked' });
    assert.equal((await guest.next('error')).code, 'forbidden');

    owner.send({ type: 'set_alias', alias: 'Movie-Night' });
    assert.equal((await guest.next('alias_changed')).alias, 'movie-night');
    assert.equal((await lookup('movie-night')).roomId, roomId);
    assert.equal((await lookup(alias)).available, true, 'old alias released');

    const other = await createRoom(app);
    const otherOwner = client(app);
    await otherOwner.join(other.roomId, { ownerToken: other.ownerToken });
    otherOwner.send({ type: 'set_alias', alias: 'movie-night' });
    assert.equal((await otherOwner.next('error')).code, 'alias_taken');
    otherOwner.send({ type: 'set_alias', alias: 'no spaces' });
    assert.equal((await otherOwner.next('error')).code, 'alias_invalid');

    owner.send({ type: 'close_room' });
    await guest.next('error');
    assert.equal((await lookup('movie-night')).available, true, 'closing frees the alias');
    otherOwner.ws.close();
  } finally {
    await stop(app);
  }
});
