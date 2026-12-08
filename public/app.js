'use strict';

(function () {
  const { t, apply } = window.I18N;
  const { Receiver, StreamReceiver, SenderPool } = window.GhostTransfer;
  const $ = (id) => document.getElementById(id);

  const LARGE_BLOB_LIMIT = 2 * 1024 * 1024 * 1024;

  // ------------------------------------------------------------ helpers

  function randomId(length = 16) {
    const bytes = crypto.getRandomValues(new Uint8Array(length));
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
  }

  const IS_MAC = /Mac/i.test(navigator.platform || navigator.userAgent || '');

  // On macOS 15+, a browser needs the "Local Network" permission for direct connections.
  function failureText(reason) {
    const text = t(`failed_${reason}`);
    return reason === 'direct' && IS_MAC ? `${text} ${t('mac_local_network')}` : text;
  }

    function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let n = bytes;
    while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
    return `${n.toLocaleString(undefined, { maximumFractionDigits: n < 10 && i > 0 ? 1 : 0 })} ${units[i]}`;
  }

  const formatSpeed = (bps) => `${formatBytes(bps || 0)}/s`;
  const pct = (part, total) => (total > 0 ? Math.floor((part / total) * 100) : 100);

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'text') node.textContent = v;
      else if (k === 'class') node.className = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : v);
    }
    for (const c of [].concat(children)) if (c) node.append(c);
    return node;
  }

  const store = {
    get(key) { try { return localStorage.getItem(key); } catch { return null; } },
    set(key, value) { try { localStorage.setItem(key, value); } catch { /* private mode */ } },
  };

  function clientId() {
    let id = store.get('ghostfile:client');
    if (!id) { id = randomId(16); store.set('ghostfile:client', id); }
    return id;
  }

  function nickname() {
    let nick = store.get('ghostfile:nick');
    if (!nick) {
      const animals = t('animals');
      nick = `${animals[Math.floor(Math.random() * animals.length)]}-${10 + Math.floor(Math.random() * 90)}`;
      store.set('ghostfile:nick', nick);
    }
    return nick;
  }

  function show(sectionId) {
    for (const id of ['home', 'room', 'fatal']) $(id).hidden = id !== sectionId;
  }

  function fatal(code) {
    const known = ['room_not_found', 'room_closed', 'kicked', 'room_full'];
    const key = known.includes(code) ? code : 'room_not_found';
    $('fatal-title').textContent = t(`error_${key}`);
    $('fatal-text').textContent = t(`error_${key}_text`);
    $('me').hidden = true;
    show('fatal');
    state.stopped = true;
    if (state.ws) state.ws.close();
    if (state.worker) state.worker.terminate();
  }

  // ------------------------------------------------------------ backend

  // Two backends serve the same protocol: the Node server (WebSocket) and
  // api.php for plain PHP hosting (HTTP polling). Paths are relative so the
  // site works from a subfolder such as example.com/Ghostfile/.
  let backendPromise = null;
  function backend() {
    if (!backendPromise) {
      backendPromise = (async () => {
        try {
          const res = await fetch('api.php?action=config', { cache: 'no-store' });
          if (res.ok) {
            const config = await res.json();
            if (config.backend === 'php') return { kind: 'php', iceServers: config.iceServers };
          }
        } catch { /* not the PHP backend */ }
        try {
          const res = await fetch('api/config', { cache: 'no-store' });
          const config = await res.json();
          return { kind: 'ws', iceServers: config.iceServers };
        } catch {
          return { kind: 'ws' };
        }
      })();
    }
    return backendPromise;
  }

  function roomUrl(roomId) {
    return new URL(`./?s=${encodeURIComponent(roomId)}`, location.href).href;
  }

  function aliasUrl(alias) {
    return new URL(`./?r=${encodeURIComponent(alias)}`, location.href).href;
  }

  function normalizeAlias(value) {
    const alias = String(value || '').trim().toLowerCase();
    return /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/.test(alias) && !alias.includes('--') ? alias : null;
  }

  /** { valid, available, roomId? } for an alias, from the server. */
  async function lookupAlias(alias) {
    const { kind } = await backend();
    const url = kind === 'php' ? `api.php?action=alias&name=${encodeURIComponent(alias)}` : `api/alias?name=${encodeURIComponent(alias)}`;
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(String(res.status));
    return res.json();
  }

  // ------------------------------------------------------------ home

  function initHome() {
    show('home');
    $('create-room').addEventListener('click', async () => {
      const button = $('create-room');
      button.disabled = true;
      $('home-error').hidden = true;
      try {
        const { kind } = await backend();
        const res = await fetch(kind === 'php' ? 'api.php?action=create' : 'api/rooms', { method: 'POST' });
        if (!res.ok) throw new Error(res.status === 429 ? 'rate_limited' : 'generic');
        const { roomId, ownerToken } = await res.json();
        store.set(`ghostfile:owner:${roomId}`, ownerToken);
        location.assign(roomUrl(roomId));
      } catch (err) {
        $('home-error').textContent = t(err.message === 'rate_limited' ? 'error_rate_limited' : 'error_generic');
        $('home-error').hidden = false;
        button.disabled = false;
      }
    });
  }

  // ------------------------------------------------------------ room state

  const state = {
    roomId: null,
    ws: null,
    peerId: null,
    isOwner: false,
    nick: null,
    peers: new Map(), // peerId -> { peerId, nick, isOwner }
    files: new Map(), // fileId -> { fileId, name, size, mime, ownerPeerId }
    myFiles: new Map(), // fileId -> File
    downloads: new Map(), // fileId -> Receiver (latest)
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    retry: 0,
    stopped: false,
    kind: 'ws',
    worker: null,
    pollAuth: null,
    alias: null,
    player: null, // { file, receiver, blobUrl }
    streamingReady: null, // Promise<boolean>: service worker controls the page
  };

  const senders = new SenderPool({
    iceServers: () => state.iceServers,
    signal: (to, transferId, fileId, data) => wsSend({ type: 'signal', to, transferId, fileId, data }),
    getFile: (fileId) => state.myFiles.get(fileId),
    onUpdate: () => scheduleRender(),
  });

  function wsSend(message) {
    if (state.worker) state.worker.postMessage({ type: 'send', msg: message });
    else if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(message));
  }

  function joinMessage() {
    return {
      type: 'join',
      roomId: state.roomId,
      nick: state.nick,
      clientId: clientId(),
      ownerToken: store.get(`ghostfile:owner:${state.roomId}`) || undefined,
    };
  }

  function connect() {
    if (state.kind === 'php') connectPolling();
    else connectWebSocket();
  }

  function connectPolling() {
    const worker = new Worker('poll-worker.js');
    state.worker = worker;
    worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'message') onServerMessage(m.msg);
      else if (m.type === 'joined') state.pollAuth = { peerId: m.peerId, secret: m.secret };
      else if (m.type === 'offline') setStatus(t('reconnecting'));
      else if (m.type === 'online') setStatus(null);
    };
    worker.postMessage({ type: 'start', api: 'api.php', join: joinMessage() });
    // Tell the server right away when the tab closes, so our files leave the list.
    window.addEventListener('pagehide', () => {
      if (!state.pollAuth || state.stopped) return;
      const body = JSON.stringify({ roomId: state.roomId, ...state.pollAuth });
      navigator.sendBeacon('api.php?action=leave', new Blob([body], { type: 'text/plain' }));
    });
  }

  function connectWebSocket() {
    const wsUrl = new URL('ws', location.href);
    wsUrl.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    wsUrl.search = '';
    const ws = new WebSocket(wsUrl.href);
    state.ws = ws;
    ws.addEventListener('open', () => wsSend(joinMessage()));
    ws.addEventListener('message', (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      onServerMessage(msg);
    });
    ws.addEventListener('close', (e) => {
      if (state.stopped) return;
      if ([4000, 4003, 4004, 4008].includes(e.code)) return; // fatal, handled by the error message
      setStatus(t('reconnecting'));
      const delay = Math.min(10000, 500 * 2 ** state.retry++);
      setTimeout(connectWebSocket, delay);
    });
  }

  function onServerMessage(msg) {
    switch (msg.type) {
      case 'welcome': {
        state.retry = 0;
        setStatus(null);
        state.peerId = msg.peerId;
        state.isOwner = msg.isOwner;
        state.peers = new Map(msg.peers.map((p) => [p.peerId, p]));
        state.files = new Map(msg.files.map((f) => [f.fileId, f]));
        state.alias = msg.alias || null;
        // After a reconnection, announce our files again.
        for (const [fileId, file] of state.myFiles) announce(fileId, file);
        renderShare();
        break;
      }
      case 'alias_changed':
        state.alias = msg.alias;
        if (aliasEditor.saving) aliasEditor.done();
        renderShare();
        break;
      case 'peer_joined':
        state.peers.set(msg.peerId, { peerId: msg.peerId, nick: msg.nick, isOwner: msg.isOwner });
        break;
      case 'peer_left':
        state.peers.delete(msg.peerId);
        for (const [id, f] of state.files) if (f.ownerPeerId === msg.peerId) state.files.delete(id);
        senders.peerLeft(msg.peerId);
        break;
      case 'peer_renamed': {
        const p = state.peers.get(msg.peerId);
        if (p) p.nick = msg.nick;
        break;
      }
      case 'file_added':
        state.files.set(msg.fileId, msg);
        break;
      case 'file_removed':
        state.files.delete(msg.fileId);
        if (state.myFiles.delete(msg.fileId)) senders.fileRemoved(msg.fileId);
        break;
      case 'signal':
        onSignal(msg);
        break;
      case 'error':
        if (['room_not_found', 'room_closed', 'kicked', 'room_full'].includes(msg.code)) fatal(msg.code);
        else if (msg.code === 'alias_taken' || msg.code === 'alias_invalid') aliasEditor.failed(msg.code);
        else console.warn('Ghostfile:', msg.code, msg.message);
        break;
      default:
        break;
    }
    scheduleRender();
  }

  function onSignal(msg) {
    const data = msg.data || {};
    const playing = state.player && state.player.receiver;
    const download = playing && playing.transferId === msg.transferId
      ? playing
      : [...state.downloads.values()].find((d) => d.transferId === msg.transferId);
    if (download) {
      if (download.file.ownerPeerId === msg.from) download.onSignal(data);
      return;
    }
    senders.onSignal(msg.from, msg.transferId, msg.fileId, data);
  }

  // ------------------------------------------------------------ actions

  function announce(fileId, file) {
    wsSend({ type: 'announce', fileId, name: file.name || 'file', size: file.size, mime: file.type || '' });
  }

  function addFiles(fileList) {
    for (const file of fileList) {
      // Folders dropped in some browsers show up as zero-byte entries without a type; skip them.
      if (!file || (file.size === 0 && file.type === '' && !file.name.includes('.'))) continue;
      const fileId = randomId(12);
      state.myFiles.set(fileId, file);
      announce(fileId, file);
    }
  }

  async function download(file) {
    const previous = state.downloads.get(file.fileId);
    if (previous && !previous.isFinished()) return;

    // Ask for the destination first: the save dialog needs the click's user activation.
    let writable = null;
    let warning = null;
    if (typeof window.showSaveFilePicker === 'function') {
      try {
        const handle = await window.showSaveFilePicker({ suggestedName: file.name });
        writable = await handle.createWritable();
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        writable = null;
      }
    }
    if (!writable && file.size > LARGE_BLOB_LIMIT) warning = t('big_file_warning');

    const receiver = new Receiver({
      file,
      transferId: randomId(16),
      iceServers: state.iceServers,
      writable,
      signal: (data) => wsSend({ type: 'signal', to: file.ownerPeerId, transferId: receiver.transferId, fileId: file.fileId, data }),
      onUpdate: () => scheduleRender(),
    });
    receiver.warning = warning;
    state.downloads.set(file.fileId, receiver);
    scheduleRender();
    try {
      await receiver.start();
    } catch {
      receiver.fail('direct');
    }
  }

  // ------------------------------------------------------------ video player

  const VIDEO_EXTENSIONS = /\.(mp4|m4v|webm|mov|mkv|ogv)$/i;
  function isVideo(file) {
    return (file.mime || '').startsWith('video/') || VIDEO_EXTENSIONS.test(file.name || '');
  }

  // Playing while the file is still on the sender's computer needs the service
  // worker (HTTPS or localhost). Without it, the video is loaded whole first.
  function setupStreaming() {
    if (!('serviceWorker' in navigator) || !window.isSecureContext) return Promise.resolve(false);
    navigator.serviceWorker.addEventListener('message', (e) => {
      const m = e.data;
      if (!m || m.type !== 'ghost-range' || !e.ports[0]) return;
      const receiver = state.player && state.player.receiver;
      if (receiver && receiver.streamId === m.streamId) receiver.request(m.start, m.end, e.ports[0]);
      else e.ports[0].postMessage({ error: 'gone' });
    });
    // Never wait more than 5 s: a blocked or stuck registration means "no streaming".
    const ready = navigator.serviceWorker.register('sw.js').then(() => {
      if (navigator.serviceWorker.controller) return true;
      return new Promise((resolve) => {
        navigator.serviceWorker.addEventListener('controllerchange', () => resolve(true));
      });
    }).catch(() => false);
    const timeout = new Promise((resolve) => setTimeout(() => resolve(false), 5000));
    return Promise.race([ready, timeout]).then((ok) => ok && !!navigator.serviceWorker.controller);
  }

  // A fresh <video> for each file: text tracks and audio routing belong to one element.
  function freshVideo() {
    const old = $('player-video');
    const video = document.createElement('video');
    video.id = 'player-video';
    video.controls = true;
    video.playsInline = true;
    old.replaceWith(video);
    return video;
  }

  function fillTrackMenus(player) {
    const c = player.media;
    const box = $('player-tracks');
    if (!c) { box.hidden = true; return; }
    const audio = $('audio-track');
    const subs = $('subtitle-track');
    audio.replaceChildren(...c.audioTracks.map((tr) => el('option', { value: tr.number, text: window.GhostMedia.audioLabel(tr) })));
    audio.value = c.audioTrack ? String(c.audioTrack.number) : '';
    audio.disabled = !c.audio || c.audioTracks.length < 2;
    audio.parentElement.hidden = !c.audioTracks.length;
    subs.replaceChildren(
      el('option', { value: '', text: t('subtitles_off') }),
      ...c.subtitleTracks.map((tr) => el('option', {
        value: tr.number,
        text: window.GhostMedia.subtitleLabel(tr),
        disabled: !window.GhostMedia.isTextSubtitle(tr.codecId),
      })),
    );
    subs.value = c.subtitleTrack ? String(c.subtitleTrack.number) : '';
    subs.parentElement.hidden = !c.subtitleTracks.length;
    audio.onchange = () => c.setAudio(Number(audio.value));
    subs.onchange = () => c.setSubtitle(subs.value ? Number(subs.value) : null);
    box.hidden = false;
  }

  // Audio track choice, AC-3/DTS decoding and subtitles for MKV files.
  async function attachMedia(player, video, source) {
    if (!window.GhostMKV.isMatroskaName(player.file.name, player.file.mime)) return;
    player.tracksLoading = true;
    scheduleRender();
    try {
      player.videoCodec = window.GhostMedia.videoCodecLabel(await source.info());
      if (player.error && video.error) video.onerror(); // refresh the message with the codec
    } catch { /* not readable as MKV */ }
    try {
      const controller = await window.GhostMedia.attach(video, source, () => scheduleRender());
      if (state.player !== player) { if (controller) controller.destroy(); return; }
      player.media = controller;
    } catch (err) {
      console.warn('Ghostfile: cannot read the tracks', err);
    }
    player.tracksLoading = false;
    fillTrackMenus(player);
    scheduleRender();
  }

  function closePlayer() {
    const p = state.player;
    if (!p) return;
    state.player = null;
    if (p.media) p.media.destroy();
    $('player-tracks').hidden = true;
    const video = $('player-video');
    video.pause();
    video.removeAttribute('src');
    video.load();
    if (p.receiver) {
      if (p.receiver.stop) p.receiver.stop();
      else p.receiver.cancel();
    }
    if (p.blobUrl) URL.revokeObjectURL(p.blobUrl);
    $('player').hidden = true;
  }

  async function watch(file) {
    closePlayer();
    // Start audio now, inside the click: browsers refuse it later.
    if (window.GhostMKV.isMatroskaName(file.name, file.mime)) {
      try { window.GhostMedia.audioContext(); } catch { /* no Web Audio */ }
    }
    const player = { file, receiver: null, blobUrl: null, error: null, media: null };
    state.player = player;
    $('player').hidden = false;
    $('player-title').textContent = file.name;
    $('player').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    const video = freshVideo();
    video.onerror = () => {
      if (state.player !== player || !video.getAttribute('src')) return;
      const code = video.error ? video.error.code : 0;
      if (code === 3 || code === 4) {
        player.error = player.videoCodec
          ? t('video_codec_unsupported', { codec: player.videoCodec })
          : t('video_unsupported');
      } else {
        player.error = t('video_load_failed');
      }
      scheduleRender();
    };

    const local = state.myFiles.get(file.fileId);
    if (local) {
      player.blobUrl = URL.createObjectURL(local);
      video.src = player.blobUrl;
      video.play().catch(() => {});
      scheduleRender();
      attachMedia(player, video, new window.GhostMedia.LocalMedia(local));
      return;
    }

    const streaming = await state.streamingReady;
    if (state.player !== player) return;
    const common = {
      file,
      transferId: randomId(16),
      iceServers: state.iceServers,
      signal: (data) => wsSend({ type: 'signal', to: file.ownerPeerId, transferId: player.receiver.transferId, fileId: file.fileId, data }),
      onUpdate: () => scheduleRender(),
    };
    if (streaming) {
      player.receiver = new StreamReceiver(common);
      player.receiver.streamId = randomId(12);
      video.src = new URL(
        `ghost-stream/${player.receiver.streamId}/${file.size}/${encodeURIComponent(file.mime || 'video/mp4')}`,
        location.href,
      ).href;
    } else {
      player.receiver = new Receiver({
        ...common,
        writable: null,
        onBlob: (blob) => {
          if (state.player !== player) return;
          player.blobUrl = URL.createObjectURL(blob);
          video.src = player.blobUrl;
          video.play().catch(() => {});
          attachMedia(player, video, new window.GhostMedia.LocalMedia(blob));
        },
      });
      if (file.size > LARGE_BLOB_LIMIT) player.error = t('big_file_warning');
    }
    scheduleRender();
    try {
      await player.receiver.start();
      if (streaming) {
        video.play().catch(() => {});
        attachMedia(player, video, new window.GhostMedia.RemoteMedia(player.receiver));
      }
    } catch {
      player.receiver.fail('direct');
    }
  }

  function renderPlayer() {
    const p = state.player;
    if (!p) return;
    const r = p.receiver;
    const nick = peerNick(p.file.ownerPeerId);
    let text = '';
    const mediaStatus = p.media && p.media.status();
    if (p.error) text = p.error;
    else if (mediaStatus) text = mediaStatus;
    else if (!r) text = state.myFiles.has(p.file.fileId) ? t('player_local') : t('player_connecting', { nick });
    else if (r.state === 'failed') text = failureText(r.reason);
    else if (r.state === 'queued') text = t('player_queued', { nick });
    else if (r.state === 'connecting') text = t('player_connecting', { nick });
    else if (r.state === 'streaming') text = t('player_streaming', { nick, speed: formatSpeed(r.bytesPerSecond) });
    else if (r.state === 'receiving') text = t('player_loading', { pct: pct(r.received, p.file.size) });
    if (!text && p.tracksLoading) text = t('tracks_loading');
    $('player-status').textContent = text;
    $('player-status').className = (r && r.state === 'failed') || p.error || mediaStatus ? 'error small' : 'muted small';
  }

  function removeFile(file) {
    if (file.ownerPeerId === state.peerId) {
      state.myFiles.delete(file.fileId);
      senders.fileRemoved(file.fileId);
      wsSend({ type: 'unannounce', fileId: file.fileId });
    } else if (state.isOwner) {
      wsSend({ type: 'remove_file', fileId: file.fileId });
    }
  }

  // ------------------------------------------------------------ rendering

  let renderPending = false;
  function scheduleRender() {
    if (renderPending) return;
    renderPending = true;
    requestAnimationFrame(() => {
      renderPending = false;
      render();
    });
  }

  function setStatus(text) {
    $('status').hidden = !text;
    $('status').textContent = text || '';
  }

  function renderShare() {
    $('room-link').value = roomUrl(state.roomId);
    $('alias-line').hidden = !state.alias;
    if (state.alias) $('alias-link').value = aliasUrl(state.alias);
    $('edit-alias').hidden = !state.isOwner || !$('alias-editor').hidden;
    $('owner-note').hidden = !state.isOwner;
    $('guest-note').hidden = state.isOwner;
    $('close-room').hidden = !state.isOwner;
  }

  function peerNick(peerId) {
    const p = state.peers.get(peerId);
    return p ? p.nick : t('unknown');
  }

  function progressBar(value) {
    return el('div', { class: 'progress' }, el('div', { class: 'bar', style: `width:${Math.min(100, value)}%` }));
  }

  function downloadStatus(d) {
    if (!d) return null;
    const box = el('div', { class: `transfer ${d.state}` });
    switch (d.state) {
      case 'connecting':
        box.append(el('span', { text: t('connecting') }), progressBar(0));
        break;
      case 'queued':
        box.append(el('span', { text: t('queued') }), progressBar(0));
        break;
      case 'receiving':
      case 'saving':
        box.append(
          el('span', { text: t('receiving', { pct: pct(d.received, d.file.size), speed: formatSpeed(d.bytesPerSecond) }) }),
          progressBar(pct(d.received, d.file.size)),
        );
        break;
      case 'done':
        box.append(el('span', { class: 'ok', text: `✓ ${t('saved')}` }));
        break;
      case 'failed':
        if (d.reason === 'cancelled') return null;
        box.append(el('span', { class: 'error', text: failureText(d.reason) }));
        break;
      default:
        break;
    }
    if (d.warning && !d.isFinished()) box.append(el('p', { class: 'warning small', text: d.warning }));
    return box;
  }

  function uploadStatuses(fileId) {
    const items = [];
    for (const s of senders.transfers.values()) {
      if (s.fileId !== fileId) continue;
      const nick = peerNick(s.peerId);
      if (s.streaming && !s.isFinished()) {
        items.push(el('div', { class: 'transfer sending' }, el('span', { text: `▶ ${t('watching', { nick })}` })));
        continue;
      }
      if (s.streaming) continue;
      if (s.state === 'queued') items.push(el('div', { class: 'transfer queued' }, el('span', { text: t('sending_queued', { nick }) })));
      else if (s.state === 'connecting' || s.state === 'sending') {
        items.push(el('div', { class: 'transfer sending' }, [
          el('span', { text: t('sending', { nick, pct: pct(s.sent, s.file.size), speed: formatSpeed(s.bytesPerSecond) }) }),
          progressBar(pct(s.sent, s.file.size)),
        ]));
      } else if (s.state === 'done') {
        items.push(el('div', { class: 'transfer done' }, el('span', { class: 'ok', text: `✓ ${t('sent', { nick })}` })));
      }
    }
    return items;
  }

  function renderFiles() {
    const list = $('file-list');
    list.replaceChildren();
    const files = [...state.files.values()];
    if (!files.length) {
      list.append(el('li', { class: 'empty muted', text: t('no_files') }));
      return;
    }
    for (const file of files) {
      const mine = file.ownerPeerId === state.peerId;
      const d = state.downloads.get(file.fileId);
      const busy = d && !d.isFinished();
      const actions = el('div', { class: 'actions' });
      if (isVideo(file)) {
        actions.append(el('button', { type: 'button', text: t('watch'), 'data-watch': file.fileId, 'data-name': file.name, onclick: () => watch(file) }));
      }
      if (!mine) {
        if (busy) actions.append(el('button', { type: 'button', text: t('cancel'), onclick: () => d.cancel() }));
        else actions.append(el('button', { type: 'button', class: 'primary', text: t('download'), 'data-file': file.fileId, onclick: () => download(file) }));
      }
      if (mine || state.isOwner) actions.append(el('button', { type: 'button', class: 'ghost', text: t('remove'), onclick: () => removeFile(file) }));

      list.append(el('li', { class: 'file' }, [
        el('div', { class: 'file-main' }, [
          el('div', { class: 'file-name', text: file.name, title: file.name }),
          el('div', { class: 'file-meta muted small' }, [
            el('span', { text: formatBytes(file.size) }),
            el('span', { text: '·' }),
            el('span', { text: mine ? t('shared_by_you') : t('shared_by', { nick: peerNick(file.ownerPeerId) }) }),
            el('span', { class: 'online', title: t('online') }, el('span', { class: 'dot' })),
          ]),
          downloadStatus(d),
          ...(mine ? uploadStatuses(file.fileId) : []),
        ]),
        actions,
      ]));
    }
  }

  function renderPeers() {
    const list = $('peer-list');
    list.replaceChildren();
    const peers = [...state.peers.values()].sort((a, b) => (b.isOwner - a.isOwner) || a.nick.localeCompare(b.nick));
    $('peer-count').textContent = String(peers.length);
    for (const p of peers) {
      const me = p.peerId === state.peerId;
      list.append(el('li', { class: 'peer' }, [
        el('span', { class: 'dot' }),
        el('span', { class: 'peer-nick', text: p.nick }),
        me ? el('span', { class: 'tag', text: t('you') }) : null,
        p.isOwner ? el('span', { class: 'tag owner', text: t('owner') }) : null,
        state.isOwner && !me ? el('button', { type: 'button', class: 'ghost small', text: t('kick'), onclick: () => wsSend({ type: 'kick', peerId: p.peerId }) }) : null,
      ]));
    }
  }

  function render() {
    if (state.stopped) return;
    $('nick-button').textContent = state.nick;
    renderFiles();
    renderPeers();
    renderPlayer();
  }

  // ------------------------------------------------------------ alias editor

  // The owner picks a new short link; availability is checked while typing.
  const aliasEditor = {
    timer: null,
    seq: 0,
    saving: false,
    open() {
      $('alias-prefix').textContent = aliasUrl('').replace(/^https?:\/\//, '');
      $('alias-input').value = state.alias || '';
      $('alias-editor').hidden = false;
      $('edit-alias').hidden = true;
      this.status('', '');
      $('alias-save').disabled = true;
      $('alias-input').focus();
      $('alias-input').select();
    },
    close() {
      clearTimeout(this.timer);
      this.saving = false;
      $('alias-editor').hidden = true;
      renderShare();
    },
    status(text, kind) {
      $('alias-status').textContent = text;
      $('alias-status').className = `small ${kind || 'muted'}`;
    },
    changed() {
      clearTimeout(this.timer);
      $('alias-save').disabled = true;
      const raw = $('alias-input').value;
      const alias = normalizeAlias(raw);
      if (!raw.trim()) return this.status('', '');
      if (!alias) return this.status(t('alias_rules'), 'bad');
      if (alias === state.alias) return this.status(t('alias_current'), 'muted');
      this.status(t('alias_checking'), 'muted');
      const seq = ++this.seq;
      this.timer = setTimeout(async () => {
        try {
          const r = await lookupAlias(alias);
          if (seq !== this.seq) return;
          if (r.available) {
            this.status(t('alias_available'), 'ok');
            $('alias-save').disabled = false;
          } else {
            this.status(r.roomId === state.roomId ? t('alias_current') : t('alias_taken'), r.roomId === state.roomId ? 'muted' : 'bad');
          }
        } catch {
          if (seq === this.seq) this.status(t('alias_check_failed'), 'bad');
        }
      }, 300);
    },
    save() {
      const alias = normalizeAlias($('alias-input').value);
      if (!alias || $('alias-save').disabled) return;
      this.saving = true;
      $('alias-save').disabled = true;
      wsSend({ type: 'set_alias', alias });
    },
    done() {
      this.close();
      setStatus(null);
      $('alias-link').classList.add('flash');
      setTimeout(() => $('alias-link').classList.remove('flash'), 1200);
    },
    failed(code) {
      this.saving = false;
      if ($('alias-editor').hidden) return;
      this.status(code === 'alias_taken' ? t('alias_taken') : t('alias_rules'), 'bad');
    },
  };

  // ------------------------------------------------------------ room setup

  function initNickEditor() {
    const button = $('nick-button');
    const input = $('nick-input');
    button.addEventListener('click', () => {
      input.value = state.nick;
      button.hidden = true;
      input.hidden = false;
      input.focus();
      input.select();
    });
    const commit = (save) => {
      if (input.hidden) return;
      const value = input.value.trim().slice(0, 32);
      if (save && value && value !== state.nick) {
        state.nick = value;
        store.set('ghostfile:nick', value);
        wsSend({ type: 'rename', nick: value });
      }
      input.hidden = true;
      button.hidden = false;
      render();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') commit(true);
      if (e.key === 'Escape') commit(false);
    });
    input.addEventListener('blur', () => commit(true));
  }

  function initDragAndDrop() {
    const overlay = $('drop-overlay');
    let depth = 0;
    const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
    window.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth++;
      overlay.hidden = false;
    });
    window.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    window.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) overlay.hidden = true;
    });
    window.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      overlay.hidden = true;
      addFiles(e.dataTransfer.files);
    });
    $('dropzone').addEventListener('click', () => $('file-input').click());
    $('add-files').addEventListener('click', () => $('file-input').click());
    $('file-input').addEventListener('change', (e) => {
      addFiles(e.target.files);
      e.target.value = '';
    });
  }

  async function initRoom(roomId) {
    state.roomId = roomId;
    state.nick = nickname();
    show('room');
    $('me').hidden = false;
    renderShare();
    render();
    initNickEditor();
    initDragAndDrop();
    state.streamingReady = setupStreaming();
    $('player-close').addEventListener('click', closePlayer);

    for (const button of document.querySelectorAll('[data-copy]')) {
      button.addEventListener('click', async () => {
        const input = $(button.dataset.copy);
        try {
          await navigator.clipboard.writeText(input.value);
        } catch {
          input.select();
          document.execCommand('copy');
        }
        button.textContent = t('link_copied');
        setTimeout(() => { button.textContent = t('copy_link'); }, 2000);
      });
    }
    for (const id of ['room-link', 'alias-link']) $(id).addEventListener('focus', (e) => e.target.select());
    $('edit-alias').addEventListener('click', () => aliasEditor.open());
    $('alias-cancel').addEventListener('click', () => aliasEditor.close());
    $('alias-save').addEventListener('click', () => aliasEditor.save());
    $('alias-input').addEventListener('input', () => aliasEditor.changed());
    $('alias-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') aliasEditor.save();
      if (e.key === 'Escape') aliasEditor.close();
    });
    $('close-room').addEventListener('click', () => {
      if (window.confirm(t('close_room_confirm'))) wsSend({ type: 'close_room' });
    });
    window.addEventListener('beforeunload', (e) => {
      if (senders.hasActive()) {
        e.preventDefault();
        e.returnValue = t('sending_warning');
      }
    });

    const { kind, iceServers } = await backend();
    state.kind = kind;
    if (Array.isArray(iceServers)) state.iceServers = iceServers;
    connect();
  }

  // ------------------------------------------------------------ boot

  apply(document);
  const params = new URLSearchParams(location.search);
  const roomParam = params.get('s');
  const aliasParam = params.get('r');
  const legacy = location.pathname.match(/\/s\/([A-Za-z0-9]{1,40})\/?$/);
  const roomId = roomParam || (legacy && legacy[1]);
  if (roomId && /^[A-Za-z0-9]{1,40}$/.test(roomId)) {
    initRoom(roomId);
  } else if (aliasParam) {
    // Short link: find the room it points to.
    const alias = normalizeAlias(aliasParam);
    (alias ? lookupAlias(alias) : Promise.resolve({}))
      .then((r) => (r.roomId ? initRoom(r.roomId) : fatal('room_not_found')))
      .catch(() => fatal('room_not_found'));
  } else {
    initHome();
  }

  // Exposed for automated tests only.
  window.__ghostfile = { state, senders };
})();
