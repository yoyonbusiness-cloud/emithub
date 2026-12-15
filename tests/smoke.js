const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { io: connectSocket } = require('socket.io-client');

let BASE = '';
const testRoot = path.join(__dirname, '..', 'tmp', `smoke-${process.pid}`);
let failures = 0;
let passes = 0;

function log(ok, msg) {
  const line = `${ok ? 'PASS' : 'FAIL'} ${msg}`;
  console.log(line);
  if (ok) passes++; else failures++;
}

async function wait(ms) { return new Promise(r => setTimeout(r, ms)); }

function socketEvent(socket, event, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), timeoutMs);
    socket.once(event, (...args) => {
      clearTimeout(timer);
      resolve(args);
    });
  });
}

function findAvailablePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(error => error ? reject(error) : resolve(port));
    });
  });
}

function req(method, urlPath, { headers = {}, body, json } = {}) {
  return new Promise((resolve, reject) => {
    const data = body != null ? body : (json != null ? JSON.stringify(json) : null);
    const u = new URL(urlPath, BASE);
    const opts = {
      method,
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      headers: { ...headers }
    };
    if (data && !opts.headers['Content-Length']) opts.headers['Content-Length'] = Buffer.byteLength(data);
    if (json != null && !opts.headers['Content-Type']) opts.headers['Content-Type'] = 'application/json';
    const r = http.request(opts, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let parsed = null;
        try { parsed = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, buf, text, json: parsed });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

async function run() {
  const port = await findAvailablePort();
  BASE = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      EMIT_CORS_ORIGIN: '*',
      EMIT_DATA_DIR: path.join(testRoot, 'data'),
      EMIT_TEMP_DIR: path.join(testRoot, 'temp'),
      EMIT_OFFLINE_LAN: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let out = '';
  const sockets = [];
  server.stdout.on('data', d => out += d.toString());
  server.stderr.on('data', d => out += d.toString());

  try {
    for (let i = 0; i < 50; i++) {
      if (out.includes('Server running') || server.exitCode !== null) break;
      await wait(100);
    }
    const started = out.includes('Server running');
    log(started, 'server starts');
    if (!started) {
      console.error(`Test server failed to start:\n${out}`);
      process.exitCode = 1;
      return;
    }

    const root = await req('GET', '/');
    log(root.status === 200 && root.text.includes('Create room'), 'home page serves and contains core flow');
    log(root.text.includes('Security:'), 'home page includes security disclosure');
    log(root.text.includes('vendor/socket.io.min.js'), 'home page uses bundled offline libraries');

    const manifest = await req('GET', '/manifest.json');
    log(manifest.status === 200
      && manifest.json?.icons?.some(icon => icon.src === '/icon-192.png' && icon.sizes === '192x192')
      && manifest.json?.icons?.some(icon => icon.src === '/icon-512.png' && icon.sizes === '512x512'),
    'PWA manifest includes required icon sizes');

    for (const p of [
      '/app.js', '/styles.css', '/dialog-components.css', '/manifest.json', '/drop.html',
      '/favicon.png', '/icon-192.png', '/icon-512.png',
      '/vendor/qrcode.min.js', '/vendor/jszip.min.js', '/vendor/socket.io.min.js',
      '/vendor/fontawesome/css/all.min.css'
    ]) {
      const r = await req('GET', p);
      log(r.status === 200, `static asset ${p} returns 200`);
    }

    const ice = await req('GET', '/api/ice-servers');
    log(ice.status === 200 && ice.json && ice.json.offlineLan && ice.json.iceServers.length === 0, 'offline mode advertises LAN-only ICE');

    const preflight = await req('OPTIONS', '/api/ice-servers', {
      headers: {
        Origin: 'https://appassets.androidplatform.net',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Private-Network': 'true'
      }
    });
    log(preflight.status === 204
      && preflight.headers['access-control-allow-origin'] === '*'
      && preflight.headers['access-control-allow-private-network'] === 'true',
    'Android LAN requests pass CORS and private-network preflight');

    for (const p of [
      '/server.js', '/package.json', '/.env', '/.gitignore',
      '/README.md', '/CODE_CHANGES.md', '/CONTRIBUTING.md', '/tests/smoke.js'
    ]) {
      const r = await req('GET', p);
      log(r.status === 404, `sensitive path ${p} is blocked`);
    }

    const feedbackStatuses = [];
    for (let i = 0; i < 6; i++) {
      const feedback = await req('POST', '/api/feedback', {
        headers: { 'X-Forwarded-For': `198.51.100.${i + 1}` },
        json: { message: `rate-limit smoke ${i}` }
      });
      feedbackStatuses.push(feedback.status);
    }
    log(feedbackStatuses.slice(0, 5).every(status => status === 200) && feedbackStatuses[5] === 429,
      'rate limits ignore spoofed forwarded IP headers');

    const badToken = await req('GET', '/drop-info/..bad!token');
    log(badToken.status === 400, 'invalid drop token is rejected');

    const unknownToken = 'unregistered-upload-session';
    const unknownBoundary = '----unknownsession' + Date.now();
    const unknownBody = Buffer.from(
      `--${unknownBoundary}\r\nContent-Disposition: form-data; name="token"\r\n\r\n${unknownToken}\r\n` +
      `--${unknownBoundary}\r\nContent-Disposition: form-data; name="index"\r\n\r\n0\r\n` +
      `--${unknownBoundary}\r\nContent-Disposition: form-data; name="chunk"; filename="chunk"\r\nContent-Type: application/octet-stream\r\n\r\n` +
      'untrusted chunk\r\n' +
      `--${unknownBoundary}--\r\n`
    );
    const unknownUpload = await req('POST', '/upload-chunk', {
      headers: { 'Content-Type': `multipart/form-data; boundary=${unknownBoundary}` },
      body: unknownBody
    });
    const unknownPartsPath = path.join(testRoot, 'temp', 'drops', unknownToken);
    log(unknownUpload.status === 404 && !fs.existsSync(unknownPartsPath), 'unknown upload session is rejected before writing to disk');

    // Hosted drop flow: session -> chunk -> finalize -> info -> download
    const plain = Buffer.from('smoke-test-content');
    const fileContent = Buffer.concat([plain, Buffer.alloc(16, 1)]); // simulate ciphertext size (plain + 16-byte tag)
    const clientToken = `client-session-${process.pid}-${Date.now()}`;
    const session = await req('POST', '/upload-session', { json: { token: clientToken, name: '<svg onload=alert(1)>.txt', size: plain.length, expiry: 60000 } });
    log(session.status === 200 && session.json && session.json.token === clientToken, 'client-requested upload session created');

    if (session.json && session.json.token) {
      const token = session.json.token;
      const badBoundary = '----badchunk' + Date.now();
      const badChunkBody = Buffer.from(
        `--${badBoundary}\r\nContent-Disposition: form-data; name="token"\r\n\r\n${token}\r\n` +
        `--${badBoundary}\r\nContent-Disposition: form-data; name="index"\r\n\r\n0\r\n` +
        `--${badBoundary}\r\nContent-Disposition: form-data; name="chunk"; filename="chunk"\r\nContent-Type: application/octet-stream\r\n\r\n` +
        'invalid ciphertext\r\n' +
        `--${badBoundary}--\r\n`
      );
      const badChunk = await req('POST', '/upload-chunk', {
        headers: { 'Content-Type': `multipart/form-data; boundary=${badBoundary}` },
        body: badChunkBody
      });
      const partPath = path.join(testRoot, 'temp', 'drops', token, 'parts', '0');
      log(badChunk.status === 400 && !fs.existsSync(partPath), 'rejected chunk is removed from disk');

      const boundary = '----smokeboundary' + Date.now();
      const part = (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
      const fileHead = `--${boundary}\r\nContent-Disposition: form-data; name="chunk"; filename="chunk"\r\nContent-Type: application/octet-stream\r\n\r\n`;
      const tail = `\r\n--${boundary}--\r\n`;
      const body = Buffer.concat([
        Buffer.from(part('token', token) + part('index', '0') + fileHead),
        fileContent,
        Buffer.from(tail)
      ]);
      const up = await req('POST', '/upload-chunk', { headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }, body });
      log(up.status === 200, 'upload chunk accepted');

      const fin = await req('POST', '/upload-finalize', { json: { token } });
      log(fin.status === 200, 'upload finalized');

      const tokenReuse = await req('POST', '/upload-session', {
        json: { token, name: 'replacement.txt', size: plain.length, expiry: 60000 }
      });
      log(tokenReuse.status === 409, 'finalized drop token cannot be reused for a new upload');

      const info = await req('GET', `/drop-info/${token}`);
      log(info.status === 200 && info.json && info.json.filename === 'svg onload=alert(1).txt', 'hosted filenames are normalized before storage');

      const dl = await req('GET', `/download-chunk/${token}/0`);
      log(dl.status === 200 && dl.buf.length > 0, 'download chunk returns data');
    }

    const roomId = 'SECURESMOKE';
    const signalingId = `${roomId}:test-secret`;
    const owner = connectSocket(BASE, { transports: ['websocket'] });
    const attacker = connectSocket(BASE, { transports: ['websocket'] });
    const ownerReconnect = connectSocket(BASE, { transports: ['websocket'] });
    sockets.push(owner, attacker, ownerReconnect);
    await Promise.all([
      socketEvent(owner, 'connect'),
      socketEvent(attacker, 'connect'),
      socketEvent(ownerReconnect, 'connect')
    ]);

    const ownerTokenResult = socketEvent(owner, 'room-owner-token');
    const ownerSettingsResult = socketEvent(owner, 'room-settings');
    owner.emit('join-room', signalingId, true, { name: 'Owner' });
    const [ownerToken] = await ownerTokenResult;
    await ownerSettingsResult;
    log(typeof ownerToken?.token === 'string' && ownerToken.token.length >= 40, 'room creator receives a server-issued owner capability');

    const attackerPeerListResult = socketEvent(attacker, 'peer-list');
    const attackerOwnerSettingsResult = new Promise(resolve => {
      const onSettings = () => resolve(true);
      attacker.once('room-settings', onSettings);
      setTimeout(() => {
        attacker.off('room-settings', onSettings);
        resolve(false);
      }, 250);
    });
    attacker.emit('join-room', signalingId, true, { name: '<svg onload=alert(1)>' });
    const [attackerPeerList] = await attackerPeerListResult;
    log(!attackerPeerList.some(peer => peer.name.includes('<') || peer.name.includes('>')), 'peer names are normalized before relay');
    log(!(await attackerOwnerSettingsResult), 'claiming creator status does not grant creator settings');

    const unauthorizedSettingResult = new Promise(resolve => {
      const onSettings = () => resolve(true);
      owner.once('room-settings-update', onSettings);
      setTimeout(() => {
        owner.off('room-settings-update', onSettings);
        resolve(false);
      }, 250);
    });
    attacker.emit('set-force-spectator', true);
    log(!(await unauthorizedSettingResult), 'unverified room members cannot change creator settings');

    const maliciousChatText = '<svg onload="alert(1)">';
    const relayedChatResult = socketEvent(owner, 'chat-message');
    attacker.emit('chat-message', { text: maliciousChatText });
    const [relayedChat] = await relayedChatResult;
    log(
      relayedChat.text === '&lt;svg onload=&quot;alert(1)&quot;&gt;' && relayedChat.textEscaped === true,
      'chat text is HTML-escaped before relay'
    );

    const historyViewer = connectSocket(BASE, { transports: ['websocket'] });
    sockets.push(historyViewer);
    await socketEvent(historyViewer, 'connect');
    const chatHistoryResult = socketEvent(historyViewer, 'chat-history');
    historyViewer.emit('join-room', signalingId, false, { name: 'History Viewer' });
    const [chatHistory] = await chatHistoryResult;
    log(
      chatHistory.some(message => message.text === '&lt;svg onload=&quot;alert(1)&quot;&gt;' && message.textEscaped === true),
      'chat history stores escaped text'
    );
    historyViewer.disconnect();

    const roomDestroyedResult = new Promise(resolve => {
      const onDestroyed = () => resolve(true);
      owner.once('peer-destroyed-room', onDestroyed);
      setTimeout(() => {
        owner.off('peer-destroyed-room', onDestroyed);
        resolve(false);
      }, 250);
    });
    attacker.emit('destroy-room', signalingId);
    attacker.emit('leave-room', signalingId, { strategy: 'immediate' });
    log(!(await roomDestroyedResult), 'a member cannot destroy a multi-peer room without a vote');

    const unjoinedTimerResult = new Promise(resolve => {
      const onDestroyed = () => resolve(true);
      owner.once('peer-destroyed-room', onDestroyed);
      setTimeout(() => {
        owner.off('peer-destroyed-room', onDestroyed);
        resolve(false);
      }, 250);
    });
    ownerReconnect.emit('leave-room', signalingId, { strategy: 'timer', duration: 1 });
    log(!(await unjoinedTimerResult), 'a non-member cannot arm room destruction');

    const attackerRejoinResult = socketEvent(attacker, 'peer-list');
    attacker.emit('join-room', signalingId, false, { name: 'Peer' });
    await attackerRejoinResult;
    const memberTimerResult = new Promise(resolve => {
      const onDestroyed = () => resolve(true);
      owner.once('peer-destroyed-room', onDestroyed);
      setTimeout(() => {
        owner.off('peer-destroyed-room', onDestroyed);
        resolve(false);
      }, 250);
    });
    attacker.emit('leave-room', signalingId, { strategy: 'timer', duration: 1 });
    log(!(await memberTimerResult), 'a non-creator cannot arm room destruction');

    const attackerRestoreResult = socketEvent(attacker, 'peer-list');
    attacker.emit('join-room', signalingId, false, { name: 'Peer' });
    await attackerRestoreResult;
    const peerExitPolicyResult = new Promise(resolve => {
      const onMetadata = metadata => resolve(metadata?.expiresAt === null);
      owner.once('room-metadata', onMetadata);
      setTimeout(() => {
        owner.off('room-metadata', onMetadata);
        resolve(false);
      }, 250);
    });
    attacker.emit('leave-room', signalingId, { strategy: 'on-peer-exit' });
    log(!(await peerExitPolicyResult), 'a non-creator cannot change room expiry policy');
    const attackerPolicyRejoinResult = socketEvent(attacker, 'peer-list');
    attacker.emit('join-room', signalingId, false, { name: 'Peer' });
    await attackerPolicyRejoinResult;

    const authorizedSettingResult = socketEvent(owner, 'room-settings-update');
    owner.emit('set-force-spectator', true);
    const [authorizedSettings] = await authorizedSettingResult;
    log(authorizedSettings.forceSpectatorOnly === true, 'verified room creator retains creator settings access');

    const recoveredOwnerSettings = socketEvent(ownerReconnect, 'room-settings');
    ownerReconnect.emit('join-room', signalingId, true, {
      name: 'Owner Reconnected',
      creatorToken: ownerToken.token
    });
    await recoveredOwnerSettings;
    log(true, 'the owner capability restores creator access after reconnect');

    const rejoinedPeerListResult = socketEvent(attacker, 'peer-list');
    attacker.emit('join-room', signalingId, false, { name: 'Peer' });
    await rejoinedPeerListResult;
    const destructionRequestResult = socketEvent(owner, 'destruction-requested');
    attacker.emit('peer-destroy-request', signalingId);
    await destructionRequestResult;
    const roomDestroyedOnFirstVote = new Promise(resolve => {
      const onDestroyed = () => resolve(true);
      owner.once('peer-destroyed-room', onDestroyed);
      setTimeout(() => {
        owner.off('peer-destroyed-room', onDestroyed);
        resolve(false);
      }, 250);
    });
    await wait(20);
    owner.emit('peer-destroy-accept');
    log(!(await roomDestroyedOnFirstVote), 'room remains active until every participant votes');

    const roomDestroyedOnConsensus = socketEvent(owner, 'peer-destroyed-room');
    const voteCancelledResult = socketEvent(owner, 'destruction-vote-cancelled');
    ownerReconnect.disconnect();
    const [voteCancelled] = await voteCancelledResult;
    log(voteCancelled.reason === 'membership-changed', 'disconnecting during unanimous destruction cancels stale votes');

    const attackerLeaveResult = socketEvent(owner, 'peer-list');
    attacker.emit('leave-room', signalingId, { strategy: 'immediate' });
    await attackerLeaveResult;
    const staleAcceptResult = new Promise(resolve => {
      const onDestroyed = () => resolve(true);
      owner.once('peer-destroyed-room', onDestroyed);
      setTimeout(() => {
        owner.off('peer-destroyed-room', onDestroyed);
        resolve(false);
      }, 250);
    });
    owner.emit('peer-destroy-accept');
    log(!(await staleAcceptResult), 'a late acceptance cannot restart a cancelled vote');

    const attackerRejoinForVote = socketEvent(attacker, 'peer-list');
    attacker.emit('join-room', signalingId, false, { name: 'Peer' });
    await attackerRejoinForVote;
    const retryDestructionRequest = socketEvent(owner, 'destruction-requested');
    const initialRetryVoteUpdate = socketEvent(owner, 'destruction-vote-update');
    attacker.emit('peer-destroy-request', signalingId);
    await Promise.all([retryDestructionRequest, initialRetryVoteUpdate]);
    const retryVoteUpdate = socketEvent(owner, 'destruction-vote-update');
    owner.emit('peer-destroy-accept');
    const [retryVoteState] = await retryVoteUpdate;
    log(retryVoteState.accepted === 2 && retryVoteState.required === 2,
      'fresh destruction vote includes only current room members');
    await roomDestroyedOnConsensus;
    log(true, 'a fresh unanimous vote destroys the room after membership changes');

    console.log(`\nSmoke result: ${passes} passed, ${failures} failed`);
    process.exitCode = failures ? 1 : 0;
  } finally {
    sockets.forEach(socket => socket.disconnect());
    await new Promise(resolve => {
      if (server.exitCode !== null) {
        resolve();
        return;
      }
      server.once('exit', resolve);
      try { server.kill(); } catch { resolve(); }
    });
    fs.rmSync(testRoot, { recursive: true, force: true });
  }
}

run().catch(err => { console.error(err); process.exitCode = 1; });
