'use strict';

// Protocol tests for the signaling/relay server (no browser needed): node --test test/
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const WebSocket = require('ws');
const { attachSignaling } = require('../server/signaling');

async function start(limits = {}) {
  const server = http.createServer();
  const signaling = attachSignaling(server, {
    limits: { viewersPerRoom: 3, relayViewersPerRoom: 1, relayBackpressureBytes: 64 * 1024, wcBacklogBytes: 64 * 1024, ...limits },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `ws://127.0.0.1:${server.address().port}`;
  return {
    url,
    async stop() {
      for (const c of signaling.wss.clients) c.terminate();
      await signaling.close();
      server.close();
    },
  };
}

function client(url) {
  const ws = new WebSocket(url);
  const inbox = [];
  const waiters = [];
  ws.on('message', (data, isBinary) => {
    const item = isBinary ? { binary: data } : JSON.parse(data.toString());
    const i = waiters.findIndex((w) => w.match(item));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(item);
    else inbox.push(item);
  });
  const api = {
    ws,
    open: () => new Promise((r) => ws.on('open', r)),
    send: (o) => ws.send(JSON.stringify(o)),
    next(match, ms = 1500) {
      const i = inbox.findIndex(match);
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const w = { match, resolve };
        waiters.push(w);
        setTimeout(() => {
          const k = waiters.indexOf(w);
          if (k >= 0) {
            waiters.splice(k, 1);
            reject(new Error('timeout waiting for message'));
          }
        }, ms);
      });
    },
    type: (t) => api.next((m) => m.t === t),
    nothing: (match, ms = 250) => new Promise((resolve, reject) => {
      setTimeout(() => (inbox.some(match) ? reject(new Error('unexpected message')) : resolve()), ms);
    }),
  };
  return api;
}

// [uint32 viewerNum][uint8 epoch][uint8 flags][payload]
const KEY = 1;
const AUDIO = 2;
const WC_VIDEO = 4;
const frame = (num, epoch, flags, payload = Buffer.alloc(0)) => {
  const b = Buffer.alloc(6);
  b.writeUInt32BE(num, 0);
  b[4] = epoch;
  b[5] = flags;
  return Buffer.concat([b, Buffer.isBuffer(payload) ? payload : Buffer.alloc(payload, 1)]);
};

test('viewer and broadcaster are introduced and WebRTC signals are routed with server-assigned ids', async () => {
  const s = await start();
  const b = client(s.url);
  const v = client(s.url);
  await Promise.all([b.open(), v.open()]);

  b.send({ t: 'join', room: 'abc123', role: 'broadcaster', secret: 's1' });
  await b.type('joined');
  v.send({ t: 'join', room: 'abc123', role: 'viewer' });
  const joined = await v.type('joined');
  assert.equal(joined.broadcasterOnline, true);
  const announce = await b.type('viewer-joined');
  assert.equal(announce.viewerId, joined.id);
  assert.equal(announce.mode, 'webrtc');

  v.send({ t: 'signal', to: 'broadcaster', data: { candidate: 'x' } });
  const toB = await b.type('signal');
  assert.equal(toB.from, joined.id, 'server stamps the sender id (viewer cannot spoof)');

  b.send({ t: 'signal', to: joined.id, data: { description: 'offer' } });
  const toV = await v.type('signal');
  assert.equal(toV.from, 'broadcaster');
  assert.equal(toV.data.description, 'offer');
  await s.stop();
});

test('viewer may join before the broadcaster and is introduced when it arrives', async () => {
  const s = await start();
  const v = client(s.url);
  await v.open();
  v.send({ t: 'join', room: 'early', role: 'viewer' });
  assert.equal((await v.type('joined')).broadcasterOnline, false);

  const b = client(s.url);
  await b.open();
  b.send({ t: 'join', room: 'early', role: 'broadcaster', secret: 'k' });
  await v.type('broadcaster-online');
  await b.type('viewer-joined');

  b.ws.close();
  await v.type('broadcaster-offline');
  await s.stop();
});

