# Ghostfile

Share files browser to browser, in rooms. Nothing is uploaded.

[![CI](https://github.com/BinaryRulez/Ghostfile/actions/workflows/ci.yml/badge.svg)](https://github.com/BinaryRulez/Ghostfile/actions/workflows/ci.yml)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

1. Open the site and click **Create a room**. You are the room's owner.
2. Copy the link and send it to whoever you want. Opening the link puts them in the room, no account needed.
3. Drag and drop a file onto the page. It shows up in the room's list, **but nothing is sent yet**: the file stays on your computer.
4. Anyone in the room can click **Download**. The file then travels directly from your browser to theirs over WebRTC, encrypted, without going through the server.
5. Videos also get a **Watch** button: they play right away, streamed from your browser while you keep the tab open, and you can skip ahead.

The server only knows the rooms, who is in them, and the names and sizes of the files announced. It introduces the browsers to each other and never sees a byte of file content.

It runs on **basic PHP shared hosting** (drop a folder by FTP, no database) or as a small **Node.js** server.

## What to know

- **Two links per room.** The *full link* (`?s=<random id>`) works like a password. The *short link* (`?r=<alias>`) is an English word by default, easier to say or type; the owner can change it to any free alias. Short links are easier to guess, so prefer the full link for private rooms.
- **Keep your tab open.** A file can only be downloaded while the person who dropped it is still in the room. Closing or reloading the tab removes their files from the list.
- **Mac users**: macOS 15 and later asks each browser for *Local Network* access. Without it, direct connections fail, even on the same network. Turn it on in System Settings › Privacy & Security › Local Network, then restart the browser.
- **No relay.** Ghostfile has no TURN relay, so it uses no bandwidth for files. When both people are behind strict firewalls (some corporate or mobile networks), the direct connection fails and the page says so. Trying from another network, such as a phone hotspot, usually works.
- **Big files.** Chrome and Edge ask where to save and write straight to disk, with no size limit. Firefox and Safari build the file in memory before saving it, so the page warns above 2 GB.
- **MKV films**: the player lists the audio tracks (VF, VO…) and subtitles of MKV files and lets you switch. Sound in AC-3, E-AC-3 (Dolby Digital Plus), DTS or TrueHD, which browsers cannot play, is decoded in the page by FFmpeg compiled to WebAssembly (`vendor/ghost-audio.*`, about 1 MB, loaded only when needed). Only the chosen audio track travels, a few seconds ahead of the picture. Text subtitles (SRT, ASS/SSA, WebVTT) are supported; image subtitles (PGS, VobSub) are not yet.
- **Videos** stream through a small service worker (`sw.js`), which needs HTTPS (or `localhost`). Without it, the video is loaded whole before playing. Playable formats are the browser's own: MP4 (H.264) and WebM everywhere, MKV and MOV in some browsers.
- **Speed** depends on the sender's upload bandwidth. A sender serves up to 3 downloads at once; the next ones wait their turn.
- **Room owner** can remove any file, remove a person (that browser cannot come back for 24 hours) and close the room for everyone. Ownership is a secret token saved in the creator's browser.
- Only open files from people you trust: Ghostfile does not scan what you receive.

The interface is in English or French, following the browser's language.

## Put it on PHP shared hosting (OVH, o2switch, Hostinger…)

Any host with PHP 7.4 or later works, including the smallest plans (the whole thing is under 100 KB). No database, no Node.js, no command line. It works at the root of a site or in a subfolder.

1. Download **`Ghostfile-php.zip`** from the [latest release](https://github.com/BinaryRulez/Ghostfile/releases/latest) and unzip it. You get a `Ghostfile` folder.
2. Upload that folder by FTP into your site's web folder (on OVH: `www/`), so you have `www/Ghostfile/index.html`, `www/Ghostfile/api.php`, and so on. Hidden files must be uploaded too (`.htaccess`, `data/.htaccess`); in FileZilla, *Server › Force showing hidden files*.
3. Open `https://your-site.example/Ghostfile/`. Create a room to check: if it works, you are done.

Notes:

- Use **HTTPS** (on OVH, the free Let's Encrypt certificate in *Web Cloud › Hosting › Multisite*). Saving straight to disk and the copy button only work on secure pages.
- `data/` must be writable by PHP (it is by default on OVH). It holds one small file per room, deleted automatically after 24 hours without anyone inside. Those files cannot be downloaded: `.htaccess` blocks the folder and each file starts with an exit line.
- Settings are optional: copy `config.example.php` to `config.php` and edit it (limits, STUN servers, a TURN relay later).
- To update: upload the new files over the old ones; keep `data/` and `config.php`.
- On shared hosting the browsers poll `api.php` (every 2 s, every 0.4 s while a download starts) instead of keeping a WebSocket open. Starting a download takes a second or two longer than with the Node server; the transfer itself is just as fast since it does not go through the server.

## Run it with Node.js

Requires [Node.js](https://nodejs.org) 20 or later.

```sh
git clone https://github.com/BinaryRulez/Ghostfile.git
cd Ghostfile
npm ci --omit=dev
npm start
```

Then open <http://localhost:3000>. To try the PHP version locally instead: `scripts/build-php.sh && php -S localhost:8000 -t dist`, then open <http://localhost:8000/Ghostfile/>. To try it with two people on one computer, open the room link in a second browser or a private window.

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

## Host the Node.js version

Ghostfile's Node server is a single Node.js process with everything in memory, so run **one instance**. It needs **HTTPS** on the public internet: browsers only allow the clipboard and direct-to-disk saving on secure pages.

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

- Creating a room returns `roomId`, a secret `ownerToken` (stored hashed on the server) and an `alias`. The room links are `<site>/?s=<roomId>` and `<site>/?r=<alias>`; `api/alias?name=` (Node) or `api.php?action=alias&name=` (PHP) says whether an alias is valid and free, or which room it opens. The owner changes it with a `set_alias` message.
- The page talks to the server with JSON messages, over a WebSocket (`/ws`, Node) or by polling `api.php?action=sync` (PHP), which sends the page's queued messages and returns the ones waiting for it. Message types: `join`, `welcome`, `peer_joined`, `peer_left`, `announce`, `unannounce`, `file_added`, `file_removed`, `rename`, `signal`, and the owner's `remove_file`, `kick`, `close_room`.
- Each download opens its own `RTCPeerConnection`. The receiver sends an offer through `signal`; the sender answers, then streams the file with back-pressure on `bufferedAmount` (pauses above 1 MiB, resumes below 256 KiB). The receiver confirms with `done`.
- Rooms are deleted after 24 hours without anyone in them. The Node server keeps them in memory (a restart clears them); the PHP version keeps one locked file per room in `data/`.
- Limits: 10 rooms created per hour per IP, 50 messages per second per connection, 100 people per room.

Code layout:

- `server.js`: Node HTTP server, room state, WebSocket signaling.
- `shared/words.json`: the English words used for default aliases.
- `php/api.php`: the same for PHP hosting, with polling. `scripts/build-php.sh` builds the upload folder and zip in `dist/`.
- `public/app.js`: the page (home, room, rendering). It asks `api.php` first and falls back to the Node server.
- `public/poll-worker.js`: polling loop for the PHP backend, in a Web Worker.
- `public/sw.js`: service worker that streams videos: it turns the player's range requests into requests to the sender.
- `public/mkv.js`: Matroska reader (track list, packets of one track in a time window), run by the sender.
- `public/media.js`: audio track choice, decoding (WebCodecs, or `audio-worker.js` with the WebAssembly decoder) kept in step with the picture, and subtitles.
- `tools/decoder/`: builds `public/vendor/ghost-audio.*` from FFmpeg's audio decoders (LGPL) with Emscripten; the *Audio decoder* workflow runs it and commits the result.
- `public/transfer.js`: WebRTC transfer (receiver, sender pool and queue).
- `public/i18n.js`: English and French text.

## Development

```sh
npm ci
npm test            # Node and PHP server tests (PHP tests are skipped without `php`)
npm run test:e2e    # two real Chromium browsers transfer a file, through the Node server and through the PHP build in a subfolder
```

The end-to-end test uses Playwright's Chromium (`npx playwright install chromium` once). CI runs both on every push, builds the Docker image, and publishes a GitHub release with `Ghostfile-php.zip` when the version in `package.json` changes on `main`.

To release: bump `version` in `package.json`, add a section to `CHANGELOG.md`, push to `main`.

## License

[MIT](LICENSE)
