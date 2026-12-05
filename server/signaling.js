'use strict';

/**
 * Signaling + TCP media relay, all on the single HTTPS port (WSS).
 *
 * Roles: one broadcaster and many viewers per room. The server is the "rendezvous + relay"
 * (think hbbs + hbbr in RustDesk): it introduces peers, and when no direct path exists it
 * forwards the media itself over the very same WebSocket.
 *
 * JSON messages (field `t`):
 *   client -> server
 *     join        { room, role: 'broadcaster'|'viewer', secret?, mode?: 'webrtc'|'relay' }
 *     signal      { to: viewerId | 'broadcaster', data }          WebRTC offer/answer/candidate
 *     mode        { mode: 'webrtc'|'relay' }                      viewer switches transport
 *     relay-meta  { viewerId, epoch, meta }                       broadcaster announces a relay stream
 *     need-key    {}                                              viewer asks for a keyframe
 *   server -> client
 *     joined, error, signal, broadcaster-online, broadcaster-offline,
 *     viewer-joined, viewer-mode, viewer-left, relay-meta, need-key
 *
 * Binary messages (relay media), broadcaster -> server:
 *     [uint32 viewerNum][uint8 epoch][uint8 flags][payload...]
 *   The server strips the 5-byte routing header and forwards [flags][payload...] to that viewer only.
 *   flags: 1 = keyframe, 2 = audio, 4 = fast-relay (WebCodecs) video.
 *
 *   Two relay flavours share this framing:
 *   - fast (WebCodecs): one encoded frame per message. A slow viewer simply has delta frames
 *     dropped until the next keyframe (the broadcaster is asked for one), like RustDesk does.
 *   - compatibility (MediaRecorder/MSE): a continuous byte stream. A slow viewer is resynced by
 *     bumping `epoch`, which makes the broadcaster restart that stream; stale epochs are dropped.
 */

const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const ROOM_RE = /^[A-Za-z0-9_-]{3,64}$/;
const HEADER_BYTES = 5;
const MAX_TEXT_BYTES = 256 * 1024;
const F_KEY = 1;
const F_AUDIO = 2;
const F_WC_VIDEO = 4;

