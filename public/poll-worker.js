'use strict';

// Polling transport for the PHP backend, run in a Web Worker so that browsers
// throttle it less when the tab is in the background (a sender's tab often is).
//
// Main thread -> worker:
//   { type: 'start', api, join }   join = the join message (roomId, nick, clientId, ownerToken)
//   { type: 'send', msg }          a message for the server, same shapes as the WebSocket protocol
//   { type: 'stop' }
// Worker -> main thread:
//   { type: 'message', msg }       a message from the server
//   { type: 'joined', peerId, secret }
//   { type: 'offline' } / { type: 'online' }

const FATAL = ['room_closed', 'kicked', 'room_not_found', 'room_full'];
const FAST_MS = 400; // while a transfer is being set up
const IDLE_MS = 2000;
const FAST_WINDOW_MS = 15000;
const MAX_BATCH = 200;

let config = null;
let peerId = null;
let secret = null;
let outbox = [];
let timer = null;
let inFlight = false;
let fastUntil = 0;
let failures = 0;
let stopped = false;
let joinedOnce = false;
let notFound = 0; // "room not found" answers in a row, after we were in the room

self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'start') {
    config = m;
    join();
  } else if (m.type === 'send') {
    outbox.push(m.msg);
    fastUntil = Date.now() + FAST_WINDOW_MS;
    if (peerId) schedule(0);
  } else if (m.type === 'stop') {
    stop();
  }
};

function stop() {
  stopped = true;
  clearTimeout(timer);
}

async function post(action, body) {
  const res = await fetch(`${config.api}?action=${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
  });
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  return { status: res.status, data };
}

function deliver(messages) {
  for (const msg of messages || []) {
    if (msg.type === 'signal') fastUntil = Date.now() + FAST_WINDOW_MS;
    self.postMessage({ type: 'message', msg });
  }
}

function fatalError(data) {
  // Once in the room, a "not found" is believed only if it repeats: a busy
  // shared host can answer one by mistake while the room is being saved.
  if (data && data.code === 'room_not_found' && joinedOnce && ++notFound < 4) return false;
  if (data && data.type === 'error' && FATAL.includes(data.code)) {
    deliver([data]);
    stop();
    return true;
  }
  return false;
}

function backoff() {
  return Math.min(10000, 500 * 2 ** failures);
}

async function join() {
  if (stopped) return;
  peerId = null;
  try {
    const { status, data } = await post('join', config.join);
    if (status === 200 && data && data.secret) {
      const welcome = data.messages[0];
      peerId = welcome.peerId;
      secret = data.secret;
      failures = 0;
      joinedOnce = true;
      notFound = 0;
      self.postMessage({ type: 'joined', peerId, secret });
      self.postMessage({ type: 'online' });
      deliver(data.messages);
      schedule(0);
      return;
    }
    if (fatalError(data)) return;
  } catch { /* network error */ }
  failures++;
  self.postMessage({ type: 'offline' });
  timer = setTimeout(join, backoff());
}

async function sync() {
  if (inFlight || stopped || !peerId) return;
  inFlight = true;
  const batch = outbox.splice(0, MAX_BATCH);
  let rejoin = false;
  try {
    const { status, data } = await post('sync', { roomId: config.join.roomId, peerId, secret, messages: batch });
    if (status === 200 && data) {
      if (failures) self.postMessage({ type: 'online' });
      failures = 0;
      notFound = 0;
      deliver(data.messages);
    } else if (status === 409) {
      // The server forgot us (tab asleep too long): join again; the page re-announces its files.
      rejoin = true;
    } else if (!fatalError(data)) {
      outbox = batch.concat(outbox);
      failures++;
    }
  } catch {
    outbox = batch.concat(outbox);
    failures++;
    self.postMessage({ type: 'offline' });
  }
  inFlight = false;
  if (rejoin) join();
  else schedule();
}

function schedule(delay) {
  clearTimeout(timer);
  if (stopped) return;
  if (delay === undefined) {
    if (failures) delay = backoff();
    else if (outbox.length) delay = 0;
    else delay = Date.now() < fastUntil ? FAST_MS : IDLE_MS;
  }
  timer = setTimeout(sync, delay);
}
