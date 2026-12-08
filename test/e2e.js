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

// Dominant frequency of some samples, by counting zero crossings.
// Counts a crossing only when the signal goes past ±0.05 of the peak (codec noise is ignored).
const FREQUENCY_JS = `(samples, rate) => {
  let peak = 0;
  for (const x of samples) peak = Math.max(peak, Math.abs(x));
  const h = peak * 0.05;
  let state = 0;
  let crossings = 0;
  for (const x of samples) {
    const next = x > h ? 1 : x < -h ? -1 : state;
    if (state && next !== state) crossings++;
    state = next;
  }
  return crossings / 2 / (samples.length / rate);
}`;

// MKV with two audio tracks (440 Hz "VO", 880 Hz "VFF" by default) and two subtitle tracks.
function makeMultiTrackMkv(dir, audioCodecs) {
  const fr = path.join(dir, 'fr.srt');
  const en = path.join(dir, 'en.srt');
  fs.writeFileSync(fr, '1\n00:00:01,000 --> 00:00:04,000\nBonjour <i>tout</i> le monde\n\n2\n00:00:06,000 --> 00:00:09,000\nDeuxième ligne\n');
  fs.writeFileSync(en, '1\n00:00:01,000 --> 00:00:04,000\nHello everyone\n');
  const out = path.join(dir, `tracks-${audioCodecs.join('-')}.mkv`);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000',
    '-i', fr, '-i', en, '-t', '12',
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '3', '-map', '4',
    '-c:v', 'libvpx', '-b:v', '400k',
    '-c:a:0', audioCodecs[0], '-c:a:1', audioCodecs[1], '-ac:a:1', '6',
    '-c:s:0', 'srt', '-c:s:1', 'ass',
    '-metadata:s:a:0', 'language=eng', '-metadata:s:a:0', 'title=VO',
    '-metadata:s:a:1', 'language=fre', '-metadata:s:a:1', 'title=VFF',
    '-metadata:s:s:0', 'language=fre', '-metadata:s:s:1', 'language=eng',
    '-disposition:a:0', '0', '-disposition:a:1', 'default', out]);
  return out;
}

