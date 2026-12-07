'use strict';

// Ghostfile service worker: lets a <video> element play a file that is still on
// another person's computer. The video asks for byte ranges of
//   <app>/ghost-stream/<streamId>/<size>/<mime>
// and this worker forwards each range to the page, which fetches it from the
// sender over WebRTC and pipes the bytes back through a MessageChannel.
// Nothing else is intercepted or cached.

const MAX_RANGE = 1024 * 1024; // bytes per response; the player asks for the next range by itself

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  const match = url.pathname.match(/\/ghost-stream\/([A-Za-z0-9]+)\/(\d+)\/([^/]*)$/);
  if (!match || url.origin !== self.location.origin) return;
  event.respondWith(serve(event, match[1], Number(match[2]), decodeURIComponent(match[3])));
});

async function findClient(event) {
  if (event.clientId) {
    const client = await self.clients.get(event.clientId);
    if (client) return client;
  }
  const all = await self.clients.matchAll({ type: 'window' });
  return all[0] || null;
}

async function serve(event, streamId, size, mime) {
  const client = await findClient(event);
  if (!client || !size) return new Response('', { status: 404 });

  let start = 0;
  let end = size - 1;
  const range = /bytes=(\d*)-(\d*)/.exec(event.request.headers.get('range') || '');
  if (range) {
    if (range[1] === '' && range[2] !== '') {
      start = Math.max(0, size - Number(range[2])); // suffix range: last N bytes
    } else {
      start = Number(range[1] || 0);
      if (range[2] !== '') end = Math.min(end, Number(range[2]));
    }
  }
  if (start >= size || start > end) {
    return new Response('', { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  }
  end = Math.min(end, start + MAX_RANGE - 1);

  const channel = new MessageChannel();
  const port = channel.port1;
  const body = new ReadableStream({
    start(controller) {
      port.onmessage = (e) => {
        const m = e.data;
        if (m instanceof ArrayBuffer) controller.enqueue(new Uint8Array(m));
        else if (m && m.done) { controller.close(); port.close(); }
        else if (m && m.error) { controller.error(new Error(m.error)); port.close(); }
      };
    },
    cancel() {
      port.postMessage({ cancel: true });
      port.close();
    },
  });
  client.postMessage({ type: 'ghost-range', streamId, start, end }, [channel.port2]);

  return new Response(body, {
    status: 206,
    headers: {
      'Content-Type': mime || 'application/octet-stream',
      'Content-Length': String(end - start + 1),
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    },
  });
}
