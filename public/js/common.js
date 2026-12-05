// Shared helpers for broadcaster and viewer pages.

export const params = new URLSearchParams(location.search);

/** Debug / support switches:  ?mode=relay  forces the TCP relay,  ?ice=relay  forces TURN. */
export const forcedMode = params.get('mode') === 'relay' ? 'relay' : null;
export const forcedIce = params.get('ice') === 'relay' ? 'relay' : 'all';

export async function loadConfig() {
  const res = await fetch('/api/config', { cache: 'no-store' });
  if (!res.ok) throw new Error('Could not load server config');
  return res.json();
}

export const $ = (id) => document.getElementById(id);

export function setPill(el, text, kind) {
  el.textContent = text;
  el.className = `pill ${kind}`;
}

export function formatMbps(bitsPerSecond) {
  if (!Number.isFinite(bitsPerSecond) || bitsPerSecond <= 0) return '0 Mbps';
  return `${(bitsPerSecond / 1e6).toFixed(bitsPerSecond < 1e7 ? 1 : 0)} Mbps`;
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  }
}

export const PATH = {
  relayTcp: { kind: 'warn', label: 'TCP relay (compatibility)' },
  relayFast: { kind: 'warn', label: 'TCP relay (fast)' },
};

// Binary relay frames: [uint32 viewerNum][uint8 epoch][uint8 flags][payload]. The server strips
// the first 5 bytes, so viewers receive [flags][payload]. Fast-relay payload: [uint32 ms][data].
export const WC_FRAME = { header: 6, key: 1, audio: 2, video: 4 };

/**
 * Work out which network path a WebRTC connection ended up on, like RustDesk's
 * "direct / relay" indicator. Returns { kind, label, rtt } or null while negotiating.
 */
export async function describePath(pc) {
  const stats = await pc.getStats();
  const byId = new Map();
  stats.forEach((r) => byId.set(r.id, r));

  let pair = null;
  stats.forEach((r) => {
    if (r.type === 'transport' && r.selectedCandidatePairId) pair = byId.get(r.selectedCandidatePairId);
  });
  if (!pair) {
    stats.forEach((r) => {
      if (r.type === 'candidate-pair' && (r.selected || (r.nominated && r.state === 'succeeded'))) pair = r;
    });
  }
  if (!pair) return null;

  const local = byId.get(pair.localCandidateId) || {};
  const remote = byId.get(pair.remoteCandidateId) || {};
  const types = [local.candidateType, remote.candidateType];
  const rtt = Number.isFinite(pair.currentRoundTripTime) ? Math.round(pair.currentRoundTripTime * 1000) : null;

  if (types.includes('relay')) return { kind: 'warn', label: 'TURN relay (UDP)', rtt };
  if (types.every((t) => t === 'host')) return { kind: 'good', label: 'Direct (LAN)', rtt };
  return { kind: 'good', label: 'Direct (NAT traversal)', rtt };
}

/**
 * WebSocket wrapper with automatic reconnect. Emits:
 *   'open'                 (every time, including reconnects -> re-send `join`)
 *   'message' {detail}     parsed JSON
 *   'binary'  {detail}     ArrayBuffer
 *   'down'                 connection lost, will retry
 */
export class Signaling extends EventTarget {
  constructor() {
    super();
    this.ws = null;
    this.closed = false;
    this.retry = 0;
  }

  connect() {
    this.closed = false;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      this.retry = 0;
      this.dispatchEvent(new Event('open'));
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        this.dispatchEvent(new CustomEvent('message', { detail: msg }));
      } else {
        this.dispatchEvent(new CustomEvent('binary', { detail: ev.data }));
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.dispatchEvent(new Event('down'));
      if (this.closed) return;
      const delay = Math.min(1000 * 2 ** this.retry++, 8000);
      setTimeout(() => !this.closed && this.connect(), delay);
    };
    ws.onerror = () => {};
  }

  get ready() {
    return this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  get buffered() {
    return this.ws ? this.ws.bufferedAmount : 0;
  }

  send(obj) {
    if (this.ready) this.ws.send(JSON.stringify(obj));
  }

  sendBinary(buf) {
    if (this.ready) this.ws.send(buf);
  }

  close() {
    this.closed = true;
    if (this.ws) this.ws.close();
  }
}