test('relay media reaches only the intended viewer, stale epochs are dropped', async () => {
  const s = await start({ relayViewersPerRoom: 2 });
  const b = client(s.url);
  const v1 = client(s.url);
  const v2 = client(s.url);
  await Promise.all([b.open(), v1.open(), v2.open()]);
  b.send({ t: 'join', room: 'relay', role: 'broadcaster', secret: 'k' });
  await b.type('joined');
  v1.send({ t: 'join', room: 'relay', role: 'viewer', mode: 'relay' });
  v2.send({ t: 'join', room: 'relay', role: 'viewer', mode: 'relay' });
  const a1 = await b.type('viewer-joined');
  const a2 = await b.type('viewer-joined');
  assert.equal(a1.mode, 'relay');

  const payload = Buffer.from('hello');
  b.ws.send(frame(a1.num, a1.epoch, 0, payload));
  const got = await v1.next((m) => m.binary);
  assert.equal(got.binary[0], 0, 'viewer receives [flags][payload]');
  assert.equal(got.binary.subarray(1).toString(), 'hello');
  await v2.nothing((m) => m.binary);

  b.ws.send(frame(a1.num, (a1.epoch + 7) & 0xff, 0, payload)); // wrong epoch
  await v1.nothing((m) => m.binary);

  b.send({ t: 'relay-meta', viewerId: a1.viewerId, epoch: a1.epoch, meta: { kind: 'recorder', mime: 'video/webm;codecs=vp8' } });
  assert.equal((await v1.type('relay-meta')).meta.mime, 'video/webm;codecs=vp8');
  await s.stop();
});

test('relay capacity is enforced and the viewer falls back to webrtc', async () => {
  const s = await start({ relayViewersPerRoom: 1 });
  const b = client(s.url);
  await b.open();
  b.send({ t: 'join', room: 'cap', role: 'broadcaster', secret: 'k' });
  await b.type('joined');
  const v1 = client(s.url);
  const v2 = client(s.url);
  await Promise.all([v1.open(), v2.open()]);
  v1.send({ t: 'join', room: 'cap', role: 'viewer', mode: 'relay' });
  await v1.type('joined');
  v2.send({ t: 'join', room: 'cap', role: 'viewer', mode: 'relay' });
  assert.equal((await v2.type('error')).code, 'relay-full');
  await s.stop();
});

test('slow relay viewer triggers a resync (new epoch) instead of unbounded buffering', async () => {
  const s = await start({ relayBackpressureBytes: 32 * 1024 });
  const b = client(s.url);
  const v = client(s.url);
  await Promise.all([b.open(), v.open()]);
  b.send({ t: 'join', room: 'slow', role: 'broadcaster', secret: 'k' });
  await b.type('joined');
  v.send({ t: 'join', room: 'slow', role: 'viewer', mode: 'relay' });
  const a = await b.type('viewer-joined');
  await v.type('joined');

  v.ws._socket.pause(); // viewer stops reading: server-side send buffer will fill
  const big = frame(a.num, a.epoch, 0, 256 * 1024);
  let resync = null;
  for (let i = 0; i < 400 && !resync; i++) {
    b.ws.send(big);
    resync = await b.next((m) => m.t === 'viewer-mode', 20).catch(() => null);
  }
  assert.ok(resync, 'broadcaster was asked to restart the stream');
  assert.equal(resync.mode, 'relay');
  assert.notEqual(resync.epoch, a.epoch);
  await s.stop();
});

test('second broadcaster is rejected unless it presents the room secret', async () => {
  const s = await start();
  const b1 = client(s.url);
  await b1.open();
  b1.send({ t: 'join', room: 'busy', role: 'broadcaster', secret: 'mine' });
  await b1.type('joined');

  const intruder = client(s.url);
  await intruder.open();
  intruder.send({ t: 'join', room: 'busy', role: 'broadcaster', secret: 'guess' });
  assert.equal((await intruder.type('error')).code, 'room-busy');

  const reload = client(s.url);
  await reload.open();
  reload.send({ t: 'join', room: 'busy', role: 'broadcaster', secret: 'mine' });
  await reload.type('joined');
  await s.stop();
});

