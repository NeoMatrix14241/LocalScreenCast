'use strict';

const os = require('os');

const VIRTUAL = /vmware|virtualbox|vbox|hyper-v|vethernet|docker|wsl|podman|tailscale|zerotier|loopback|bluetooth|vpn|tap|tun/i;

function isPrivate(ip) {
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
}

/** All usable IPv4 addresses, best candidate first (real LAN adapters before virtual ones). */
function lanAddresses() {
  const found = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      const v4 = a.family === 'IPv4' || a.family === 4;
      if (!v4 || a.internal || a.address.startsWith('169.254.')) continue;
      let score = 0;
      if (isPrivate(a.address)) score += 2;
      if (VIRTUAL.test(name)) score -= 3;
      found.push({ name, address: a.address, score });
    }
  }
  found.sort((x, y) => y.score - x.score);
  return found.map((f) => f.address);
}

module.exports = { lanAddresses };
