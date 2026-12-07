'use strict';

// WebRTC file transfer, one RTCPeerConnection per download.
//
// The receiver creates the connection and the data channel and sends the offer.
// The sender answers, sends a JSON header, then the file in 64 KiB chunks with
// flow control on bufferedAmount. The receiver sends "done" once every byte has
// been written, and both sides close.
//
// Signaling messages (the `data` field of a `signal` message) are one of:
//   { sdp }        offer or answer
//   { candidate }  ICE candidate
//   { queued }     sender is busy, the offer waits in its queue
//   { error }      sender refuses ("gone")
//   { cancel }     receiver gave up
(function () {
  const CHUNK_SIZE = 64 * 1024;
  const HIGH_WATER = 1024 * 1024;
  const LOW_WATER = 256 * 1024;
  const CONNECT_TIMEOUT_MS = 25 * 1000;
  const MAX_ACTIVE_SENDS = 3;

  // Media packets travel as one binary blob: per packet a 22-byte header
  // (track u16, time f64, duration f64 or NaN, length u32) then the data.
  function packPackets(packets) {
    let total = 0;
    for (const p of packets) total += 22 + p.data.length;
    const out = new Uint8Array(total);
    const view = new DataView(out.buffer);
    let o = 0;
    for (const p of packets) {
      view.setUint16(o, p.track);
      view.setFloat64(o + 2, p.time);
      view.setFloat64(o + 10, p.duration == null ? NaN : p.duration);
      view.setUint32(o + 18, p.data.length);
      out.set(p.data, o + 22);
      o += 22 + p.data.length;
    }
    return out;
  }

  function unpackPackets(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const packets = [];
    let o = 0;
    while (o + 22 <= bytes.length) {
      const length = view.getUint32(o + 18);
      const duration = view.getFloat64(o + 10);
      packets.push({
        track: view.getUint16(o),
        time: view.getFloat64(o + 2),
        duration: Number.isNaN(duration) ? null : duration,
        data: bytes.subarray(o + 22, o + 22 + length),
      });
      o += 22 + length;
    }
    return packets;
  }

  function toBase64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }

  function fromBase64(text) {
    const s = atob(text);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  /** Track list in a form that fits in JSON. */
  function serializeInfo(info) {
    return {
      duration: info.duration,
      tracks: info.tracks.map((t) => ({ ...t, codecPrivate: t.codecPrivate ? toBase64(t.codecPrivate) : null, compression: null })),
    };
  }

  function deserializeInfo(info) {
    return { ...info, tracks: info.tracks.map((t) => ({ ...t, codecPrivate: t.codecPrivate ? fromBase64(t.codecPrivate) : null })) };
  }

  function speedTracker() {
    const samples = [];
    return (bytes) => {
      const now = performance.now();
      samples.push([now, bytes]);
      while (samples.length > 2 && now - samples[0][0] > 3000) samples.shift();
      const [t0, b0] = samples[0];
      return now > t0 ? ((bytes - b0) * 1000) / (now - t0) : 0;
    };
  }

  // ---------------------------------------------------------------- Receiver

  class Receiver {
    /**
     * @param {object} opts
     * @param {object} opts.file        { fileId, name, size, mime, ownerPeerId }
     * @param {string} opts.transferId
     * @param {RTCIceServer[]} opts.iceServers
     * @param {(data: object) => void} opts.signal   sends signaling data to the sender
     * @param {FileSystemWritableFileStream|null} opts.writable  stream to write to, or null to build a Blob
     * @param {(state: object) => void} opts.onUpdate
     */
    constructor(opts) {
      Object.assign(this, opts);
      this.received = 0;
      this.chunks = [];
      this.header = null;
      this.state = 'connecting';
      this.pendingCandidates = [];
      this.remoteSet = false;
      this.writeChain = Promise.resolve();
      this.speed = speedTracker();
    }

    async start() {
      const pc = (this.pc = new RTCPeerConnection({ iceServers: this.iceServers }));
      const dc = (this.dc = pc.createDataChannel(this.label || 'file', { ordered: true }));
      dc.binaryType = 'arraybuffer';
      pc.onicecandidate = (e) => {
        if (e.candidate) this.signal({ candidate: e.candidate.toJSON() });
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed') this.fail(this.header ? 'interrupted' : 'direct');
      };
      dc.onmessage = (e) => this.onMessage(e.data);
      dc.onclose = () => {
        if (['connecting', 'receiving', 'queued', 'streaming'].includes(this.state)) {
          this.fail(this.header ? 'interrupted' : 'direct');
        }
      };
      dc.onopen = () => {
        clearTimeout(this.timer);
        this.onOpen();
      };
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.signal({ sdp: pc.localDescription.toJSON() });
      this.armTimeout();
      this.emit();
    }

    onOpen() {}

    armTimeout() {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        if (!this.dc || this.dc.readyState !== 'open') this.fail('direct');
      }, CONNECT_TIMEOUT_MS);
    }

    async onSignal(data) {
      if (this.isFinished()) return;
      if (data.queued) {
        clearTimeout(this.timer);
        this.state = 'queued';
        this.emit();
        return;
      }
      if (data.error) return this.fail(data.error === 'gone' ? 'gone' : 'interrupted');
      if (data.sdp) {
        if (this.state === 'queued') this.state = 'connecting';
        this.armTimeout();
        await this.pc.setRemoteDescription(data.sdp);
        this.remoteSet = true;
        for (const c of this.pendingCandidates) await this.addCandidate(c);
        this.pendingCandidates = [];
        this.emit();
        return;
      }
      if (data.candidate) {
        if (this.remoteSet) await this.addCandidate(data.candidate);
        else this.pendingCandidates.push(data.candidate);
      }
    }

    async addCandidate(candidate) {
      try { await this.pc.addIceCandidate(candidate); } catch { /* stale candidate, ignore */ }
    }

    onMessage(data) {
      if (this.isFinished()) return;
      if (typeof data === 'string') {
        let msg;
        try { msg = JSON.parse(data); } catch { return; }
        if (msg.error) return this.fail(msg.error === 'read' ? 'read' : 'interrupted');
        if (msg.name !== undefined && !this.header) {
          this.header = msg;
          this.state = 'receiving';
          this.emit();
          if (this.received >= this.file.size) this.finish();
        }
        return;
      }
      const chunk = new Uint8Array(data);
      this.received += chunk.byteLength;
      if (this.writable) {
        const writable = this.writable;
        this.writeChain = this.writeChain.then(() => writable.write(chunk));
        this.writeChain.catch(() => this.fail('write'));
      } else {
        this.chunks.push(chunk);
      }
      this.bytesPerSecond = this.speed(this.received);
      this.emitThrottled();
      if (this.header && this.received >= this.file.size) this.finish();
    }

    async finish() {
      if (this.state !== 'receiving') return;
      this.state = 'saving';
      try {
        if (this.writable) {
          await this.writeChain;
          await this.writable.close();
        } else if (this.onBlob) {
          // Kept in memory for the video player instead of saved.
          const blob = new Blob(this.chunks, { type: this.file.mime || 'application/octet-stream' });
          this.chunks = [];
          this.onBlob(blob);
        } else {
          const blob = new Blob(this.chunks, { type: this.file.mime || 'application/octet-stream' });
          this.chunks = [];
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = this.file.name;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 60 * 1000);
        }
      } catch {
        return this.fail('write');
      }
      try { this.dc.send('done'); } catch { /* sender already gone */ }
      this.state = 'done';
      this.emit();
      setTimeout(() => this.pc.close(), 1000);
    }

    cancel() {
      if (this.isFinished()) return;
      this.signal({ cancel: true });
      this.fail('cancelled');
    }

    fail(reason) {
      if (this.isFinished()) return;
      clearTimeout(this.timer);
      this.state = 'failed';
      this.reason = reason;
      this.chunks = [];
      if (this.writable) this.writable.abort().catch(() => {});
      try { this.pc.close(); } catch { /* already closed */ }
      this.emit();
    }

    isFinished() {
      return this.state === 'done' || this.state === 'failed';
    }

    emitThrottled() {
      const now = performance.now();
      if (!this.lastEmit || now - this.lastEmit > 150) this.emit();
    }

    emit() {
      this.lastEmit = performance.now();
      this.onUpdate(this);
    }
  }

  // ---------------------------------------------------------- StreamReceiver

  // Plays a video while it is still on the sender's computer. Same connection
  // setup as Receiver, but on a "stream" channel: the receiver asks for byte
  // ranges ({ req, start, end }) and the sender answers each one in order with
  // { res } + binary chunks + { done }. { cancel } drops a range.
  class StreamReceiver extends Receiver {
    constructor(opts) {
      super({ ...opts, label: 'stream', writable: null });
      this.requests = new Map(); // id -> { port }
      this.mediaRequests = new Map(); // id -> { resolve, reject, chunks }
      this.pending = [];
      this.current = null;
      this.currentMedia = null;
      this.nextId = 1;
    }

    /** Asks the sender for the track list ({ op: 'info' }) or packets ({ op: 'window', from, to, tracks }). */
    media(params) {
      if (this.isFinished()) return Promise.reject(new Error(this.reason || 'closed'));
      const id = this.nextId++;
      return new Promise((resolve, reject) => {
        this.mediaRequests.set(id, { resolve, reject, chunks: [], params });
        this.send({ media: id, ...params });
      });
    }

    onOpen() {
      this.state = 'streaming';
      for (const m of this.pending) this.dc.send(JSON.stringify(m));
      this.pending = [];
      this.emit();
    }

    send(message) {
      if (this.dc && this.dc.readyState === 'open') this.dc.send(JSON.stringify(message));
      else this.pending.push(message);
    }

    /** Serves bytes start..end (inclusive) into a MessagePort from the service worker. */
    request(start, end, port) {
      if (this.isFinished()) {
        port.postMessage({ error: this.reason || 'closed' });
        return;
      }
      const id = this.nextId++;
      this.requests.set(id, { port });
      port.onmessage = (e) => {
        if (e.data && e.data.cancel && this.requests.delete(id)) this.send({ cancel: id });
      };
      this.send({ req: id, start, end });
    }

    onMessage(data) {
      if (this.isFinished()) return;
      if (typeof data === 'string') {
        let msg;
        try { msg = JSON.parse(data); } catch { return; }
        if (msg.mres !== undefined) {
          const m = this.mediaRequests.get(msg.mres);
          if (!m) return;
          if (msg.error) { this.mediaRequests.delete(msg.mres); m.reject(new Error(msg.error)); }
          else if (msg.info) { this.mediaRequests.delete(msg.mres); m.resolve(deserializeInfo(msg.info)); }
          else this.currentMedia = msg.mres;
          return;
        }
        if (msg.mdone !== undefined) {
          const m = this.mediaRequests.get(msg.mdone);
          this.mediaRequests.delete(msg.mdone);
          this.currentMedia = null;
          if (m) {
            const total = m.chunks.reduce((n, c) => n + c.byteLength, 0);
            const bytes = new Uint8Array(total);
            let o = 0;
            for (const c of m.chunks) { bytes.set(new Uint8Array(c), o); o += c.byteLength; }
            m.resolve(unpackPackets(bytes));
          }
          return;
        }
        if (msg.res !== undefined) this.current = msg.res;
        else if (msg.done !== undefined) {
          const r = this.requests.get(msg.done);
          if (r) r.port.postMessage({ done: true });
          this.requests.delete(msg.done);
          this.current = null;
        } else if (msg.error) {
          this.fail(msg.error === 'read' ? 'read' : 'interrupted');
        }
        return;
      }
      if (this.currentMedia !== null) {
        const m = this.mediaRequests.get(this.currentMedia);
        if (m) m.chunks.push(data);
        return;
      }
      this.received += data.byteLength;
      const r = this.requests.get(this.current);
      if (r) r.port.postMessage(data, [data]);
      this.bytesPerSecond = this.speed(this.received);
      this.emitThrottled();
    }

    rejectMedia(reason) {
      for (const m of this.mediaRequests.values()) m.reject(new Error(reason));
      this.mediaRequests.clear();
    }

    stop() {
      if (this.isFinished()) return;
      this.state = 'done';
      for (const r of this.requests.values()) r.port.postMessage({ error: 'closed' });
      this.requests.clear();
      this.rejectMedia('closed');
      try { this.pc.close(); } catch { /* ignore */ }
      this.emit();
    }

    fail(reason) {
      for (const r of this.requests.values()) r.port.postMessage({ error: reason });
      this.requests.clear();
      this.rejectMedia(reason);
      super.fail(reason);
    }
  }

  // ------------------------------------------------------------------ Sender

  class SenderPool {
    /**
     * @param {object} opts
     * @param {() => RTCIceServer[]} opts.iceServers
     * @param {(to: string, transferId: string, fileId: string, data: object) => void} opts.signal
     * @param {(fileId: string) => File|undefined} opts.getFile
     * @param {(transfer: Sender) => void} opts.onUpdate
     */
    constructor(opts) {
      Object.assign(this, opts);
      this.transfers = new Map(); // transferId -> Sender
      this.queue = [];
    }

    activeCount() {
      let n = 0;
      for (const t of this.transfers.values()) if (t.state === 'connecting' || t.state === 'sending') n++;
      return n;
    }

    hasActive() {
      for (const t of this.transfers.values()) if (!t.isFinished()) return true;
      return false;
    }

    onSignal(from, transferId, fileId, data) {
      let transfer = this.transfers.get(transferId);
      if (transfer && transfer.peerId !== from) return; // someone else's transfer id
      if (!transfer) {
        if (!data.sdp || data.sdp.type !== 'offer') return;
        const file = this.getFile(fileId);
        if (!file) {
          this.signal(from, transferId, fileId, { error: 'gone' });
          return;
        }
        transfer = new Sender({ pool: this, peerId: from, transferId, fileId, file });
        this.transfers.set(transferId, transfer);
        transfer.offer = data.sdp;
        if (this.activeCount() >= MAX_ACTIVE_SENDS) {
          transfer.state = 'queued';
          this.queue.push(transfer);
          this.signal(from, transferId, fileId, { queued: true });
          transfer.emit();
        } else {
          transfer.start();
        }
        return;
      }
      if (data.cancel) return transfer.fail('cancelled');
      if (data.candidate) transfer.onCandidate(data.candidate);
    }

    peerLeft(peerId) {
      for (const t of this.transfers.values()) if (t.peerId === peerId && !t.isFinished()) t.fail('interrupted');
    }

    fileRemoved(fileId) {
      for (const t of [...this.queue]) if (t.fileId === fileId) t.fail('gone', true);
    }

    next() {
      this.queue = this.queue.filter((t) => t.state === 'queued');
      while (this.queue.length && this.activeCount() < MAX_ACTIVE_SENDS) {
        const t = this.queue.shift();
        if (!this.getFile(t.fileId)) { t.fail('gone', true); continue; }
        t.start();
      }
    }
  }

  class Sender {
    constructor(opts) {
      Object.assign(this, opts);
      this.state = 'queued';
      this.pendingCandidates = [];
      this.remoteSet = false;
      this.sent = 0;
      this.speed = speedTracker();
    }

    signal(data) {
      this.pool.signal(this.peerId, this.transferId, this.fileId, data);
    }

    async start() {
      this.state = 'connecting';
      this.emit();
      const pc = (this.pc = new RTCPeerConnection({ iceServers: this.pool.iceServers() }));
      pc.onicecandidate = (e) => {
        if (e.candidate) this.signal({ candidate: e.candidate.toJSON() });
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed') this.fail('interrupted');
      };
      pc.ondatachannel = (e) => {
        if ((e.channel.label !== 'file' && e.channel.label !== 'stream') || this.dc) return;
        this.dc = e.channel;
        this.dc.binaryType = 'arraybuffer';
        this.dc.bufferedAmountLowThreshold = LOW_WATER;
        if (e.channel.label === 'stream') {
          this.streaming = true;
          if (this.dc.readyState === 'open') this.serveStream();
          else this.dc.onopen = () => this.serveStream();
          return;
        }
        this.dc.onmessage = (m) => {
          if (m.data === 'done') this.complete();
        };
        this.dc.onclose = () => {
          if (!this.isFinished()) this.fail('interrupted');
        };
        if (this.dc.readyState === 'open') this.pump();
        else this.dc.onopen = () => this.pump();
      };
      this.timer = setTimeout(() => {
        if (!this.dc || this.dc.readyState !== 'open') this.fail('direct');
      }, CONNECT_TIMEOUT_MS);
      try {
        await pc.setRemoteDescription(this.offer);
        this.remoteSet = true;
        for (const c of this.pendingCandidates) await this.addCandidate(c);
        this.pendingCandidates = [];
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.signal({ sdp: pc.localDescription.toJSON() });
      } catch {
        this.fail('interrupted', true);
      }
    }

    async onCandidate(candidate) {
      if (this.remoteSet) await this.addCandidate(candidate);
      else this.pendingCandidates.push(candidate);
    }

    async addCandidate(candidate) {
      try { await this.pc.addIceCandidate(candidate); } catch { /* ignore */ }
    }

    waitForLowBuffer() {
      return new Promise((resolve) => {
        const dc = this.dc;
        const done = () => {
          dc.removeEventListener('bufferedamountlow', done);
          dc.removeEventListener('close', done);
          resolve();
        };
        dc.addEventListener('bufferedamountlow', done);
        dc.addEventListener('close', done);
      });
    }

    async pump() {
      clearTimeout(this.timer);
      this.state = 'sending';
      this.emit();
      const dc = this.dc;
      const file = this.file;
      dc.send(JSON.stringify({ name: file.name, size: file.size, mime: file.type, chunkSize: CHUNK_SIZE }));
      this.progressTimer = setInterval(() => this.updateProgress(), 200);
      let offset = 0;
      try {
        while (offset < file.size) {
          if (dc.readyState !== 'open' || this.isFinished()) return;
          if (dc.bufferedAmount > HIGH_WATER) {
            await this.waitForLowBuffer();
            continue;
          }
          const buffer = await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer();
          if (dc.readyState !== 'open') return;
          dc.send(buffer);
          offset += buffer.byteLength;
          this.handed = offset;
        }
      } catch {
        try { dc.send(JSON.stringify({ error: 'read' })); } catch { /* ignore */ }
        this.fail('read');
        return;
      }
      this.updateProgress();
    }

    serveStream() {
      clearTimeout(this.timer);
      this.state = 'sending';
      this.queue = [];
      this.served = 0;
      const dc = this.dc;
      dc.onmessage = (m) => {
        if (typeof m.data !== 'string') return;
        let msg;
        try { msg = JSON.parse(m.data); } catch { return; }
        if (msg.req !== undefined || msg.media !== undefined) {
          this.queue.push(msg);
          this.serveLoop();
        } else if (msg.cancel !== undefined) {
          if (this.currentReq === msg.cancel) this.cancelCurrent = true;
          else this.queue = this.queue.filter((q) => q.req !== msg.cancel);
        }
      };
      // The viewer closing the player ends the stream normally.
      dc.onclose = () => this.complete();
      this.emit();
    }

    async serveLoop() {
      if (this.looping) return;
      this.looping = true;
      const dc = this.dc;
      const size = this.file.size;
      try {
        while (this.queue.length && dc.readyState === 'open') {
          const r = this.queue.shift();
          if (r.media !== undefined) {
            await this.serveMedia(r);
            continue;
          }
          this.currentReq = r.req;
          this.cancelCurrent = false;
          const start = Math.max(0, Math.min(Number(r.start) || 0, size));
          const end = Math.min(size - 1, Number(r.end));
          dc.send(JSON.stringify({ res: r.req }));
          let offset = start;
          while (offset <= end && !this.cancelCurrent) {
            if (dc.readyState !== 'open') return;
            if (dc.bufferedAmount > HIGH_WATER) {
              await this.waitForLowBuffer();
              continue;
            }
            const buffer = await this.file.slice(offset, Math.min(offset + CHUNK_SIZE, end + 1)).arrayBuffer();
            if (dc.readyState !== 'open') return;
            dc.send(buffer);
            offset += buffer.byteLength;
            this.served += buffer.byteLength;
          }
          dc.send(JSON.stringify({ done: r.req }));
          this.currentReq = null;
          this.emit();
        }
      } catch {
        try { dc.send(JSON.stringify({ error: 'read' })); } catch { /* ignore */ }
        this.fail('read');
      } finally {
        this.looping = false;
      }
    }

    async serveMedia(r) {
      const dc = this.dc;
      const reader = window.GhostMKV && window.GhostMKV.readerFor(this.file);
      try {
        if (!reader) throw new Error('unsupported');
        if (r.op === 'info') {
          dc.send(JSON.stringify({ mres: r.media, info: serializeInfo(await reader.info()) }));
          return;
        }
        if (r.op !== 'window') throw new Error('bad_request');
        const tracks = Array.isArray(r.tracks) ? r.tracks.map(Number).slice(0, 8) : [];
        const from = Math.max(0, Number(r.from) || 0);
        const to = Math.min(from + 120, Number(r.to) || 0);
        const bytes = packPackets(await reader.window(from, to, tracks));
        dc.send(JSON.stringify({ mres: r.media, bytes: bytes.length }));
        for (let o = 0; o < bytes.length; o += CHUNK_SIZE) {
          if (dc.readyState !== 'open') return;
          if (dc.bufferedAmount > HIGH_WATER) {
            await this.waitForLowBuffer();
            o -= CHUNK_SIZE;
            continue;
          }
          dc.send(bytes.slice(o, o + CHUNK_SIZE));
        }
        dc.send(JSON.stringify({ mdone: r.media }));
      } catch (err) {
        if (dc.readyState === 'open') dc.send(JSON.stringify({ mres: r.media, error: (err && err.message) || 'error' }));
      }
    }

    updateProgress() {
      if (!this.dc || this.isFinished()) return;
      // Bytes handed to the channel minus what is still buffered locally.
      const buffered = this.dc.readyState === 'open' ? this.dc.bufferedAmount : 0;
      this.sent = Math.max(0, Math.min(this.file.size, (this.handed || 0) - buffered));
      this.bytesPerSecond = this.speed(this.sent);
      this.emit();
    }

    complete() {
      if (this.isFinished()) return;
      this.sent = this.file.size;
      this.state = 'done';
      this.cleanup();
      this.emit();
      this.pool.next();
    }

    fail(reason, notify) {
      if (this.isFinished()) return;
      this.state = 'failed';
      this.reason = reason;
      if (notify) this.signal({ error: reason });
      this.cleanup();
      this.emit();
      this.pool.next();
    }

    cleanup() {
      clearTimeout(this.timer);
      clearInterval(this.progressTimer);
      try { if (this.pc) this.pc.close(); } catch { /* ignore */ }
    }

    isFinished() {
      return this.state === 'done' || this.state === 'failed';
    }

    emit() {
      this.pool.onUpdate(this);
    }
  }

  window.GhostTransfer = { Receiver, StreamReceiver, SenderPool, CHUNK_SIZE, MAX_ACTIVE_SENDS, packPackets, unpackPackets };
})();
