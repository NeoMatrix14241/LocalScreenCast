import { $, Signaling, loadConfig, describePath, copyText, setPill, formatMbps, PATH, forcedIce, WC_FRAME } from './common.js';

const el = {
  status: $('status'),
  room: $('roomId'),
  start: $('startBtn'),
  stop: $('stopBtn'),
  quality: $('quality'),
  preview: $('preview'),
  placeholder: $('previewPlaceholder'),
  link: $('shareLink'),
  copy: $('copyBtn'),
  altLinks: $('altLinks'),
  viewers: $('viewers'),
  viewersEmpty: $('viewersEmpty'),
  error: $('error'),
};

// Quality presets: bitrate caps for WebRTC, and a lower cap for the TCP relay.
const PRESETS = {
  balanced: { label: 'Balanced', video: 8_000_000, fps: 30, hint: 'detail', relay: 5_000_000 },
  smooth: { label: 'Smooth motion', video: 12_000_000, fps: 60, hint: 'motion', relay: 6_000_000 },
  low: { label: 'Low bandwidth', video: 2_500_000, fps: 20, hint: 'detail', relay: 2_000_000 },
};

const sig = new Signaling();
const viewers = new Map(); // viewerId -> viewer state
let config = null;
let stream = null;
let live = false;
const secret = sessionStorage.getItem('lsc-secret') || crypto.randomUUID();
sessionStorage.setItem('lsc-secret', secret);

el.room.value = sessionStorage.getItem('lsc-room') || randomRoom();
for (const [key, p] of Object.entries(PRESETS)) {
  el.quality.append(new Option(p.label, key));
}

function randomRoom() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

const preset = () => PRESETS[el.quality.value] || PRESETS.balanced;

function showError(text) {
  el.error.textContent = text || '';
  el.error.hidden = !text;
}

// ---------------------------------------------------------------- share link
function isLocalHost(h) {
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
}

function updateShareLinks() {
  const room = encodeURIComponent(el.room.value.trim());
  const make = (base) => `${base}/viewer.html?room=${room}`;
  if (isLocalHost(location.hostname) && config.shareHosts.length) {
    // Opened on the server PC itself: hand out LAN addresses that other devices can reach.
    const bases = config.shareHosts.map((h) => `https://${h}:${config.port}`);
    el.link.textContent = make(bases[0]);
    el.altLinks.textContent = bases.length > 1 ? 'Other addresses: ' + bases.slice(1).map(make).join('   ') : '';
  } else {
    // Opened through a real address (LAN IP, DNS name, tunnel/proxy): share that same origin.
    el.link.textContent = make(location.origin);
    el.altLinks.textContent = '';
  }
}

el.room.addEventListener('input', () => config && updateShareLinks());
el.copy.addEventListener('click', async () => {
  const ok = await copyText(el.link.textContent);
  el.copy.textContent = ok ? 'Copied' : 'Copy failed';
  setTimeout(() => (el.copy.textContent = 'Copy link'), 1500);
});

// ----------------------------------------------------------------- capture
async function capture() {
  const p = preset();
  const video = { frameRate: { ideal: p.fps, max: 60 } };
  const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
  const options = { video, audio, selfBrowserSurface: 'exclude', surfaceSwitching: 'include', systemAudio: 'include' };
  try {
    return await navigator.mediaDevices.getDisplayMedia(options);
  } catch (err) {
    if (err.name === 'NotAllowedError' || err.name === 'AbortError') throw err;
    return navigator.mediaDevices.getDisplayMedia({ video }); // some browsers reject audio constraints
  }
}

async function startBroadcasting() {
  showError('');
  const room = el.room.value.trim();
  if (!/^[A-Za-z0-9_-]{3,64}$/.test(room)) return showError('Room ID must be 3-64 letters, digits, - or _.');
  if (!window.isSecureContext) return showError('Screen capture needs HTTPS. Open the https:// address of this server.');

  try {
    stream = await capture();
  } catch (err) {
    return showError(err.name === 'NotAllowedError' ? 'Screen sharing was cancelled.' : `Could not capture: ${err.message}`);
  }

  const track = stream.getVideoTracks()[0];
  track.contentHint = preset().hint;
  track.addEventListener('ended', stopBroadcasting);
  el.preview.srcObject = stream;
  el.preview.hidden = false;
  el.placeholder.hidden = true;

  sessionStorage.setItem('lsc-room', room);
  updateShareLinks();
  live = true;
  el.start.disabled = true;
  el.stop.disabled = false;
  el.room.disabled = true;
  el.quality.disabled = true;
  setPill(el.status, 'Connecting...', 'warn');

  if (sig.ready) joinRoom();
  else sig.connect();
}