// Plays an MKV for `page`, checks the audio track choice (by tone) and the subtitles.
async function checkTracks(page, label, expectDecoder) {
  await page.click(`button[data-watch][data-name="${path.basename(label)}"]`);
  await page.waitForSelector('#player-tracks:not([hidden])', { timeout: 30000 });
  const options = await page.$$eval('#audio-track option', (o) => o.map((x) => x.textContent));
  assert.equal(options.length, 2, 'two audio tracks');
  assert.match(options[1], /VFF/);
  const toneOf = async () => {
    await page.waitForFunction(() => {
      const a = window.__ghostfile.state.player.media.audio;
      return a.lastSamples && a.segments.length && a.playing;
    }, null, { timeout: 30000 });
    return page.evaluate(`(${FREQUENCY_JS})(window.__ghostfile.state.player.media.audio.lastSamples, window.__ghostfile.state.player.media.audio.lastRate)`);
  };
  let tone = await toneOf();
  assert.ok(Math.abs(tone - 880) < 20, `default track is VFF (880 Hz), got ${tone}`);
  // Stays in step with the picture: no resynchronisation during 3 s of playback.
  const before = await page.evaluate(() => window.__ghostfile.state.player.media.audio.resyncs || 0);
  await page.waitForTimeout(3000);
  const after = await page.evaluate(() => ({
    resyncs: window.__ghostfile.state.player.media.audio.resyncs || 0,
    playing: window.__ghostfile.state.player.media.audio.playing,
    paused: document.getElementById('player-video').paused,
  }));
  assert.ok(after.resyncs - before <= 1, `audio drifted: ${JSON.stringify(after)}`);
  assert.ok(after.playing || after.paused, 'audio is playing');
  const kind = await page.evaluate(() => window.__ghostfile.state.player.media.audio.decoder.kind);
  if (expectDecoder) assert.equal(kind, expectDecoder);
  await page.selectOption('#audio-track', { label: options[0] });
  await page.waitForFunction(() => window.__ghostfile.state.player.media.audio.track.number === 2);
  tone = await toneOf();
  assert.ok(Math.abs(tone - 440) < 20, `switched to VO (440 Hz), got ${tone}`);

  // French subtitles, at 2 s.
  const subOptions = await page.$$eval('#subtitle-track option', (o) => o.map((x) => x.textContent));
  assert.equal(subOptions.length, 3, 'off + two subtitle tracks');
  await page.selectOption('#subtitle-track', { index: 1 });
  await page.evaluate(() => { document.getElementById('player-video').currentTime = 2; });
  await page.waitForFunction(() => {
    const v = document.getElementById('player-video');
    return [...v.textTracks].some((tt) => tt.mode === 'showing' && tt.activeCues && [...tt.activeCues].some((c) => /Bonjour/.test(c.text)));
  }, null, { timeout: 20000 });
  // English (ASS) subtitles.
  await page.selectOption('#subtitle-track', { index: 2 });
  await page.waitForFunction(() => {
    const v = document.getElementById('player-video');
    return [...v.textTracks].some((tt) => tt.mode === 'showing' && tt.cues && [...tt.cues].some((c) => c.text === 'Hello everyone'));
  }, null, { timeout: 20000 });
  console.log(`ok - ${path.basename(label)}: audio track choice (${kind}) and subtitles`);
  await page.click('#player-close');
}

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

  // A real, seekable WebM video (VP8), big enough to need several range requests.
  const videoPath = path.join(tmp, 'clip.webm');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25', '-t', '10',
    '-vf', 'noise=alls=30:allf=t',
    '-c:v', 'libvpx', '-b:v', '3M', '-y', videoPath]);
  const videoSize = fs.statSync(videoPath).size;

  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--disable-features=WebRtcHideLocalIpsWithMdns', '--autoplay-policy=no-user-gesture-required'],
  });
  const newPage = async (setup, contextOptions = {}) => {
    const context = await browser.newContext({ acceptDownloads: true, locale: 'en-US', ...contextOptions });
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

    // Short link: a dictionary word by default, opens the same room.
    const words = require('../shared/words.json');
    const shortLink = await owner.inputValue('#alias-link');
    const firstAlias = new URL(shortLink).searchParams.get('r');
    assert.ok(words.includes(firstAlias), `default alias ${firstAlias}`);
    assert.equal(await guest.inputValue('#alias-link'), shortLink, 'guests see the short link too');
    assert.equal(await guest.isVisible('#edit-alias'), false, 'only the owner can change it');
    const viaAlias = await newPage();
    await viaAlias.goto(shortLink);
    await owner.waitForFunction(() => window.__ghostfile.state.peers.size === 4);
    // The owner changes it: a taken alias is refused, a free one is saved.
    const otherRoom = await (await fetch(new URL(BACKEND === 'php' ? 'api.php?action=create' : 'api/rooms', base), { method: 'POST' })).json();
    await owner.click('#edit-alias');
    await owner.fill('#alias-input', otherRoom.alias);
    await owner.waitForSelector('#alias-status.bad');
    assert.equal(await owner.isDisabled('#alias-save'), true, 'taken alias cannot be saved');
    await owner.fill('#alias-input', 'Movie-Night-42');
    await owner.waitForSelector('#alias-status.ok');
    await owner.click('#alias-save');
    await guest.waitForFunction(() => document.getElementById('alias-link').value.endsWith('?r=movie-night-42'));
    const viaNewAlias = await newPage();
    await viaNewAlias.goto(new URL('?r=movie-night-42', base).href);
    await owner.waitForFunction(() => window.__ghostfile.state.peers.size === 5);
    const viaOldAlias = await newPage();
    await viaOldAlias.goto(shortLink);
    await viaOldAlias.waitForSelector('#fatal:not([hidden])');
    await viaAlias.close();
    await viaNewAlias.close();
    await viaOldAlias.close();
    await owner.waitForFunction(() => window.__ghostfile.state.peers.size === 3);
    console.log(`ok - short link (${firstAlias} → movie-night-42)`);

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

    // Video: guest 1 watches while the file stays on the owner's computer (service worker streaming).
    await owner.setInputFiles('#file-input', videoPath);
    await guest.waitForSelector('button[data-watch]');
    await guest.click('button[data-watch]');
    await guest.waitForFunction(() => {
      const v = document.getElementById('player-video');
      return v.readyState >= 3 && v.currentTime > 0.5;
    }, null, { timeout: 30000 });
    assert.equal(await guest.evaluate(() => window.__ghostfile.state.player.receiver.constructor.name), 'StreamReceiver');
    await owner.waitForSelector('text=is watching');
    // Jump near the end: the player asks for a new range.
    await guest.evaluate(() => { document.getElementById('player-video').currentTime = 8; });
    await guest.waitForFunction(() => {
      const v = document.getElementById('player-video');
      return !v.seeking && v.currentTime >= 8 && v.readyState >= 2;
    }, null, { timeout: 30000 });
    const streamed = await guest.evaluate(() => window.__ghostfile.state.player.receiver.received);
    assert.ok(streamed > 0, 'bytes streamed');
    console.log(`ok - video streamed and seeked (${streamed} of ${videoSize} bytes fetched)`);
    await guest.click('#player-close');
    await owner.waitForFunction(() => !document.body.textContent.includes('is watching'));
    console.log('ok - closing the player ends the stream');

    // Without a service worker, the video is loaded whole, then played.
    const noSw = await newPage(null, { serviceWorkers: 'block' });
    await noSw.goto(link);
    await noSw.waitForSelector('button[data-watch]');
    await noSw.click('button[data-watch]');
    try {
      await noSw.waitForFunction(() => {
        const v = document.getElementById('player-video');
        return v.readyState >= 3 && v.currentTime > 0.5;
      }, null, { timeout: 60000 });
    } catch (err) {
      console.error('fallback state:', await noSw.evaluate(() => {
        const p = window.__ghostfile.state.player;
        const v = document.getElementById('player-video');
        return JSON.stringify({ status: document.getElementById('player-status').textContent, receiver: p && p.receiver && [p.receiver.constructor.name, p.receiver.state, p.receiver.reason, p.receiver.received], rs: v.readyState, t: v.currentTime, paused: v.paused, err: v.error && v.error.code, src: v.src.slice(0, 30) });
      }));
      throw err;
    }
    assert.equal(await noSw.evaluate(() => window.__ghostfile.state.player.receiver.constructor.name), 'Receiver');
    console.log('ok - video fallback without service worker');
    await noSw.close();

    // MKV with several audio tracks and subtitles, streamed from the owner.
    const mkvs = [makeMultiTrackMkv(tmp, ['libopus', 'libopus'])];
    const hasDecoder = fs.existsSync(path.join(__dirname, '..', 'public', 'vendor', 'ghost-audio.wasm'));
    if (hasDecoder) mkvs.push(makeMultiTrackMkv(tmp, ['ac3', 'eac3']));
    else console.log('skip - AC-3 / E-AC-3 (decoder not built)');
    for (const mkv of mkvs) {
      await owner.setInputFiles('#file-input', mkv);
      await guest.waitForSelector(`button[data-watch][data-name="${path.basename(mkv)}"]`);
      await checkTracks(guest, mkv, mkv.includes('ac3') ? 'wasm' : null);
    }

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
