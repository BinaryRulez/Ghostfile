'use strict';

// End-to-end test: real browsers, real WebRTC transfer through the real server.
//   node test/e2e.js
// Set CHROMIUM_PATH to use a specific Chromium binary.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const { createServer } = require('../server');

const SIZE = 6 * 1024 * 1024 + 123; // not a multiple of the chunk size

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function main() {
  // No STUN in tests: both browsers are on this machine, host candidates are enough.
  const app = createServer({ iceServers: [] });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ghostfile-e2e-'));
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
    await owner.waitForURL(/\/s\/[A-Za-z0-9]{10}$/);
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
    await owner.close();
    await guest.waitForSelector('text=No files yet.');
    console.log('ok - files vanish when their owner leaves');

    // A missing room shows a clear error.
    const lost = await newPage();
    await lost.goto(`${base}/s/doesnotexist`);
    await lost.waitForSelector('text=This room does not exist');
    console.log('ok - unknown room');
  } finally {
    await browser.close();
    await new Promise((resolve) => app.server.close(resolve));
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