function joinRoom() {
  sig.send({ t: 'join', room: el.room.value.trim(), role: 'broadcaster', secret });
}

function stopBroadcasting() {
  live = false;
  for (const v of viewers.values()) closeViewer(v);
  viewers.clear();
  renderViewers();
  sig.close();
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
  el.preview.srcObject = null;
  el.preview.hidden = true;
  el.placeholder.hidden = false;
  el.start.disabled = false;
  el.stop.disabled = true;
  el.room.disabled = false;
  el.quality.disabled = false;
  setPill(el.status, 'Not broadcasting', 'off');
}

el.start.addEventListener('click', startBroadcasting);
el.stop.addEventListener('click', stopBroadcasting);

// --------------------------------------------------------------- signaling
sig.addEventListener('open', () => live && joinRoom());
sig.addEventListener('down', () => live && setPill(el.status, 'Reconnecting to server...', 'warn'));

sig.addEventListener('message', (ev) => {
  const msg = ev.detail;
  switch (msg.t) {
    case 'joined':
      setPill(el.status, 'Broadcasting', 'good');
      break;
    case 'error':
      if (msg.code === 'room-busy' || msg.code === 'bad-room') {
        showError(msg.message);
        stopBroadcasting();
      }
      break;
    case 'viewer-joined':
    case 'viewer-mode':
      onViewerMode(msg);
      break;
    case 'viewer-left':
      removeViewer(msg.viewerId);
      break;
    case 'signal':
      onSignal(msg.from, msg.data);
      break;
    case 'need-key':
      if (fast) fast.forceKey = true;
      break;
    default:
  }
});

// ---------------------------------------------------------------- viewers
function ensureViewer(msg) {
  let v = viewers.get(msg.viewerId);
  if (!v) {
    v = { id: msg.viewerId, num: msg.num, mode: msg.mode, epoch: msg.epoch, wc: !!msg.wc, fast: false, pc: null, recorder: null, queue: Promise.resolve(), path: null, bitrate: 0, last: null };
    viewers.set(v.id, v);
  }
  return v;
}

function onViewerMode(msg) {
  if (!live || !stream) return;
  const v = ensureViewer(msg);
  v.mode = msg.mode;
  v.epoch = msg.epoch;
  v.wc = !!msg.wc;
  v.path = null;
  if (v.mode === 'relay') startRelay(v);
  else startWebRtc(v);
  renderViewers();
}

function removeViewer(id) {
  const v = viewers.get(id);
  if (!v) return;
  closeViewer(v);
  viewers.delete(id);
  renderViewers();
}

function closeViewer(v) {
  stopRelay(v);
  leaveFast(v);
  if (v.pc) {
    v.pc.onconnectionstatechange = null;
    v.pc.close();
    v.pc = null;
  }
}

// ----------------------------------------------------------------- WebRTC
async function startWebRtc(v) {
  closeViewer(v);
  const pc = new RTCPeerConnection({ iceServers: config.iceServers, iceTransportPolicy: forcedIce });
  v.pc = pc;
  v.pendingCandidates = [];

  for (const track of stream.getTracks()) pc.addTrack(track, stream);

  pc.onicecandidate = (e) => {
    if (e.candidate) sig.send({ t: 'signal', to: v.id, data: { candidate: e.candidate } });
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') applyEncoding(pc);
    renderViewers();
  };

  try {
    await pc.setLocalDescription(await pc.createOffer());
    await applyEncoding(pc);
    sig.send({ t: 'signal', to: v.id, data: { description: pc.localDescription } });
  } catch (err) {
    console.error('offer failed', err);
  }
}

async function applyEncoding(pc) {
  const p = preset();
  for (const sender of pc.getSenders()) {
    if (!sender.track) continue;
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    if (sender.track.kind === 'video') {
      params.encodings[0].maxBitrate = p.video;
      params.encodings[0].maxFramerate = p.fps;
      params.degradationPreference = p.hint === 'motion' ? 'maintain-framerate' : 'maintain-resolution';
    } else {
      params.encodings[0].maxBitrate = 128_000;
    }
    try {
      await sender.setParameters(params);
    } catch {
      /* not supported everywhere; defaults are fine */
    }
  }
}

