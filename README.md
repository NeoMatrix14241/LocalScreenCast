# LocalScreenCast

Share a screen (with sound) from one browser to any other browser on your network.
Nothing to install on the sharing or viewing PCs, and **no firewall rules on them**.

It connects the way RustDesk does: one small server both sides can reach, a direct
connection when the network allows it, and an automatic relay through the server when it doesn't.

```
 Broadcaster ──outbound only──▶  SERVER PC  ◀──outbound only── Viewer
     │             TCP 3000 (HTTPS + WSS)   UDP 3478 (optional)    │
     └─────────────── 1. direct WebRTC (LAN / NAT traversal) ──────┘
     └─────────────── 2. TURN relay over UDP 3478 via the server ──┘
     └─────────────── 3. TCP relay over the HTTPS port via the server (fast, frame-dropping)
```

The viewer tries 1, then 2, and switches to 3 on its own if nothing connects within 8 seconds
(or the link drops). The header bar shows which path is in use: **Direct (LAN)**,
**Direct (NAT traversal)**, **TURN relay (UDP)** or **TCP relay (compatibility)**.

## Quick start

1. Install [Node.js](https://nodejs.org/) 18 or newer on the **server PC**.
2. In this folder run:

   ```bash
   npm install
   npm start
   ```
3. On first start the server creates a certificate for `localhost` and every LAN IP of this PC.
   It prints the URLs, for example `https://192.168.1.50:3000/broadcaster.html`.
4. Sharing PC: open the broadcaster page, click **Start sharing**, pick a screen/window/tab
   (tick *Share audio* in the browser dialog), copy the link.
5. Viewing PC: open the link. Done.

The server can run on the sharing PC, the viewing PC or any third machine.

### Ports

| Where | What | Needed? |
|---|---|---|
| Server PC | **TCP 3000** (HTTPS page + WebSocket signaling + TCP media relay) | Yes, this is the only required port |
| Server PC | UDP 3478 (STUN/TURN) | Optional; improves the UDP fallback |
| Broadcaster PC | nothing | Outbound connections only |
| Viewer PC | nothing | Outbound connections only |

The old setup asked you to open UDP 49152–65535 on the broadcaster. That is no longer needed (see
"What was wrong" below). On Windows, allow `node.exe` on *private networks* the first time the
firewall asks; that is the whole firewall setup.

```cmd
:: Windows, once, on the server PC (run as Administrator) - equivalent to the prompt
netsh advfirewall firewall add rule name="LocalScreenCast" dir=in action=allow protocol=TCP localport=3000
netsh advfirewall firewall add rule name="LocalScreenCast TURN" dir=in action=allow protocol=UDP localport=3478
```

### Check the ports

When the server starts it prints a line like `Test the ports from ANOTHER PC: https://192.168.1.50:3000/check.html`.
Open that page on a different PC. It tests TCP 3000 (page and WebSocket) and UDP 3478 (STUN and TURN) from that PC's side
and, if something is blocked, shows the exact `netsh` / `ufw` command to run on the server PC.

The server also self-checks at startup that it is really listening (for example that another program is not already
using UDP 3478; if so the UDP helper is switched off automatically and the TCP relay carries the stream). A self-check
cannot see the firewall, because a PC's traffic to itself never goes through it, so use the check page for that.

### Behind a Cloudflare Tunnel or other TCP-only proxy

Tunnels such as Cloudflare Tunnel carry HTTPS and WebSockets but not UDP, so only the TCP relay can work through
them. Start the server with `RELAY_ONLY=1` (it skips the UDP helper and WebRTC attempts, so viewers stream
immediately instead of waiting for the UDP timeout), then point the tunnel at port 3000:

```yaml
# cloudflared config.yml
ingress:
  - hostname: cast.example.com
    service: https://localhost:3000
    originRequest:
      noTLSVerify: true      # the server's certificate is self-signed
  - service: http_status:404
```

or for a quick test: `cloudflared tunnel --url https://localhost:3000 --no-tls-verify`.

Cloudflare presents its own valid certificate, so browsers show no warning on the public address. Share the
public address (open the broadcaster page there and copy the link). Anyone with the address and room code can
watch, so put **Cloudflare Access** (or another login) in front before exposing it, and check Cloudflare's terms
on streaming video before heavy use. Expect more latency than on a LAN because all video goes through Cloudflare.

### Certificate warning

Screen capture only works on `https://`. The auto-generated certificate is self-signed, so each
browser shows a one-time warning: **Advanced, then Proceed**. To remove the warning for good, run
[mkcert](https://github.com/FiloSottile/mkcert) and put `key.pem` and `cert.pem` next to `package.json`
(they are used automatically instead of the generated ones):

```bash
mkcert -install
mkcert -key-file key.pem -cert-file cert.pem 192.168.1.50 localhost
```

Viewer PCs must trust the mkcert root CA too, or they will see the same one-time warning.

## Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | HTTPS/WSS port |
| `TURN_PORT` | `3478` | STUN/TURN UDP port |
| `TURN_MIN_PORT` / `TURN_MAX_PORT` | `49160` / `49259` | Relay sockets (only used on the server PC) |
| `DISABLE_TURN` | unset | `1` turns off the UDP helper; direct + TCP relay still work |
| `RELAY_ONLY` | unset | `1` for tunnels/proxies: no UDP, no WebRTC, everything over the TCP relay |
| `PUBLIC_HOST` | auto | Hostname/IP viewers should use, if the server sits behind NAT or a DNS name |
| `ICE_TIMEOUT_MS` | `8000` | How long a viewer waits for UDP before switching to the TCP relay |
| `MAX_VIEWERS` | `20` | Viewers per room |
| `MAX_RELAY_VIEWERS` | `6` | Viewers per room allowed on the TCP relay |
| `WC_BACKLOG_KB` | `512` | Fast relay: queued data per viewer before frames are dropped (lower = less delay, more skipped frames) |

Example: `PORT=8443 npm start` (PowerShell: `$env:PORT=8443; npm start`).

### URL switches (for testing and support)

Add to the viewer **and** broadcaster URL: `?ice=relay` forces the TURN path.
Add to the viewer URL: `&mode=relay` forces the TCP relay, and `&wc=0` makes it use the compatibility relay.

## How the TCP relay works

The TCP relay has two modes; the viewer header says which one is active.

**TCP relay (fast)** is the default, and works like RustDesk's relay. The broadcaster encodes the screen
once with a low-latency WebCodecs encoder (VP8, falling back to VP9/H.264), shares that single encode with
every relay viewer, and sends each frame as its own message through the existing WebSocket. The viewer decodes
with WebCodecs and paints the newest frame straight to a canvas, with no video buffering at all. Because TCP
cannot drop packets, a slow link would otherwise build a growing queue, so the stream is kept live instead:

- the broadcaster drops raw frames before encoding when its upload is backed up, and lowers bitrate and frame
  rate (down to about 0.4 Mbps / 15 fps), then raises them again when the link recovers;
- the server drops frames for any single viewer whose connection is behind and asks the broadcaster for a
  keyframe, so one slow viewer never delays the others;
- the viewer asks for a keyframe itself if its decoder falls behind.

Needs Chrome or Edge on the **broadcasting** PC and a browser with WebCodecs on the viewer (Chrome, Edge,
recent Firefox, recent Safari). Audio is Opus, played through Web Audio; click **Enable sound** if the browser
blocks it.

**TCP relay (compatibility)** is used automatically when either side lacks WebCodecs (for example a Firefox
broadcaster). The broadcaster records one WebM stream per viewer with `MediaRecorder` and the viewer plays it
with Media Source Extensions. It works almost everywhere but has more latency, because the recorder and the
player both buffer, and it cannot drop frames. `MAX_RELAY_VIEWERS` limits it because each viewer costs one
extra encode.

Force a mode with `&wc=0` on the viewer URL (compatibility relay) for testing.

## What was wrong with the original (and what changed)

- **Viewer ICE candidates were never delivered.** `viewer.js` assigned `onicecandidate` twice; the second
  assignment (logging only) replaced the one that sent candidates, and the first one omitted `viewerId`
  anyway. The broadcaster could only discover the viewer by receiving unsolicited UDP from it, which is
  why the whole 49152–65535 range had to be open on the broadcaster. Candidates now flow both ways.
- **TURN advertised `0.0.0.0` as its relay address**, so relayed connections could not work. It now
  listens on each LAN IP and hands out the real address, with a small relay range that never needs to be
  reachable from outside the server PC.
- **No STUN, hard-coded `username/password123` in the page.** STUN is served by the same helper; TURN
  credentials are random per run and fetched from `/api/config`.
- **No fallback when UDP is blocked.** Added the TCP relay (tier 3) and automatic switching.
- Smaller fixes: the server never set the viewer id it used on disconnect; a viewer could be joined twice
  after an automatic reconnect; anyone could join an existing room as broadcaster (now protected by a
  per-session secret); the video bitrate cap was 100 Mbps (the comment said 5); stats timers leaked per
  connection; `COEP: require-corp` header removed; the README referenced scripts that did not exist.
- Broadcasters can reload or reconnect and viewers pick up automatically; the share link uses the LAN IP
  even if you opened the broadcaster page via `localhost`; room codes are random; quality presets.
- Certificates: no more Windows-only `.bat`/`mkcert.exe` dependency.
- Removed: bundled coturn Windows/Cygwin binaries (about 20 MB, three copies of OpenSSL), `index-coturn.js`,
  `index-nodeturn.js`, `turn-server.js`, and the dependencies `cors`, `werift`, `concurrently`, `cpx`.
  `extras/turnserver.conf.example` shows how to use a standalone coturn instead if you need TURN over TCP/TLS.

## Troubleshooting

- **"Screen capture needs HTTPS"**: open the `https://` URL, not `http://`.
- **Viewer says "TCP relay" on the same LAN**: UDP between the two PCs is blocked (guest Wi-Fi, client
  isolation, VPN adapters). That is expected and works fine; if you want direct, disable client isolation.
- **Viewer stuck on "Waiting for the broadcaster"**: the room code differs, or the broadcaster has not
  clicked Start yet. It connects automatically when sharing starts.
- **No sound**: browsers block unmuted autoplay; click **Enable sound**. On the sharing side, choose a
  *tab* or *entire screen* and tick *Share audio* (Windows/Chromium only; macOS shares tab audio only).
- **Wrong IP in the link**: set `PUBLIC_HOST=<ip or name>`.
- **Port in use**: another instance is running, or set a different `PORT`.

## Releases

Releases are automatic. Every push to `main` runs the tests, and if the `version` in `package.json` has no
GitHub Release yet, the **Release** workflow builds a Windows `.exe`, a Linux binary and a source zip, and
publishes them as `v<version>` with checksums and the matching `CHANGELOG.md` section as release notes.

To ship a new version:

1. Bump the version: `npm version patch --no-git-tag-version` (or `minor` / `major`).
2. Add a `## [x.y.z] - date` section to `CHANGELOG.md`.
3. Commit and push to `main`.

Release files have stable names (`LocalScreenCast-win-x64.exe`, `LocalScreenCast-linux-x64`,
`LocalScreenCast-source.zip`, `SHA256SUMS.txt`), so an update script can always fetch
`https://github.com/<owner>/<repo>/releases/latest/download/LocalScreenCast-win-x64.exe`, and read the
latest version from `https://api.github.com/repos/<owner>/<repo>/releases/latest` (`tag_name`).

Pushes that don't change the version only run the tests. Other branches and pull requests run the **CI**
workflow (tests only). The first release is `v0.1.0`. In the repository settings, make sure
*Actions → General → Workflow permissions* is set to **Read and write** (or leave the default if the workflow
already has `contents: write`, which it declares itself).

## Development

```bash
npm test        # protocol tests for the signaling/relay server (no browser needed)
npm run dev     # restart on file changes
npm run build   # package a Windows .exe into dist/ (uses @yao-pkg/pkg, Node 22)
```

Security note: this is designed for trusted local networks. Anyone who can open the page can watch
any room whose code they know; room codes are random but there is no password. Do not expose the
port to the internet without adding authentication.

## License

MIT
