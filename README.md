# Ghostfile

Share files browser to browser, in rooms. Nothing is uploaded.

[![CI](https://github.com/BinaryRulez/Ghostfile/actions/workflows/ci.yml/badge.svg)](https://github.com/BinaryRulez/Ghostfile/actions/workflows/ci.yml)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

1. Open the site and click **Create a room**. You are the room's owner.
2. Copy the link and send it to whoever you want. Opening the link puts them in the room, no account needed.
3. Drag and drop a file onto the page. It shows up in the room's list, **but nothing is sent yet**: the file stays on your computer.
4. Anyone in the room can click **Download**. The file then travels directly from your browser to theirs over WebRTC, encrypted, without going through the server.

The server only knows the rooms, who is in them, and the names and sizes of the files announced. It introduces the browsers to each other and never sees a byte of file content.

## What to know

- **Keep your tab open.** A file can only be downloaded while the person who dropped it is still in the room. Closing or reloading the tab removes their files from the list.
- **No relay.** Ghostfile has no TURN relay, so it uses no bandwidth for files. When both people are behind strict firewalls (some corporate or mobile networks), the direct connection fails and the page says so. Trying from another network, such as a phone hotspot, usually works.
- **Big files.** Chrome and Edge ask where to save and write straight to disk, with no size limit. Firefox and Safari build the file in memory before saving it, so the page warns above 2 GB.
- **Speed** depends on the sender's upload bandwidth. A sender serves up to 3 downloads at once; the next ones wait their turn.
- **Room owner** can remove any file, remove a person (that browser cannot come back for 24 hours) and close the room for everyone. Ownership is a secret token saved in the creator's browser.
- Only open files from people you trust: Ghostfile does not scan what you receive.

The interface is in English or French, following the browser's language.

## Run it

Requires [Node.js](https://nodejs.org) 20 or later.

```sh
git clone https://github.com/BinaryRulez/Ghostfile.git
cd Ghostfile
npm ci --omit=dev
npm start
```

Then open <http://localhost:3000>. To try it with two people on one computer, open the room link in a second browser or a private window.

### Settings

All optional, as environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on |
| `HOST` | `0.0.0.0` | Address to listen on (`127.0.0.1` behind a reverse proxy) |
| `TRUST_PROXY` | off | Set to `1` behind a reverse proxy, so rate limits use the visitor's IP from `X-Forwarded-For` |
| `ICE_SERVERS` | Google and Cloudflare STUN | JSON list of [`RTCIceServer`](https://developer.mozilla.org/en-US/docs/Web/API/RTCIceServer) given to browsers. Add a TURN server here later without changing any code |

Example with a TURN relay, if you ever want one:

```sh
ICE_SERVERS='[{"urls":"stun:stun.l.google.com:19302"},{"urls":"turn:turn.example.com:3478","username":"u","credential":"p"}]' npm start
```

## Host it

Ghostfile is a single Node.js process with everything in memory, so run **one instance**. It needs **HTTPS** on the public internet: browsers only allow the clipboard and direct-to-disk saving on secure pages.

### On a small VPS with Caddy (recommended)

Caddy gets and renews the HTTPS certificate automatically and proxies WebSockets out of the box.

1. Point a domain (for example `ghostfile.example.com`) to the server.
2. Run Ghostfile, for example with Docker:

   ```sh
   docker build -t ghostfile .
   docker run -d --name ghostfile --restart unless-stopped \
     -p 127.0.0.1:3000:3000 -e TRUST_PROXY=1 ghostfile
   ```

   or with a systemd service running `npm start` with `HOST=127.0.0.1` and `TRUST_PROXY=1`.
3. `/etc/caddy/Caddyfile`:

   ```
   ghostfile.example.com {
       reverse_proxy 127.0.0.1:3000
   }
   ```

4. `sudo systemctl reload caddy`, then open `https://ghostfile.example.com`.

Bandwidth use is tiny: only the small signaling messages go through the server.

### On a hosting platform

Any platform that runs a Node.js or Docker app with WebSockets works (Render, Fly.io, Railway, a home server behind a tunnel…). Use `npm start` as the start command, set `TRUST_PROXY=1`, and keep a single instance.

### nginx

If you already use nginx, forward the WebSocket upgrade on `/ws`:

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 1h;
}
```

## How it works

```
 Browser A ──── WebSocket ────┐        ┌──── WebSocket ──── Browser B
 (has the file)               │ Server │                 (wants the file)
                              └────────┘
          rooms, people, file names; relays the WebRTC handshake

 Browser A ═══════ WebRTC data channel (DTLS-encrypted) ═══════ Browser B
                         the file itself, 64 KiB chunks
```

- `POST /api/rooms` creates a room and returns `roomId` and a secret `ownerToken` (stored hashed on the server).
- The page connects to `/ws` and exchanges JSON messages: `join`, `welcome`, `peer_joined`, `peer_left`, `announce`, `unannounce`, `file_added`, `file_removed`, `rename`, `signal`, and the owner's `remove_file`, `kick`, `close_room`.
- Each download opens its own `RTCPeerConnection`. The receiver sends an offer through `signal`; the sender answers, then streams the file with back-pressure on `bufferedAmount` (pauses above 1 MiB, resumes below 256 KiB). The receiver confirms with `done`.
- Rooms live in memory and are deleted after 24 hours without anyone in them. Restarting the server clears all rooms.
- Limits: 10 rooms created per hour per IP, 50 messages per second per connection, 100 people per room.

Code layout:

- `server.js`: HTTP server, room state, WebSocket signaling.
- `public/app.js`: the page (home, room, rendering).
- `public/transfer.js`: WebRTC transfer (receiver, sender pool and queue).
- `public/i18n.js`: English and French text.

## Development

```sh
npm ci
npm test            # server tests
npm run test:e2e    # two real Chromium browsers transfer a file through a real server
```

The end-to-end test uses Playwright's Chromium (`npx playwright install chromium` once). CI runs both on every push, builds the Docker image, and publishes a GitHub release when the version in `package.json` changes on `main`.

To release: bump `version` in `package.json`, add a section to `CHANGELOG.md`, push to `main`.

## License

[MIT](LICENSE)
