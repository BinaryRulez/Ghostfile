'use strict';

// Decodes audio packets with FFmpeg compiled to WebAssembly (vendor/ghost-audio.*),
// for codecs the browser cannot decode itself (AC-3, E-AC-3, DTS, TrueHD...).
//
// Main thread -> worker:
//   { id, type: 'open', codec, extradata, channels, rate }
//   { id, type: 'decode', packets: [ArrayBuffer] }
//   { id, type: 'reset' } / { id, type: 'close' }
// Worker -> main thread: { id, ok, error?, rate?, channels?: [Float32Array] }

importScripts('vendor/ghost-audio.js');

let modulePromise = null;
let M = null;
let dec = 0;

function reply(id, body, transfer) {
  self.postMessage({ id, ...body }, transfer || []);
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (!modulePromise) modulePromise = self.GhostAudio({ locateFile: (f) => `vendor/${f}` });
    M = await modulePromise;

    if (m.type === 'open') {
      if (dec) M._dec_close(dec);
      const name = M._malloc(32);
      M.stringToUTF8(m.codec, name, 32);
      let extra = 0;
      const extraLength = m.extradata ? m.extradata.byteLength : 0;
      if (extraLength) {
        extra = M._malloc(extraLength);
        M.HEAPU8.set(new Uint8Array(m.extradata), extra);
      }
      dec = M._dec_open(name, extra, extraLength, m.channels || 0, m.rate || 0);
      M._free(name);
      if (extra) M._free(extra);
      reply(m.id, dec ? { ok: true } : { ok: false, error: 'unsupported_codec' });
      return;
    }

    if (m.type === 'decode') {
      if (!dec) return reply(m.id, { ok: false, error: 'not_open' });
      M._dec_clear_output(dec);
      for (const buffer of m.packets) {
        const bytes = new Uint8Array(buffer);
        const ptr = M._malloc(bytes.length || 1);
        M.HEAPU8.set(bytes, ptr);
        const r = M._dec_decode(dec, ptr, bytes.length);
        M._free(ptr);
        if (r < 0) return reply(m.id, { ok: false, error: 'decode_failed' });
      }
      const samples = M._dec_output_samples(dec);
      const count = M._dec_channels(dec);
      const rate = M._dec_rate(dec);
      const interleaved = new Float32Array(M.HEAPF32.buffer, M._dec_output(dec), samples * count);
      const channels = [];
      for (let ch = 0; ch < count; ch++) {
        const plane = new Float32Array(samples);
        for (let i = 0, j = ch; i < samples; i++, j += count) plane[i] = interleaved[j];
        channels.push(plane);
      }
      reply(m.id, { ok: true, rate, channels }, channels.map((c) => c.buffer));
      return;
    }

    if (m.type === 'reset') {
      if (dec) M._dec_flush(dec);
      reply(m.id, { ok: true });
      return;
    }

    if (m.type === 'close') {
      if (dec) M._dec_close(dec);
      dec = 0;
      reply(m.id, { ok: true });
    }
  } catch (err) {
    reply(m.id, { ok: false, error: String((err && err.message) || err) });
  }
};
