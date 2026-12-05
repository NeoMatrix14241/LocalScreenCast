'use strict';

/**
 * HTTPS is required: browsers only allow screen capture on a "secure context".
 *
 *  1. key.pem + cert.pem next to the app (e.g. made with mkcert) are used if present.
 *  2. Otherwise a self-signed certificate for localhost + every LAN IP is generated
 *     automatically (no mkcert / .bat needed) and cached in ./certs.
 *     Browsers show a one-time warning for it: Advanced -> Proceed.
 */

const fs = require('fs');
const path = require('path');
const selfsigned = require('selfsigned');

const DAY = 24 * 60 * 60 * 1000;

async function loadOrCreateCertificate(appDir, ips) {
  const key = path.join(appDir, 'key.pem');
  const cert = path.join(appDir, 'cert.pem');
  if (fs.existsSync(key) && fs.existsSync(cert)) {
    return { key: fs.readFileSync(key), cert: fs.readFileSync(cert), source: 'key.pem / cert.pem' };
  }

  const dir = path.join(appDir, 'certs');
  const autoKey = path.join(dir, 'auto-key.pem');
  const autoCert = path.join(dir, 'auto-cert.pem');
  const meta = path.join(dir, 'auto-meta.json');
  const wanted = [...new Set(['127.0.0.1', ...ips])].sort();

  try {
    const m = JSON.parse(fs.readFileSync(meta, 'utf8'));
    const same = JSON.stringify(m.ips) === JSON.stringify(wanted);
    if (same && m.expires - Date.now() > 30 * DAY && fs.existsSync(autoKey) && fs.existsSync(autoCert)) {
      return { key: fs.readFileSync(autoKey), cert: fs.readFileSync(autoCert), source: 'auto-generated (cached)' };
    }
  } catch {
    /* no cache yet */
  }

  const notBeforeDate = new Date(Date.now() - DAY);
  const notAfterDate = new Date(Date.now() + 825 * DAY); // stay under the browser limit for trusted certs
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'LocalScreenCast' }], {
    keySize: 2048,
    algorithm: 'sha256',
    notBeforeDate,
    notAfterDate,
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      {
        name: 'subjectAltName',
        altNames: [{ type: 2, value: 'localhost' }, ...wanted.map((ip) => ({ type: 7, ip }))],
      },
    ],
  });

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(autoKey, pems.private);
  fs.writeFileSync(autoCert, pems.cert);
  fs.writeFileSync(meta, JSON.stringify({ ips: wanted, expires: notAfterDate.getTime() }));
  return { key: pems.private, cert: pems.cert, source: 'auto-generated (new)' };
}

module.exports = { loadOrCreateCertificate };
