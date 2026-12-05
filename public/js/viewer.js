import { $, Signaling, loadConfig, describePath, setPill, formatMbps, PATH, params, forcedMode, forcedIce } from './common.js';

const el = {
  video: $('remoteVideo'),
  canvas: $('wcCanvas'),
  stage: $('stage'),
  status: $('status'),
  path: $('path'),
  stats: $('stats'),
  loading: $('loading'),
  loadingTitle: $('loadingTitle'),
  loadingText: $('loadingText'),
  modal: $('modal'),
  roomInput: $('roomInput'),
  connect: $('connectBtn'),
  modalError: $('modalError'),
  sound: $('soundBtn'),
  direct: $('directBtn'),
  full: $('fullBtn'),
  change: $('changeBtn'),
};

const sig = new Signaling();
let config = null;
let room = '';
let mode = forcedMode || 'webrtc';
let pc = null;
let relay = null; // RelayPlayer (compatibility) or WcPlayer (fast)
// Fast relay needs WebCodecs + Web Audio on this device.
let wcAllowed = typeof VideoDecoder === 'function' && typeof AudioDecoder === 'function' && typeof AudioContext === 'function' && params.get('wc') !== '0';
let fallbackTimer = null;
let graceTimer = null;
let noMediaSince = 0;
let broadcasterOnline = false;
let statsTimer = null;
let lastBytes = null;

const pinnedRelay = () => !!(forcedMode || (config && config.relayOnly));

// ------------------------------------------------------------------- UI
function showLoading(title, text) {
  el.loadingTitle.textContent = title;
  el.loadingText.textContent = text || '';
  el.loading.hidden = false;
}

function setPath(kind, label) {
  el.path.textContent = label || '';
  el.path.className = `pill ${kind || 'off'}`;
  el.path.hidden = !label;
}

function openModal(error) {
  teardown();
  sig.close();
  el.modalError.textContent = error || '';
  el.modalError.hidden = !error;
  el.modal.hidden = false;
  el.loading.hidden = true;
  setPill(el.status, 'Not connected', 'off');
  setPath();
  el.stats.textContent = '';
  el.roomInput.focus();
}

async function startPlayback() {
  el.video.muted = false;
  try {
    await el.video.play();
    el.sound.hidden = true;
  } catch {
    // Autoplay with sound needs a user gesture: start muted and offer a button.
    el.video.muted = true;
    await el.video.play().catch(() => {});
    el.sound.hidden = false;
  }
}

el.sound.addEventListener('click', () => {
  el.video.muted = false;
  if (relay && relay.resumeAudio) relay.resumeAudio();
  el.sound.hidden = true;
});

el.video.addEventListener('playing', () => {
  el.loading.hidden = true;
});

// --------------------------------------------------------------- lifecycle
function teardown() {
  clearTimeout(fallbackTimer);
  clearTimeout(graceTimer);
  clearInterval(statsTimer);
  statsTimer = null;
  lastBytes = null;
  noMediaSince = 0;
  closePc();
  if (relay) {
    relay.destroy();
    relay = null;
  }
  el.video.srcObject = null;
  el.video.removeAttribute('src');
  el.video.load();
  el.video.hidden = false;
  el.canvas.hidden = true;
}

function closePc() {
  if (!pc) return;
  pc.onconnectionstatechange = null;
  pc.ontrack = null;
  pc.onicecandidate = null;
  pc.close();
  pc = null;
}

function connect(roomId) {
  room = roomId.trim();
  if (!/^[A-Za-z0-9_-]{3,64}$/.test(room)) return openModal('Room ID must be 3-64 letters, digits, - or _.');
  history.replaceState(null, '', `?room=${encodeURIComponent(room)}${forcedMode ? '&mode=relay' : ''}`);
  el.modal.hidden = true;
  showLoading('Connecting...', `Joining room ${room}`);
  setPill(el.status, 'Connecting...', 'warn');
  sig.connect();
}

sig.addEventListener('open', () => {
  teardown();
  sig.send({ t: 'join', room, role: 'viewer', mode, wc: wcAllowed });
});

sig.addEventListener('down', () => {
  teardown();
  broadcasterOnline = false;
  setPill(el.status, 'Server unreachable', 'bad');
  showLoading('Reconnecting...', 'Lost contact with the server; retrying.');
});

