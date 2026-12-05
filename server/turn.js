'use strict';

/**
 * Tiny embedded STUN/TURN server (UDP). It is an *optional accelerator*:
 *   - STUN lets browsers discover their public address,
 *   - TURN relays UDP between two clients that cannot reach each other directly.
 *
 * Important differences from the old setup:
 *   - Listens on each LAN IP separately, so the relayed address handed to browsers is the real
 *     server IP (never 0.0.0.0).
 *   - Relay port range is small and only ever used on the server PC.
 *   - Credentials are random per run and handed out by /api/config, not hard-coded in the JS.
 *
 * node-turn only speaks UDP. When UDP is blocked entirely the app falls back to the WebSocket
 * (TCP) relay in signaling.js, which needs nothing but the HTTPS port.
 */

const crypto = require('crypto');
const Turn = require('node-turn');

function startTurn({ port, minPort, maxPort, listeningIps }) {
  const username = 'lsc-' + crypto.randomBytes(4).toString('hex');
  const credential = crypto.randomBytes(16).toString('hex');

  const state = { failed: false, reason: '' };

  const server = new Turn({
    listeningPort: port,
    listeningIps,
    // relayIps left empty on purpose: the relay uses the IP the client reached us on.
    minPort,
    maxPort,
    authMech: 'long-term',
    credentials: { [username]: credential },
    realm: 'localscreencast',
    debugLevel: 'ERROR',
    log: (m) => {
      const text = String((m && m.message) || m);
      // A bind error means credentials we hand out would point at someone else's socket.
      if (/EADDRINUSE|EACCES|EADDRNOTAVAIL/.test(text) && !state.failed) {
        state.failed = true;
        state.reason = /EADDRINUSE/.test(text) ? `UDP ${port} is already used by another program` : text;
      }
      console.error('[turn]', text);
    },
  });

  server.start();
  return {
    username,
    credential,
    get failed() {
      return state.failed;
    },
    get reason() {
      return state.reason;
    },
    stop: () => server.stop(),
  };
}

module.exports = { startTurn };
