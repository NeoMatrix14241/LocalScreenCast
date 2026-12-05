import { $, loadConfig, copyText } from './common.js';

const TESTS = [
  { id: 'tcp', name: 'TCP — HTTPS page and API', hint: 'Needed. The page you are looking at already used it.' },
  { id: 'ws', name: 'TCP — WebSocket (signaling and TCP relay)', hint: 'Needed. Carries the stream when UDP is blocked.' },
  { id: 'stun', name: 'UDP — STUN (server answers from this device)', hint: 'Optional.' },
  { id: 'turn', name: 'UDP — TURN relay allocation', hint: 'Optional. Lets the stream relay over UDP.' },
];

const rows = new Map();
const results = $('results');

function buildRows() {
  results.replaceChildren();
  for (const t of TESTS) {
    const row = document.createElement('div');
    row.className = 'row';
    const name = document.createElement('span');
    name.className = 'row-name';
    name.textContent = t.name;
    const pill = document.createElement('span');
    pill.className = 'pill off';
    pill.textContent = 'waiting';
    const info = document.createElement('span');
    info.className = 'row-info';
    info.textContent = t.hint;
    row.append(name, pill, info);
    results.append(row);
    rows.set(t.id, { pill, info });
  }
}

function set(id, state, detail) {
  const r = rows.get(id);
  const map = { run: ['warn', 'testing...'], ok: ['good', 'reachable'], fail: ['bad', 'blocked / not reachable'], skip: ['off', 'skipped'] };
  r.pill.className = `pill ${map[state][0]}`;
  r.pill.textContent = map[state][1];
  if (detail) r.info.textContent = detail;
}

async function testTcp() {
  set('tcp', 'run');
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    set('tcp', res.ok ? 'ok' : 'fail', res.ok ? '' : `Server answered HTTP ${res.status}.`);
    return res.ok;
  } catch {
    set('tcp', 'fail', 'No answer.');
    return false;
  }
}

function testWs() {
  set('ws', 'run');
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      set('ws', ok ? 'ok' : 'fail', ok ? '' : 'WebSocket could not connect.');
      resolve(ok);
    };
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/`);
    const timer = setTimeout(() => finish(false), 4000);
    ws.onopen = () => finish(true);
    ws.onerror = () => finish(false);
  });
}

/** Resolves true when the browser gathers an ICE candidate of the wanted type from the server. */
function gather(iceServers, wantType, timeoutMs) {
  return new Promise((resolve) => {
    const pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: wantType === 'relay' ? 'relay' : 'all' });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      pc.close();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    pc.onicecandidate = (e) => {
      if (!e.candidate) finish(false);
      else if (e.candidate.type === wantType) finish(true);
    };
    pc.createDataChannel('probe');
    pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(() => finish(false));
  });
}

async function testUdp(config) {
  const server = config.iceServers[0];
  if (!server || !config.turnPort) {
    set('stun', 'skip', 'The UDP helper is disabled on the server (DISABLE_TURN=1).');
    set('turn', 'skip', 'The UDP helper is disabled on the server (DISABLE_TURN=1).');
    return { stun: null, turn: null };
  }
  const urls = [].concat(server.urls);
  set('stun', 'run');
  const stun = await gather([{ urls: urls.filter((u) => u.startsWith('stun:')) }], 'srflx', 5000);
  set('stun', stun ? 'ok' : 'fail', stun ? '' : `No answer on UDP ${config.turnPort}.`);

  set('turn', 'run');
  const turnUrls = urls.filter((u) => u.startsWith('turn:'));
  const turn = await gather([{ urls: turnUrls, username: server.username, credential: server.credential }], 'relay', 6000);
  set('turn', turn ? 'ok' : 'fail', turn ? '' : `No relay on UDP ${config.turnPort}.`);
  return { stun, turn };
}

function fixBlock(title, command) {
  const wrap = document.createElement('div');
  wrap.className = 'fix';
  const label = document.createElement('p');
  label.className = 'small muted';
  label.textContent = title;
  const box = document.createElement('div');
  box.className = 'link-box';
  const code = document.createElement('div');
  code.className = 'link';
  code.textContent = command;
  const copy = document.createElement('button');
  copy.textContent = 'Copy';
  copy.addEventListener('click', async () => {
    copy.textContent = (await copyText(command)) ? 'Copied' : 'Failed';
    setTimeout(() => (copy.textContent = 'Copy'), 1500);
  });
  box.append(code, copy);
  wrap.append(label, box);
  return wrap;
}

function verdict(config, r) {
  const card = $('verdictCard');
  const fixes = $('fixes');
  fixes.replaceChildren();
  card.hidden = false;
  const tcpOk = r.tcp && r.ws;
  const udpOk = r.stun !== false && r.turn !== false;

  if (!tcpOk) {
    $('verdictTitle').textContent = 'Blocked: TCP ' + config.port;
    $('verdictText').textContent = 'Nothing can stream until this is open on the server PC (the one running npm start).';
  } else if (!udpOk) {
    $('verdictTitle').textContent = 'Works, using the TCP relay';
    $('verdictText').textContent =
      `UDP ${config.turnPort} is blocked or in use on the server PC. Streaming still works through TCP ${config.port}, with a little more latency. Open UDP ${config.turnPort} to allow the UDP relay.`;
  } else if (r.stun === null) {
    $('verdictTitle').textContent = 'TCP works (UDP relay is off)';
    $('verdictText').textContent =
      `The UDP helper is switched off or could not start on the server (see the server console). Streaming uses a direct connection when possible and otherwise the TCP relay on port ${config.port}.`;
  } else {
    $('verdictTitle').textContent = 'All good';
    $('verdictText').textContent = 'TCP and UDP are reachable from this device. Viewers can use every connection path.';
  }

  if (!tcpOk) {
    fixes.append(
      fixBlock('Windows (server PC, as Administrator):', `netsh advfirewall firewall add rule name="LocalScreenCast" dir=in action=allow protocol=TCP localport=${config.port}`),
      fixBlock('Linux (server PC):', `sudo ufw allow ${config.port}/tcp`)
    );
  }
  if (config.turnPort && !udpOk) {
    fixes.append(
      fixBlock('Windows (server PC, as Administrator):', `netsh advfirewall firewall add rule name="LocalScreenCast TURN" dir=in action=allow protocol=UDP localport=${config.turnPort}`),
      fixBlock('Linux (server PC):', `sudo ufw allow ${config.turnPort}/udp`)
    );
  }
}

let running = false;
async function runAll() {
  if (running) return;
  running = true;
  $('runBtn').disabled = true;
  $('verdictCard').hidden = true;
  buildRows();
  const here = location.hostname;
  $('localWarn').hidden = !(here === 'localhost' || here === '127.0.0.1' || here === '[::1]');
  try {
    const config = await loadConfig();
    const tcp = await testTcp();
    const ws = await testWs();
    const udp = await testUdp(config);
    verdict(config, { tcp, ws, ...udp });
  } finally {
    running = false;
    $('runBtn').disabled = false;
  }
}

$('runBtn').addEventListener('click', runAll);
runAll();