sig.addEventListener('message', (ev) => {
  const msg = ev.detail;
  switch (msg.t) {
    case 'joined':
      broadcasterOnline = msg.broadcasterOnline;
      if (broadcasterOnline) beginSession();
      else waitForBroadcaster();
      break;
    case 'broadcaster-online':
      broadcasterOnline = true;
      teardown();
      beginSession();
      break;
    case 'broadcaster-offline':
      broadcasterOnline = false;
      teardown();
      waitForBroadcaster();
      break;
    case 'signal':
      if (msg.data && msg.data.description) onOffer(msg.data.description);
      else if (msg.data && msg.data.candidate) onCandidate(msg.data.candidate);
      break;
    case 'relay-meta':
      onRelayMeta(msg);
      break;
    case 'error':
      if (msg.code === 'room-full' || msg.code === 'bad-room') openModal(msg.message);
      else if (msg.code === 'relay-full') showLoading('Relay is full', msg.message);
      break;
    default:
  }
});

sig.addEventListener('binary', (ev) => {
  if (relay) relay.push(ev.detail);
});

function waitForBroadcaster() {
  setPill(el.status, 'Waiting for broadcaster', 'warn');
  setPath();
  showLoading('Waiting for the broadcaster...', `Room ${room} is empty. This page connects automatically when sharing starts.`);
}

function beginSession() {
  setPill(el.status, 'Negotiating...', 'warn');
  showLoading('Connecting to the broadcaster...', mode === 'relay' ? 'Using the TCP relay.' : 'Trying a direct connection first.');
  el.direct.hidden = mode !== 'relay' || pinnedRelay();
  if (mode === 'webrtc') armFallback();
}

// ----------------------------------------------------------------- WebRTC
function armFallback() {
  clearTimeout(fallbackTimer);
  fallbackTimer = setTimeout(() => switchToRelay('No direct or TURN path within the time limit.'), config.iceTimeoutMs);
}

function onOffer(description) {
  if (mode !== 'webrtc') return;
  closePc();
  const conn = new RTCPeerConnection({ iceServers: config.iceServers, iceTransportPolicy: forcedIce });
  pc = conn;

  conn.ontrack = (e) => {
    const stream = e.streams[0] || new MediaStream([e.track]);
    if (el.video.srcObject !== stream) {
      el.video.srcObject = stream;
      startPlayback();
    }
  };
  conn.onicecandidate = (e) => {
    if (e.candidate) sig.send({ t: 'signal', to: 'broadcaster', data: { candidate: e.candidate } });
  };
  conn.onconnectionstatechange = () => {
    if (pc !== conn) return;
    const state = conn.connectionState;
    if (state === 'connected') {
      clearTimeout(fallbackTimer);
      clearTimeout(graceTimer);
      setPill(el.status, 'Connected', 'good');
      startStats();
    } else if (state === 'failed') {
      switchToRelay('The WebRTC connection failed.');
    } else if (state === 'disconnected') {
      clearTimeout(graceTimer);
      graceTimer = setTimeout(() => pc === conn && conn.connectionState !== 'connected' && switchToRelay('The connection dropped.'), 5000);
    }
  };

  // Candidates may arrive while the answer is still being built; chain them behind it.
  conn.ready = (async () => {
    await conn.setRemoteDescription(description);
    await conn.setLocalDescription(await conn.createAnswer());
    sig.send({ t: 'signal', to: 'broadcaster', data: { description: conn.localDescription } });
  })().catch((err) => console.error('negotiation failed', err));
}

function onCandidate(candidate) {
  if (!pc) return;
  const conn = pc;
  conn.ready.then(() => conn.addIceCandidate(candidate)).catch(() => {});
}

// ------------------------------------------------------------ TCP relay
function switchToRelay(reason) {
  if (mode === 'relay') return;
  console.info('Switching to TCP relay:', reason);
  mode = 'relay';
  clearTimeout(fallbackTimer);
  clearTimeout(graceTimer);
  closePc();
  el.video.srcObject = null;
  setPill(el.status, 'Switching to relay...', 'warn');
  showLoading('Switching to the compatibility relay', 'Direct UDP is blocked on this network, streaming over TCP instead.');
  el.direct.hidden = pinnedRelay();
  sig.send({ t: 'mode', mode: 'relay', wc: wcAllowed });
}

