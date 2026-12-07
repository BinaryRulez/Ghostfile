'use strict';

// Audio tracks and subtitles for the video player.
//
// Browsers play the picture of an MKV but cannot pick its audio track, many
// cannot decode AC-3 / E-AC-3 / DTS, and none show its subtitles. So for MKV
// files the page asks the sender (or reads the local file) for the packets of
// one audio track and one subtitle track, a few seconds ahead of the picture:
//   - audio is decoded with WebCodecs when the browser can, otherwise with
//     FFmpeg compiled to WebAssembly (audio-worker.js), then played with Web
//     Audio, kept in step with the video's clock;
//   - text subtitles (SRT, ASS/SSA, WebVTT) become cues of a text track.
(function () {
  const { t } = window.I18N;

  // ------------------------------------------------------------ codecs

  const AUDIO_CODECS = [
    ['A_EAC3', { ff: 'eac3', wc: 'ec-3', label: 'E-AC3' }],
    ['A_AC3', { ff: 'ac3', wc: 'ac-3', label: 'AC3' }],
    ['A_DTS', { ff: 'dca', label: 'DTS' }],
    ['A_TRUEHD', { ff: 'truehd', label: 'TrueHD' }],
    ['A_MLP', { ff: 'mlp', label: 'MLP' }],
    ['A_AAC', { ff: 'aac', wc: 'mp4a.40.2', label: 'AAC', native: true }],
    ['A_MPEG/L3', { ff: 'mp3', wc: 'mp3', label: 'MP3', native: true }],
    ['A_MPEG/L2', { ff: 'mp2', label: 'MP2' }],
    ['A_OPUS', { ff: 'opus', wc: 'opus', label: 'Opus', native: true }],
    ['A_VORBIS', { ff: 'vorbis', wc: 'vorbis', label: 'Vorbis', native: true }],
    ['A_FLAC', { ff: 'flac', wc: 'flac', label: 'FLAC', native: true }],
  ];
  const TEXT_SUBTITLES = ['S_TEXT/UTF8', 'S_TEXT/ASCII', 'S_TEXT/ASS', 'S_TEXT/SSA', 'S_ASS', 'S_SSA', 'S_TEXT/WEBVTT'];

  function audioCodec(codecId) {
    const found = AUDIO_CODECS.find(([prefix]) => codecId === prefix || codecId.startsWith(`${prefix}/`));
    return found ? found[1] : null;
  }

  const isTextSubtitle = (codecId) => TEXT_SUBTITLES.includes(codecId);

  // Old "A_AAC/MPEG4/LC"-style tracks have no CodecPrivate: build the AudioSpecificConfig.
  function aacConfig(track) {
    if (track.codecPrivate && track.codecPrivate.length) return track.codecPrivate;
    const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
    const index = Math.max(0, rates.indexOf(track.sampleRate));
    const type = /MAIN/.test(track.codecId) ? 1 : /SSR/.test(track.codecId) ? 3 : 2;
    const channels = track.channels || 2;
    return new Uint8Array([(type << 3) | (index >> 1), ((index & 1) << 7) | (channels << 3)]);
  }

  // ------------------------------------------------------------ labels

  const BIBLIOGRAPHIC = {
    fre: 'fr', ger: 'de', dut: 'nl', chi: 'zh', cze: 'cs', gre: 'el', per: 'fa', rum: 'ro', slo: 'sk', alb: 'sq',
    arm: 'hy', baq: 'eu', bur: 'my', geo: 'ka', ice: 'is', mac: 'mk', mao: 'mi', may: 'ms', tib: 'bo', wel: 'cy',
  };

  function languageName(code) {
    const c = String(code || 'und').toLowerCase();
    if (c === 'und' || c === 'mul' || c === 'zxx') return '';
    try {
      const name = new Intl.DisplayNames([window.I18N.lang], { type: 'language' }).of(BIBLIOGRAPHIC[c] || c);
      if (name && name.toLowerCase() !== c) return name.charAt(0).toUpperCase() + name.slice(1);
    } catch { /* unknown code */ }
    return c.toUpperCase();
  }

  function channelLabel(n) {
    return { 1: t('mono'), 2: t('stereo'), 6: '5.1', 7: '6.1', 8: '7.1' }[n] || (n ? `${n} ch` : '');
  }

  function audioLabel(track) {
    const codec = audioCodec(track.codecId);
    const parts = [languageName(track.language), track.name, [codec ? codec.label : track.codecId, channelLabel(track.channels)].filter(Boolean).join(' ')];
    return parts.filter(Boolean).join(' · ') || `${t('track')} ${track.number}`;
  }

  function subtitleLabel(track) {
    const parts = [languageName(track.language), track.name, track.forced ? t('forced') : ''];
    let label = parts.filter(Boolean).join(' · ') || `${t('track')} ${track.number}`;
    if (!isTextSubtitle(track.codecId)) label += ` (${t('image_subtitles')})`;
    return label;
  }

  // ------------------------------------------------------------ sources

  /** Track list and packets from a file on this computer (own file, or a video loaded whole). */
  class LocalMedia {
    constructor(blob) { this.reader = window.GhostMKV.readerFor(blob); }
    info() { return this.reader.info(); }
    window(from, to, tracks) { return this.reader.window(from, to, tracks); }
  }

  /** Track list and packets asked to the sender over the stream's data channel. */
  class RemoteMedia {
    constructor(streamReceiver) { this.stream = streamReceiver; }
    info() {
      if (!this.infoPromise) this.infoPromise = this.stream.media({ op: 'info' });
      return this.infoPromise;
    }
    window(from, to, tracks) { return this.stream.media({ op: 'window', from, to, tracks }); }
  }

  const VIDEO_CODECS = [
    ['V_MPEGH/ISO/HEVC', 'HEVC (H.265, x265)'],
    ['V_MPEG4/ISO/AVC', 'H.264'],
    ['V_AV1', 'AV1'],
    ['V_VP9', 'VP9'],
    ['V_VP8', 'VP8'],
    ['V_MPEG4/', 'MPEG-4 (DivX/Xvid)'],
    ['V_MPEG2', 'MPEG-2'],
    ['V_MS/VFW', 'AVI (VFW)'],
  ];

  /** "HEVC (H.265, x265)" for the first video track of an MKV's info, or ''. */
  function videoCodecLabel(info) {
    const v = info && info.tracks.find((tr) => tr.type === 'video');
    if (!v) return '';
    const found = VIDEO_CODECS.find(([prefix]) => v.codecId.startsWith(prefix));
    return found ? found[1] : v.codecId;
  }

  // ------------------------------------------------------------ decoders

  class WebCodecsDecoder {
    static config(track, codec) {
      if (!codec.wc) return null;
      const config = { codec: codec.wc, sampleRate: track.sampleRate || 48000, numberOfChannels: track.channels || 2 };
      if (codec.ff === 'aac') config.description = aacConfig(track);
      else if (track.codecPrivate && track.codecPrivate.length) config.description = track.codecPrivate;
      return config;
    }

    static async supports(track, codec) {
      const config = WebCodecsDecoder.config(track, codec);
      if (!config || typeof window.AudioDecoder !== 'function') return false;
      try {
        return (await window.AudioDecoder.isConfigSupported(config)).supported === true;
      } catch {
        return false;
      }
    }

    constructor(track, codec) {
      this.kind = 'webcodecs';
      this.config = WebCodecsDecoder.config(track, codec);
    }

    async open() {
      this.frames = [];
      this.decoder = new window.AudioDecoder({
        output: (data) => this.frames.push(data),
        error: (err) => { this.error = err; },
      });
      this.decoder.configure(this.config);
    }

    async decode(packets) {
      if (this.decoder.state === 'closed') await this.open();
      for (const p of packets) {
        this.decoder.decode(new window.EncodedAudioChunk({ type: 'key', timestamp: Math.round(p.time * 1e6), data: p.data }));
      }
      await this.decoder.flush();
      const frames = this.frames;
      this.frames = [];
      if (!frames.length) return null;
      const rate = frames[0].sampleRate;
      const count = frames[0].numberOfChannels;
      const total = frames.reduce((n, f) => n + f.numberOfFrames, 0);
      const channels = Array.from({ length: count }, () => new Float32Array(total));
      let offset = 0;
      for (const f of frames) {
        for (let ch = 0; ch < count; ch++) {
          const plane = new Float32Array(f.numberOfFrames);
          f.copyTo(plane, { planeIndex: ch, format: 'f32-planar' });
          channels[ch].set(plane, offset);
        }
        offset += f.numberOfFrames;
        f.close();
      }
      return { rate, channels };
    }

    async reset() {
      for (const f of this.frames) f.close();
      this.frames = [];
      if (this.decoder.state !== 'closed') {
        this.decoder.reset();
        this.decoder.configure(this.config);
      }
    }

    close() {
      if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    }
  }

  class WasmDecoder {
    constructor(track, codec) {
      this.kind = 'wasm';
      this.track = track;
      this.codec = codec;
      this.calls = new Map();
      this.nextId = 1;
    }

    call(message, transfer) {
      const id = this.nextId++;
      return new Promise((resolve, reject) => {
        this.calls.set(id, { resolve, reject });
        this.worker.postMessage({ id, ...message }, transfer || []);
      });
    }

    async open() {
      this.worker = new Worker('audio-worker.js');
      this.worker.onmessage = (e) => {
        const call = this.calls.get(e.data.id);
        if (!call) return;
        this.calls.delete(e.data.id);
        if (e.data.ok) call.resolve(e.data);
        else call.reject(new Error(e.data.error));
      };
      this.worker.onerror = () => {
        for (const c of this.calls.values()) c.reject(new Error('decoder_unavailable'));
        this.calls.clear();
      };
      const extradata = this.codec.ff === 'aac' ? aacConfig(this.track) : this.track.codecPrivate;
      await this.call({
        type: 'open',
        codec: this.codec.ff,
        extradata: extradata ? extradata.slice().buffer : null,
        channels: this.track.channels || 0,
        rate: Math.round(this.track.sampleRate || 0),
      });
    }

    async decode(packets) {
      const buffers = packets.map((p) => p.data.slice().buffer);
      const r = await this.call({ type: 'decode', packets: buffers }, buffers);
      return r.channels.length && r.channels[0].length ? { rate: r.rate, channels: r.channels } : null;
    }

    reset() { return this.call({ type: 'reset' }).catch(() => {}); }

    close() {
      if (this.worker) this.worker.terminate();
      for (const c of this.calls.values()) c.reject(new Error('closed'));
      this.calls.clear();
    }
  }

  // The browser's own decoder for the usual web codecs; FFmpeg for AC-3, E-AC-3,
  // DTS and TrueHD, even where the browser claims support (Chrome on macOS
  // accepts AC-3 in WebCodecs but does not always decode it).
  async function createDecoder(track, forceWasm) {
    const codec = audioCodec(track.codecId);
    if (!codec) throw new Error('unsupported_codec');
    const useWebCodecs = !forceWasm && codec.native && (await WebCodecsDecoder.supports(track, codec));
    const decoder = useWebCodecs ? new WebCodecsDecoder(track, codec) : new WasmDecoder(track, codec);
    await decoder.open();
    return decoder;
  }

  // ------------------------------------------------------------ audio output

  let sharedContext = null;
  /** Call from a click handler: browsers only start audio after a user gesture. */
  function audioContext() {
    if (!sharedContext) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      sharedContext = new Ctx({ latencyHint: 'playback' });
    }
    if (sharedContext.state === 'suspended') sharedContext.resume().catch(() => {});
    return sharedContext;
  }

  const AHEAD = 30; // seconds of audio decoded ahead of the picture
  const WINDOW = 10; // seconds asked per request
  const SEGMENT = 2; // seconds per AudioBuffer
  const MAX_DRIFT = 0.12;

  class AudioEngine {
    constructor(video, media, info, onChange) {
      this.video = video;
      this.media = media;
      this.duration = info.duration || 0;
      this.onChange = onChange;
      this.ctx = audioContext();
      this.gain = this.ctx.createGain();
      this.gain.connect(this.ctx.destination);
      // The element's own audio (silent or the wrong track) is cut off.
      this.elementSource = this.ctx.createMediaElementSource(video);
      this.elementGain = this.ctx.createGain();
      this.elementGain.gain.value = 0;
      this.elementSource.connect(this.elementGain).connect(this.ctx.destination);
      this.generation = 0;
      this.segments = [];
      this.track = null;
      this.decoder = null;
      this.cursor = 0;
      this.anchor = null;
      this.listeners = [];
      const on = (type, fn) => { video.addEventListener(type, fn); this.listeners.push([type, fn]); };
      on('seeking', () => this.onSeeking());
      for (const type of ['pause', 'waiting', 'ratechange', 'playing', 'play', 'seeked', 'canplay']) on(type, () => { this.stopAll(); this.schedule(); });
      on('volumechange', () => this.updateVolume());
      this.updateVolume();
      this.timer = setInterval(() => { this.fetch(); this.schedule(); }, 250);
    }

    updateVolume() {
      this.gain.gain.value = this.video.muted ? 0 : this.video.volume;
    }

    async setTrack(track) {
      this.generation++;
      this.stopAll();
      this.segments = [];
      this.error = null;
      this.fetching = false;
      this.emptyWindows = 0;
      if (this.decoder) this.decoder.close();
      this.decoder = null;
      this.track = track;
      if (!track) return;
      const generation = this.generation;
      try {
        const decoder = await createDecoder(track);
        if (generation !== this.generation) { decoder.close(); return; }
        this.decoder = decoder;
      } catch (err) {
        if (generation !== this.generation) return;
        this.error = err.message || 'unsupported_codec';
        this.onChange();
        return;
      }
      this.cursor = Math.max(0, this.video.currentTime - 0.3);
      this.onChange();
      this.fetch();
    }

    onSeeking() {
      this.stopAll();
      const target = this.video.currentTime;
      const first = this.segments.length ? this.segments[0].t0 : Infinity;
      if (target >= first && target < this.cursor) return; // already decoded
      this.generation++;
      this.segments = [];
      this.fetching = false;
      this.emptyWindows = 0;
      this.cursor = Math.max(0, target - 0.3);
      if (this.decoder) this.decoder.reset();
    }

    async fetch() {
      if (!this.decoder || this.fetching || this.error) return;
      if (this.cursor - this.video.currentTime > AHEAD) return;
      if (this.duration && this.cursor > this.duration + 1) return;
      if (this.emptyWindows >= 3) return;
      this.fetching = true;
      const generation = this.generation;
      const from = this.cursor;
      const to = from + WINDOW;
      try {
        const packets = (await this.media.window(from, to, [this.track.number])).filter((p) => p.track === this.track.number);
        if (generation !== this.generation) return;
        if (!packets.length) {
          this.emptyWindows++;
        } else {
          this.emptyWindows = 0;
          let decoded = null;
          try {
            decoded = await this.decoder.decode(packets);
            if (!decoded && this.decoder.kind === 'webcodecs') throw new Error('no_output');
          } catch (err) {
            if (this.decoder.kind !== 'webcodecs') throw err;
            // The browser's decoder failed: switch to FFmpeg for this track.
            this.decoder.close();
            this.decoder = await createDecoder(this.track, true);
            if (generation !== this.generation) return;
            decoded = await this.decoder.decode(packets);
          }
          if (generation !== this.generation) return;
          if (decoded) this.addSegments(packets[0].time, decoded);
        }
        this.cursor = to;
        this.fetching = false;
        this.schedule();
      } catch (err) {
        if (generation !== this.generation) return;
        this.fetching = false;
        this.failures = (this.failures || 0) + 1;
        if (this.failures > 3) {
          this.error = err.message || 'decode_failed';
          this.onChange();
        }
      }
    }

    addSegments(start, { rate, channels }) {
      let planes = channels;
      if (planes.length > 6) {
        // 7.1 → 5.1 (FFmpeg order FL FR FC LFE BL BR SL SR): fold the side pair into the back pair.
        planes = planes.slice(0, 6).map((p) => p.slice());
        for (let i = 0; i < planes[4].length; i++) {
          planes[4][i] = (planes[4][i] + planes[6][i]) * 0.7071;
          planes[5][i] = (planes[5][i] + planes[7][i]) * 0.7071;
        }
      }
      const total = planes[0].length;
      const step = SEGMENT * rate;
      for (let o = 0; o < total; o += step) {
        const length = Math.min(step, total - o);
        const buffer = this.ctx.createBuffer(planes.length, length, rate);
        for (let ch = 0; ch < planes.length; ch++) buffer.copyToChannel(planes[ch].subarray(o, o + length), ch);
        const t0 = start + o / rate;
        this.segments.push({ t0, t1: t0 + length / rate, buffer, node: null });
      }
      this.segments.sort((a, b) => a.t0 - b.t0);
      // Kept for tests: the first two seconds, all channels mixed.
      const mixed = new Float32Array(Math.min(total, rate * 2));
      for (const p of planes) for (let i = 0; i < mixed.length; i++) mixed[i] += p[i];
      this.lastSamples = mixed;
      this.lastRate = rate;
    }

    schedule() {
      const v = this.video;
      if (!this.track || v.paused || v.seeking || v.readyState < 3 || this.ctx.state !== 'running') {
        this.stopAll();
        return;
      }
      const now = this.ctx.currentTime;
      const vt = v.currentTime;
      const rate = v.playbackRate || 1;
      if (this.anchor) {
        const expected = this.anchor.vt + (now - this.anchor.ctx) * rate;
        if (Math.abs(expected - vt) > MAX_DRIFT) {
          this.resyncs = (this.resyncs || 0) + 1;
          this.stopAll();
        }
      }
      if (!this.anchor) this.anchor = { ctx: now, vt };
      const latency = this.ctx.outputLatency || this.ctx.baseLatency || 0;
      for (const seg of this.segments) {
        if (seg.node || seg.t1 <= vt || seg.t0 > vt + 6) continue;
        let when = this.anchor.ctx + (seg.t0 - this.anchor.vt) / rate - latency;
        let offset = 0;
        if (when < now + 0.02) {
          offset = (now + 0.02 - when) * rate;
          when = now + 0.02;
        }
        if (offset >= seg.buffer.duration) continue;
        const node = this.ctx.createBufferSource();
        node.buffer = seg.buffer;
        node.playbackRate.value = rate;
        node.connect(this.gain);
        node.start(when, offset);
        seg.node = node;
      }
      this.segments = this.segments.filter((s) => s.t1 > vt - 5 || s.node);
      this.playing = this.segments.some((s) => s.node);
    }

    stopAll() {
      for (const seg of this.segments) {
        if (seg.node) {
          try { seg.node.stop(); } catch { /* not started */ }
          seg.node.disconnect();
          seg.node = null;
        }
      }
      this.anchor = null;
    }

    destroy() {
      this.generation++;
      clearInterval(this.timer);
      this.stopAll();
      for (const [type, fn] of this.listeners) this.video.removeEventListener(type, fn);
      if (this.decoder) this.decoder.close();
      this.gain.disconnect();
      this.elementGain.disconnect();
      this.elementSource.disconnect();
    }
  }

  // ------------------------------------------------------------ subtitles

  function cueText(track, data) {
    let text = new TextDecoder().decode(data).replace(/\r/g, '');
    if (/ASS|SSA/.test(track.codecId)) {
      // ReadOrder, Layer, Style, Name, MarginL, MarginR, MarginV, Effect, Text
      const parts = text.split(',');
      if (parts.length < 9) return '';
      text = parts.slice(8).join(',');
      if (/\{[^}]*\\p[1-9]/.test(text)) return ''; // vector drawing, not text
      text = text.replace(/\{[^}]*\}/g, '').replace(/\\N/gi, '\n').replace(/\\h/g, ' ');
    }
    return text.trim();
  }

  class SubtitleEngine {
    constructor(video, media) {
      this.video = video;
      this.media = media;
      this.textTracks = new Map(); // track number -> TextTrack
      this.track = null;
      this.generation = 0;
      this.onSeeking = () => {
        const target = video.currentTime;
        if (target >= this.from && target < this.cursor) return;
        this.generation++;
        this.fetching = false;
        this.from = this.cursor = Math.max(0, target - 20);
      };
      video.addEventListener('seeking', this.onSeeking);
      this.timer = setInterval(() => this.fetch(), 500);
    }

    setTrack(track) {
      this.generation++;
      this.fetching = false;
      for (const tt of this.textTracks.values()) tt.mode = 'disabled';
      this.track = track;
      if (!track) return;
      let tt = this.textTracks.get(track.number);
      if (!tt) {
        tt = this.video.addTextTrack('subtitles', subtitleLabel(track), track.language);
        tt.seen = new Set();
        this.textTracks.set(track.number, tt);
      }
      tt.mode = 'showing';
      this.from = this.cursor = Math.max(0, this.video.currentTime - 20);
      this.fetch();
    }

    async fetch() {
      const track = this.track;
      if (!track || this.fetching || this.cursor - this.video.currentTime > 60) return;
      this.fetching = true;
      const generation = this.generation;
      const from = this.cursor;
      const to = from + 30;
      try {
        const packets = await this.media.window(from, to, [track.number]);
        if (generation !== this.generation) return;
        const tt = this.textTracks.get(track.number);
        for (const p of packets) {
          if (p.track !== track.number) continue;
          const text = cueText(track, p.data);
          const end = p.time + (p.duration || 3);
          const key = `${p.time.toFixed(3)}|${text}`;
          if (!text || tt.seen.has(key)) continue;
          tt.seen.add(key);
          tt.addCue(new VTTCue(p.time, end, text));
        }
        this.cursor = to;
      } catch {
        // Retried on the next tick.
      } finally {
        if (generation === this.generation) this.fetching = false;
      }
    }

    destroy() {
      this.generation++;
      clearInterval(this.timer);
      this.video.removeEventListener('seeking', this.onSeeking);
      for (const tt of this.textTracks.values()) tt.mode = 'disabled';
    }
  }

  // ------------------------------------------------------------ controller

  /**
   * Reads the track list of an MKV and sets up audio and subtitles for `video`.
   * Returns null for files with nothing to add (single, playable audio track and no subtitles).
   */
  async function attach(video, media, onChange) {
    const info = await media.info();
    const audioTracks = info.tracks.filter((tr) => tr.type === 'audio' && tr.enabled !== false);
    const subtitleTracks = info.tracks.filter((tr) => tr.type === 'subtitle' && tr.enabled !== false);
    const first = audioTracks.find((tr) => tr.default) || audioTracks[0];
    const needsEngine = audioTracks.length > 1 || (first && !(audioCodec(first.codecId) || {}).native);
    if (!needsEngine && !subtitleTracks.length) return null;

    const controller = {
      info,
      audioTracks,
      subtitleTracks,
      audio: needsEngine ? new AudioEngine(video, media, info, onChange) : null,
      subtitles: subtitleTracks.length ? new SubtitleEngine(video, media) : null,
      audioTrack: null,
      subtitleTrack: null,
      setAudio(number) {
        if (!this.audio) return;
        this.audioTrack = audioTracks.find((tr) => tr.number === number) || null;
        this.audio.setTrack(this.audioTrack);
        onChange();
      },
      setSubtitle(number) {
        if (!this.subtitles) return;
        const track = subtitleTracks.find((tr) => tr.number === number && isTextSubtitle(tr.codecId)) || null;
        this.subtitleTrack = track;
        this.subtitles.setTrack(track);
        onChange();
      },
      status() {
        if (!this.audio || !this.audioTrack) return '';
        if (this.audio.error) return t('audio_unsupported', { codec: (audioCodec(this.audioTrack.codecId) || {}).label || this.audioTrack.codecId });
        return '';
      },
      destroy() {
        if (this.audio) this.audio.destroy();
        if (this.subtitles) this.subtitles.destroy();
      },
    };
    if (needsEngine && first) controller.setAudio(first.number);
    // Forced subtitles (foreign-language lines) in the reader's language are shown by default.
    const forced = subtitleTracks.find((tr) => tr.forced && isTextSubtitle(tr.codecId)
      && languageName(tr.language) === languageName(window.I18N.lang));
    if (forced) controller.setSubtitle(forced.number);
    return controller;
  }

  window.GhostMedia = { videoCodecLabel, attach, audioContext, LocalMedia, RemoteMedia, audioLabel, subtitleLabel, isTextSubtitle };
})();
