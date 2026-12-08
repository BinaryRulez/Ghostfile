# Changelog

All notable changes to Ghostfile are listed here. Versions follow [Semantic Versioning](https://semver.org/).

## [1.4.0] - 2026-12-08

- **Short links.** Every room gets an alias, by default an English word (`…/?r=otter`), shown as a *Short link* above the full link. Both links open the same room.
- The owner can change the alias (**Change**): availability is checked while typing (free, already used, or invalid), and the new short link replaces the old one for everyone in the room. The old alias is freed, and closing the room frees its alias too.
- Aliases: 3 to 32 lowercase letters, digits and hyphens. Lookups are limited to 60 per minute per IP.
- Note: a dictionary word is easy to guess, so a short link is less private than the full link. Use the full link, or a less obvious alias, for private rooms.

## [1.3.2] - 2026-12-07

- On a Mac, "direct connection impossible" now explains the macOS 15+ setting that blocks it: System Settings › Privacy & Security › Local Network must allow the browser.

## [1.3.1] - 2026-12-07

- **PHP hosting: rooms no longer "disappear".** On shared hosting (OVH…) file locks can be ignored by the network storage, so a request could read a room while another was rewriting it, and the page then said the room did not exist. Rooms are now locked with an atomic folder and saved with write-then-rename, and the page only believes "room not found" if it repeats.
- AC-3, E-AC-3, DTS and TrueHD always use the bundled FFmpeg decoder (Chrome on macOS claims AC-3 support but does not always decode it); if the browser's own decoder fails on another codec, the player switches to FFmpeg.
- Clearer message when the browser cannot decode the video itself, naming the codec (for example HEVC/x265, which needs hardware support on some computers).

## [1.3.0] - 2026-12-07

- **Sound for every MKV.** AC-3, E-AC-3 (Dolby Digital Plus, Atmos core), DTS and TrueHD tracks, which browsers cannot play, are decoded in the page by FFmpeg's decoders compiled to WebAssembly (`vendor/ghost-audio.*`, about 1.1 MB, LGPL, loaded only when needed). Other codecs use the browser's own decoder (WebCodecs).
- **Audio track choice** (VF, VO…) under the player. Only the chosen track is sent, a few seconds ahead of the picture, and kept in step with it (pause, seek, speed).
- **Subtitles**: SRT, ASS/SSA and WebVTT tracks of MKV files can be picked under the player. Forced subtitles in your language are on by default. Image subtitles (PGS, VobSub) are listed but not supported yet.
- The sender reads the MKV's structure itself (`mkv.js`), so the viewer never downloads the other tracks.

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