el.direct.addEventListener('click', () => {
  mode = 'webrtc';
  teardown();
  el.direct.hidden = true;
  setPath();
  showLoading('Trying a direct connection...', '');
  sig.send({ t: 'mode', mode: 'webrtc', wc: wcAllowed });
  armFallback();
});

async function onRelayMeta(msg) {
  if (mode !== 'relay') return;
  closePc();
  el.video.srcObject = null;
  if (relay) relay.destroy();
  relay = null;
  const meta = msg.meta || {};

  if (meta.kind === 'wc') {
    const supported = await VideoDecoder.isConfigSupported({ codec: meta.codec }).then((r) => r.supported).catch(() => false);
    if (!supported) {
      // This browser cannot decode what the broadcaster encodes: ask for the compatibility relay.
      wcAllowed = false;
      sig.send({ t: 'mode', mode: 'relay', wc: false });
      return;
    }
    el.video.hidden = true;
    el.canvas.hidden = false;
    relay = new WcPlayer(el.canvas, meta, {
      onFrame: () => {
        el.loading.hidden = true;
      },
      needKey: () => sig.send({ t: 'need-key' }),
      onSoundBlocked: () => {
        el.sound.hidden = false;
      },
    });
    setPill(el.status, 'Connected', 'good');
    setPath(PATH.relayFast.kind, PATH.relayFast.label);
    startStats();
    return;
  }

  el.canvas.hidden = true;
  el.video.hidden = false;
  relay = new RelayPlayer(el.video, (text) => {
    showLoading('Relay playback problem', text);
  });
  if (relay.reset(meta.mime || '')) {
    setPill(el.status, 'Connected', 'good');
    setPath(PATH.relayTcp.kind, PATH.relayTcp.label);
    startPlayback();
    startStats();
  }
}

/**
 * Fast relay player: every message is one encoded frame (or audio packet). Video is decoded with
 * WebCodecs and painted straight to a canvas with no buffering, always showing the newest frame.
 * If decoding falls behind it drops to the next keyframe, asking the broadcaster for one.
 */
class WcPlayer {
  constructor(canvas, meta, hooks) {
    this.canvas = canvas;
    this.ctx2d = canvas.getContext('2d');
    this.hooks = hooks;
    this.waitKey = true;
    this.pending = null;
    this.raf = 0;
    this.frames = 0;
    this.bytes = 0;
    this.alive = true;
    this.audioNext = 0;
    this.audioCtx = null;

    this.video = new VideoDecoder({
      output: (frame) => this.onFrame(frame),
      error: (e) => {
        console.warn('video decode error', e);
        this.recover();
      },
    });
    this.video.configure({ codec: meta.codec, optimizeForLatency: true });

    this.audioMeta = meta.audio || null;
    if (this.audioMeta) {
      this.audioCtx = new AudioContext({ latencyHint: 'interactive' });
      this.audioCtx.resume().catch(() => {});
      this.audio = new AudioDecoder({ output: (data) => this.onAudio(data), error: (e) => console.warn('audio decode error', e) });
      this.audio.configure({ codec: 'opus', sampleRate: this.audioMeta.sampleRate, numberOfChannels: this.audioMeta.channels });
    }
  }

  push(buffer) {
    if (!this.alive || buffer.byteLength < 6) return;
    this.bytes += buffer.byteLength;
    const view = new DataView(buffer);
    const flags = view.getUint8(0);
    const ts = view.getUint32(1) * 1000; // ms -> microseconds
    const data = new Uint8Array(buffer, 5);
    const isKey = (flags & 1) !== 0;

    if (flags & 2) {
      if (this.audio && this.audio.state === 'configured' && this.audio.decodeQueueSize < 20) {
        this.audio.decode(new EncodedAudioChunk({ type: 'key', timestamp: ts, data }));
      }
      return;
    }
    if (this.waitKey) {
      if (!isKey) return;
      this.waitKey = false;
    }
    if (this.video.state !== 'configured') return;
    if (this.video.decodeQueueSize > 6 && !isKey) {
      // Decoder is behind: skip ahead to the next keyframe rather than build latency.
      this.recover();
      return;
    }
    try {
      this.video.decode(new EncodedVideoChunk({ type: isKey ? 'key' : 'delta', timestamp: ts, data }));
    } catch (err) {
      console.warn('decode failed', err);
      this.recover();
    }
  }

