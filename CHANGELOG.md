# Changelog

All notable changes to this project are documented here. Versions follow [Semantic Versioning](https://semver.org/).

## [0.1.2] - 2026-12-08

### Fixed
- Viewer video was clipped at the bottom when a 16:9 picture fitted by width and was taller than the space under the header (for example 1920x1080 shared to a 1366x768 window). The picture now always fits inside the stage with black bars.

## [0.1.1] - 2026-12-06

### Added
- `RELAY_ONLY=1` mode for Cloudflare Tunnel, ngrok and other TCP-only proxies: skips UDP/WebRTC and streams every viewer through the fast TCP relay immediately.

### Fixed
- The broadcaster's share link always used port 3000; behind a tunnel or proxy it now shares the address the page was opened on.

## [0.1.0] - 2026-12-05

First release of the rewritten LocalScreenCast.

### Added
- Three-tier connection like RustDesk: direct WebRTC, TURN relay over one UDP port, automatic TCP relay over the HTTPS port. The viewer shows which path is in use.
- Fast TCP relay: WebCodecs encode/decode, frame dropping and adaptive bitrate so a slow link stays live; MediaRecorder relay as a compatibility fallback.
- Port check page (`/check.html`) and startup self-check, with copy-paste firewall commands.
- Automatic self-signed certificate (mkcert `key.pem`/`cert.pem` still supported).
- Quality presets, random room codes, viewer list with per-viewer connection path, automatic reconnect of broadcaster and viewers.
- Protocol tests and an automated release workflow.

### Fixed
- Viewer ICE candidates were never sent, which is why UDP 49152-65535 had to be open on the broadcaster.
- TURN advertised `0.0.0.0` as its relay address; credentials were hard-coded in the page.
- Anyone could take over an existing room as broadcaster; viewers could be registered twice after a reconnect.

### Fixed in release builds
- Windows executable is now built on a Windows runner without V8 bytecode, and every binary is smoke-tested in CI before publishing (a Linux cross-build crashed at startup on Windows).

### Changed
- One server entry point (`server/`) replaces `server.js`, `index-coturn.js`, `index-nodeturn.js` and `turn-server.js`.
- Dropped the bundled coturn binaries; `extras/turnserver.conf.example` shows how to use standalone coturn.
