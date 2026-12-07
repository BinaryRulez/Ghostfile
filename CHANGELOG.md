# Changelog

All notable changes to Ghostfile are listed here. Versions follow [Semantic Versioning](https://semver.org/).

## [1.2.0] - 2026-12-07

- **Video player.** Videos shared in a room get a **Watch** button. The video plays while it is still on the sender's computer: a service worker turns the player's byte-range requests into WebRTC requests to the sender, so playback starts right away and seeking works.
- Where streaming is not possible (no service worker, page not on HTTPS), the video is loaded whole, then played.
- The sender sees who is watching. Your own videos play straight from your disk.
- Formats are whatever the browser plays (MP4/H.264, WebM; MKV and MOV depending on the browser); otherwise the player says to download the file.

## [1.1.0] - 2026-12-07

- **Runs on plain PHP shared hosting** (for example OVH, 100 MB plans): `api.php` replaces the Node server, with HTTP polling instead of WebSocket and one locked file per room instead of memory. No database, no Node, no setup.
- `Ghostfile-php.zip` attached to each release: unzip and upload the `Ghostfile` folder by FTP.
- Works from a subfolder (`example.com/Ghostfile/`): all paths are relative. Room links are now `?s=<id>`; old `/s/<id>` links redirect on the Node server.
- The page finds its backend by itself (PHP or Node).
- Polling runs in a Web Worker so a sender's tab in the background keeps answering download requests.

## [1.0.0] - 2026-12-07

First release.

- Home page with a single "Create a room" button. The creator is the room's owner (secret token kept in the browser).
- Rooms reachable at `/s/<id>`, 10-character random id; copy-link button.
- Random editable nickname, live list of people and files.
- Drag and drop (or "Add") announces files without reading or uploading them.
- Downloads go browser to browser over WebRTC data channels (64 KiB chunks, flow control), with progress and speed on both sides.
- Chrome and Edge write straight to disk (`showSaveFilePicker`); other browsers build the file in memory, with a warning above 2 GB.
- Each sender serves at most 3 downloads at a time; others wait in a queue.
- Owner can remove any file, remove a person (24 h ban for that browser) and close the room.
- No TURN relay: when a direct connection is impossible, the page says so clearly.
- Rate limits: 10 rooms per hour per IP, 50 messages per second per connection, 100 people per room.
- Interface in English and French.
