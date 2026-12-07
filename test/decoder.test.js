'use strict';

// Decodes AC-3, E-AC-3 and DTS tracks out of a real MKV with the WebAssembly
// decoder (public/vendor/ghost-audio.*) and the Matroska reader (public/mkv.js).
// Needs ffmpeg to make the test file; skipped without it or without the decoder.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { MkvReader } = require('../public/mkv.js');

const decoderPath = path.join(__dirname, '..', 'public', 'vendor', 'ghost-audio.js');
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const skip = !hasFfmpeg ? 'ffmpeg is not installed' : !fs.existsSync(decoderPath) ? 'decoder not built' : false;

// Dominant frequency of the first channel, by counting zero crossings.
function frequency(samples, rate) {
  let crossings = 0;
  for (let i = 1; i < samples.length; i++) if ((samples[i - 1] < 0) !== (samples[i] < 0)) crossings++;
  return (crossings / 2) / (samples.length / rate);
}

test('decodes AC-3, E-AC-3 and DTS from Matroska', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghostfile-dec-'));
  const file = path.join(dir, 'audio.mkv');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000',
    '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000',
    '-t', '4', '-map', '0', '-map', '1', '-map', '2',
    '-c:a:0', 'ac3', '-ac:a:0', '6', '-c:a:1', 'eac3', '-ac:a:1', '6', '-c:a:2', 'dca', '-strict', '-2', file]);
  const GhostAudio = require(decoderPath);
  const M = await GhostAudio();
  const reader = new MkvReader(await fs.openAsBlob(file));
  const { tracks } = await reader.info();
  const expected = { A_AC3: ['ac3', 440], A_EAC3: ['eac3', 880], A_DTS: ['dca', 660] };
  for (const track of tracks) {
    const [codec, freq] = expected[track.codecId];
    const name = M._malloc(16);
    M.stringToUTF8(codec, name, 16);
    const dec = M._dec_open(name, 0, 0, track.channels, track.sampleRate);
    assert.ok(dec, `open ${codec}`);
    const packets = await reader.window(0, 4, [track.number]);
    assert.ok(packets.length > 10, `${codec} packets`);
    for (const p of packets) {
      const ptr = M._malloc(p.data.length);
      M.HEAPU8.set(p.data, ptr);
      assert.ok(M._dec_decode(dec, ptr, p.data.length) >= 0);
      M._free(ptr);
    }
    const samples = M._dec_output_samples(dec);
    const channels = M._dec_channels(dec);
    const rate = M._dec_rate(dec);
    const out = new Float32Array(M.HEAPF32.buffer, M._dec_output(dec), samples * channels);
    const first = new Float32Array(samples);
    // Mix all channels: a mono tone upmixed to 5.1 sits in the centre channel.
    for (let i = 0; i < samples; i++) for (let ch = 0; ch < channels; ch++) first[i] += out[i * channels + ch];
    const f = frequency(first.subarray(rate, 3 * rate), rate);
    console.log(codec, { channels, rate, seconds: samples / rate, frequency: Math.round(f) });
    assert.equal(rate, 48000);
    assert.ok(samples / rate > 3.5, `${codec} decoded length`);
    assert.ok(Math.abs(f - freq) < 15, `${codec} frequency ${f}`);
    M._dec_close(dec);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});