  recover() {
    if (!this.alive) return;
    this.waitKey = true;
    try {
      if (this.video.state === 'configured') this.video.reset();
    } catch {
      /* decoder closed */
    }
    this.hooks.needKey();
  }

  onFrame(frame) {
    if (this.pending) this.pending.close(); // only ever show the newest frame
    this.pending = frame;
    if (!this.raf) {
      this.raf = requestAnimationFrame(() => {
        this.raf = 0;
        const f = this.pending;
        this.pending = null;
        if (!f || !this.alive) return f && f.close();
        if (this.canvas.width !== f.displayWidth || this.canvas.height !== f.displayHeight) {
          this.canvas.width = f.displayWidth;
          this.canvas.height = f.displayHeight;
        }
        this.ctx2d.drawImage(f, 0, 0);
        f.close();
        this.frames++;
        if (this.frames === 1) this.hooks.onFrame();
      });
    }
  }

  onAudio(data) {
    const ctx = this.audioCtx;
    if (!this.alive || !ctx) return data.close();
    if (ctx.state !== 'running') {
      ctx.resume().catch(() => {});
      this.hooks.onSoundBlocked();
      return data.close(); // never queue audio while suspended, it would play late
    }
    const buf = ctx.createBuffer(data.numberOfChannels, data.numberOfFrames, data.sampleRate);
    for (let c = 0; c < data.numberOfChannels; c++) {
      const plane = new Float32Array(data.numberOfFrames);
      data.copyTo(plane, { planeIndex: c, format: 'f32-planar' });
      buf.copyToChannel(plane, c);
    }
    data.close();
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    const now = ctx.currentTime;
    if (this.audioNext < now + 0.02 || this.audioNext > now + 0.35) this.audioNext = now + 0.06; // small jitter buffer, never drift
    src.start(this.audioNext);
    this.audioNext += buf.duration;
  }

  resumeAudio() {
    if (this.audioCtx) this.audioCtx.resume().catch(() => {});
  }

  destroy() {
    this.alive = false;
    cancelAnimationFrame(this.raf);
    if (this.pending) this.pending.close();
    this.pending = null;
    for (const d of [this.video, this.audio]) {
      try {
        if (d && d.state !== 'closed') d.close();
      } catch {
        /* ignore */
      }
    }
    if (this.audioCtx) this.audioCtx.close().catch(() => {});
  }
}

/**
 * Plays the broadcaster's MediaRecorder stream through Media Source Extensions while keeping
 * latency low: it jumps to the live edge when it falls behind and trims old data.
 */
class RelayPlayer {
  constructor(video, onError) {
    this.video = video;
    this.onError = onError;
    this.queue = [];
    this.sb = null;
    this.ms = null;
    this.url = null;
    this.timer = null;
    this.lag = 0;
  }