function attachSignaling(httpServer, { limits }) {
  const wss = new WebSocketServer({
    server: httpServer,
    maxPayload: 16 * 1024 * 1024,
    perMessageDeflate: false, // media is already compressed
  });

  /** @type {Map<string, {id:string, secret:string|null, broadcaster:any, viewers:Map<string,any>, byNum:Map<number,any>, nextNum:number}>} */
  const rooms = new Map();

  const send = (ws, msg) => {
    if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };

  function getRoom(id) {
    let room = rooms.get(id);
    if (!room) {
      room = { id, secret: null, broadcaster: null, viewers: new Map(), byNum: new Map(), nextNum: 1 };
      rooms.set(id, room);
    }
    return room;
  }

  function dropRoomIfEmpty(room) {
    if (!room.broadcaster && room.viewers.size === 0) rooms.delete(room.id);
  }

  const relayCount = (room, except) =>
    [...room.viewers.values()].filter((v) => v !== except && v.mode === 'relay').length;

  const announceViewer = (room, v) =>
    send(room.broadcaster && room.broadcaster.ws, {
      t: 'viewer-joined',
      viewerId: v.id,
      num: v.num,
      mode: v.mode,
      epoch: v.epoch,
      wc: v.wc,
    });

  function onJoin(ws, msg) {
    if (ws.peer) return send(ws, { t: 'error', code: 'already-joined' });
    if (typeof msg.room !== 'string' || !ROOM_RE.test(msg.room)) {
      return send(ws, { t: 'error', code: 'bad-room', message: 'Room ID must be 3-64 letters, digits, - or _.' });
    }

    if (msg.role === 'broadcaster') {
      const room = getRoom(msg.room);
      const secret = typeof msg.secret === 'string' ? msg.secret.slice(0, 128) : '';
      const live = room.broadcaster && room.broadcaster.ws.readyState === ws.OPEN;
      if (live) {
        if (secret && secret === room.secret) {
          // Same browser session reconnecting (page reload): replace the stale socket.
          const old = room.broadcaster;
          room.broadcaster = null;
          old.ws.peer = null;
          old.ws.close(4000, 'replaced');
        } else {
          return send(ws, { t: 'error', code: 'room-busy', message: 'Someone is already broadcasting in this room.' });
        }
      }
      room.secret = secret || null;
      const peer = { ws, role: 'broadcaster', room };
      ws.peer = peer;
      room.broadcaster = peer;
      send(ws, { t: 'joined', role: 'broadcaster', viewers: room.viewers.size });
      for (const v of room.viewers.values()) {
        announceViewer(room, v);
        send(v.ws, { t: 'broadcaster-online' });
      }
      console.log(`[room ${room.id}] broadcaster online (${room.viewers.size} viewer(s) waiting)`);
      return;
    }

    if (msg.role === 'viewer') {
      const room = getRoom(msg.room);
      if (room.viewers.size >= limits.viewersPerRoom) {
        dropRoomIfEmpty(room);
        return send(ws, { t: 'error', code: 'room-full', message: 'This room has reached its viewer limit.' });
      }
      let mode = msg.mode === 'relay' ? 'relay' : 'webrtc';
      if (mode === 'relay' && relayCount(room) >= limits.relayViewersPerRoom) {
        send(ws, { t: 'error', code: 'relay-full', message: 'TCP relay is full; trying direct connection instead.' });
        mode = 'webrtc';
      }
      const num = room.nextNum++;
      const peer = {
        ws,
        role: 'viewer',
        room,
        id: 'v' + crypto.randomBytes(4).toString('hex'),
        num,
        mode,
        epoch: 1,
        lastResync: 0,
        wc: !!msg.wc,
        needKey: true,
        lastKeyRequest: 0,
      };
      ws.peer = peer;
      room.viewers.set(peer.id, peer);
      room.byNum.set(num, peer);
      const online = !!(room.broadcaster && room.broadcaster.ws.readyState === ws.OPEN);
      send(ws, { t: 'joined', role: 'viewer', id: peer.id, broadcasterOnline: online });
      if (online) announceViewer(room, peer);
      console.log(`[room ${room.id}] viewer ${peer.id} joined (${room.viewers.size} total)`);
      return;
    }

    send(ws, { t: 'error', code: 'bad-role' });
  }

  function onSignal(peer, msg) {
    const { room } = peer;
    if (peer.role === 'viewer') {
      send(room.broadcaster && room.broadcaster.ws, { t: 'signal', from: peer.id, data: msg.data });
    } else {
      const v = room.viewers.get(msg.to);
      if (v) send(v.ws, { t: 'signal', from: 'broadcaster', data: msg.data });
    }
  }

  function onViewerMode(peer, msg) {
    const { room } = peer;
    const mode = msg.mode === 'relay' ? 'relay' : 'webrtc';
    if (mode === 'relay' && relayCount(room, peer) >= limits.relayViewersPerRoom) {
      return send(peer.ws, { t: 'error', code: 'relay-full', message: 'TCP relay is full.' });
    }
    peer.mode = mode;
    if (typeof msg.wc === 'boolean') peer.wc = msg.wc;
    peer.needKey = true;
    peer.epoch = (peer.epoch + 1) & 0xff;
    send(room.broadcaster && room.broadcaster.ws, {
      t: 'viewer-mode',
      viewerId: peer.id,
      num: peer.num,
      mode,
      epoch: peer.epoch,
      wc: peer.wc,
    });
    console.log(`[room ${room.id}] viewer ${peer.id} -> ${mode}`);
  }

  function onRelayMeta(peer, msg) {
    const v = peer.room.viewers.get(msg.viewerId);
    if (!v || v.mode !== 'relay' || msg.epoch !== v.epoch) return;
    const meta = msg.meta && typeof msg.meta === 'object' ? msg.meta : {};
    if (JSON.stringify(meta).length > 1024) return;
    send(v.ws, { t: 'relay-meta', meta, epoch: v.epoch });
  }

  // Ask the broadcaster for a fresh keyframe (throttled per viewer).
  function requestKeyframe(v) {
    const now = Date.now();
    if (now - v.lastKeyRequest < 400) return;
    v.lastKeyRequest = now;
    send(v.room.broadcaster && v.room.broadcaster.ws, { t: 'need-key' });
  }

  function onBinary(peer, data) {
    if (peer.role !== 'broadcaster' || data.length <= HEADER_BYTES) return;
    const v = peer.room.byNum.get(data.readUInt32BE(0));
    if (!v || v.mode !== 'relay' || data[4] !== v.epoch) return; // stale or unknown: drop
    const flags = data[HEADER_BYTES];
    const queued = v.ws.bufferedAmount;

    if (flags & F_WC_VIDEO) {
      // Fast relay: never let a backlog build. Drop delta frames, wait for the next keyframe.
      if (v.needKey) {
        if (!(flags & F_KEY) || queued > limits.wcBacklogBytes) {
          requestKeyframe(v);
          return;
        }
        v.needKey = false;
      } else if (queued > limits.wcBacklogBytes) {
        v.needKey = true;
        requestKeyframe(v);
        return;
      }
    } else if (flags & F_AUDIO) {
      if (queued > limits.wcBacklogBytes * 4) return; // audio is tiny; only drop in a real stall
    } else if (queued > limits.relayBackpressureBytes) {
      // Compatibility relay: restart this viewer's stream (new header + keyframe) via a new epoch.
      const now = Date.now();
      if (now - v.lastResync > 1500) {
        v.lastResync = now;
        v.epoch = (v.epoch + 1) & 0xff;
        send(peer.ws, { t: 'viewer-mode', viewerId: v.id, num: v.num, mode: 'relay', epoch: v.epoch, wc: v.wc });
      }
      return;
    }
    v.ws.send(data.subarray(HEADER_BYTES), { binary: true });
  }

  function onClose(ws) {
    const peer = ws.peer;
    if (!peer) return;
    ws.peer = null;
    const { room } = peer;
    if (peer.role === 'broadcaster') {
      if (room.broadcaster === peer) {
        room.broadcaster = null;
        for (const v of room.viewers.values()) send(v.ws, { t: 'broadcaster-offline' });
        console.log(`[room ${room.id}] broadcaster offline`);
      }
    } else {
      room.viewers.delete(peer.id);
      room.byNum.delete(peer.num);
      send(room.broadcaster && room.broadcaster.ws, { t: 'viewer-left', viewerId: peer.id });
      console.log(`[room ${room.id}] viewer ${peer.id} left`);
    }
    dropRoomIfEmpty(room);
  }

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (data, isBinary) => {
      try {
        if (isBinary) {
          if (ws.peer) onBinary(ws.peer, data);
          return;
        }
        if (data.length > MAX_TEXT_BYTES) return;
        const msg = JSON.parse(data.toString());
        if (!msg || typeof msg.t !== 'string') return;

        if (msg.t === 'join') return onJoin(ws, msg);
        const peer = ws.peer;
        if (!peer) return send(ws, { t: 'error', code: 'not-joined' });

        switch (msg.t) {
          case 'signal':
            return onSignal(peer, msg);
          case 'mode':
            return peer.role === 'viewer' ? onViewerMode(peer, msg) : undefined;
          case 'relay-meta':
            return peer.role === 'broadcaster' ? onRelayMeta(peer, msg) : undefined;
          case 'need-key':
            if (peer.role === 'viewer') {
              peer.needKey = true;
              requestKeyframe(peer);
            }
            return undefined;
          default:
        }
      } catch (err) {
        console.error('[signaling] bad message:', err.message);
      }
    });

    ws.on('close', () => onClose(ws));
    ws.on('error', (err) => console.error('[signaling] socket error:', err.message));
  });

  // Detect dead connections (sleeping laptops, Wi-Fi drops) and keep idle proxies awake.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 20000);
  heartbeat.unref();
  wss.on('close', () => clearInterval(heartbeat));

  return {
    wss,
    roomCount: () => rooms.size,
    close: () => new Promise((resolve) => wss.close(resolve)),
  };
}

module.exports = { attachSignaling };
