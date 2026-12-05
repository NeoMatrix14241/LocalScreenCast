'use strict';

const path = require('path');

const env = process.env;

function int(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// When packaged with `pkg`, files that must be writable (certificates) live next to the .exe.
const isPackaged = !!process.pkg;

module.exports = {
  isPackaged,
  appDir: isPackaged ? path.dirname(process.execPath) : path.join(__dirname, '..'),
  publicDir: path.join(__dirname, '..', 'public'),

  // The ONE port every browser needs to reach (HTTPS page + WSS signaling + TCP media relay).
  port: int(env.PORT, 3000),

  // Optional UDP STUN/TURN helper. Only the server PC ever needs this port open.
  turn: {
    enabled: env.DISABLE_TURN !== '1' && env.RELAY_ONLY !== '1',
    port: int(env.TURN_PORT, 3478),
    // Relay sockets are only used between two relayed clients, i.e. on the server itself.
    minPort: int(env.TURN_MIN_PORT, 49160),
    maxPort: int(env.TURN_MAX_PORT, 49259),
  },

  // Hostname/IP that clients should use to reach this server (default: whatever the browser used).
  publicHost: env.PUBLIC_HOST || null,

  // For tunnels/reverse proxies that only carry TCP (Cloudflare Tunnel, ngrok...): skip UDP entirely and
  // stream every viewer through the TCP relay straight away.
  relayOnly: env.RELAY_ONLY === '1',

  // How long a viewer waits for a direct/TURN WebRTC link before switching to the TCP relay.
  iceTimeoutMs: int(env.ICE_TIMEOUT_MS, 8000),

  limits: {
    viewersPerRoom: int(env.MAX_VIEWERS, 20),
    relayViewersPerRoom: int(env.MAX_RELAY_VIEWERS, 6),
    // If a relay viewer's socket queues more than this, it is resynced on a fresh keyframe.
    relayBackpressureBytes: int(env.RELAY_BACKPRESSURE_MB, 4) * 1024 * 1024,
    // Fast relay: a viewer with more than this queued gets frames dropped until the next keyframe.
    wcBacklogBytes: int(env.WC_BACKLOG_KB, 512) * 1024,
  },
};