  reset(mime) {
    // MediaRecorder reports "video/webm;codecs=vp8,opus"; MSE wants the codec list quoted.
    const type = mime.replace(/codecs=([^"]+)$/i, 'codecs="$1"');
    if (!window.MediaSource || !MediaSource.isTypeSupported(type)) {
      this.onError(`This browser cannot play the relay stream (${mime}). Use a recent Chrome, Edge or Firefox.`);
      return false;
    }
    const ms = new MediaSource();
    this.ms = ms;
    this.url = URL.createObjectURL(ms);
    this.video.src = this.url;
    ms.addEventListener(
      'sourceopen',
      () => {
        if (this.ms !== ms) return;
        this.sb = ms.addSourceBuffer(type);
        this.sb.addEventListener('updateend', () => this.pump());
        this.pump();
      },
      { once: true }
    );
    this.timer = setInterval(() => this.tick(), 400);
    return true;
  }

  push(buffer) {
    this.queue.push(buffer.slice(1)); // drop the leading flags byte
    if (this.queue.length > 400) this.queue.splice(0, this.queue.length - 400); // safety net
    this.pump();
  }

  pump() {
    const { sb } = this;
    if (!sb || sb.updating || !this.ms || this.ms.readyState !== 'open') return;
    const chunk = this.queue.shift();
    if (!chunk) return;
    try {
      sb.appendBuffer(chunk);
    } catch (err) {
      if (err.name === 'QuotaExceededError') {
        this.queue.unshift(chunk);
        this.trim(true);
      } else {
        this.onError(`Relay decode error: ${err.message}`);
      }
    }
  }

  trim(force) {
    const { sb, video } = this;
    if (!sb || sb.updating || !sb.buffered.length) return;
    const start = sb.buffered.start(0);
    if (video.currentTime - start > (force ? 2 : 10)) {
      try {
        sb.remove(start, video.currentTime - (force ? 1 : 5));
      } catch {
        /* retried on the next tick */
      }
    }
  }

  tick() {
    const { sb, video } = this;
    if (!sb || !sb.buffered.length) return;
    const end = sb.buffered.end(sb.buffered.length - 1);
    this.lag = end - video.currentTime;
    if (this.lag > 1.5) video.currentTime = end - 0.3; // fell behind: jump to live
    else video.playbackRate = this.lag > 0.7 ? 1.1 : 1; // drift back gently
    this.trim(false);
  }

  destroy() {
    clearInterval(this.timer);
    this.queue = [];
    this.sb = null;
    this.ms = null;
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
    this.video.playbackRate = 1;
  }
}

// ------------------------------------------------------------------ stats
function startStats() {
  clearInterval(statsTimer);
  lastBytes = null;
  noMediaSince = performance.now();
  statsTimer = setInterval(updateStats, 1000);
}

async function updateStats() {
  const size = relay instanceof WcPlayer ? (el.canvas.width ? `${el.canvas.width}×${el.canvas.height}` : '') : el.video.videoWidth ? `${el.video.videoWidth}×${el.video.videoHeight}` : '';
  const parts = [size];

  if (mode === 'relay') {
    if (relay instanceof WcPlayer) {
      const now = performance.now();
      if (lastBytes) {
        parts.push(`${Math.round((relay.frames - lastBytes.frames) / ((now - lastBytes.t) / 1000))} fps`);
        parts.push(formatMbps(((relay.bytes - lastBytes.bytes) * 8) / ((now - lastBytes.t) / 1000)));
      }
      lastBytes = { bytes: relay.bytes, frames: relay.frames, t: now };
      el.stats.textContent = parts.filter(Boolean).join(' · ');
      return;
    }
    if (relay) parts.push(`${Math.max(0, relay.lag).toFixed(1)} s behind live`);
    el.stats.textContent = parts.filter(Boolean).join(' · ');
    return;
  }
  if (!pc || pc.connectionState !== 'connected') return;

  try {
    const path = await describePath(pc);
    if (path) {
      setPath(path.kind, path.label);
      if (path.rtt != null) parts.push(`${path.rtt} ms`);
    }
    const stats = await pc.getStats();
    let bytes = 0;
    let fps = 0;
    let decoded = 0;
    stats.forEach((r) => {
      if (r.type === 'inbound-rtp') {
        bytes += r.bytesReceived || 0;
        if (r.kind === 'video') {
          fps = r.framesPerSecond || 0;
          decoded = r.framesDecoded || 0;
        }
      }
    });
    const now = performance.now();
    if (lastBytes) parts.push(formatMbps(((bytes - lastBytes.bytes) * 8) / ((now - lastBytes.t) / 1000)));
    lastBytes = { bytes, t: now };
    if (fps) parts.splice(1, 0, `${Math.round(fps)} fps`);
    el.stats.textContent = parts.filter(Boolean).join(' · ');

    // Connected on paper but nothing decodes: treat as a blocked path and fall back.
    if (decoded > 0) noMediaSince = 0;
    else if (noMediaSince && now - noMediaSince > 8000) switchToRelay('Connected but no video arrived.');
  } catch {
    /* connection closing */
  }
}

// ----------------------------------------------------------------- inputs
el.connect.addEventListener('click', () => connect(el.roomInput.value));
el.roomInput.addEventListener('keydown', (e) => e.key === 'Enter' && connect(el.roomInput.value));
el.change.addEventListener('click', () => {
  el.roomInput.value = '';
  openModal();
});
el.full.addEventListener('click', async () => {
  if (document.fullscreenElement) await document.exitFullscreen();
  else await el.stage.requestFullscreen().catch(() => {});
});
el.video.addEventListener('dblclick', () => el.full.click());

// ------------------------------------------------------------------- boot
loadConfig()
  .then((c) => {
    config = c;
    if (c.relayOnly) mode = 'relay';
    const initial = params.get('room');
    if (initial) {
      el.roomInput.value = initial;
      connect(initial);
    } else {
      openModal();
    }
  })
  .catch((err) => showLoading('Cannot reach the server', err.message));
