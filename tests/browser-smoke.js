const { spawn } = require('child_process');
const path = require('path');

const PORT = 3102;
const BASE = `http://localhost:${PORT}`;

async function wait(ms){ return new Promise(r=>setTimeout(r,ms)); }

(async () => {
  let puppeteer;
  try { puppeteer = require('puppeteer'); } catch {
    console.error('FAIL browser smoke: puppeteer not available');
    process.exitCode = 1;
    return;
  }
  const server = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore','pipe','pipe']
  });
  let out=''; server.stdout.on('data',d=>out+=d.toString()); server.stderr.on('data',d=>out+=d.toString());
  for (let i=0;i<50;i++){ if(out.includes('Server running')) break; await wait(100); }
  let browser;
  let peerContext;
  try {
    browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
    const page = await browser.newPage();
    const peerDiagnostics = [];
    page.on('console', message => {
      if (message.type() === 'error') peerDiagnostics.push(`desktop: ${message.text()}`);
    });
    await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 15000 });
    const accessibleControls = await page.evaluate(() => {
      const tablist = document.getElementById('emit-tabs-bar');
      const tabs = [...(tablist?.querySelectorAll('[role="tab"]') || [])];
      const unlabeledIconButtons = [...document.querySelectorAll('button')]
        .filter(button => button.querySelector('i, svg')
          && !button.textContent.trim()
          && !button.getAttribute('aria-label')
          && !button.getAttribute('aria-labelledby'))
        .map(button => button.id || button.title || button.className);
      return {
        tablistRole: tablist?.getAttribute('role'),
        mainLandmarkCount: document.querySelectorAll('main').length,
        tabPanelsAreDivs: tabs.every(tab =>
          document.getElementById(tab.getAttribute('aria-controls'))?.tagName === 'DIV'),
        tabsHaveSemantics: tabs.length > 0
          && tabs.every(tab => tab.getAttribute('aria-selected') !== null
            && tab.hasAttribute('aria-controls')
            && tab.hasAttribute('tabindex')),
        oneTabIsSelected: tabs.filter(tab => tab.getAttribute('aria-selected') === 'true').length === 1,
        unlabeledIconButtons
      };
    });
    const accessibleControlsPass = accessibleControls.tablistRole === 'tablist'
      && accessibleControls.mainLandmarkCount === 1
      && accessibleControls.tabPanelsAreDivs
      && accessibleControls.tabsHaveSemantics
      && accessibleControls.oneTabIsSelected
      && accessibleControls.unlabeledIconButtons.length === 0;
    console.log(accessibleControlsPass
      ? 'PASS workspace tabs and icon buttons have accessible names'
      : 'FAIL workspace tabs and icon buttons have accessible names');
    if (!accessibleControlsPass) {
      console.log(accessibleControls);
      process.exitCode = 1;
    }

    const homeSectionFrames = await page.evaluate(() => {
      const actions = document.querySelector('.home-actions');
      const activity = document.querySelector('.hero-card-side > .sleek-card');
      const actionStyle = getComputedStyle(actions);
      const activityStyle = getComputedStyle(activity);
      return {
        actionsBorder: actionStyle.borderStyle,
        actionsBackground: actionStyle.backgroundColor,
        activityBorder: activityStyle.borderStyle,
        activityBackground: activityStyle.backgroundColor
      };
    });
    const homeSectionFramesPass = homeSectionFrames.actionsBorder === 'solid'
      && homeSectionFrames.actionsBackground !== 'rgba(0, 0, 0, 0)'
      && homeSectionFrames.activityBorder === 'solid'
      && homeSectionFrames.activityBackground !== 'rgba(0, 0, 0, 0)';
    console.log(homeSectionFramesPass
      ? 'PASS home actions and recent activity are visually grouped'
      : 'FAIL home actions and recent activity are visually grouped');
    if (!homeSectionFramesPass) {
      console.log(homeSectionFrames);
      process.exitCode = 1;
    }

    const lightSurfaceTokenColors = await page.evaluate(() => {
      const previousTheme = document.documentElement.getAttribute('data-theme');
      document.documentElement.setAttribute('data-theme', 'light');
      const result = {
        liveStats: getComputedStyle(document.getElementById('live-stats-pill')).backgroundColor,
        commandForm: getComputedStyle(document.getElementById('command-palette-form-container')).backgroundColor
      };
      if (previousTheme) document.documentElement.setAttribute('data-theme', previousTheme);
      else document.documentElement.removeAttribute('data-theme');
      return result;
    });
    const commandFormAlpha = lightSurfaceTokenColors.commandForm.match(
      /^rgba\(15, 23, 42, ([\d.]+)\)$/
    );
    const lightSurfaceTokensPass = lightSurfaceTokenColors.liveStats === 'rgba(15, 23, 42, 0.035)'
      && commandFormAlpha
      && Math.abs(Number(commandFormAlpha[1]) - 0.025) < 0.002;
    console.log(lightSurfaceTokensPass
      ? 'PASS inline surfaces follow light theme tokens'
      : 'FAIL inline surfaces follow light theme tokens');
    if (!lightSurfaceTokensPass) {
      console.log(lightSurfaceTokenColors);
      process.exitCode = 1;
    }

    const unsafeText = '<svg onload="window.__smokeXss = true">name</svg>';
    const safeTextRendering = await page.evaluate(value => {
      window.showToast(value, value);
      window.renderDestructionVoteLists([value], [value]);
      window.showHostedResumeModal('browser-smoke', [value], () => {});
      window.setPeerTyping(value, true);
      window.createTransferElement(value, value, 1, true);
      const encodedValue = value.replace(/[&<>"']/g, character => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
      })[character]);
      window.appendToChatLog('Peer', encodedValue, false, false, 'chat-escaped-smoke', true);
      const toast = document.querySelector('.toast');
      const resumeModal = document.getElementById('hosted-resume-modal');
      const typingIndicator = document.getElementById('chat-typing-indicator');
      const transfer = document.getElementById('transfers-container').lastElementChild;
      const chatEntry = document.getElementById('chat-escaped-smoke');
      const result = {
        toastText: toast.textContent.includes(value),
        toastHasSvg: !!toast.querySelector('svg'),
        voteText: document.getElementById('destruction-accepted-list').textContent.includes(value),
        voteHasSvg: !!document.getElementById('destruction-accepted-list').querySelector('svg'),
        resumeText: resumeModal.querySelector('.hosted-resume-files').textContent.includes(value),
        resumeHasSvg: !!resumeModal.querySelector('.hosted-resume-files svg'),
        typingText: typingIndicator.textContent.includes(value),
        typingHasSvg: !!typingIndicator.querySelector('svg'),
        chatText: chatEntry.textContent.includes(value),
        chatHasSvg: !!chatEntry.querySelector('svg'),
        transferText: transfer.textContent.includes(value),
        transferHasSvg: !!transfer.querySelector('svg'),
        transferHasImage: !!transfer.querySelector('img'),
        executed: !!window.__smokeXss
      };
      resumeModal.style.display = 'none';
      toast.remove();
      chatEntry.remove();
      transfer.remove();
      window.setPeerTyping(value, false);
      return result;
    }, unsafeText);
    const safeTextRenderingPass = safeTextRendering.toastText
      && !safeTextRendering.toastHasSvg
      && safeTextRendering.voteText
      && !safeTextRendering.voteHasSvg
      && safeTextRendering.resumeText
      && !safeTextRendering.resumeHasSvg
      && safeTextRendering.typingText
      && !safeTextRendering.typingHasSvg
      && safeTextRendering.chatText
      && !safeTextRendering.chatHasSvg
      && safeTextRendering.transferText
      && !safeTextRendering.transferHasSvg
      && !safeTextRendering.transferHasImage
      && !safeTextRendering.executed;
    console.log(safeTextRenderingPass
      ? 'PASS peer-controlled text renders without HTML execution'
      : 'FAIL peer-controlled text renders without HTML execution');
    if (!safeTextRenderingPass) {
      console.log(safeTextRendering);
      process.exitCode = 1;
    }

    const unsafeAttributeValue = 'transfer-"><img src=x onerror="window.__activityXss = true">';
    const safeModalAndActivityRendering = await page.evaluate(value => {
      const modal = window.uiShared.CustomDialog._createModal(value, value, true, value);
      const tracker = window.ActivityTracker;
      const originalTransfers = tracker.state.transfers;
      const originalHandler = tracker.handleTransferAction;
      const originalActivityContainer = tracker.panelRefs.activityContainer;
      tracker.state.transfers = {
        [value]: { name: value, progress: 0, speedHistory: [] }
      };
      const container = document.createElement('div');
      container.innerHTML = tracker.renderTransfersSection();
      document.body.appendChild(container);
      let handledFileId = null;
      tracker.panelRefs.activityContainer = container;
      tracker.setupEventListeners();
      tracker.handleTransferAction = fileId => { handledFileId = fileId; };
      container.querySelector('button').click();
      tracker.handleTransferAction = originalHandler;
      tracker.panelRefs.activityContainer = originalActivityContainer;
      tracker.state.transfers = originalTransfers;
      const result = {
        modalText: modal.querySelector('h2').textContent === value
          && modal.querySelector('p').textContent === value
          && modal.querySelector('input').value === value
          && !modal.querySelector('img'),
        activityText: container.textContent.includes(value),
        activityHasInjectedImage: !!container.querySelector('img'),
        activityHasUnexpectedAttributes: [...container.querySelectorAll('*')].some(element =>
          [...element.attributes].some(attribute => attribute.name.startsWith('onerror'))),
        activityActionId: container.querySelector('button').dataset.activityId,
        activityHandlerReceivesOriginalId: handledFileId === value,
        executed: !!window.__activityXss
      };
      container.remove();
      return result;
    }, unsafeAttributeValue);
    const safeModalAndActivityPass = safeModalAndActivityRendering.modalText
      && safeModalAndActivityRendering.activityText
      && !safeModalAndActivityRendering.activityHasInjectedImage
      && !safeModalAndActivityRendering.activityHasUnexpectedAttributes
      && safeModalAndActivityRendering.activityHandlerReceivesOriginalId
      && !safeModalAndActivityRendering.executed;
    console.log(safeModalAndActivityPass
      ? 'PASS dialog and activity content render safely'
      : 'FAIL dialog and activity content render safely');
    if (!safeModalAndActivityPass) {
      console.log(safeModalAndActivityRendering);
      process.exitCode = 1;
    }

    const savedRoomState = await page.evaluate(() => {
      const previous = {
        rooms: localStorage.getItem('emit-p2p-rooms'),
        workspace: localStorage.getItem('ys_workspace'),
        guard: localStorage.getItem('ys_guard'),
        creator: localStorage.getItem('ys_is_creator'),
        spectator: localStorage.getItem('ys_is_spectator')
      };
      localStorage.setItem('emit-p2p-rooms', JSON.stringify({
        'drop-page-storage-smoke': { roomId: 'drop-page-storage-smoke' }
      }));
      localStorage.setItem('ys_workspace', 'ROOM-RETURN-SMOKE');
      localStorage.setItem('ys_is_creator', 'true');
      return previous;
    });
    const dropPage = await browser.newPage();
    await dropPage.goto(`${BASE}/drop.html`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    const appAuditIcon = await page.$eval('#audit-console .audit-title i', icon => icon.className);
    const dropPageState = await dropPage.evaluate(appIcon => ({
      rooms: localStorage.getItem('emit-p2p-rooms'),
      hasPlayer: !!document.getElementById('lofi-radio-player'),
      hasPlayerButton: !!document.getElementById('lofi-nav-btn'),
      loadsPlayerScript: !!document.querySelector('script[src="lofi-radio.js"]'),
      skipAutoJoin: sessionStorage.getItem('emit-skip-room-auto-join-once'),
      auditIconMatchesApp: document.querySelector('#audit-console .audit-title i')?.className === appIcon,
      usesAppCard: document.getElementById('drop-card')?.classList.contains('sleek-card')
        && !!document.querySelector('#drop-card .card-header')
        && !!document.querySelector('#drop-card .card-body'),
      usesAppDownloadButton: document.getElementById('drop-download-btn')?.classList.contains('btn-white'),
      hasMarketingEyebrow: !!document.querySelector('#drop-card .drop-eyebrow')
    }), appAuditIcon);
    const safeDropToast = await dropPage.evaluate(value => {
      window.__dropToastXss = false;
      window.showToast(value, value);
      const toast = document.querySelector('.toast');
      const result = {
        text: toast.textContent.includes(value),
        hasImage: !!toast.querySelector('img'),
        executed: !!window.__dropToastXss
      };
      toast.remove();
      return result;
    }, unsafeAttributeValue);
    const dropPageStoragePass = dropPageState.rooms === JSON.stringify({
      'drop-page-storage-smoke': { roomId: 'drop-page-storage-smoke' }
    });
    await dropPage.goto(`${BASE}/?workspace=ROOM-RETURN-SMOKE`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await dropPage.waitForFunction(() => window.socket && window.socket.connected, { timeout: 5000 });
    await wait(300);
    const returnToHomeSkippedJoin = await dropPage.evaluate(() => ({
      roomId: window.roomId || null,
      skipMarker: sessionStorage.getItem('emit-skip-room-auto-join-once')
    }));
    const returnToHomePass = dropPageState.skipAutoJoin === 'true'
      && !returnToHomeSkippedJoin.roomId
      && !returnToHomeSkippedJoin.skipMarker;
    const dropPagePlayerPass = !dropPageState.hasPlayer
      && !dropPageState.hasPlayerButton
      && !dropPageState.loadsPlayerScript;
    const hostedPageStylePass = dropPageState.auditIconMatchesApp
      && dropPageState.usesAppCard
      && dropPageState.usesAppDownloadButton
      && !dropPageState.hasMarketingEyebrow;
    await page.evaluate(previous => {
      const values = {
        'emit-p2p-rooms': previous.rooms,
        'ys_workspace': previous.workspace,
        'ys_guard': previous.guard,
        'ys_is_creator': previous.creator,
        'ys_is_spectator': previous.spectator
      };
      for (const [key, value] of Object.entries(values)) {
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      }
    }, savedRoomState);
    console.log(dropPageStoragePass
      ? 'PASS hosted download page preserves P2P room history'
      : 'FAIL hosted download page preserves P2P room history');
    if (!dropPageStoragePass) {
      console.log(dropPageState);
      process.exitCode = 1;
    }
    console.log(returnToHomePass
      ? 'PASS returning from hosted link does not auto-join the prior P2P room'
      : 'FAIL returning from hosted link does not auto-join the prior P2P room');
    if (!returnToHomePass) {
      console.log(returnToHomeSkippedJoin);
      process.exitCode = 1;
    }
    console.log(dropPagePlayerPass
      ? 'PASS hosted download page has no Lo-Fi player'
      : 'FAIL hosted download page has no Lo-Fi player');
    if (!dropPagePlayerPass) {
      console.log(dropPageState);
      process.exitCode = 1;
    }
    console.log(hostedPageStylePass
      ? 'PASS hosted download page uses the app card, button, and audit icon'
      : 'FAIL hosted download page uses the app card, button, and audit icon');
    if (!hostedPageStylePass) {
      console.log(dropPageState);
      process.exitCode = 1;
    }
    const safeDropToastPass = safeDropToast.text && !safeDropToast.hasImage && !safeDropToast.executed;
    console.log(safeDropToastPass
      ? 'PASS hosted-drop toast renders safely'
      : 'FAIL hosted-drop toast renders safely');
    if (!safeDropToastPass) {
      console.log(safeDropToast);
      process.exitCode = 1;
    }
    await dropPage.close();

    const title = await page.title();
    const hasCreate = await page.$('#show-generate-btn');
    const hasJoin = await page.$('#show-join-btn');
    const hasHosted = await page.$('#show-hosted-btn');
    const hasSecurity = await page.content().then(c => c.includes('Security:'));
    const pass = /emit/i.test(title) && hasCreate && hasJoin && hasHosted && hasSecurity;
    console.log(pass ? 'PASS browser smoke' : 'FAIL browser smoke');
    if (!pass) {
      console.log({ title, hasCreate: !!hasCreate, hasJoin: !!hasJoin, hasHosted: !!hasHosted, hasSecurity });
      process.exitCode = 1;
    }

    await page.click('#show-join-btn');
    const joinActionIsHighlighted = await page.evaluate(() => {
      const create = document.getElementById('show-generate-btn');
      const join = document.getElementById('show-join-btn');
      return join.classList.contains('home-action-primary')
        && join.getAttribute('aria-pressed') === 'true'
        && !create.classList.contains('home-action-primary')
        && create.getAttribute('aria-pressed') === 'false';
    });
    await page.click('#cancel-join-btn');
    const createActionIsRestored = await page.evaluate(() => {
      const create = document.getElementById('show-generate-btn');
      const join = document.getElementById('show-join-btn');
      return create.classList.contains('home-action-primary')
        && create.getAttribute('aria-pressed') === 'true'
        && !join.classList.contains('home-action-primary')
        && join.getAttribute('aria-pressed') === 'false';
    });
    const homeActionHighlightPass = joinActionIsHighlighted && createActionIsRestored;
    console.log(homeActionHighlightPass
      ? 'PASS selected home action follows the active room mode'
      : 'FAIL selected home action follows the active room mode');
    if (!homeActionHighlightPass) process.exitCode = 1;

    await page.waitForFunction(() => window.socket && window.socket.connected, { timeout: 5000 });
    await page.evaluate(() => new Promise(resolve => {
      window.socket.once('nearby-peers-list', resolve);
      window.socket.emit('nearby-announce', {
        deviceId: 'browser-smoke-device-a',
        name: 'Browser Smoke A',
        deviceType: 'desktop'
      });
    }));
    peerContext = await browser.createBrowserContext();
    const peerPage = await peerContext.newPage();
    peerPage.on('console', message => {
      if (message.type() === 'error') peerDiagnostics.push(`mobile: ${message.text()}`);
    });
    peerPage.on('pageerror', error => peerDiagnostics.push(`mobile page error: ${error.message}`));
    page.on('pageerror', error => peerDiagnostics.push(`desktop page error: ${error.message}`));
    await peerPage.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await peerPage.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await peerPage.waitForFunction(() => window.socket && window.socket.connected, { timeout: 5000 });
    const peerJoined = page.evaluate(() => new Promise(resolve => {
      const onPeerJoined = peer => {
        if (peer.deviceId !== 'browser-smoke-device-b') return;
        clearTimeout(timeout);
        window.socket.off('nearby-peer-joined', onPeerJoined);
        resolve(peer);
      };
      const timeout = setTimeout(() => {
        window.socket.off('nearby-peer-joined', onPeerJoined);
        resolve(null);
      }, 5000);
      window.socket.on('nearby-peer-joined', onPeerJoined);
    }));
    const peerList = await peerPage.evaluate(() => new Promise(resolve => {
      const timeout = setTimeout(() => resolve(null), 5000);
      window.socket.once('nearby-peers-list', peers => {
        clearTimeout(timeout);
        resolve(peers);
      });
      window.socket.emit('nearby-announce', {
        deviceId: 'browser-smoke-device-b',
        name: 'Browser Smoke B',
        deviceType: 'mobile'
      });
    }));
    const joinedPeer = await peerJoined;
    const nearbyDiscoveryPass = Array.isArray(peerList)
      && peerList.some(peer => peer.deviceId === 'browser-smoke-device-a')
      && joinedPeer?.deviceId === 'browser-smoke-device-b';
    console.log(nearbyDiscoveryPass
      ? 'PASS nearby clients discover each other through the shared host'
      : 'FAIL nearby clients discover each other through the shared host');
    if (!nearbyDiscoveryPass) {
      console.log({ peerList, joinedPeer });
      process.exitCode = 1;
    }

    await page.click('#show-generate-btn');
    await page.waitForFunction(() => getComputedStyle(document.getElementById('share-workspace-panel')).display !== 'none');
    const firstComposerState = await page.$eval('#share-workspace-panel', panel => ({
      insideHero: !!panel.closest('.hero-card-side'),
      position: getComputedStyle(panel).position
    }));
    await page.click('#cancel-share-btn');
    await page.click('#show-generate-btn');
    const roomCode = await page.$eval('#display-room-code-home', el => el.textContent.trim());
    const composerState = await page.$eval('#share-workspace-panel', panel => ({
      visible: getComputedStyle(panel).display !== 'none',
      insideHero: !!panel.closest('.hero-card-side'),
      position: getComputedStyle(panel).position
    }));
    const creatorJoined = await page.evaluate(() => new Promise(resolve => {
      const timeout = setTimeout(() => resolve(false), 8000);
      window.socket.once('room-metadata', () => {
        clearTimeout(timeout);
        resolve(true);
      });
      document.getElementById('final-join-generated-btn').click();
    }));
    const creatorPeerList = page.evaluate(() => new Promise(resolve => {
      const timeout = setTimeout(() => resolve(null), 8000);
      window.socket.once('peer-list', peers => {
        clearTimeout(timeout);
        resolve(peers);
      });
    }));
    const peerRoomJoined = await peerPage.evaluate(code => new Promise(resolve => {
      const timeout = setTimeout(() => resolve(false), 8000);
      window.socket.once('room-metadata', () => {
        clearTimeout(timeout);
        resolve(true);
      });
      window.socket.once('room-not-found', () => {
        clearTimeout(timeout);
        resolve(false);
      });
      document.getElementById('room-id-input').value = code;
      document.getElementById('join-btn').click();
    }), roomCode);
    const peersInRoom = await creatorPeerList;
    const roomJoinPass = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(roomCode)
      && firstComposerState.insideHero
      && firstComposerState.position !== 'fixed'
      && composerState.visible
      && composerState.insideHero
      && composerState.position !== 'fixed'
      && creatorJoined
      && peerRoomJoined
      && Array.isArray(peersInRoom)
      && peersInRoom.length === 2;
    console.log(roomJoinPass
      ? 'PASS room setup stays inline and a second browser joins the room'
      : 'FAIL room setup stays inline and a second browser joins the room');
    if (!roomJoinPass) {
      console.log({
        roomCode,
        firstComposerState,
        composerState,
        creatorJoined,
        peerRoomJoined,
        peersInRoom
      });
      process.exitCode = 1;
    }

    try {
      await Promise.all([
        page.waitForFunction(
          () => Object.values(window.peers || {}).some(peer =>
            peer.pc?.connectionState === 'connected' && peer.dc?.readyState === 'open'),
          { timeout: 15000 }
        ),
        peerPage.waitForFunction(
          () => Object.values(window.peers || {}).some(peer =>
            peer.pc?.connectionState === 'connected' && peer.dc?.readyState === 'open'),
          { timeout: 15000 }
        )
      ]);
    } catch (err) {
      console.error('P2P connection wait failed', err.message);
      const connectionStates = await Promise.all([page, peerPage].map(browserPage =>
        browserPage.evaluate(() => Object.values(window.peers || {}).map(peer => ({
          connectionState: peer.pc?.connectionState,
          iceConnectionState: peer.pc?.iceConnectionState,
          dataChannelState: peer.dc?.readyState
        })))
      ));
      console.error('P2P diagnostics', { connectionStates, peerDiagnostics });
      throw err;
    }
    await peerPage.evaluate(() => {
      localStorage.setItem('emit-direct-disk', 'true');
      Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: undefined });
    });
    await page.evaluate(() => {
      localStorage.setItem('emit-direct-disk', 'true');
      window.__directDiskBytes = [];
      Object.defineProperty(window, 'showSaveFilePicker', {
        configurable: true,
        value: async () => ({
          createWritable: async () => ({
            write: async command => {
              const bytes = command.data instanceof Uint8Array
                ? command.data
                : new Uint8Array(command.data);
              for (let i = 0; i < bytes.length; i++) {
                window.__directDiskBytes[command.position + i] = bytes[i];
              }
            },
            close: async () => {},
            abort: async () => {}
          })
        })
      });
    });
    const mobileStreamTransfer = {
      filename: 'desktop-to-mobile.txt',
      content: 'desktop-to-mobile-p2p-check'
    };
    await page.evaluate(({ filename, content }) => {
      window.handleFiles([new File([content], filename, { type: 'text/plain' })]);
    }, mobileStreamTransfer);
    try {
      await peerPage.waitForFunction(filename => {
        return [...document.querySelectorAll('#transfers-container a[id^="download-btn-"]')]
          .some(button => button.download === filename && button.dataset.storageMode === 'opfs'
            && button.href.startsWith('blob:')
            && button.closest('.transfer-item')?.classList.contains('completed'));
      }, { timeout: 15000 }, mobileStreamTransfer.filename);
    } catch (err) {
      const transferState = await Promise.all([page, peerPage].map(browserPage =>
        browserPage.evaluate(() => ({
          sends: Object.keys(window.activeSends || {}),
          receives: Object.keys(window.activeReceives || {}),
          directStreams: Object.entries(window.directStreamHandles || {}).map(([id, stream]) => ({
            id,
            kind: stream.kind,
            active: stream.active,
            error: stream.error?.message
          })),
          toasts: [...document.querySelectorAll('.toast')].map(toast => toast.textContent.trim()),
          buttons: [...document.querySelectorAll('#transfers-container a[id^="download-btn-"]')]
            .map(button => ({ text: button.textContent, download: button.download, storageMode: button.dataset.storageMode }))
        }))
      ));
      console.error('Mobile OPFS transfer diagnostics', { transferState, peerDiagnostics, error: err.message });
      throw err;
    }
    const mobileStreamContent = await peerPage.evaluate(async filename => {
      const button = [...document.querySelectorAll('#transfers-container a[id^="download-btn-"]')]
        .find(item => item.download === filename);
      return button ? await (await fetch(button.href)).text() : null;
    }, mobileStreamTransfer.filename);

    const desktopStreamTransfer = {
      filename: 'mobile-to-desktop.txt',
      content: 'mobile-to-desktop-p2p-check'
    };
    await peerPage.evaluate(({ filename, content }) => {
      window.handleFiles([new File([content], filename, { type: 'text/plain' })]);
    }, desktopStreamTransfer);
    await page.waitForFunction(() => {
      return getComputedStyle(document.getElementById('direct-stream-modal')).display !== 'none';
    }, { timeout: 10000 });
    await page.click('#direct-stream-pick-btn');
    try {
      await page.waitForFunction(filename => {
        return [...document.querySelectorAll('#transfers-container a[id^="download-btn-"]')]
          .some(button => button.textContent.includes('Saved to Disk')
            && button.closest('.transfer-item')?.querySelector('.transfer-name')?.title === filename
            && button.closest('.transfer-item')?.classList.contains('completed'));
      }, { timeout: 15000 }, desktopStreamTransfer.filename);
    } catch (err) {
      const transferState = await Promise.all([page, peerPage].map(browserPage =>
        browserPage.evaluate(() => ({
          sends: Object.keys(window.activeSends || {}),
          receives: Object.keys(window.activeReceives || {}),
          directStreams: Object.entries(window.directStreamHandles || {}).map(([id, stream]) => ({
            id,
            kind: stream.kind,
            active: stream.active,
            error: stream.error?.message
          })),
          toasts: [...document.querySelectorAll('.toast')].map(toast => toast.textContent.trim()),
          buttons: [...document.querySelectorAll('#transfers-container a[id^="download-btn-"]')]
            .map(button => ({ text: button.textContent, download: button.download, storageMode: button.dataset.storageMode }))
        }))
      ));
      console.error('Desktop picker transfer diagnostics', { transferState, peerDiagnostics, error: err.message });
      throw err;
    }
    const desktopStreamContent = await page.evaluate(() =>
      new TextDecoder().decode(Uint8Array.from(window.__directDiskBytes)));
    await page.evaluate(() => localStorage.setItem('emit-direct-disk', 'false'));
    const directTransferChecks = [mobileStreamContent, desktopStreamContent];
    const directPcMobileTransferPass = directTransferChecks[0] === mobileStreamTransfer.content
      && directTransferChecks[1] === desktopStreamTransfer.content;
    console.log(directPcMobileTransferPass
      ? 'PASS P2P direct saving uses browser storage on mobile and the selected destination on desktop'
      : 'FAIL P2P direct saving uses browser storage on mobile and the selected destination on desktop');
    if (!directPcMobileTransferPass) {
      console.log({ directTransferChecks });
      process.exitCode = 1;
    }
    await peerPage.evaluate(() => {
      window.__originalStorage = navigator.storage;
      Object.defineProperty(navigator, 'storage', { configurable: true, value: {} });
    });
    await page.evaluate(() => {
      window.handleFiles([new File(['must-not-fall-back-to-ram'], 'storage-unavailable.txt', { type: 'text/plain' })]);
    });
    await page.waitForFunction(
      () => [...document.querySelectorAll('.toast')].some(toast => toast.textContent.includes('Transfer Failed')),
      { timeout: 10000 }
    );
    const storageFailurePass = await peerPage.evaluate(() => {
      const row = [...document.querySelectorAll('#transfers-container .transfer-item')]
        .find(item => item.querySelector('.transfer-name')?.title === 'storage-unavailable.txt');
      const button = row?.querySelector('a[id^="download-btn-"]');
      return !!row && !row.classList.contains('completed') && !button?.hasAttribute('href');
    });
    await peerPage.evaluate(() => {
      Object.defineProperty(navigator, 'storage', { configurable: true, value: window.__originalStorage });
      delete window.__originalStorage;
    });
    console.log(storageFailurePass
      ? 'PASS storage failure is surfaced instead of falling back to RAM'
      : 'FAIL storage failure is surfaced instead of falling back to RAM');
    if (!storageFailurePass) process.exitCode = 1;

    const activeRoomBeforeHostedHandoff = await page.evaluate(() => {
      window.__openedHostedLinks = [];
      window.open = (url, target, features) => {
        window.__openedHostedLinks.push({ url, target, features });
        return null;
      };
      return {
        roomId: window.roomId,
        socketId: window.socket.id,
        location: window.location.href
      };
    });
    await peerPage.evaluate(payload => {
      window.socket.emit('nearby-send-hosted-file', payload);
    }, {
      targetSocketId: activeRoomBeforeHostedHandoff.socketId,
      dropUrl: `${BASE}/h/browser-smoke-drop#key`,
      filename: 'Nearby handoff smoke.txt',
      size: 10,
      token: 'browser-smoke-drop'
    });
    await page.waitForFunction(
      () => getComputedStyle(document.getElementById('nearby-hosted-request-modal')).display !== 'none',
      { timeout: 5000 }
    );
    await page.click('#nearby-hosted-accept-btn');
    const hostedHandoffState = await page.evaluate(() => ({
      roomId: window.roomId,
      socketConnected: window.socket.connected,
      peerCount: Object.keys(window.peers || {}).length,
      location: window.location.href,
      opened: window.__openedHostedLinks
    }));
    const hostedHandoffPass = hostedHandoffState.roomId === activeRoomBeforeHostedHandoff.roomId
      && hostedHandoffState.socketConnected
      && hostedHandoffState.peerCount === 1
      && hostedHandoffState.location === activeRoomBeforeHostedHandoff.location
      && hostedHandoffState.opened.length === 1
      && hostedHandoffState.opened[0].url === `${BASE}/h/browser-smoke-drop#key`
      && hostedHandoffState.opened[0].target === '_blank';
    console.log(hostedHandoffPass
      ? 'PASS opening a nearby hosted file preserves the active P2P room'
      : 'FAIL opening a nearby hosted file preserves the active P2P room');
    if (!hostedHandoffPass) {
      console.log({ activeRoomBeforeHostedHandoff, hostedHandoffState });
      process.exitCode = 1;
    }

    const workspaceTabKeyboardPass = await page.evaluate(() => {
      const tabsBar = document.getElementById('emit-tabs-bar');
      const getTabs = () => [...tabsBar.querySelectorAll('[role="tab"]')];
      const roomTab = getTabs().find(tab => tab.dataset.tabId !== 'home');
      if (!roomTab) return false;
      roomTab.focus();
      roomTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
      const returnedHome = window.activeTabId === 'home'
        && document.activeElement?.dataset.tabId === 'home'
        && document.getElementById('screen-room').getAttribute('aria-hidden') === 'false';
      const homeTab = getTabs().find(tab => tab.dataset.tabId === 'home');
      homeTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      const returnedToRoom = window.activeTabId !== 'home'
        && document.activeElement?.dataset.tabId === window.activeTabId
        && document.getElementById('screen-transfer').getAttribute('aria-hidden') === 'false'
        && document.getElementById('screen-transfer').getAttribute('aria-labelledby')
          === document.activeElement.id;
      return returnedHome && returnedToRoom;
    });
    console.log(workspaceTabKeyboardPass
      ? 'PASS workspace tabs support arrow-key navigation'
      : 'FAIL workspace tabs support arrow-key navigation');
    if (!workspaceTabKeyboardPass) process.exitCode = 1;

    const homeStateFromRoom = await page.evaluate(() => {
      window.switchTab('home');
      return {
        activeTab: window.activeTabId,
        composerVisible: getComputedStyle(document.getElementById('action-selection-panel')).display !== 'none',
        shareHidden: getComputedStyle(document.getElementById('share-workspace-panel')).display === 'none',
        joinHidden: getComputedStyle(document.getElementById('join-workspace-panel')).display === 'none',
        composerMode: !document.querySelector('.hero-split').classList.contains('view-active')
      };
    });
    await page.click('#show-generate-btn');
    const homeStateFromComposer = await page.evaluate(() => {
      window.switchTab('home');
      return {
        activeTab: window.activeTabId,
        composerVisible: getComputedStyle(document.getElementById('action-selection-panel')).display !== 'none',
        shareHidden: getComputedStyle(document.getElementById('share-workspace-panel')).display === 'none',
        joinHidden: getComputedStyle(document.getElementById('join-workspace-panel')).display === 'none',
        composerMode: !document.querySelector('.hero-split').classList.contains('view-active')
      };
    });
    const homePanelPass = [homeStateFromRoom, homeStateFromComposer].every(state =>
      state.activeTab === 'home' && state.composerVisible && state.shareHidden
      && state.joinHidden && state.composerMode);
    console.log(homePanelPass
      ? 'PASS returning Home restores the share chooser instead of a blank panel'
      : 'FAIL returning Home restores the share chooser instead of a blank panel');
    if (!homePanelPass) console.log({ homeStateFromRoom, homeStateFromComposer });
    if (!homePanelPass) process.exitCode = 1;

    await page.reload({ waitUntil: 'domcontentloaded' });
    const roomRestored = await page.evaluate(() => new Promise(resolve => {
      const deadline = Date.now() + 10000;
      const check = () => {
        const active = document.getElementById('screen-transfer')?.classList.contains('active');
        const peerCount = document.querySelectorAll('#peer-list .peer-item').length;
        if (window.socket?.connected && window.roomId && active && peerCount >= 2) {
          resolve(true);
        } else if (Date.now() >= deadline) {
          resolve(false);
        } else {
          setTimeout(check, 50);
        }
      };
      check();
    }));
    const restoredRoomState = await page.evaluate(() => ({
      roomId: window.roomId || null,
      isCreator: localStorage.getItem('ys_is_creator') === 'true',
      isSpectator: window.isSpectator === true,
      activeScreen: document.querySelector('.screen.active')?.id || null
    }));
    const refreshRestorePass = roomRestored
      && restoredRoomState.roomId === roomCode
      && restoredRoomState.isCreator
      && !restoredRoomState.isSpectator
      && restoredRoomState.activeScreen === 'screen-transfer';
    console.log(refreshRestorePass
      ? 'PASS refreshing restores the active room without a rejoin prompt'
      : 'FAIL refreshing restores the active room without a rejoin prompt');
    if (!refreshRestorePass) {
      console.log({ roomRestored, restoredRoomState });
      process.exitCode = 1;
    }

    const socketRecovery = await page.evaluate(() => new Promise(resolve => {
      const socket = window.socket;
      const expectedRoomId = window.roomId;
      const timeout = setTimeout(() => {
        socket.off('connect', onConnect);
        socket.off('peer-list', onPeerList);
        resolve({ connected: socket.connected, roomId: window.roomId, peers: null });
      }, 15000);
      const onPeerList = peers => {
        if (window.roomId !== expectedRoomId || !Array.isArray(peers) || peers.length < 2) return;
        clearTimeout(timeout);
        socket.off('connect', onConnect);
        socket.off('peer-list', onPeerList);
        resolve({ connected: socket.connected, roomId: window.roomId, peers });
      };
      const onConnect = () => socket.on('peer-list', onPeerList);
      socket.on('connect', onConnect);
      socket.io.engine.close();
    }));
    const socketRecoveryPass = socketRecovery.connected
      && socketRecovery.roomId === roomCode
      && Array.isArray(socketRecovery.peers)
      && socketRecovery.peers.length >= 2;
    console.log(socketRecoveryPass
      ? 'PASS P2P room recovers after a signaling socket interruption'
      : 'FAIL P2P room recovers after a signaling socket interruption');
    if (!socketRecoveryPass) {
      console.log(socketRecovery);
      process.exitCode = 1;
    }

    await page.mouse.move(8, 8);
    await page.mouse.move(1100, 700);
    const desktopTransform = await page.$eval(
      '#screen-transfer .sleek-card.full-width',
      card => getComputedStyle(card).transform
    );
    const deviceSizes = [
      [320, 568], [360, 640], [390, 844], [430, 932],
      [560, 800], [561, 900], [768, 1024], [900, 900], [901, 900],
      [1024, 768], [1280, 800], [1440, 900]
    ];
    const transferLayouts = [];
    for (const [width, height] of deviceSizes) {
      await page.setViewport({ width, height });
      transferLayouts.push(await page.evaluate(() => {
        const card = document.querySelector('#screen-transfer .sleek-card.full-width').getBoundingClientRect();
        const info = document.querySelector('#screen-transfer .dashboard-info').getBoundingClientRect();
        const drop = document.querySelector('#screen-transfer .dropzone').getBoundingClientRect();
        const columns = getComputedStyle(document.querySelector('#screen-transfer .dashboard-grid'))
          .gridTemplateColumns.trim().split(/\s+/).length;
        return {
          viewportWidth: innerWidth,
          pageWidth: document.documentElement.scrollWidth,
          columns,
          columnsMatchBreakpoint: columns === (innerWidth <= 900 ? 1 : 2),
          contentInsideCard: info.left >= card.left && info.right <= card.right
            && drop.left >= card.left && drop.right <= card.right
        };
      }));
    }
    const stableLayoutPass = desktopTransform === 'none'
      && transferLayouts.every(layout => layout.pageWidth <= layout.viewportWidth
        && layout.columnsMatchBreakpoint && layout.contentInsideCard);
    console.log(stableLayoutPass
      ? 'PASS transfer view stays still and fits 12 device widths'
      : 'FAIL transfer view stays still and fits 12 device widths');
    if (!stableLayoutPass) {
      console.log({ desktopTransform, transferLayouts });
      process.exitCode = 1;
    }

    await page.evaluate(() => window.switchTab('home'));
    const homeLayouts = [];
    for (const [width, height] of deviceSizes) {
      await page.setViewport({ width, height });
      homeLayouts.push(await page.evaluate(() => {
        const actions = document.querySelector('.home-actions').getBoundingClientRect();
        const activity = document.querySelector('.hero-card-side > .sleek-card').getBoundingClientRect();
        const overlaps = actions.left < activity.right && actions.right > activity.left
          && actions.top < activity.bottom && actions.bottom > activity.top;
        return {
          viewportWidth: innerWidth,
          pageWidth: document.documentElement.scrollWidth,
          actionsVisible: actions.width > 0 && actions.height > 0,
          activityVisible: activity.width > 0 && activity.height > 0,
          sectionsInsideViewport: actions.left >= 0 && actions.right <= innerWidth
            && activity.left >= 0 && activity.right <= innerWidth,
          sectionsDoNotOverlap: !overlaps
        };
      }));
    }
    const homeLayoutPass = homeLayouts.every(layout => layout.pageWidth <= layout.viewportWidth
      && layout.actionsVisible && layout.activityVisible && layout.sectionsInsideViewport
      && layout.sectionsDoNotOverlap);
    console.log(homeLayoutPass
      ? 'PASS home share and activity sections fit 12 device widths'
      : 'FAIL home share and activity sections fit 12 device widths');
    if (!homeLayoutPass) {
      console.log({ homeLayouts });
      process.exitCode = 1;
    }

    await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForSelector('#show-hosted-btn', { timeout: 5000 });
    await page.click('#show-hosted-btn');
    await page.waitForFunction(
      () => getComputedStyle(document.getElementById('drop-modal')).display !== 'none',
      { timeout: 5000 }
    );
    await wait(350);
    const modalLayouts = [];
    for (const [width, height] of deviceSizes) {
      await page.setViewport({ width, height });
      modalLayouts.push(await page.evaluate(() => {
        const modal = document.querySelector('#drop-modal .drop-modal');
        const form = document.getElementById('drop-modal-form');
        const rect = modal.getBoundingClientRect();
        const formRect = form.getBoundingClientRect();
        const sections = [...form.querySelectorAll('.hosted-modal-section')];
        const sectionGaps = sections.slice(1).map((section, index) =>
          section.getBoundingClientRect().top - sections[index].getBoundingClientRect().bottom);
        const labelGaps = sections.map(section =>
          section.children[1].getBoundingClientRect().top
            - section.children[0].getBoundingClientRect().bottom);
        const settingsColumns = getComputedStyle(document.querySelector('.hosted-modal-settings-grid'))
          .gridTemplateColumns.trim().split(/\s+/).length;
        return {
          viewportWidth: innerWidth,
          pageWidth: document.documentElement.scrollWidth,
          widthWithinDesign: rect.width <= 560 && rect.width <= innerWidth - 16,
          fitsViewport: rect.left >= 0 && rect.right <= innerWidth
            && rect.top >= 0 && rect.bottom <= innerHeight,
          formFits: formRect.left >= rect.left && formRect.right <= rect.right
            && form.scrollWidth <= form.clientWidth + 1,
          verticalSpacingBalanced: sectionGaps.every(gap => gap >= 11)
            && labelGaps.every(gap => gap >= 8),
          settingsColumnsMatchBreakpoint: settingsColumns === (innerWidth <= 560 ? 1 : 2)
        };
      }));
    }
    const modalLayoutPass = modalLayouts.every(layout => layout.pageWidth <= layout.viewportWidth
      && layout.widthWithinDesign && layout.fitsViewport && layout.formFits
      && layout.verticalSpacingBalanced
      && layout.settingsColumnsMatchBreakpoint);
    console.log(modalLayoutPass
      ? 'PASS hosted-link form fits 12 device widths'
      : 'FAIL hosted-link form fits 12 device widths');
    if (!modalLayoutPass) {
      console.log({ modalLayouts });
      process.exitCode = 1;
    }
    await page.setViewport({ width: 1280, height: 800 });

    const malformedSocketPayloadsPass = await page.evaluate(() => new Promise(resolve => {
      const socket = window.socket;
      const timeout = setTimeout(() => resolve(false), 5000);
      socket.once('room-metadata', () => {
        socket.emit('create-room');
        socket.emit('join-room');
        socket.emit('nearby-accept-request');
        socket.emit('chat-message');
        setTimeout(() => {
          clearTimeout(timeout);
          resolve(socket.connected);
        }, 250);
      });
      socket.emit('join-room', `SOCKET-SMOKE-${Date.now()}`, true, { name: 'Browser Smoke' });
    }));
    console.log(malformedSocketPayloadsPass
      ? 'PASS malformed socket payloads do not disconnect or crash the server'
      : 'FAIL malformed socket payloads do not disconnect or crash the server');
    if (!malformedSocketPayloadsPass) process.exitCode = 1;

    await page.evaluate(() => localStorage.setItem('emit-theme', 'rgb-spectrum'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    const mainThemeMigration = await page.evaluate(() => ({
      theme: document.documentElement.getAttribute('data-theme'),
      storedTheme: localStorage.getItem('emit-theme'),
      hasLight: !!document.querySelector('#settings-theme-select option[value="light"]'),
      hasLimeOption: !!document.querySelector('#settings-theme-select option[value="lime"]'),
      hasCoralOption: !!document.querySelector('#settings-theme-select option[value="coral"]'),
      hasAuroraOption: !!document.querySelector('#settings-theme-select option[value="aurora"]'),
      hasRgbOption: !!document.querySelector('#settings-theme-select option[value="rgb-spectrum"]'),
      hasGraphiteOption: !!document.querySelector('#settings-theme-select option[value="graphite"]'),
      hasSolsticeOption: !!document.querySelector('#settings-theme-select option[value="solstice"]'),
      hasForestOption: !!document.querySelector('#settings-theme-select option[value="forest-green"]'),
      hasCustomOption: !!document.querySelector('#settings-theme-select option[value="custom"]'),
      hasCustomControls: !!document.getElementById('custom-theme-controls'),
      hasRgbCanvas: !!document.getElementById('rgb-liquid-canvas')
    }));
    await page.evaluate(() => localStorage.setItem('emit-theme', 'graphite'));
    await page.goto(`${BASE}/drop.html`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    const dropThemeMigration = await page.evaluate(() => ({
      theme: document.documentElement.getAttribute('data-theme'),
      storedTheme: localStorage.getItem('emit-theme'),
      hasLight: !!document.querySelector('#settings-theme-select option[value="light"]'),
      hasLimeOption: !!document.querySelector('#settings-theme-select option[value="lime"]'),
      hasCoralOption: !!document.querySelector('#settings-theme-select option[value="coral"]'),
      hasAuroraOption: !!document.querySelector('#settings-theme-select option[value="aurora"]'),
      hasRgbOption: !!document.querySelector('#settings-theme-select option[value="rgb-spectrum"]'),
      hasGraphiteOption: !!document.querySelector('#settings-theme-select option[value="graphite"]'),
      hasSolsticeOption: !!document.querySelector('#settings-theme-select option[value="solstice"]'),
      hasForestOption: !!document.querySelector('#settings-theme-select option[value="forest-green"]'),
      hasCustomOption: !!document.querySelector('#settings-theme-select option[value="custom"]'),
      hasCustomControls: !!document.getElementById('custom-theme-controls'),
      hasRgbCanvas: !!document.getElementById('rgb-liquid-canvas')
    }));
    const themeMigrationPass = [mainThemeMigration, dropThemeMigration].every(state =>
      state.theme === 'light' && state.storedTheme === 'light' && state.hasLight
      && !state.hasLimeOption && !state.hasCoralOption && !state.hasAuroraOption
      && !state.hasRgbOption && !state.hasGraphiteOption && !state.hasSolsticeOption
      && !state.hasForestOption && !state.hasCustomOption && !state.hasCustomControls
      && !state.hasRgbCanvas);
    console.log(themeMigrationPass
      ? 'PASS removed theme preferences migrate to Light across app pages'
      : 'FAIL removed theme preferences migrate to Light across app pages');
    if (!themeMigrationPass) {
      console.log({ mainThemeMigration, dropThemeMigration });
      process.exitCode = 1;
    }
    const retiredThemeStates = [];
    for (const url of [BASE, `${BASE}/drop.html`, `${BASE}/patch-notes.html`]) {
      for (const theme of ['coral', 'aurora']) {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
        await page.evaluate(themeName => localStorage.setItem('emit-theme', themeName), theme);
        await page.reload({ waitUntil: 'domcontentloaded' });
        retiredThemeStates.push(await page.evaluate(() => ({
          theme: document.documentElement.getAttribute('data-theme'),
          storedTheme: localStorage.getItem('emit-theme'),
          hasCoralOption: !!document.querySelector('select option[value="coral"]'),
          hasAuroraOption: !!document.querySelector('select option[value="aurora"]')
        })));
      }
    }
    const retiredThemePass = retiredThemeStates.length === 6 && retiredThemeStates.every(state =>
      state.theme === 'dark' && state.storedTheme === 'dark'
      && !state.hasCoralOption && !state.hasAuroraOption);
    console.log(retiredThemePass
      ? 'PASS Coral and Aurora preferences fall back to Dark on all app pages'
      : 'FAIL Coral and Aurora preferences fall back to Dark on all app pages');
    if (!retiredThemePass) {
      console.log({ retiredThemeStates });
      process.exitCode = 1;
    }
    await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.evaluate(() => localStorage.setItem('emit-theme', 'custom'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    const customThemeMigration = await page.evaluate(() => ({
      theme: document.documentElement.getAttribute('data-theme'),
      storedTheme: localStorage.getItem('emit-theme'),
      hasCustomOption: !!document.querySelector('#settings-theme-select option[value="custom"]'),
      hasCustomControls: !!document.getElementById('custom-theme-controls')
    }));
    const customThemeMigrationPass = customThemeMigration.theme === 'dark'
      && customThemeMigration.storedTheme === 'dark'
      && !customThemeMigration.hasCustomOption
      && !customThemeMigration.hasCustomControls;
    console.log(customThemeMigrationPass
      ? 'PASS removed custom theme preference migrates to Dark'
      : 'FAIL removed custom theme preference migrates to Dark');
    if (!customThemeMigrationPass) {
      console.log({ customThemeMigration });
      process.exitCode = 1;
    }
    await page.evaluate(() => localStorage.setItem('emit-theme', 'forest-green'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    const retiredForestThemeState = await page.evaluate(() => ({
      theme: document.documentElement.getAttribute('data-theme'),
      storedTheme: localStorage.getItem('emit-theme'),
      hasForestOption: !!document.querySelector('#settings-theme-select option[value="forest-green"]')
    }));
    const retiredForestThemePass = retiredForestThemeState.theme === 'light'
      && retiredForestThemeState.storedTheme === 'light'
      && !retiredForestThemeState.hasForestOption;
    console.log(retiredForestThemePass
      ? 'PASS retired forest theme preference migrates to Light'
      : 'FAIL retired forest theme preference migrates to Light');
    if (!retiredForestThemePass) {
      console.log({ retiredForestThemeState });
      process.exitCode = 1;
    }

    await page.evaluate(() => localStorage.setItem('emit-theme', 'lime'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    const retiredLimeThemeState = await page.evaluate(() => ({
      theme: document.documentElement.getAttribute('data-theme'),
      storedTheme: localStorage.getItem('emit-theme'),
      hasLimeOption: !!document.querySelector('#settings-theme-select option[value="lime"]')
    }));
    const retiredLimeThemePass = retiredLimeThemeState.theme === 'light'
      && retiredLimeThemeState.storedTheme === 'light'
      && !retiredLimeThemeState.hasLimeOption;
    console.log(retiredLimeThemePass
      ? 'PASS retired Lime preference migrates to Light'
      : 'FAIL retired Lime preference migrates to Light');
    if (!retiredLimeThemePass) {
      console.log({ retiredLimeThemeState });
      process.exitCode = 1;
    }

    await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 15000 });
    const vividThemeStates = [];
    for (const theme of ['deep-red', 'purple-haze']) {
      await page.evaluate(themeName => {
        const selector = document.getElementById('settings-theme-select');
        selector.value = themeName;
        selector.dispatchEvent(new Event('change', { bubbles: true }));
      }, theme);
      vividThemeStates.push(await page.evaluate(() => {
        const save = document.getElementById('settings-save');
        const style = getComputedStyle(document.body);
        const buttonStyle = getComputedStyle(save);
        const themeStyle = getComputedStyle(document.documentElement);
        const contrastRatio = (foreground, background) => {
          const channels = color => {
            const hex = color.match(/^#([0-9a-f]{6})$/i);
            return hex
              ? [0, 2, 4].map(index => parseInt(hex[1].slice(index, index + 2), 16))
              : color.match(/[\d.]+/g).slice(0, 3).map(Number);
          };
          const luminance = color => {
            const [r, g, b] = channels(color).map(channel => {
              const normalized = channel / 255;
              return normalized <= 0.04045
                ? normalized / 12.92
                : ((normalized + 0.055) / 1.055) ** 2.4;
            });
            return 0.2126 * r + 0.7152 * g + 0.0722 * b;
          };
          const first = luminance(foreground);
          const second = luminance(background);
          return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
        };
        const cardSurface = themeStyle.getPropertyValue('--card-surface').trim();
        return {
          theme: document.documentElement.getAttribute('data-theme'),
          colorMixCount: (style.backgroundImage.match(/radial-gradient/g) || []).length,
          bodyText: getComputedStyle(document.querySelector('h1')).color,
          secondaryText: getComputedStyle(document.querySelector('.hero-subtitle')).color,
          saveBackground: buttonStyle.backgroundColor,
          saveText: buttonStyle.color,
          primaryTextContrast: contrastRatio(themeStyle.getPropertyValue('--text-primary').trim(), cardSurface),
          secondaryTextContrast: contrastRatio(themeStyle.getPropertyValue('--text-secondary').trim(), cardSurface),
          mutedTextContrast: contrastRatio(themeStyle.getPropertyValue('--text-muted').trim(), cardSurface),
          buttonTextContrast: contrastRatio(buttonStyle.color, buttonStyle.backgroundColor)
        };
      }));
    }
    const vividThemePass = vividThemeStates.every(state =>
      ['deep-red', 'purple-haze'].includes(state.theme)
      && state.colorMixCount >= 2
      && state.bodyText !== 'rgba(0, 0, 0, 0)'
      && state.secondaryText !== 'rgba(0, 0, 0, 0)'
      && state.saveBackground !== 'rgba(0, 0, 0, 0)'
      && state.saveText === 'rgb(255, 255, 255)'
      && state.primaryTextContrast >= 4.5
      && state.secondaryTextContrast >= 4.5
      && state.mutedTextContrast >= 4.5
      && state.buttonTextContrast >= 4.5);
    console.log(vividThemePass
      ? 'PASS Deep Red and Purple use layered color backgrounds with readable text'
      : 'FAIL Deep Red and Purple use layered color backgrounds with readable text');
    if (!vividThemePass) {
      console.log({ vividThemeStates });
      process.exitCode = 1;
    }

    await page.click('#shortcuts-toggle-btn');
    await page.waitForFunction(
      () => getComputedStyle(document.getElementById('shortcuts-modal')).display !== 'none',
      { timeout: 5000 }
    );
    const shortcutsDesktopPass = await page.evaluate(() => {
      const modal = document.querySelector('#shortcuts-modal .shortcuts-dialog');
      const list = document.getElementById('shortcuts-list');
      const rect = modal.getBoundingClientRect();
      return list.children.length === 9
        && list.querySelectorAll('.shortcut-key').length === 9
        && list.querySelectorAll('.shortcut-action').length === 9
        && getComputedStyle(list).gridTemplateColumns.trim().split(/\s+/).length === 2
        && rect.left >= 0 && rect.right <= innerWidth
        && !document.querySelector('#drop-burn-checkbox + span i');
    });
    console.log(shortcutsDesktopPass
      ? 'PASS shortcut cards render cleanly and burn option has no icon'
      : 'FAIL shortcut cards render cleanly and burn option has no icon');
    if (!shortcutsDesktopPass) process.exitCode = 1;
    await page.setViewport({ width: 375, height: 812 });
    const shortcutsMobilePass = await page.evaluate(() => {
      const modal = document.querySelector('#shortcuts-modal .shortcuts-dialog');
      const list = document.getElementById('shortcuts-list');
      const rect = modal.getBoundingClientRect();
      return getComputedStyle(list).gridTemplateColumns.trim().split(/\s+/).length === 1
        && rect.left >= 0 && rect.right <= innerWidth
        && modal.scrollWidth <= modal.clientWidth + 1;
    });
    console.log(shortcutsMobilePass
      ? 'PASS shortcuts dialog fits mobile width'
      : 'FAIL shortcuts dialog fits mobile width');
    if (!shortcutsMobilePass) process.exitCode = 1;

    const componentModalIds = [
      'destruction-request-modal',
      'panic-confirm-modal',
      'feedback-modal',
      'security-warning-modal',
      'command-palette-modal',
      'nearby-request-modal',
      'nearby-hosted-request-modal',
      'direct-stream-modal'
    ];
    const componentModalLayouts = [];
    for (const [width, height] of deviceSizes) {
      await page.setViewport({ width, height });
      componentModalLayouts.push(await page.evaluate(ids => {
        const layouts = ids.map(id => {
          const overlay = document.getElementById(id);
          const card = overlay.querySelector('.drop-modal');
          overlay.style.display = 'flex';
          const rect = card.getBoundingClientRect();
          const fits = rect.left >= 0 && rect.right <= innerWidth
            && card.scrollWidth <= card.clientWidth + 1;
          overlay.style.display = 'none';
          return fits;
        });
        return {
          viewportWidth: innerWidth,
          pageWidth: document.documentElement.scrollWidth,
          layouts,
          commandFormHidden: getComputedStyle(
            document.getElementById('command-palette-form-container')
          ).display === 'none'
        };
      }, componentModalIds));
    }
    const componentModalPass = componentModalLayouts.every(layout =>
      layout.pageWidth <= layout.viewportWidth
      && layout.layouts.every(Boolean)
      && layout.commandFormHidden);
    console.log(componentModalPass
      ? 'PASS component dialogs fit 12 device widths'
      : 'FAIL component dialogs fit 12 device widths');
    if (!componentModalPass) {
      console.log({ componentModalLayouts });
      process.exitCode = 1;
    }

    await page.setViewport({ width: 1280, height: 800 });
    await page.click('#shortcuts-modal-close');
    await page.evaluate(() => {
      const side = document.createElement('div');
      side.className = 'hero-card-side';
      const card = document.createElement('div');
      card.className = 'sleek-card';
      const row = document.createElement('div');
      row.id = 'activity-room-hover-style-smoke';
      row.className = 'activity-item clickable';
      row.dataset.roomId = 'hover-style-smoke';
      row.innerHTML = '<div class="activity-item-header"><div class="activity-item-info">Room hover style</div></div>';
      const hostedRow = document.createElement('div');
      hostedRow.id = 'activity-hosted-hover-style-smoke';
      hostedRow.className = 'activity-item clickable';
      hostedRow.dataset.hostedToken = 'hosted-hover-style-smoke';
      hostedRow.innerHTML = '<div class="activity-item-header"><div class="activity-item-info">Hosted hover style</div></div>';
      side.appendChild(card);
      card.appendChild(row);
      card.appendChild(hostedRow);
      document.body.appendChild(side);
    });
    const roomHoverBase = await page.$eval('#activity-room-hover-style-smoke', element =>
      getComputedStyle(element).backgroundColor);
    await page.hover('#activity-room-hover-style-smoke');
    await wait(250);
    const roomHoverStyle = await page.$eval('#activity-room-hover-style-smoke', element => {
      const style = getComputedStyle(element);
      return {
        background: style.backgroundColor,
        borderRadius: style.borderRadius,
        transitionDuration: style.transitionDuration,
        translateX: new DOMMatrixReadOnly(style.transform).m41
      };
    });
    const hostedHoverBase = await page.$eval('#activity-hosted-hover-style-smoke', element =>
      getComputedStyle(element).backgroundColor);
    await page.hover('#activity-hosted-hover-style-smoke');
    await wait(250);
    const hostedHoverStyle = await page.$eval('#activity-hosted-hover-style-smoke', element => {
      const style = getComputedStyle(element);
      return {
        background: style.backgroundColor,
        borderRadius: style.borderRadius,
        transitionDuration: style.transitionDuration,
        translateX: new DOMMatrixReadOnly(style.transform).m41
      };
    });
    const hoverStylePass = (style, base) => style.background !== base
      && style.borderRadius === '10px'
      && style.transitionDuration.split(',').some(value => parseFloat(value) >= 0.18)
      && style.translateX === 2;
    const roomHoverPass = hoverStylePass(roomHoverStyle, roomHoverBase);
    const hostedHoverPass = hoverStylePass(hostedHoverStyle, hostedHoverBase);
    const hoverPass = roomHoverPass && hostedHoverPass;
    await page.$eval('#activity-room-hover-style-smoke', element => element.closest('.hero-card-side').remove());
    console.log(hoverPass
      ? 'PASS P2P and hosted activity rows use a restrained animated hover'
      : 'FAIL P2P and hosted activity rows use a restrained animated hover');
    if (!hoverPass) {
      console.log({ roomHoverBase, roomHoverStyle, hostedHoverBase, hostedHoverStyle });
      process.exitCode = 1;
    }
    const hostedActivityLayout = await page.evaluate(() => {
      const tracker = window.ActivityTracker;
      const previousLinks = tracker.state.hostedLinks;
      tracker.state.hostedLinks = {
        'hosted-layout-smoke': {
          name: '10-31-2026 11.49.m4a',
          size: 133632,
          status: 'ready',
          url: 'https://example.test/download',
          expiresAt: Date.now() + 3600000
        }
      };
      const container = document.createElement('div');
      container.className = 'activity-tracker-container';
      container.innerHTML = `<div class="activity-content">${tracker.renderHostedLinksSection()}</div>`;
      document.body.appendChild(container);
      const row = container.querySelector('[data-hosted-token]');
      const badge = row.querySelector('.activity-status-badge');
      const badgeRect = badge.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      const innerScrollers = [...container.querySelectorAll('.activity-content, .activity-section-items')]
        .filter(element => ['auto', 'scroll'].includes(getComputedStyle(element).overflowY));
      const result = {
        badgeInsideDetails: badge.parentElement.classList.contains('activity-item-details'),
        badgeWidth: badgeRect.width,
        rowWidth: rowRect.width,
        badgeIsCompact: badgeRect.width > 0 && badgeRect.width < rowRect.width * 0.45,
        singleScrollArea: getComputedStyle(container).overflowY === 'auto' && innerScrollers.length === 0
      };
      tracker.state.hostedLinks = previousLinks;
      container.remove();
      return result;
    });
    const hostedActivityLayoutPass = hostedActivityLayout.badgeInsideDetails
      && hostedActivityLayout.badgeIsCompact
      && hostedActivityLayout.singleScrollArea;
    console.log(hostedActivityLayoutPass
      ? 'PASS hosted tracker status is compact and activity uses one scroll area'
      : 'FAIL hosted tracker status is compact and activity uses one scroll area');
    if (!hostedActivityLayoutPass) {
      console.log(hostedActivityLayout);
      process.exitCode = 1;
    }

    const hostedUploadPage = await browser.newPage();
    let hostedDownloadPage;
    let hostedUploadResult = {
      completed: false,
      cleaned: false,
      resultDetailsVisible: false,
      resultLayoutPass: false,
      dropDetailsVisible: false,
      downloadLayoutPass: false,
      roomHistoryPreserved: false,
      dropPlayerRemoved: false
    };
    let hostedLinkUrl = '';
    try {
      await hostedUploadPage.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await hostedUploadPage.click('#show-hosted-btn');
      const fileInput = await hostedUploadPage.$('#drop-modal-file-input');
      await fileInput.uploadFile(path.resolve(__dirname, '..', 'favicon.png'));
      await hostedUploadPage.click('#drop-modal-upload');
      await hostedUploadPage.waitForFunction(
        () => !!document.getElementById('drop-result-url')?.value,
        { timeout: 20000 }
      );
      const linkData = await hostedUploadPage.evaluate(() => {
        const token = localStorage.getItem('emit-active-hosted-token');
        const url = document.getElementById('drop-result-url')?.value || '';
        return {
          token,
          url,
          resultDetailsVisible: !!document.getElementById('hosted-result-filename')?.textContent
            && !!document.getElementById('hosted-result-size')?.textContent
            && !!document.getElementById('hosted-result-expiry')?.textContent
            && !!document.getElementById('copy-drop-btn')
            && !!document.querySelector('#drop-modal-result .hosted-result-summary')
            && !document.querySelector('#drop-modal-result .hosted-result-icon')
        };
      });
      hostedLinkUrl = linkData.url;
      const resultViewLayouts = [];
      for (const [width, height] of deviceSizes) {
        await hostedUploadPage.setViewport({ width, height });
        resultViewLayouts.push(await hostedUploadPage.evaluate(() => {
          const dialog = document.querySelector('#drop-modal .drop-modal').getBoundingClientRect();
          const result = document.getElementById('drop-modal-result').getBoundingClientRect();
          const link = document.getElementById('drop-result-url').getBoundingClientRect();
          const actions = document.querySelector('#drop-modal-result .hosted-result-actions').getBoundingClientRect();
          return {
            width: innerWidth,
            scrollWidth: document.documentElement.scrollWidth,
            dialogFits: dialog.left >= 0 && dialog.right <= innerWidth,
            resultFits: result.left >= dialog.left && result.right <= dialog.right,
            linkFits: link.left >= result.left && link.right <= result.right,
            actionsFit: actions.left >= result.left && actions.right <= result.right
          };
        }));
      }
      const resultLayoutPass = resultViewLayouts.every(layout => layout.scrollWidth <= layout.width
        && layout.dialogFits && layout.resultFits && layout.linkFits && layout.actionsFit);
      const previousRooms = await hostedUploadPage.evaluate(() => {
        const previous = localStorage.getItem('emit-p2p-rooms');
        localStorage.setItem('emit-p2p-rooms', JSON.stringify({
          'hosted-download-history-smoke': { roomId: 'hosted-download-history-smoke' }
        }));
        return previous;
      });
      hostedDownloadPage = await browser.newPage();
      await hostedDownloadPage.goto(linkData.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await hostedDownloadPage.waitForFunction(
        () => document.getElementById('expiry-timer')?.style.display === 'inline-flex',
        { timeout: 10000 }
      );
      const downloadPageLayouts = [];
      for (const [width, height] of deviceSizes) {
        await hostedDownloadPage.setViewport({ width, height });
        downloadPageLayouts.push(await hostedDownloadPage.evaluate(() => {
          const card = document.getElementById('drop-card').getBoundingClientRect();
          const status = document.getElementById('drop-status').getBoundingClientRect();
          const readyRow = document.querySelector('.drop-ready-row');
          const readyRowRect = readyRow.getBoundingClientRect();
          const expiry = document.getElementById('expiry-timer').getBoundingClientRect();
          const details = document.querySelector('.drop-details');
          const detailsRect = details.getBoundingClientRect();
          const button = document.getElementById('drop-download-btn').getBoundingClientRect();
          const columns = getComputedStyle(details).gridTemplateColumns.trim().split(/\s+/).length;
          return {
            width: innerWidth,
            scrollWidth: document.documentElement.scrollWidth,
            cardFits: card.left >= 0 && card.right <= innerWidth,
            statusInside: status.left >= card.left && status.right <= card.right,
            readyRowInside: readyRowRect.left >= card.left && readyRowRect.right <= card.right
              && readyRow.scrollWidth <= readyRow.clientWidth + 1,
            expiryInside: expiry.width === 0 || (expiry.left >= readyRowRect.left && expiry.right <= readyRowRect.right),
            detailsInside: detailsRect.left >= card.left && detailsRect.right <= card.right,
            buttonInside: button.left >= card.left && button.right <= card.right,
            columnsMatchBreakpoint: columns === (innerWidth <= 560 ? 1 : 2)
          };
        }));
      }
      const downloadLayoutPass = downloadPageLayouts.every(layout => layout.scrollWidth <= layout.width
        && layout.cardFits && layout.statusInside && layout.readyRowInside && layout.expiryInside
        && layout.detailsInside && layout.buttonInside
        && layout.columnsMatchBreakpoint);
      if (!downloadLayoutPass) console.error('Hosted download page layout diagnostics', downloadPageLayouts);
      await hostedDownloadPage.setViewport({ width: 1280, height: 800 });
      const downloadDetails = await hostedDownloadPage.evaluate(() => ({
        filename: document.getElementById('drop-filename')?.textContent || '',
        expiry: document.getElementById('expiry-text')?.textContent || '',
        access: document.getElementById('drop-access-policy')?.textContent || '',
        encryption: document.querySelector('.drop-details strong')?.textContent || '',
        rooms: localStorage.getItem('emit-p2p-rooms'),
        hasPlayer: !!document.getElementById('lofi-radio-player'),
        hasPlayerButton: !!document.getElementById('lofi-nav-btn'),
        loadsPlayerScript: !!document.querySelector('script[src="lofi-radio.js"]')
      }));
      await hostedDownloadPage.evaluate(() => {
        localStorage.setItem('emit-direct-disk', 'true');
        Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: undefined });
        HTMLAnchorElement.prototype.click = function () {
          window.__hostedDownload = { url: this.href, filename: this.download };
        };
      });
      await hostedDownloadPage.click('#drop-download-btn');
      await hostedDownloadPage.waitForFunction(
        () => document.getElementById('drop-download-btn')?.textContent.includes('Staged in Browser Storage'),
        { timeout: 15000 }
      );
      const hostedDirectSave = await hostedDownloadPage.evaluate(async () => {
        const token = localStorage.getItem('emit-active-hosted-token')
            || new URL(location.href).pathname.split('/').pop();
        const infoResponse = await fetch(`/drop-info/${token}`);
        const info = await infoResponse.json();
        const saved = window.__hostedDownload;
        const response = saved ? await fetch(saved.url) : null;
        const bytes = response?.ok ? await response.arrayBuffer() : null;
        return {
          filename: saved?.filename,
          bytes: bytes?.byteLength || 0,
          expectedBytes: info.size,
          status: document.getElementById('drop-status')?.textContent || ''
        };
      });
      const hostedDirectSavePass = hostedDirectSave.filename === 'favicon.png'
        && hostedDirectSave.bytes === hostedDirectSave.expectedBytes
        && hostedDirectSave.status.includes('temporary browser storage');
      if (!hostedDirectSavePass) {
        console.error('Hosted direct-save diagnostics', hostedDirectSave);
      }
      await hostedUploadPage.evaluate(previous => {
        if (previous === null) localStorage.removeItem('emit-p2p-rooms');
        else localStorage.setItem('emit-p2p-rooms', previous);
      }, previousRooms);
      hostedUploadResult = await hostedUploadPage.evaluate(async details => {
        const token = localStorage.getItem('emit-active-hosted-token');
        const url = document.getElementById('drop-result-url')?.value || '';
        const infoResponse = await fetch(`/drop-info/${token}`);
        const info = infoResponse.ok ? await infoResponse.json() : null;
        const secrets = JSON.parse(localStorage.getItem('emit-hosted-secrets') || '{}');
        const body = new FormData();
        body.append('token', token || '');
        body.append('ownerSecret', secrets[token] || '');
        const cleanupResponse = await fetch('/drop-cancel', { method: 'POST', body });
        return {
          completed: !!token && url.includes(`/h/${token}#`) && info?.status === 'ready',
          cleaned: cleanupResponse.ok,
          resultDetailsVisible: details.resultDetailsVisible,
          resultLayoutPass: details.resultLayoutPass,
          downloadLayoutPass: details.downloadLayoutPass,
          dropDetailsVisible: details.filename === 'favicon.png'
            && !!details.expiry
            && details.access === 'Available until expiry'
            && details.encryption === 'Encrypted before upload',
          directSaveWorksWithoutFilePicker: details.hostedDirectSavePass,
          roomHistoryPreserved: details.rooms === JSON.stringify({
            'hosted-download-history-smoke': { roomId: 'hosted-download-history-smoke' }
          }),
          dropPlayerRemoved: !details.hasPlayer && !details.hasPlayerButton && !details.loadsPlayerScript
        };
      }, { ...linkData, ...downloadDetails, resultLayoutPass, downloadLayoutPass, hostedDirectSavePass });
    } catch (error) {
      hostedUploadResult.error = error.message;
      hostedUploadResult.url = hostedLinkUrl;
      process.exitCode = 1;
    } finally {
      try { await hostedDownloadPage?.close(); } catch {}
      await hostedUploadPage.close();
    }
    const hostedUploadPass = hostedUploadResult.completed
      && hostedUploadResult.cleaned
      && hostedUploadResult.resultDetailsVisible
      && hostedUploadResult.resultLayoutPass
      && hostedUploadResult.downloadLayoutPass
      && hostedUploadResult.dropDetailsVisible
      && hostedUploadResult.directSaveWorksWithoutFilePicker
      && hostedUploadResult.roomHistoryPreserved
      && hostedUploadResult.dropPlayerRemoved;
    console.log(hostedUploadPass
      ? 'PASS hosted upload, informative link pages, and cleanup'
      : 'FAIL hosted upload, informative link pages, and cleanup');
    if (!hostedUploadPass) {
      console.log({ hostedUploadResult });
      process.exitCode = 1;
    }
  } catch (e) {
    console.error('FAIL browser smoke', e.stack || e.message);
    process.exitCode = 1;
  } finally {
    try { await peerContext?.close(); } catch {}
    try { await browser?.close(); } catch {}
    try { server.kill(); } catch {}
  }
})();