async function onSignal(viewerId, data) {
  const v = viewers.get(viewerId);
  if (!v || !v.pc) return;
  try {
    if (data.description) {
      await v.pc.setRemoteDescription(data.description);
      for (const c of v.pendingCandidates.splice(0)) await v.pc.addIceCandidate(c);
    } else if (data.candidate) {
      if (v.pc.remoteDescription) await v.pc.addIceCandidate(data.candidate);
      else v.pendingCandidates.push(data.candidate);
    }
  } catch (err) {
    console.warn('signal error', err);
  }
}

// ------------------------------------------------------- TCP relay (fallback)
// Two flavours share the WebSocket:
//  - fast (WebCodecs): ONE shared low-latency encoder for all relay viewers, frames are sent
//    individually, and when the link is congested frames are dropped and bitrate is lowered
//    (what RustDesk does). Needs Chrome/Edge on the broadcasting side.
//  - compatibility (MediaRecorder): one recorder per viewer, a continuous WebM stream.
function startRelay(v) {
  closeViewer(v);
  if (v.wc && fastSupported) startFast(v);
  else startRecorder(v);
}

const fastSupported =
  typeof VideoEncoder === 'function' && typeof AudioEncoder === 'function' && typeof MediaStreamTrackProcessor === 'function';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- fast relay (WebCodecs)
const fastViewers = new Set();
let fast = null;
const UPSTREAM_BACKLOG = 768 * 1024; // bytes queued on the broadcaster's own WebSocket before frames are dropped
const MIN_BITRATE = 400_000;

async function startFast(v) {
  try {
    await ensureFast();
  } catch (err) {
    console.warn('Fast relay unavailable, using compatibility relay:', err);
    v.wc = false;
    if (viewers.get(v.id) === v) startRecorder(v);
    return;
  }
  if (viewers.get(v.id) !== v || v.mode !== 'relay') return;
  v.fast = true;
  sig.send({ t: 'relay-meta', viewerId: v.id, epoch: v.epoch, meta: { kind: 'wc', codec: fast.codec, audio: fast.audio } });
  fastViewers.add(v);
  fast.forceKey = true;
  renderViewers();
}

function leaveFast(v) {
  fastViewers.delete(v);
  v.fast = false;
  if (!fastViewers.size && fast) {
    fast.stop();
    fast = null;
  }
}

function ensureFast() {
  if (!fast) {
    fast = createFast();
    const mine = fast;
    mine.ready.catch(() => {
      if (fast === mine) fast = null;
    });
  }
  return fast.ready;
}

