'use strict';

// Tests for the PHP backend (api.php), served by PHP's built-in server.
// Skipped when `php` is not installed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const hasPhp = spawnSync('php', ['-v']).status === 0;

let php;
let base;
let dir;

test.before(async () => {
  if (!hasPhp) return;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghostfile-php-'));
  fs.copyFileSync(path.join(__dirname, '..', 'php', 'api.php'), path.join(dir, 'api.php'));
  fs.copyFileSync(path.join(__dirname, '..', 'shared', 'words.json'), path.join(dir, 'words.json'));
  fs.writeFileSync(path.join(dir, 'config.php'), "<?php return ['rooms_per_hour_per_ip' => 8, 'ice_servers' => []];\n");
  const port = 20000 + Math.floor(Math.random() * 20000);
  php = spawn('php', ['-S', `127.0.0.1:${port}`, '-t', dir], {
    stdio: 'ignore',
    env: { ...process.env, PHP_CLI_SERVER_WORKERS: '8' }, // concurrent requests, like a real host
  });
  base = `http://127.0.0.1:${port}/`;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${base}api.php?action=config`)).ok) return; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('php -S did not start');
});

test.after(() => {
  if (php) php.kill();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

async function call(action, body) {
  const res = await fetch(`${base}api.php?action=${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

async function createRoom() {
  const { status, data } = await call('create');
  assert.equal(status, 201);
  return data;
}

async function join(roomId, extra = {}) {
  const { status, data } = await call('join', { roomId, nick: 'Tester', ...extra });
  assert.equal(status, 200, JSON.stringify(data));
  const welcome = data.messages[0];
  return { roomId, peerId: welcome.peerId, secret: data.secret, welcome };
}

async function sync(peer, messages = []) {
  return call('sync', { roomId: peer.roomId, peerId: peer.peerId, secret: peer.secret, messages });
}

const opts = { skip: !hasPhp && 'php is not installed' };

test('config says php', opts, async () => {
  const res = await fetch(`${base}api.php?action=config`);
  assert.deepEqual(await res.json(), { backend: 'php', iceServers: [] });
});

test('room, owner, files, signals', opts, async () => {
  const { roomId, ownerToken } = await createRoom();
  assert.match(roomId, /^[A-Za-z0-9]{10}$/);
  const owner = await join(roomId, { ownerToken, nick: 'Alice' });
  assert.equal(owner.welcome.isOwner, true);
  const guest = await join(roomId, { ownerToken: 'nope', nick: 'Bob' });
  assert.equal(guest.welcome.isOwner, false);
  assert.equal(guest.welcome.peers.length, 2);

  let r = await sync(owner, [{ type: 'announce', fileId: 'f1', name: 'photo.jpg', size: 1234, mime: 'image/jpeg' }]);
  assert.deepEqual(r.data.messages.map((m) => m.type), ['peer_joined', 'file_added']);

  r = await sync(guest, [{ type: 'signal', to: owner.peerId, transferId: 't1', fileId: 'f1', data: { sdp: { type: 'offer', sdp: 'x' } } }]);
  assert.deepEqual(r.data.messages.map((m) => m.type), ['file_added']);
  assert.equal(r.data.messages[0].ownerPeerId, owner.peerId);

  r = await sync(owner);
  assert.equal(r.data.messages[0].type, 'signal');
  assert.equal(r.data.messages[0].from, guest.peerId);
  assert.deepEqual(r.data.messages[0].data, { sdp: { type: 'offer', sdp: 'x' } });

  // Wrong secret.
  r = await call('sync', { roomId, peerId: guest.peerId, secret: 'bad', messages: [] });
  assert.equal(r.status, 409);

  // Leaving removes the files.
  await call('leave', { roomId, peerId: owner.peerId, secret: owner.secret });
  r = await sync(guest);
  assert.deepEqual(r.data.messages.map((m) => m.type), ['peer_left']);
  const late = await join(roomId);
  assert.equal(late.welcome.files.length, 0);
});

test('owner moderation', opts, async () => {
  const { roomId, ownerToken } = await createRoom();
  const owner = await join(roomId, { ownerToken });
  const guest = await join(roomId, { clientId: 'browser-1' });

  let r = await sync(guest, [{ type: 'kick', peerId: owner.peerId }]);
  assert.ok(r.data.messages.some((m) => m.code === 'forbidden'));

  r = await sync(owner, [{ type: 'kick', peerId: guest.peerId }]);
  r = await sync(guest);
  assert.equal(r.status, 403);
  assert.equal(r.data.code, 'kicked');
  r = await call('join', { roomId, nick: 'x', clientId: 'browser-1' });
  assert.equal(r.data.code, 'kicked');

  const other = await join(roomId);
  await sync(owner, [{ type: 'close_room' }]);
  r = await sync(other);
  assert.equal(r.status, 410);
  assert.equal(r.data.code, 'room_closed');
  r = await call('join', { roomId, nick: 'x' });
  assert.equal(r.data.code, 'room_closed');
});

test('concurrent requests never lose updates nor lose the room', opts, async () => {
  const { roomId } = await createRoom();
  const peers = [];
  for (let i = 0; i < 12; i++) peers.push(await join(roomId, { nick: `P${i}` }));
  // Everyone announces and polls at the same time, several rounds.
  for (let round = 0; round < 5; round++) {
    const results = await Promise.all(peers.map((p, i) => sync(p, [{ type: 'announce', fileId: `f${round}x${i}`, name: 'a.bin', size: 1 }])));
    for (const r of results) assert.equal(r.status, 200, JSON.stringify(r.data));
  }
  const late = await join(roomId);
  assert.equal(late.welcome.files.length, 60);
});

test('aliases: default word, lookup, change, release', opts, async () => {
  const words = require('../shared/words.json');
  const { roomId, ownerToken, alias } = await createRoom();
  assert.ok(words.includes(alias) || /^[a-z]+-\d+$/.test(alias), alias);
  const lookup = async (name) => (await fetch(`${base}api.php?action=alias&name=${encodeURIComponent(name)}`)).json();
  assert.deepEqual(await lookup(alias), { alias, valid: true, available: false, roomId });
  assert.deepEqual(await lookup('No Way'), { valid: false, available: false });
  assert.equal((await lookup('Ghost-Party-2026')).available, true);

  const owner = await join(roomId, { ownerToken });
  assert.equal(owner.welcome.alias, alias);
  const guest = await join(roomId);
  let r = await sync(guest, [{ type: 'set_alias', alias: 'hacked' }]);
  assert.ok(r.data.messages.some((m) => m.code === 'forbidden'));

  r = await sync(owner, [{ type: 'set_alias', alias: 'Ghost-Party-2026' }]);
  assert.ok(r.data.messages.some((m) => m.type === 'alias_changed' && m.alias === 'ghost-party-2026'));
  assert.equal((await lookup('ghost-party-2026')).roomId, roomId);
  assert.equal((await lookup(alias)).available, true, 'old alias released');

  // Another room cannot take it.
  const other = await createRoom();
  const otherOwner = await join(other.roomId, { ownerToken: other.ownerToken });
  r = await sync(otherOwner, [{ type: 'set_alias', alias: 'ghost-party-2026' }]);
  assert.ok(r.data.messages.some((m) => m.code === 'alias_taken'));
  r = await sync(otherOwner, [{ type: 'set_alias', alias: '-bad-' }]);
  assert.ok(r.data.messages.some((m) => m.code === 'alias_invalid'));

  // Closing the room frees its alias.
  await sync(owner, [{ type: 'close_room' }]);
  assert.equal((await lookup('ghost-party-2026')).available, true);
});

test('validation, unknown rooms, private data, rate limit', opts, async () => {
  let r = await call('join', { roomId: 'doesnotexist', nick: 'x' });
  assert.equal(r.status, 404);
  assert.equal(r.data.code, 'room_not_found');
  r = await call('join', { roomId: '../../etc', nick: 'x' });
  assert.equal(r.status, 404);

  const { roomId } = await createRoom();
  const a = await join(roomId);
  r = await sync(a, [
    { type: 'announce', fileId: 'bad id!', name: 'x', size: 1 },
    { type: 'announce', fileId: 'ok', name: 'x', size: -1 },
    { type: 'rename', nick: '  Zoé  ' },
  ]);
  assert.deepEqual(r.data.messages.map((m) => m.code || m.type), ['bad_request', 'bad_request', 'peer_renamed']);
  assert.equal(r.data.messages[2].nick, 'Zoé');

  // Room files cannot be downloaded, even without .htaccess.
  const raw = await fetch(`${base}data/rooms/${roomId}.php`);
  assert.equal(raw.status, 404);
  assert.equal(await raw.text(), '');

  const get = await fetch(`${base}api.php?action=create`);
  assert.equal(get.status, 405);

  let limited = false;
  for (let i = 0; i < 6; i++) if ((await call('create')).status === 429) limited = true;
  assert.ok(limited, 'room creation is rate limited');
});
