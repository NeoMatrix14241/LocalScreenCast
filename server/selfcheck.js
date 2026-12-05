'use strict';

/**
 * Startup self-check. It proves the server is really LISTENING on its TCP and UDP ports (for
 * example, that nothing else already owns UDP 3478). It cannot prove the firewall is open:
 * traffic from a PC to itself never goes through its firewall. For that, open /check.html from
 * ANOTHER PC.
 */

const dgram = require('dgram');
const net = require('net');
const crypto = require('crypto');

function checkTcp(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** Sends a STUN Binding Request and waits for a Binding Success Response. */
function checkStun(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const request = Buffer.alloc(20);
    request.writeUInt16BE(0x0001, 0); // Binding Request
    request.writeUInt16BE(0, 2); // no attributes
    request.writeUInt32BE(0x2112a442, 4); // magic cookie
    crypto.randomBytes(12).copy(request, 8);

    const timer = setTimeout(() => finish(false), timeoutMs);
    const finish = (ok) => {
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        /* already closed */
      }
      resolve(ok);
    };
    socket.once('message', (msg) => finish(msg.length >= 20 && msg.readUInt16BE(0) === 0x0101));
    socket.once('error', () => finish(false));
    socket.send(request, port, '127.0.0.1', (err) => err && finish(false));
  });
}

async function runSelfCheck({ tcpPort, udpPort }) {
  const tcp = await checkTcp(tcpPort);
  const udp = udpPort ? await checkStun(udpPort) : null;
  return { tcp, udp };
}

module.exports = { runSelfCheck };