function createFast() {
  const p = preset();
  const st = {
    stopped: false,
    video: null,
    audioEnc: null,
    audio: null,
    codec: '',
    cfg: null,
    size: [0, 0],
    forceKey: true,
    lastKeyAt: 0,
    lastEncodeAt: 0,
    dropped: 0,
    calm: 0,
    cap: p.video,
    bitrate: Math.min(p.video, 3_000_000),
    fpsCap: p.fps,
    readers: [],
    timer: null,
    stop() {
      st.stopped = true;
      clearInterval(st.timer);
      for (const r of st.readers) r.cancel().catch(() => {});
      try {
        st.video && st.video.state !== 'closed' && st.video.close();
        st.audioEnc && st.audioEnc.state !== 'closed' && st.audioEnc.close();
      } catch {
        /* already closed */
      }
    },
  };

  const fpsFor = (bitrate) => (bitrate < 1_200_000 ? 15 : bitrate < 2_500_000 ? 24 : p.fps);

  const sendToViewers = (data, flags, tsUs) => {
    const ms = Math.floor(tsUs / 1000) >>> 0;
    for (const v of fastViewers) {
      const frame = new Uint8Array(WC_FRAME.header + 4 + data.length);
      const dv = new DataView(frame.buffer);
      dv.setUint32(0, v.num);
      frame[4] = v.epoch;
      frame[5] = flags;
      dv.setUint32(6, ms);
      frame.set(data, WC_FRAME.header + 4);
      sig.sendBinary(frame);
    }
  };

  const onVideoChunk = (chunk) => {
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    sendToViewers(data, (chunk.type === 'key' ? WC_FRAME.key : 0) | WC_FRAME.video, chunk.timestamp);
  };
  const onAudioChunk = (chunk) => {
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    sendToViewers(data, WC_FRAME.audio | WC_FRAME.key, chunk.timestamp);
  };

  const handleFrame = (frame) => {
    if (st.stopped || st.video.state !== 'configured') return frame.close();
    const now = performance.now();
    if (now - st.lastEncodeAt < 1000 / st.fpsCap - 3) return frame.close(); // frame-rate cap
    // Congestion: drop the raw frame BEFORE encoding, so the encoder's reference chain stays valid.
    if (sig.buffered > UPSTREAM_BACKLOG || st.video.encodeQueueSize > 3) {
      st.dropped++;
      return frame.close();
    }
    const w = frame.displayWidth;
    const h = frame.displayHeight;
    let key = st.forceKey || now - st.lastKeyAt > 10_000;
    if (w !== st.size[0] || h !== st.size[1]) {
      st.size = [w, h];
      st.cfg = { ...st.cfg, width: w, height: h };
      st.video.configure(st.cfg);
      key = true;
    }
    st.video.encode(frame, { keyFrame: key });
    frame.close();
    if (key) {
      st.forceKey = false;
      st.lastKeyAt = now;
    }
    st.lastEncodeAt = now;
  };

  st.ready = (async () => {
    const vtrack = stream.getVideoTracks()[0];
    if (!vtrack) throw new Error('no video track');
    const vreader = new MediaStreamTrackProcessor({ track: vtrack, maxBufferSize: 1 }).readable.getReader();
    st.readers.push(vreader);
    const first = await vreader.read();
    if (first.done) throw new Error('capture ended');

    const w = first.value.displayWidth;
    const h = first.value.displayHeight;
    st.size = [w, h];
    let chosen = null;
    for (const codec of ['vp8', 'vp09.00.10.08', 'avc1.42E01F']) {
      const cfg = { codec, width: w, height: h, bitrate: st.bitrate, framerate: st.fpsCap, latencyMode: 'realtime', bitrateMode: 'variable' };
      if (codec.startsWith('avc1')) cfg.avc = { format: 'annexb' };
      const res = await VideoEncoder.isConfigSupported(cfg).catch(() => ({ supported: false }));
      if (res.supported) {
        chosen = cfg;
        break;
      }
    }
    if (!chosen) {
      first.value.close();
      throw new Error('no supported video encoder');
    }
    st.cfg = chosen;
    st.codec = chosen.codec;
    st.video = new VideoEncoder({ output: onVideoChunk, error: (e) => console.error('video encoder error', e) });
    st.video.configure(chosen);

    // Audio (optional): wait briefly for the first block to learn rate and channels.
    const atrack = stream.getAudioTracks()[0];
    let audioReader = null;
    let firstAudio = null;
    if (atrack) {
      audioReader = new MediaStreamTrackProcessor({ track: atrack, maxBufferSize: 30 }).readable.getReader();
      st.readers.push(audioReader);
      const got = await Promise.race([audioReader.read(), wait(1500).then(() => null)]);
      if (got && !got.done) firstAudio = got.value;
    }
    if (firstAudio) {
      const acfg = { codec: 'opus', sampleRate: firstAudio.sampleRate, numberOfChannels: firstAudio.numberOfChannels, bitrate: 96_000 };
      const sup = await AudioEncoder.isConfigSupported(acfg).catch(() => ({ supported: false }));
      if (sup.supported) {
        st.audioEnc = new AudioEncoder({ output: onAudioChunk, error: (e) => console.error('audio encoder error', e) });
        st.audioEnc.configure(acfg);
        st.audio = { sampleRate: acfg.sampleRate, channels: acfg.numberOfChannels };
        st.audioEnc.encode(firstAudio);
      }
      firstAudio.close();
      if (st.audioEnc) {
        (async () => {
          for (;;) {
            const r = await audioReader.read().catch(() => ({ done: true }));
            if (r.done || st.stopped) break;
            if (st.audioEnc.state === 'configured' && st.audioEnc.encodeQueueSize < 20) st.audioEnc.encode(r.value);
            r.value.close();
          }
        })();
      }
    }

    handleFrame(first.value);
    (async () => {
      for (;;) {
        const r = await vreader.read().catch(() => ({ done: true }));
        if (r.done || st.stopped) break;
        handleFrame(r.value);
      }
    })();

    // Adapt to the link once a second: congested -> lower bitrate/fps, calm -> creep back up.
    st.timer = setInterval(() => {
      const congested = st.dropped > 0 || sig.buffered > 256 * 1024;
      st.dropped = 0;
      let target = st.bitrate;
      if (congested) {
        target = Math.max(MIN_BITRATE, st.bitrate * 0.7);
        st.calm = 0;
      } else if (++st.calm >= 3) {
        target = Math.min(st.cap, st.bitrate * 1.2);
        st.calm = 0;
      }
      if (Math.abs(target - st.bitrate) / st.bitrate > 0.08 && st.video.state === 'configured') {
        st.bitrate = target;
        st.fpsCap = fpsFor(target);
        st.cfg = { ...st.cfg, bitrate: Math.round(target), framerate: st.fpsCap };
        st.video.configure(st.cfg);
        st.forceKey = true;
      }
    }, 1000);
  })();

  return st;
}

