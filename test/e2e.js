'use strict';

// End-to-end test: real browsers, real WebRTC transfer through a real backend.
//   node test/e2e.js         Node server (WebSocket)
//   node test/e2e.js php     PHP build served from a subfolder (HTTP polling), needs `php`
// Set CHROMIUM_PATH to use a specific Chromium binary.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const { execFileSync, spawn } = require('node:child_process');
const { createServer } = require('../server');

const BACKEND = process.argv[2] === 'php' ? 'php' : 'node';

const SIZE = 6 * 1024 * 1024 + 123; // not a multiple of the chunk size

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// No STUN in tests: both browsers are on this machine, host candidates are enough.
async function startNode() {
  const app = createServer({ iceServers: [] });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${app.server.address().port}/`,
    close: () => new Promise((resolve) => app.server.close(resolve)),
  };
}

async function startPhp(tmp) {
  // Build the upload folder and serve it as a subfolder of a site, like example.com/Ghostfile/.
  execFileSync(path.join(__dirname, '..', 'scripts', 'build-php.sh'), { stdio: 'inherit' });
  const www = path.join(tmp, 'www');
  fs.mkdirSync(www);
  fs.cpSync(path.join(__dirname, '..', 'dist', 'Ghostfile'), path.join(www, 'Ghostfile'), { recursive: true });
  fs.writeFileSync(path.join(www, 'Ghostfile', 'config.php'), "<?php return ['ice_servers' => [], 'peer_timeout' => 10];\n");
  const port = 20000 + Math.floor(Math.random() * 20000);
  const php = spawn('php', ['-S', `127.0.0.1:${port}`, '-t', www], {
    env: { ...process.env, PHP_CLI_SERVER_WORKERS: '4' },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}/Ghostfile/`;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${base}api.php?action=config`)).ok) break; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { base, close: async () => { php.kill(); } };
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ghostfile-e2e-'));
  const app = BACKEND === 'php' ? await startPhp(tmp) : await startNode();
  const base = app.base;
  console.log(`backend: ${BACKEND} at ${base}`);
  const payload = crypto.randomBytes(SIZE);
  const filePath = path.join(tmp, 'random.bin');
  fs.writeFileSync(filePath, payload);
  const expected = sha256(payload);

  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
  });
  const newPage = async (setup) => {
    const context = await browser.newContext({ acceptDownloads: true, locale: 'en-US' });
    const page = await context.newPage();
    page.on('pageerror', (err) => console.error('page error:', err));
    if (setup) await page.addInitScript(setup);
    return page;
  };

  try {
    // Owner creates the room.
    const owner = await newPage();
    await owner.goto(base);
    await owner.click('#create-room');
    await owner.waitForURL(/\?s=[A-Za-z0-9]{10}$/);
    assert.ok(owner.url().startsWith(base), 'room stays in the app folder');
    await owner.waitForFunction(() => window.__ghostfile.state.peerId);
    const link = await owner.inputValue('#room-link');
    assert.equal(link, owner.url());
    assert.equal(await owner.isVisible('#close-room'), true, 'owner sees the close button');

    // Guest 1: browser without showSaveFilePicker (Firefox/Safari path, Blob download).
    const guest = await newPage(() => { delete window.showSaveFilePicker; });
    await guest.goto(link);
    await guest.waitForFunction(() => window.__ghostfile.state.peers.size === 2);
    assert.equal(await guest.isVisible('#close-room'), false, 'guest has no close button');

    // Guest 2: fake showSaveFilePicker that collects the written bytes (Chrome/Edge path).
    const guest2 = await newPage(() => {
      window.__written = [];
      window.showSaveFilePicker = async () => ({
        createWritable: async () => ({
          write: async (chunk) => { window.__written.push(Array.from(new Uint8Array(chunk.buffer || chunk))); },
          close: async () => { window.__closed = true; },
          abort: async () => {},
        }),
      });
    });
    await guest2.goto(link);
    await owner.waitForFunction(() => window.__ghostfile.state.peers.size === 3);

    // Owner shares a file: it appears for both guests without being sent anywhere.
    await owner.setInputFiles('#file-input', filePath);
    await guest.waitForSelector('text=random.bin');
    await guest2.waitForSelector('text=random.bin');

    // Guest 1 downloads.
    const [download] = await Promise.all([
      guest.waitForEvent('download', { timeout: 30000 }),
      guest.click('button[data-file]'),
    ]);
    const saved = path.join(tmp, 'received.bin');
    await download.saveAs(saved);
    assert.equal(download.suggestedFilename(), 'random.bin');
    assert.equal(sha256(fs.readFileSync(saved)), expected, 'Blob download matches');
    await guest.waitForSelector('text=Downloaded');
    await owner.waitForSelector('text=Sent to');
    console.log('ok - Blob download between two browsers');

    // Guest 2 downloads through the writable stream.
    await guest2.click('button[data-file]');
    await guest2.waitForFunction(() => window.__closed === true, null, { timeout: 30000 });
    const written = await guest2.evaluate(() => window.__written.flat());
    assert.equal(sha256(Buffer.from(written)), expected, 'stream download matches');
    console.log('ok - streamed download to disk');

    // Owner leaves: the file disappears for the guests.
    await owner.close({ runBeforeUnload: true });
    await guest.waitForSelector('text=No files yet.', { timeout: 20000 });
    console.log('ok - files vanish when their owner leaves');

    // A missing room shows a clear error.
    const lost = await newPage();
    await lost.goto(`${base}?s=doesnotexist`);
    await lost.waitForSelector('text=This room does not exist');
    console.log('ok - unknown room');
  } finally {
    await browser.close();
    await app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().then(
  () => console.log('e2e passed'),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
