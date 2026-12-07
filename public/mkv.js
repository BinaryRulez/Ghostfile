'use strict';

// Minimal Matroska / WebM reader: track list and packets of chosen tracks in a
// time window. Runs where the file is (the sender's browser, or Node for tests),
// so a viewer can get one audio or subtitle track without downloading the rest.
(function (root) {
  const ID = {
    EBML: 0x1a45dfa3,
    Segment: 0x18538067,
    Info: 0x1549a966,
    TimestampScale: 0x2ad7b1,
    Duration: 0x4489,
    Tracks: 0x1654ae6b,
    TrackEntry: 0xae,
    TrackNumber: 0xd7,
    TrackType: 0x83,
    FlagEnabled: 0xb9,
    FlagDefault: 0x88,
    FlagForced: 0x55aa,
    CodecID: 0x86,
    CodecPrivate: 0x63a2,
    Language: 0x22b59c,
    LanguageBCP47: 0x22b59d,
    Name: 0x536e,
    Audio: 0xe1,
    SamplingFrequency: 0xb5,
    OutputSamplingFrequency: 0x78b5,
    Channels: 0x9f,
    ContentEncodings: 0x6d80,
    ContentEncoding: 0x6240,
    ContentCompression: 0x5034,
    ContentCompAlgo: 0x4254,
    ContentCompSettings: 0x4255,
    ContentEncryption: 0x5035,
    Cluster: 0x1f43b675,
    Timestamp: 0xe7,
    SimpleBlock: 0xa3,
    BlockGroup: 0xa0,
    Block: 0xa1,
    BlockDuration: 0x9b,
  };
  const TRACK_TYPES = { 1: 'video', 2: 'audio', 17: 'subtitle' };
  const UNKNOWN = -1;

  // ---- EBML primitives

  function readId(buf, pos) {
    const first = buf[pos];
    if (first === undefined) return null;
    let length = 1;
    while (length <= 4 && !(first & (0x80 >> (length - 1)))) length++;
    if (length > 4 || pos + length > buf.length) return null;
    let value = 0;
    for (let i = 0; i < length; i++) value = value * 256 + buf[pos + i];
    return { value, length };
  }

  function readSize(buf, pos) {
    const first = buf[pos];
    if (first === undefined) return null;
    let length = 1;
    while (length <= 8 && !(first & (0x80 >> (length - 1)))) length++;
    if (length > 8 || pos + length > buf.length) return null;
    let value = first & (0xff >> length);
    let allOnes = value === (0xff >> length);
    for (let i = 1; i < length; i++) {
      value = value * 256 + buf[pos + i];
      if (buf[pos + i] !== 0xff) allOnes = false;
    }
    return { value: allOnes ? UNKNOWN : value, length };
  }

  function readHeader(buf, pos) {
    const id = readId(buf, pos);
    if (!id) return null;
    const size = readSize(buf, pos + id.length);
    if (!size) return null;
    return { id: id.value, size: size.value, headerLength: id.length + size.length, dataStart: pos + id.length + size.length };
  }

  function readUint(buf, start, size) {
    let v = 0;
    for (let i = 0; i < size; i++) v = v * 256 + buf[start + i];
    return v;
  }

  function readFloat(buf, start, size) {
    const view = new DataView(buf.buffer, buf.byteOffset + start, size);
    return size === 4 ? view.getFloat32(0) : size === 8 ? view.getFloat64(0) : 0;
  }

  function readString(buf, start, size) {
    let end = start + size;
    while (end > start && buf[end - 1] === 0) end--;
    return new TextDecoder().decode(buf.subarray(start, end));
  }

  // Iterates the children of [start, end) in buf.
  function* children(buf, start, end) {
    let pos = start;
    while (pos < end) {
      const h = readHeader(buf, pos);
      if (!h || h.size === UNKNOWN) return;
      yield h;
      pos = h.dataStart + h.size;
    }
  }

  // ---- track header

  function parseTrack(buf, start, end) {
    const t = {
      number: 0, type: 'other', codecId: '', codecPrivate: null, language: 'eng', name: '',
      default: true, forced: false, enabled: true, sampleRate: 0, channels: 0, compression: null,
    };
    let bcp47 = null;
    for (const h of children(buf, start, end)) {
      const s = h.dataStart;
      switch (h.id) {
        case ID.TrackNumber: t.number = readUint(buf, s, h.size); break;
        case ID.TrackType: t.type = TRACK_TYPES[readUint(buf, s, h.size)] || 'other'; break;
        case ID.FlagEnabled: t.enabled = readUint(buf, s, h.size) !== 0; break;
        case ID.FlagDefault: t.default = readUint(buf, s, h.size) !== 0; break;
        case ID.FlagForced: t.forced = readUint(buf, s, h.size) !== 0; break;
        case ID.CodecID: t.codecId = readString(buf, s, h.size); break;
        case ID.CodecPrivate: t.codecPrivate = buf.slice(s, s + h.size); break;
        case ID.Language: t.language = readString(buf, s, h.size); break;
        case ID.LanguageBCP47: bcp47 = readString(buf, s, h.size); break;
        case ID.Name: t.name = readString(buf, s, h.size); break;
        case ID.Audio:
          for (const a of children(buf, s, s + h.size)) {
            if (a.id === ID.SamplingFrequency) t.sampleRate = readFloat(buf, a.dataStart, a.size);
            else if (a.id === ID.OutputSamplingFrequency) t.outputSampleRate = readFloat(buf, a.dataStart, a.size);
            else if (a.id === ID.Channels) t.channels = readUint(buf, a.dataStart, a.size);
          }
          break;
        case ID.ContentEncodings:
          for (const enc of children(buf, s, s + h.size)) {
            if (enc.id !== ID.ContentEncoding) continue;
            for (const c of children(buf, enc.dataStart, enc.dataStart + enc.size)) {
              if (c.id === ID.ContentEncryption) t.encrypted = true;
              if (c.id !== ID.ContentCompression) continue;
              const comp = { algo: 0, settings: null };
              for (const x of children(buf, c.dataStart, c.dataStart + c.size)) {
                if (x.id === ID.ContentCompAlgo) comp.algo = readUint(buf, x.dataStart, x.size);
                if (x.id === ID.ContentCompSettings) comp.settings = buf.slice(x.dataStart, x.dataStart + x.size);
              }
              t.compression = comp;
            }
          }
          break;
        default: break;
      }
    }
    if (bcp47) t.language = bcp47;
    return t;
  }

  // ---- blocks

  function parseBlock(buf, start, size, clusterTime, scale, wanted, duration, out) {
    const tn = readSize(buf, start);
    if (!tn) return;
    const track = tn.value;
    if (!wanted.has(track)) return;
    let p = start + tn.length;
    const rel = (buf[p] << 24 >> 16) | buf[p + 1]; // signed 16-bit
    const flags = buf[p + 2];
    p += 3;
    const end = start + size;
    const time = ((clusterTime + rel) * scale) / 1e9;
    const frames = [];
    const lacing = flags & 0x06;
    if (lacing === 0) {
      frames.push([p, end]);
    } else {
      const count = buf[p] + 1;
      p++;
      const sizes = [];
      if (lacing === 0x02) { // Xiph
        for (let i = 0; i < count - 1; i++) {
          let s = 0;
          let b;
          do { b = buf[p++]; s += b; } while (b === 255);
          sizes.push(s);
        }
      } else if (lacing === 0x06) { // EBML
        const first = readSize(buf, p);
        p += first.length;
        sizes.push(first.value);
        for (let i = 1; i < count - 1; i++) {
          const d = readSize(buf, p);
          p += d.length;
          const bias = 2 ** (7 * d.length - 1) - 1;
          sizes.push(sizes[i - 1] + (d.value - bias));
        }
      } else { // fixed
        const each = Math.floor((end - p) / count);
        for (let i = 0; i < count - 1; i++) sizes.push(each);
      }
      for (const s of sizes) { frames.push([p, p + s]); p += s; }
      frames.push([p, end]);
    }
    for (const [a, b] of frames) {
      if (b < a || b > end) return;
      out.push({ track, time, duration: duration != null ? (duration * scale) / 1e9 : null, data: buf.subarray(a, b) });
    }
  }

  // ---- reader

  class MkvReader {
    /** @param {Blob} file */
    constructor(file) {
      this.file = file;
      this.size = file.size;
    }

    async read(pos, length) {
      const end = Math.min(this.size, pos + length);
      if (end <= pos) return new Uint8Array(0);
      return new Uint8Array(await this.file.slice(pos, end).arrayBuffer());
    }

    async header(pos) {
      const buf = await this.read(pos, 16);
      const h = readHeader(buf, 0);
      if (!h) return null;
      return { ...h, pos, dataStart: pos + h.headerLength };
    }

    /** Track list and duration. Throws if the file is not Matroska/WebM. */
    info() {
      if (!this.infoPromise) this.infoPromise = this.parseInfo();
      return this.infoPromise;
    }

    async parseInfo() {
      const ebml = await this.header(0);
      if (!ebml || ebml.id !== ID.EBML) throw new Error('not_matroska');
      const segment = await this.header(ebml.dataStart + ebml.size);
      if (!segment || segment.id !== ID.Segment) throw new Error('not_matroska');
      this.segmentStart = segment.dataStart;
      this.segmentEnd = segment.size === UNKNOWN ? this.size : Math.min(this.size, segment.dataStart + segment.size);
      this.scale = 1000000;
      let duration = 0;
      let tracks = [];
      let pos = segment.dataStart;
      while (pos < this.segmentEnd) {
        const h = await this.header(pos);
        if (!h || h.size === UNKNOWN) break;
        if (h.id === ID.Cluster) { this.firstCluster = pos; break; }
        if (h.id === ID.Info || h.id === ID.Tracks) {
          const body = await this.read(h.dataStart, h.size);
          if (h.id === ID.Info) {
            for (const c of children(body, 0, body.length)) {
              if (c.id === ID.TimestampScale) this.scale = readUint(body, c.dataStart, c.size);
              if (c.id === ID.Duration) duration = readFloat(body, c.dataStart, c.size);
            }
          } else {
            for (const c of children(body, 0, body.length)) {
              if (c.id === ID.TrackEntry) tracks.push(parseTrack(body, c.dataStart, c.dataStart + c.size));
            }
          }
        }
        pos = h.dataStart + h.size;
      }
      tracks = tracks.filter((t) => t.number > 0);
      this.tracks = new Map(tracks.map((t) => [t.number, t]));
      return { duration: (duration * this.scale) / 1e9, tracks };
    }

    /** Positions and start times of all clusters, from their headers only. */
    clusters() {
      if (!this.clustersPromise) this.clustersPromise = this.scanClusters();
      return this.clustersPromise;
    }

    async scanClusters() {
      await this.info();
      const list = [];
      let pos = this.firstCluster;
      while (pos !== undefined && pos < this.segmentEnd) {
        const buf = await this.read(pos, 64);
        const h = readHeader(buf, 0);
        if (!h || h.size === UNKNOWN) break;
        if (h.id === ID.Cluster) {
          let time = null;
          for (const c of children(buf, h.headerLength, buf.length)) {
            if (c.dataStart + c.size > buf.length) break;
            if (c.id === ID.Timestamp) { time = readUint(buf, c.dataStart, c.size); break; }
          }
          if (time !== null) list.push({ pos, dataStart: pos + h.headerLength, size: h.size, time });
        }
        pos = pos + h.headerLength + h.size;
      }
      return list;
    }

    /**
     * Frames of the given tracks with from <= time < to (seconds).
     * Returns [{ track, time, duration, data }] in file order.
     */
    async window(from, to, trackNumbers) {
      await this.info();
      const clusters = await this.clusters();
      const wanted = new Set(trackNumbers);
      const fromTs = (from * 1e9) / this.scale;
      const toTs = (to * 1e9) / this.scale;
      // Last cluster starting at or before `from`.
      let lo = 0;
      let hi = clusters.length - 1;
      let first = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (clusters[mid].time <= fromTs) { first = mid; lo = mid + 1; } else hi = mid - 1;
      }
      const out = [];
      for (let i = first; i < clusters.length && clusters[i].time < toTs; i++) {
        const c = clusters[i];
        const buf = await this.read(c.dataStart, c.size);
        const frames = [];
        for (const h of children(buf, 0, buf.length)) {
          if (h.dataStart + h.size > buf.length) break;
          if (h.id === ID.SimpleBlock) {
            parseBlock(buf, h.dataStart, h.size, c.time, this.scale, wanted, null, frames);
          } else if (h.id === ID.BlockGroup) {
            let block = null;
            let duration = null;
            for (const g of children(buf, h.dataStart, h.dataStart + h.size)) {
              if (g.id === ID.Block) block = g;
              else if (g.id === ID.BlockDuration) duration = readUint(buf, g.dataStart, g.size);
            }
            if (block) parseBlock(buf, block.dataStart, block.size, c.time, this.scale, wanted, duration, frames);
          }
        }
        for (const f of frames) {
          if (f.time < from || f.time >= to) continue;
          f.data = await this.decodeContent(f.track, f.data);
          if (f.data) out.push(f);
        }
      }
      return out;
    }

    async decodeContent(trackNumber, data) {
      const comp = this.tracks.get(trackNumber).compression;
      if (!comp) return data.slice();
      if (comp.algo === 3) { // header stripping
        const prefix = comp.settings || new Uint8Array(0);
        const joined = new Uint8Array(prefix.length + data.length);
        joined.set(prefix, 0);
        joined.set(data, prefix.length);
        return joined;
      }
      if (comp.algo === 0 && typeof DecompressionStream === 'function') { // zlib
        const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate'));
        return new Uint8Array(await new Response(stream).arrayBuffer());
      }
      return null;
    }
  }

  const readers = new WeakMap();
  /** One reader per file, so the cluster index is built once. */
  function readerFor(file) {
    let r = readers.get(file);
    if (!r) { r = new MkvReader(file); readers.set(file, r); }
    return r;
  }

  function isMatroskaName(name, mime) {
    return /\.(mkv|webm|mka|mk3d)$/i.test(name || '') || /matroska|webm/i.test(mime || '');
  }

  const api = { MkvReader, readerFor, isMatroskaName };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.GhostMKV = api;
})(typeof self !== 'undefined' ? self : this);