test('validates room ids and enforces the viewer limit', async () => {
  const s = await start({ viewersPerRoom: 1 });
  const bad = client(s.url);
  await bad.open();
  bad.send({ t: 'join', room: '../x', role: 'viewer' });
  assert.equal((await bad.type('error')).code, 'bad-room');

  const a = client(s.url);
  const c = client(s.url);
  await Promise.all([a.open(), c.open()]);
  a.send({ t: 'join', room: 'full', role: 'viewer' });
  await a.type('joined');
  c.send({ t: 'join', room: 'full', role: 'viewer' });
  assert.equal((await c.type('error')).code, 'room-full');
  await s.stop();
});

test('fast relay: slow viewer gets delta frames dropped and a keyframe requested, never a backlog', async () => {
  const s = await start();
  const b = client(s.url);
  const v = client(s.url);
  await Promise.all([b.open(), v.open()]);
  b.send({ t: 'join', room: 'fast', role: 'broadcaster', secret: 'k' });
  await b.type('joined');
  v.send({ t: 'join', room: 'fast', role: 'viewer', mode: 'relay', wc: true });
  await v.type('joined');
  const a = await b.type('viewer-joined');
  assert.equal(a.wc, true, 'viewer capability is passed to the broadcaster');

  // Deltas before the first keyframe are not forwarded; the broadcaster is asked for a keyframe.
  b.ws.send(frame(a.num, a.epoch, WC_VIDEO, Buffer.from('delta-early')));
  await b.type('need-key');
  await v.nothing((m) => m.binary);

  b.ws.send(frame(a.num, a.epoch, WC_VIDEO | KEY, Buffer.from('key1')));
  assert.equal((await v.next((m) => m.binary)).binary.subarray(1).toString(), 'key1');
  b.ws.send(frame(a.num, a.epoch, WC_VIDEO, Buffer.from('delta1')));
  assert.equal((await v.next((m) => m.binary)).binary.subarray(1).toString(), 'delta1');

  // Audio is never gated by the video logic.
  b.ws.send(frame(a.num, a.epoch, AUDIO | KEY, Buffer.from('opus')));
  assert.equal((await v.next((m) => m.binary)).binary[0], AUDIO | KEY);

  // Viewer stops reading: backlog builds, server drops deltas and asks for a keyframe.
  v.ws._socket.pause();
  const big = frame(a.num, a.epoch, WC_VIDEO, 128 * 1024);
  let asked = null;
  for (let i = 0; i < 600 && !asked; i++) {
    b.ws.send(big);
    asked = await b.next((m) => m.t === 'need-key', 15).catch(() => null);
  }
  assert.ok(asked, 'keyframe requested when the viewer fell behind');

  // Viewer catches up. Deltas stay dropped until a keyframe arrives, then flow again.
  v.ws._socket.resume();
  await new Promise((r) => setTimeout(r, 400));
  b.ws.send(frame(a.num, a.epoch, WC_VIDEO, Buffer.from('late-delta')));
  b.ws.send(frame(a.num, a.epoch, WC_VIDEO | KEY, Buffer.from('key2')));
  const seen = [];
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !seen.includes('key2')) {
    const m = await v.next((x) => x.binary, 800).catch(() => null);
    if (m) seen.push(m.binary.subarray(1).toString().slice(0, 10));
  }
  assert.ok(seen.includes('key2'), 'keyframe resumes the stream');
  assert.ok(!seen.includes('late-delta'), 'delta frames after a drop are not forwarded');
  await s.stop();
});

test('viewer can ask for a keyframe and the broadcaster is told', async () => {
  const s = await start();
  const b = client(s.url);
  const v = client(s.url);
  await Promise.all([b.open(), v.open()]);
  b.send({ t: 'join', room: 'nkey', role: 'broadcaster', secret: 'k' });
  await b.type('joined');
  v.send({ t: 'join', room: 'nkey', role: 'viewer', mode: 'relay', wc: true });
  await v.type('joined');
  v.send({ t: 'need-key' });
  await b.type('need-key');
  await s.stop();
});
