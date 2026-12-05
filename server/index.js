'use strict';

const https = require('https');
const express = require('express');

const config = require('./config');
const { lanAddresses } = require('./net');
const { loadOrCreateCertificate } = require('./certs');
const { startTurn } = require('./turn');
const { attachSignaling } = require('./signaling');
const { runSelfCheck } = require('./selfcheck');

async function main() {
  const ips = lanAddresses();
  const cert = await loadOrCreateCertificate(config.appDir, ips);

  let turn = null;
  if (config.turn.enabled) {
    try {
      turn = startTurn({
        port: config.turn.port,
        minPort: config.turn.minPort,
        maxPort: config.turn.maxPort,
        listeningIps: ['127.0.0.1', ...ips],
      });
    } catch (err) {
      console.error('TURN helper failed to start (continuing without it):', err.message);
    }
  }

  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
        "media-src 'self' blob:; connect-src 'self' wss: ws:; object-src 'none'; base-uri 'self'",
    });
    next();
  });

  // Everything a page needs to connect: ICE servers pointing at the host the browser used,
  // timeouts, and ready-to-share LAN URLs.
  app.get('/api/config', (req, res) => {
    const host = config.publicHost || req.hostname;
    const iceServers = [];
    if (turn && !turn.failed) {
      const hostPart = host.includes(':') ? `[${host}]` : host;
      iceServers.push({
        urls: [`stun:${hostPart}:${config.turn.port}`, `turn:${hostPart}:${config.turn.port}?transport=udp`],
        username: turn.username,
        credential: turn.credential,
      });
    }
    res.set('Cache-Control', 'no-store').json({
      iceServers,
      iceTimeoutMs: config.iceTimeoutMs,
      relayOnly: config.relayOnly,
      shareHosts: config.publicHost ? [config.publicHost] : ips,
      port: config.port,
      turnPort: turn && !turn.failed ? config.turn.port : null,
    });
  });

  app.get('/api/health', (req, res) => res.json({ ok: true, rooms: signaling.roomCount() }));

  app.use(express.static(config.publicDir, { extensions: ['html'] }));

  const server = https.createServer({ key: cert.key, cert: cert.cert }, app);
  const signaling = attachSignaling(server, { limits: config.limits });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\nPort ${config.port} is already in use. Close the other instance or set PORT=<other>.`);
    } else {
      console.error(err);
    }
    process.exit(1);
  });

  server.listen(config.port, '0.0.0.0', () => {
    const line = '='.repeat(60);
    console.log(`\n${line}\n  LocalScreenCast is running   (certificate: ${cert.source})\n${line}`);
    const hosts = config.publicHost ? [config.publicHost] : ips.length ? ips : ['localhost'];
    for (const h of hosts) {
      console.log(`  Broadcaster:  https://${h}:${config.port}/broadcaster.html`);
      console.log(`  Viewer:       https://${h}:${config.port}/viewer.html`);
    }
    if (config.relayOnly) console.log('\n  RELAY_ONLY: UDP/WebRTC is skipped; everything streams over TCP (for tunnels and proxies).');
    console.log(`\n  Firewall: only THIS PC needs   TCP ${config.port}` + (turn ? `   (+ optional UDP ${config.turn.port})` : ''));
    console.log('  Broadcaster and viewer PCs need no firewall changes at all.');
    console.log(`  Test the ports from ANOTHER PC:  https://${hosts[0]}:${config.port}/check.html`);
    console.log(`${line}\n`);

    // Give the UDP socket a moment to report a bind error before checking.
    setTimeout(() => runSelfCheck({ tcpPort: config.port, udpPort: turn && !turn.failed ? config.turn.port : 0 }).then((r) => {
      const mark = (ok) => (ok ? 'OK' : 'NOT RESPONDING');
      console.log(`  Self-check: TCP ${config.port} listening: ${mark(r.tcp)}`);
      if (turn && turn.failed) {
        console.log(`  Self-check: UDP ${config.turn.port} NOT AVAILABLE: ${turn.reason}.`);
        console.log('              The UDP relay is switched off; the TCP relay still works.');
      } else if (r.udp !== null) {
        console.log(`  Self-check: UDP ${config.turn.port} STUN answering: ${mark(r.udp)}`);
      }
      console.log('  (A self-check cannot see the firewall; use the check page from another PC.)\n');
    }), 400);
  });

  const shutdown = () => {
    console.log('\nShutting down...');
    if (turn) turn.stop();
    signaling.close().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