// ---- compatibility relay (MediaRecorder)
function pickMime(hasAudio) {
  // The codec list must match the tracks actually recorded, or the viewer's MSE rejects it.
  const candidates = hasAudio
    ? ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/mp4;codecs=avc1.42E01F,mp4a.40.2']
    : ['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/mp4;codecs=avc1.42E01F'];
  return candidates.find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
}

// One MediaRecorder per viewer: each gets its own header + keyframe, so any viewer can join or
// resync at any moment without disturbing the others.
function startRecorder(v) {
  const hasAudio = stream.getAudioTracks().length > 0;
  const mime = pickMime(hasAudio);
  if (!mime) return console.error('MediaRecorder is not available in this browser');

  const epoch = v.epoch;
  const recorder = new MediaRecorder(stream, {
    mimeType: mime,
    videoBitsPerSecond: preset().relay,
    audioBitsPerSecond: hasAudio ? 128_000 : undefined,
  });
  v.recorder = recorder;

  recorder.ondataavailable = (e) => {
    if (!e.data.size || v.recorder !== recorder) return;
    v.queue = v.queue.then(async () => {
      if (v.recorder !== recorder) return;
      const body = await e.data.arrayBuffer();
      const frame = new Uint8Array(WC_FRAME.header + body.byteLength);
      const dv = new DataView(frame.buffer);
      dv.setUint32(0, v.num);
      frame[4] = epoch;
      frame[5] = 0; // flags: plain byte stream
      frame.set(new Uint8Array(body), WC_FRAME.header);
      sig.sendBinary(frame);
    });
  };

  sig.send({ t: 'relay-meta', viewerId: v.id, epoch, meta: { kind: 'recorder', mime } });
  recorder.start(100);
}

function stopRelay(v) {
  if (!v.recorder) return;
  const recorder = v.recorder;
  v.recorder = null;
  try {
    if (recorder.state !== 'inactive') recorder.stop();
  } catch {
    /* already stopped */
  }
}

// ---------------------------------------------------------------- UI list
function renderViewers() {
  el.viewersEmpty.hidden = viewers.size > 0;
  el.viewers.replaceChildren();
  for (const v of viewers.values()) {
    const row = document.createElement('div');
    row.className = 'row';
    row.dataset.id = v.id;
    const name = document.createElement('span');
    name.className = 'row-name';
    name.textContent = `Viewer ${v.id.slice(1)}`;
    const badge = document.createElement('span');
    const info = document.createElement('span');
    info.className = 'row-info';
    badge.className = 'pill off';
    badge.textContent = 'negotiating...';
    if (v.mode === 'relay') {
      const path = v.fast ? PATH.relayFast : PATH.relayTcp;
      badge.className = `pill ${path.kind}`;
      badge.textContent = path.label;
    } else if (v.path) {
      badge.className = `pill ${v.path.kind}`;
      badge.textContent = v.path.label;
      info.textContent = [v.path.rtt != null ? `${v.path.rtt} ms` : '', v.bitrate ? formatMbps(v.bitrate) : ''].filter(Boolean).join(' · ');
    }
    row.append(name, badge, info);
    el.viewers.append(row);
  }
}

// Poll connection stats for the viewer list (path type, rtt, bitrate).
setInterval(async () => {
  let changed = false;
  for (const v of viewers.values()) {
    if (!v.pc || v.mode !== 'webrtc' || v.pc.connectionState !== 'connected') continue;
    try {
      v.path = await describePath(v.pc);
      const stats = await v.pc.getStats();
      let bytes = 0;
      stats.forEach((r) => {
        if (r.type === 'outbound-rtp') bytes += r.bytesSent || 0;
      });
      const now = performance.now();
      if (v.last) v.bitrate = ((bytes - v.last.bytes) * 8) / ((now - v.last.t) / 1000);
      v.last = { bytes, t: now };
      changed = true;
    } catch {
      /* connection closing */
    }
  }
  if (changed) renderViewers();
}, 2000);

// -------------------------------------------------------------------- boot
setPill(el.status, 'Not broadcasting', 'off');
loadConfig()
  .then((c) => {
    config = c;
    updateShareLinks();
  })
  .catch((err) => showError(err.message));
