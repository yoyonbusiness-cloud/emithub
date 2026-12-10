const hostedLinkResuming = {};
const dismissedHostedLinks = {};


function setHostedLinkResuming(token, isResuming) {
  hostedLinkResuming[token] = !!isResuming;
  ActivityTracker.notifyUpdate();
}


const p2pTransferResuming = {};


function setP2PTransferResuming(fileId, isResuming) {
  p2pTransferResuming[fileId] = !!isResuming;
  ActivityTracker.notifyUpdate();
}

const ActivityTracker = {
  state: {
    p2pRooms: {},
    hostedLinks: {},
    transfers: {}
  },

  panelRefs: {
    actionSelection: null,
    activityContainer: null
  },

  updateCallbacks: [],

  init(actionSelectionPanel) {
    this.panelRefs.actionSelection = actionSelectionPanel;

    if (this._saveTimeout) {
      clearTimeout(this._saveTimeout);
      this._saveTimeout = null;
    }

    this.state.p2pRooms = {};
    this.state.hostedLinks = {};
    this.state.transfers = {};

    try {
      const savedHosted = JSON.parse(localStorage.getItem('emit-hosted-links') || '{}');
      Object.entries(savedHosted).forEach(([token, link]) => {
        this.state.hostedLinks[token] = link;
      });
    } catch (e) { }

    try {
      const savedRooms = JSON.parse(localStorage.getItem('emit-p2p-rooms') || '{}');
      Object.entries(savedRooms).forEach(([roomId, room]) => {
        this.state.p2pRooms[roomId] = room;
      });
    } catch (e) { }

    try {
      const savedTransfers = JSON.parse(localStorage.getItem('emit-p2p-transfers') || '{}');
      Object.entries(savedTransfers).forEach(([fileId, transfer]) => {
        this.state.transfers[fileId] = transfer;
      });
    } catch (e) { }

    this.setupPanelStructure();
    this.verifyHostedLinks();
    this.setupStorageListener();

    if (this.hasActivity()) {
      this.notifyUpdate();
    }
  },

  setupStorageListener() {
    window.addEventListener('storage', (e) => {
      if (e.key === 'emit-hosted-links') {
        try {
          const saved = JSON.parse(e.newValue || '{}');
          const savedTokens = new Set(Object.keys(saved));
          let hasPendingAnims = false;
          Object.keys(this.state.hostedLinks).forEach(token => {
            if (!savedTokens.has(token)) {
              const el = document.getElementById(`activity-hosted-${token}`);
              if (el && !el.classList.contains('vanish-sand')) {
                hasPendingAnims = true;
                if (typeof playProceduralSound === 'function') playProceduralSound('pop');
                el.classList.add('vanish-sand');
                setTimeout(() => {
                  delete this.state.hostedLinks[token];
                  this.renderPanel();
                }, 800);
              } else {
                delete this.state.hostedLinks[token];
              }
            }
          });

          Object.entries(saved).forEach(([token, link]) => {
            if (!dismissedHostedLinks[token]) {
              this.state.hostedLinks[token] = link;
            }
          });
          if (!hasPendingAnims) {
            this.renderPanel();
          }
        } catch (e) { }
      } else if (e.key === 'emit-p2p-rooms') {
        try {
          const saved = JSON.parse(e.newValue || '{}');
          const savedRooms = new Set(Object.keys(saved));
          let hasPendingAnims = false;
          Object.keys(this.state.p2pRooms).forEach(roomId => {
            if (!savedRooms.has(roomId)) {
              const el = document.getElementById(`activity-room-${roomId}`);
              if (el && !el.classList.contains('vanish-sand')) {
                hasPendingAnims = true;
                if (typeof playProceduralSound === 'function') playProceduralSound('pop');
                el.classList.add('vanish-sand');
                setTimeout(() => {
                  delete this.state.p2pRooms[roomId];
                  this.renderPanel();
                }, 800);
              } else {
                delete this.state.p2pRooms[roomId];
              }
            }
          });

          Object.entries(saved).forEach(([roomId, room]) => {
            this.state.p2pRooms[roomId] = room;
          });
          if (!hasPendingAnims) {
            this.renderPanel();
          }
        } catch (e) { }
      } else if (e.key === 'emit-p2p-transfers') {
        try {
          const saved = JSON.parse(e.newValue || '{}');
          const savedTransfers = new Set(Object.keys(saved));
          let hasPendingAnims = false;
          Object.keys(this.state.transfers).forEach(fileId => {
            if (!savedTransfers.has(fileId)) {
              const el = document.getElementById(`activity-transfer-${fileId}`);
              if (el && !el.classList.contains('vanish-sand')) {
                hasPendingAnims = true;
                if (typeof playProceduralSound === 'function') playProceduralSound('pop');
                el.classList.add('vanish-sand');
                setTimeout(() => {
                  delete this.state.transfers[fileId];
                  this.renderPanel();
                }, 800);
              } else {
                delete this.state.transfers[fileId];
              }
            }
          });

          Object.entries(saved).forEach(([fileId, transfer]) => {
            this.state.transfers[fileId] = transfer;
          });
          if (!hasPendingAnims) {
            this.renderPanel();
          }
        } catch (e) { }
      }
    });

    if (this._timerInterval) clearInterval(this._timerInterval);
    this._timerInterval = setInterval(() => {
      this.tickTimers();
    }, 1000);
  },

  verifyHostedLinks() {
    const tokens = Object.keys(this.state.hostedLinks);
    if (tokens.length === 0) return;

    const verificationPromises = tokens
      .filter(token => !dismissedHostedLinks[token])
      .map(token =>
        fetch(window.emitServerUrl(`/drop-info/${token}`))
          .then(async (res) => {
            if (!res.ok || res.status === 404) {
              return { token, exists: false, info: null };
            }
            const info = await res.json().catch(() => null);
            return { token, exists: true, info };
          })
          .catch(() => ({
            token,
            exists: true,
            info: null
          }))
      );

    Promise.all(verificationPromises).then(results => {
      let hasChanges = false;
      results.forEach(result => {
        const current = this.state.hostedLinks[result.token];
        if (!current) return;

        if (!result.exists) {
          delete this.state.hostedLinks[result.token];
          hasChanges = true;
          return;
        }

        if (result.info) {
          if (result.info.status && current.status !== result.info.status) {
            current.status = result.info.status;
            hasChanges = true;
          }
          if (result.info.status === 'uploading') {
            if (current.expiresAt !== null) {
              current.expiresAt = null;
              hasChanges = true;
            }
          } else if (result.info.expires && current.expiresAt !== result.info.expires) {
            current.expiresAt = result.info.expires;
            hasChanges = true;
          }
          if (!current.size && result.info.size) {
            current.size = result.info.size;
            hasChanges = true;
          }
          if (!current.name && result.info.filename) {
            current.name = result.info.filename;
            hasChanges = true;
          }
        }
      });

      if (hasChanges) {
        this.saveImmediate();
        this.renderPanel();
      }
    }).catch(() => {
    });
  },

  forceRefresh() {
    try {
      const saved = JSON.parse(localStorage.getItem('emit-hosted-links') || '{}');
      this.state.hostedLinks = saved;
    } catch (e) {
      this.state.hostedLinks = {};
    }

    this.renderPanel();
  },

  tickTimers() {
    if (!this.hasActivity()) return;

    Object.entries(this.state.p2pRooms).forEach(([roomId, room]) => {
      const el = document.getElementById(`p2p-time-${roomId}`);
      if (el) el.textContent = this.formatUptime(Date.now() - room.createdAt);
    });

    Object.entries(this.state.hostedLinks).forEach(([token, link]) => {
      if (dismissedHostedLinks[token]) return;
      if (link.status !== 'ready' || !link.expiresAt) return;
      const timeLeft = link.expiresAt - Date.now();
      if (timeLeft <= 0) {
        this.removeHostedLink(token);
      } else {
        const el = document.getElementById(`hosted-time-${token}`);
        if (el) {
          if (window.uiShared && typeof window.uiShared.formatExpiryCountdown === 'function') {
            el.textContent = 'Expires in ' + window.uiShared.formatExpiryCountdown(timeLeft);
          } else {
            el.textContent = 'Expires in ' + this.formatTimeRemaining(timeLeft);
          }
        }
      }
    });
  },

  setupPanelStructure() {
    const panel = this.panelRefs.actionSelection;
    if (!panel) return;

    let container = panel.querySelector('.activity-tracker-container');
    if (!container) {
      container = document.createElement('div');
      container.className = 'activity-tracker-container';
      container.style.display = 'none';
      panel.appendChild(container);
    }
    this.panelRefs.activityContainer = container;
  },

  addP2PRoom(roomId, options = {}) {
    this.state.p2pRooms[roomId] = {
      name: options.name || roomId,
      createdAt: Date.now(),
      peers: options.peers || []
    };
    this.notifyUpdate();
  },

  updateP2PRoom(roomId, peers = []) {
    if (this.state.p2pRooms[roomId]) {
      this.state.p2pRooms[roomId].peers = peers;
      this.notifyUpdate();
    }
  },

  removeP2PRoom(roomId) {
    delete this.state.p2pRooms[roomId];
    this.saveImmediate();
    this.updateCallbacks.forEach(cb => {
      try { cb(this.getState()); } catch (e) { }
    });
    this.renderPanel();
  },

  addHostedLink(token, options = {}) {
    if (!this.panelRefs.actionSelection) {
      const panel = document.getElementById('action-selection-panel');
      if (panel) this.init(panel);
    }
    this.state.hostedLinks[token] = {
      name: options.name || 'Hosted Link',
      nickname: options.nickname || '',
      size: options.size || 0,
      createdAt: Date.now(),
      durationMs: options.durationMs || null,
      expiresAt: options.expiresAt || options.expires || null,
      progress: options.progress || 0,
      url: options.url || '',
      status: options.status || 'ready'
    };
    this.notifyUpdate();
    this.saveImmediate();
  },

  updateHostedLinkUrl(token, url, expires) {
    if (this.state.hostedLinks[token]) {
      this.state.hostedLinks[token].url = url;
      this.state.hostedLinks[token].expiresAt = (expires !== undefined && expires !== null) ? expires : null;
      this.state.hostedLinks[token].status = 'ready';
      this.state.hostedLinks[token].progress = 100;
      this.notifyUpdate();
      this.saveImmediate();
    }
  },

  updateHostedLinkProgress(token, progress) {
    if (this.state.hostedLinks[token]) {
      const p = Math.min(100, Math.max(0, progress));
      const displayP = p > 0 && p < 1 ? 1 : Math.round(p);
      this.state.hostedLinks[token].progress = p;
      if (p > 0 && this.state.hostedLinks[token].status !== 'ready') {
        this.state.hostedLinks[token].status = 'uploading';
      }

      const el = document.getElementById(`activity-hosted-${token}`);
      if (el) {
        const fill = el.querySelector('.progress-bar-fill');
        if (fill) fill.style.width = `${Math.max(displayP, p)}%`;

        const text = el.querySelector('.progress-text');
        if (text) text.textContent = `${displayP}% Uploaded`;

        if (p >= 100 && this.state.hostedLinks[token].status !== 'ready') {
          this.notifyUpdate();
        }
      }
      this.saveThrottled();
    }
  },

  removeHostedLink(token) {
    delete this.state.hostedLinks[token];
    this.saveImmediate();
    this.updateCallbacks.forEach(cb => {
      try { cb(this.getState()); } catch (e) { }
    });
    this.renderPanel();
  },

  addTransfer(fileId, options = {}) {
    const existing = this.state.transfers[fileId] || {};
    this.state.transfers[fileId] = {
      name: options.name || existing.name || 'File',
      nickname: options.nickname || existing.nickname || '',
      size: options.size ?? existing.size ?? 0,
      roomId: options.roomId || existing.roomId || null,
      direction: options.direction || existing.direction || 'unknown',
      progress: options.progress ?? existing.progress ?? 0,
      speed: options.speed ?? existing.speed ?? 0,
      eta: options.eta ?? existing.eta ?? '',
      paused: options.paused !== undefined ? !!options.paused : !!existing.paused,
      pausedLabel: options.pausedLabel ?? existing.pausedLabel ?? '',
      speedHistory: existing.speedHistory || new Array(20).fill(0)
    };
    this.notifyUpdate();
  },

  updateTransfer(fileId, data = {}) {
    if (this.state.transfers[fileId]) {
      const t = this.state.transfers[fileId];
      if (data.progress !== undefined) t.progress = data.progress;
      if (data.speed !== undefined) t.speed = data.speed;
      if (data.direction !== undefined) t.direction = data.direction;
      if (data.roomId !== undefined) t.roomId = data.roomId;
      if (data.name !== undefined) t.name = data.name;
      if (data.nickname !== undefined) t.nickname = data.nickname;
      if (data.size !== undefined) t.size = data.size;
      if (data.paused !== undefined) t.paused = data.paused;
      if (data.pausedLabel !== undefined) t.pausedLabel = data.pausedLabel;
      if (data.rawSpeed !== undefined) {
        if (!t.speedHistory) t.speedHistory = new Array(20).fill(0);
        t.speedHistory.push(data.rawSpeed);
        if (t.speedHistory.length > 20) {
          t.speedHistory.shift();
        }
      }
      if (data.eta !== undefined) t.eta = data.eta;


      const el = document.getElementById(`activity-transfer-${fileId}`);
      if (el && this.panelRefs.activityContainer && this.panelRefs.activityContainer.style.display !== 'none') {
        const fill = el.querySelector('.progress-bar-fill');
        if (fill) fill.style.width = `${t.progress}%`;

        const displayPct = t.progress >= 10 || t.progress === 0 ? Math.round(t.progress) : t.progress.toFixed(1);
        const text = el.querySelector('.progress-text');
        if (text) text.textContent = `${displayPct}%`;

        const details = el.querySelector('.activity-item-details .detail-text');
        if (details) {
          const speedStr = t.speed ? ` | ${t.speed}` : '';
          const etaStr = t.eta ? ` | ETA: ${t.eta}` : '';
          details.textContent = `${this.formatBytes(t.size)}${speedStr}${etaStr}`;
        }

        const icon = el.querySelector('.activity-item-icon i');
        if (icon) {
          icon.classList.toggle('fa-arrow-down', t.direction === 'download');
          icon.classList.toggle('fa-arrow-up', t.direction !== 'download');
        }

        const badge = el.querySelector('.badge-direction');
        if (badge) {
          badge.textContent = t.direction === 'download' ? 'Downloading' : 'Uploading';
        }


        const oldGraph = el.querySelector('.speed-graph');
        if (t.speedHistory.length > 0) {
          const newGraphHtml = this.renderSpeedGraph(t.speedHistory);
          const temp = document.createElement('div');
          temp.innerHTML = newGraphHtml;
          if (temp.firstElementChild) {
            if (oldGraph) {
              el.replaceChild(temp.firstElementChild, oldGraph);
            } else {
              const progressEl = el.querySelector('.activity-progress');
              if (progressEl) {
                el.insertBefore(temp.firstElementChild, progressEl);
              } else {
                el.appendChild(temp.firstElementChild);
              }
            }
          }
        }
      } else {
        this.saveThrottled();
      }
    }
  },

  removeTransfer(fileId) {
    delete this.state.transfers[fileId];
    this.notifyUpdate();
  },

  clearAllTransfers() {
    const transferIds = Object.keys(this.state.transfers);
    if (transferIds.length === 0) return;
    transferIds.forEach(fileId => {
      const el = document.getElementById(`activity-transfer-${fileId}`);
      if (el) {
        if (typeof playProceduralSound === 'function') playProceduralSound('pop');
        el.classList.add('vanish-sand');
      }
    });
    setTimeout(() => {
      transferIds.forEach(fileId => {
        delete this.state.transfers[fileId];
      });
      this.notifyUpdate();
    }, 800);
  },

  hasActivity() {
    return Object.keys(this.state.p2pRooms).length > 0 ||
      Object.keys(this.state.hostedLinks).length > 0 ||
      Object.keys(this.state.transfers).length > 0;
  },

  getState() {
    return {
      p2pRooms: this.state.p2pRooms,
      hostedLinks: this.state.hostedLinks,
      transfers: this.state.transfers
    };
  },

  onUpdate(callback) {
    this.updateCallbacks.push(callback);
  },

  notifyUpdate() {
    this.saveThrottled();
    this.updateCallbacks.forEach(cb => {
      try { cb(this.getState()); } catch (e) { console.error('Activity callback error:', e); }
    });
    this.renderPanel();
  },

  saveImmediate() {
    if (this._saveTimeout) {
      clearTimeout(this._saveTimeout);
      this._saveTimeout = null;
    }
    try {
      const hostedSave = {};
      Object.entries(this.state.hostedLinks).forEach(([token, link]) => {
        if (!dismissedHostedLinks[token]) {
          hostedSave[token] = link;
        }
      });
      try {
        localStorage.setItem('emit-hosted-links', JSON.stringify(hostedSave));
      } catch (e) {
        console.error('localStorage error (emit-hosted-links):', e);
      }

      const p2pRoomsSave = {};
      Object.entries(this.state.p2pRooms).forEach(([roomId, room]) => {
        p2pRoomsSave[roomId] = room;
      });
      try {
        localStorage.setItem('emit-p2p-rooms', JSON.stringify(p2pRoomsSave));
      } catch (e) {
        console.error('localStorage error (emit-p2p-rooms):', e);
      }

      const transfersSave = {};
      Object.entries(this.state.transfers).forEach(([fileId, transfer]) => {
        transfersSave[fileId] = transfer;
      });
      try {
        localStorage.setItem('emit-p2p-transfers', JSON.stringify(transfersSave));
      } catch (e) {
        console.error('localStorage error (emit-p2p-transfers):', e);
      }
    } catch (e) { }
  },

  _saveTimeout: null,
  saveThrottled() {
    if (this._saveTimeout) return;
    this._saveTimeout = setTimeout(() => {
      try {
        const hostedSave = {};
        Object.entries(this.state.hostedLinks).forEach(([token, link]) => {
          if (!dismissedHostedLinks[token]) {
            hostedSave[token] = link;
          }
        });
        localStorage.setItem('emit-hosted-links', JSON.stringify(hostedSave));

        const p2pRoomsSave = {};
        Object.entries(this.state.p2pRooms).forEach(([roomId, room]) => {
          p2pRoomsSave[roomId] = room;
        });
        localStorage.setItem('emit-p2p-rooms', JSON.stringify(p2pRoomsSave));

        const transfersSave = {};
        Object.entries(this.state.transfers).forEach(([fileId, transfer]) => {
          transfersSave[fileId] = transfer;
        });
        localStorage.setItem('emit-p2p-transfers', JSON.stringify(transfersSave));
      } catch (e) { }
      this._saveTimeout = null;
    }, 1000);
  },

  renderPanel() {
    let panel = this.panelRefs.actionSelection;
    if (!panel) {
      panel = document.getElementById('action-selection-panel');
      if (panel) this.panelRefs.actionSelection = panel;
    }
    if (!panel) return;

    let container = this.panelRefs.activityContainer;
    if (!container) {
      container = panel.querySelector('.activity-tracker-container');
      if (!container) {
        this.setupPanelStructure();
        container = panel.querySelector('.activity-tracker-container');
      }
      if (container) this.panelRefs.activityContainer = container;
    }
    if (!container) return;



    const hasActivity = this.hasActivity();
    const trackerBody = document.getElementById('activity-tracker-body');
    const trackerTab = document.getElementById('activity-tab-tracker');
    const isTrackerActive = trackerTab && trackerTab.classList.contains('active');

    if (!isTrackerActive) {
      container.style.display = 'none';
      if (trackerBody) trackerBody.style.display = 'none';
      return;
    }

    if (!hasActivity) {
      if (trackerBody) trackerBody.style.display = 'block';
      container.style.display = 'none';
      return;
    }

    if (trackerBody) trackerBody.style.display = 'none';
    container.style.display = 'flex';
    container.innerHTML = this.renderActivityContent();
  },

  renderActivityContent() {
    const sections = [];

    const p2pCount = Object.keys(this.state.p2pRooms).length;
    if (p2pCount > 0) {
      sections.push(this.renderP2PRoomsSection());
    }

    const hostedCount = Object.keys(this.state.hostedLinks).length;
    if (hostedCount > 0) {
      sections.push(this.renderHostedLinksSection());
    }

    return `
      <div class="activity-content">
        ${sections.join('')}
      </div>
    `;
  },

  renderP2PRoomsSection() {
    const rooms = Object.entries(this.state.p2pRooms);
    if (rooms.length === 0) return '';

    const roomItems = rooms.map(([roomId, room]) => {
      const peerCount = room.peers ? room.peers.length : 0;
      const peerNames = room.peers ? room.peers.map(p => (typeof p === 'string' ? p : (p.name || 'User'))).join(', ') : '';
      const uptime = this.formatUptime(Date.now() - room.createdAt);
      const safeRoomId = this.escapeHtml(roomId);


      return `
        <div class="activity-item clickable" data-room-id="${safeRoomId}" id="activity-room-${safeRoomId}">
          <div class="activity-item-header">
            <div class="activity-item-icon activity-icon-p2p">
              <i class="fa-solid fa-network-wired"></i>
            </div>
            <div class="activity-item-info">
              <div class="activity-item-title">${this.escapeHtml(room.name || roomId)}</div>
              <div class="activity-item-details">
                <span class="detail-badge">${peerCount} ${peerCount === 1 ? 'PEER' : 'PEERS'}</span>
                <span class="detail-text" id="p2p-time-${safeRoomId}">${uptime}</span>
              </div>
            </div>
            <div class="activity-item-actions">
              <button class="btn-item-action danger" data-activity-action="leave-room" data-activity-id="${safeRoomId}" title="Leave Room">
                <i class="fa-solid fa-door-open"></i>
              </button>
            </div>
          </div>
        </div>
      `;

    }).join('');

    return `
      <div class="activity-section">
        <div class="activity-section-header">
          <div style="display:flex; align-items:center;">
            <i class="fa-solid fa-server"></i>
            <span class="section-title">P2P Rooms <span class="section-count">${rooms.length}</span></span>
          </div>
        </div>
        <div class="activity-section-items">
          ${roomItems}
        </div>
      </div>
    `;
  },

  renderHostedLinksSection() {
    const links = Object.entries(this.state.hostedLinks).filter(([token]) => !dismissedHostedLinks[token]);
    if (links.length === 0) return '';

    const linkItems = links.map(([token, link]) => {
      const isReady = link.status === 'ready';
      const timeRemaining = isReady && link.expiresAt ? this.formatTimeRemaining(link.expiresAt - Date.now()) : '';
      const sizeStr = this.formatBytes(link.size);
      const rawProgress = Math.min(100, Math.max(0, Number(link.progress) || 0));
      const progress = rawProgress > 0 && rawProgress < 1 ? 1 : Math.round(rawProgress);
      const isResuming = hostedLinkResuming[token];
      const resumeState = !isReady && typeof window.loadHostedResumeState === 'function'
        ? window.loadHostedResumeState(token)
        : null;
      const hasResumeData = Array.isArray(resumeState?.chunks)
        && resumeState.chunks.length > 0
        && !isResuming
        && !window.getActiveHostedUploadState?.(token);

      const displayName = link.nickname || link.name || 'Secure Transfer';
      const safeToken = this.escapeHtml(token);
      const safeUrl = typeof link.url === 'string' && /^https?:\/\//i.test(link.url)
        ? this.escapeHtml(link.url)
        : '';

      return `
        <div class="activity-item clickable" data-hosted-token="${safeToken}" id="activity-hosted-${safeToken}">
          <div class="activity-item-header">
            <div class="activity-item-icon activity-icon-hosted">
              <i class="fa-solid fa-link"></i>
            </div>
            <div class="activity-item-info">
              <div class="activity-item-title">
                ${safeUrl ? `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer" class="activity-item-link">${this.escapeHtml(displayName)}</a>` : `<span class="activity-item-title-link">${this.escapeHtml(displayName)}</span>`}
              </div>
              <div class="activity-item-details">
                <span class="detail-text">${sizeStr}</span>
                ${isReady ? (link.expiresAt ? `<span class="detail-text" id="hosted-time-${safeToken}">Expires in ${timeRemaining}</span>` : `<span class="detail-text">Ready</span>`) : `<span class="detail-text">${link.status === 'preparing' ? 'Preparing...' : (link.status === 'uploading' ? 'Uploading...' : 'Finalizing...')}</span>`}
                ${isReady ? '<span class="activity-status-badge success"><i class="fa-solid fa-check"></i> Ready to Share</span>' : ''}
              </div>
            </div>
            <div class="activity-item-actions">
              ${hasResumeData ? `<button class="btn-item-action" data-activity-action="resume-hosted" data-activity-id="${safeToken}" title="Resume Upload" aria-label="Resume Upload">
                <i class="fa-solid fa-play"></i>
              </button>` : ''}
              <button class="btn-item-action danger" data-activity-action="delete-hosted" data-activity-id="${safeToken}" title="Delete Link">
                <i class="fa-solid fa-trash-can"></i>
              </button>
            </div>
          </div>
          ${isResuming ? `<div class='resuming-indicator'>Resuming transfer...</div>` : ''}
          ${!isReady ? `
            <div class="activity-progress">
              <div class="progress-bar-bg">
                <div class="progress-bar-fill" style="width: ${progress}%"></div>
              </div>
              <span class="progress-text">${progress}% Uploaded</span>
            </div>
          ` : ''}
        </div>
      `;
    }).join('');

    return `
      <div class="activity-section">
        <div class="activity-section-header">
          <div style="display:flex; align-items:center;">
            <i class="fa-solid fa-link"></i>
            <span class="section-title">Hosted Links <span class="section-count">${links.length}</span></span>
          </div>
        </div>
        <div class="activity-section-items">
          ${linkItems}
        </div>
      </div>
    `;
  },

  renderTransfersSection() {
    const transfers = Object.entries(this.state.transfers);
    if (transfers.length === 0) return '';

    const transferItems = transfers.map(([fileId, transfer]) => {
      const rawProgress = Math.min(100, Math.max(0, Number(transfer.progress) || 0));
      const displayPct = rawProgress >= 10 || rawProgress === 0 ? Math.round(rawProgress) : rawProgress.toFixed(1);
      const directionIcon = transfer.direction === 'download' ? 'fa-arrow-down' : 'fa-arrow-up';
      const directionLabel = transfer.direction === 'download' ? 'Downloading' : 'Uploading';
      const speedStr = transfer.speed ? ` | ${this.escapeHtml(transfer.speed)}` : '';
      const etaStr = transfer.eta ? ` | ETA: ${this.escapeHtml(transfer.eta)}` : '';
      const isResuming = p2pTransferResuming[fileId];
      const isPaused = !!transfer.paused;
      const speedHistory = transfer.speedHistory || [];
      const displayName = transfer.nickname || transfer.name || 'Secure Transfer';
      const safeFileId = this.escapeHtml(fileId);
      const transferControl = rawProgress < 100
        ? `<button class="btn-item-action" data-activity-action="${isPaused ? 'resume-transfer' : 'pause-transfer'}" data-activity-id="${safeFileId}" title="${isPaused ? 'Resume Transfer' : 'Pause Transfer'}" aria-label="${isPaused ? 'Resume Transfer' : 'Pause Transfer'}">
                <i class="fa-solid ${isPaused ? 'fa-play' : 'fa-pause'}"></i>
              </button>`
        : '';

      return `
        <div class="activity-item ${isPaused ? 'paused-transfer-activity' : ''}" id="activity-transfer-${safeFileId}">
          <div class="activity-item-header">
            <div class="activity-item-icon activity-icon-transfer">
              <i class="fa-solid ${directionIcon}"></i>
            </div>
            <div class="activity-item-info">
              <div class="activity-item-title">${this.escapeHtml(displayName)}</div>
              <div class="activity-item-details">
                <span class="badge-direction">${directionLabel}</span>
                <span class="detail-text">${this.formatBytes(transfer.size)}${speedStr}${etaStr}</span>
              </div>
            </div>
            <div class="activity-item-actions">
              ${transferControl}
              <button class="btn-item-action danger" data-activity-action="cancel-transfer" data-activity-id="${safeFileId}" title="Cancel Transfer">
                <i class="fa-solid fa-trash-can"></i>
              </button>
            </div>
          </div>
          ${isPaused ? `<div class='resuming-indicator'><i class="fa-solid fa-pause"></i> Paused — ${this.escapeHtml(transfer.pausedLabel || 'waiting')}</div>` : ''}
          ${isResuming ? `<div class='resuming-indicator'>Resuming transfer...</div>` : ''}
          ${speedHistory.length > 0 ? this.renderSpeedGraph(speedHistory) : ''}
          <div class="activity-progress">
            <div class="progress-bar-bg">
              <div class="progress-bar-fill" style="width: ${rawProgress}%"></div>
            </div>
            <span class="progress-text">${displayPct}%</span>
          </div>
        </div>
      `;
    }).join('');

    return `
      <div class="activity-section">
        <div class="activity-section-header">
          <div style="display:flex; align-items:center;">
            <i class="fa-solid fa-arrows-up-down"></i>
            <span class="section-title">Transfers <span class="section-count">${transfers.length}</span></span>
          </div>
        </div>
        <div class="activity-section-items">
          ${transferItems}
        </div>
      </div>
    `;
  },

  setupEventListeners() {
    const container = this.panelRefs.activityContainer;
    if (!container) return;

    container.addEventListener('click', (e) => {
      const target = e.target.closest('button, a, [data-room-id], [data-hosted-token]');
      if (!target) return;

      const actionButton = target.closest('[data-activity-action]');
      if (actionButton) {
        e.stopPropagation();
        const id = actionButton.dataset.activityId;
        if (actionButton.dataset.activityAction === 'leave-room') {
          this.handleRoomAction(id);
        } else if (actionButton.dataset.activityAction === 'delete-hosted') {
          this.handleHostedAction(id);
        } else if (actionButton.dataset.activityAction === 'resume-hosted') {
          if (typeof window.resumeHostedUploadFromActivity === 'function') {
            window.resumeHostedUploadFromActivity(id);
          } else if (typeof window.showToast === 'function') {
            window.showToast('Resume Unavailable', 'Hosted upload resume is not available on this page.', 'warning');
          }
        } else if (actionButton.dataset.activityAction === 'cancel-transfer') {
          this.handleTransferAction(id);
        } else if (actionButton.dataset.activityAction === 'pause-transfer'
          || actionButton.dataset.activityAction === 'resume-transfer') {
          const paused = actionButton.dataset.activityAction === 'pause-transfer';
          if (!window.setP2PTransferPaused || !window.setP2PTransferPaused(id, paused)) {
            if (typeof window.showToast === 'function') {
              window.showToast('Transfer Unavailable', 'This transfer cannot be controlled right now.', 'warning');
            }
          }
        }
        return;
      }

      if (target.closest('a')) return;
      const room = target.closest('[data-room-id]');
      if (room) {
        this.switchToRoom(room.dataset.roomId);
        return;
      }
      const hostedLink = target.closest('[data-hosted-token]');
      if (hostedLink) {
        this.reopenHostedTransfer(hostedLink.dataset.hostedToken);
        return;
      }

      const btn = target.closest('.activity-close-btn');
      if (!btn) return;

      const type = btn.dataset.type;
      const id = btn.dataset.id;
      if (type === 'p2p') {
        this.handleP2PRoomClose(id);
      } else if (type === 'hosted') {
        this.handleHostedLinkClose(id);
      } else if (type === 'transfer') {
        this.handleTransferClose(id);
      }
    });
  },

  async handleRoomAction(roomId) {
    if (await window.uiShared.CustomDialog.confirm('Leave Workspace?', 'Close connection and remove this room from activity?')) {
      this.handleRoomClose(roomId);
    }
  },
  async handleHostedAction(token) {
    if (await window.uiShared.CustomDialog.confirm('Delete Link?', 'Remove this file from our servers immediately?')) {
      await this.handleHostedLinkClose(token);
    }
  },
  async cancelHostedLinkOnServer(token) {
    let secrets;
    try {
      secrets = JSON.parse(localStorage.getItem('emit-hosted-secrets') || '{}');
    } catch (error) {
      throw new Error('Stored hosted-link credentials could not be read.', { cause: error });
    }
    const ownerSecret = secrets[token] || '';
    const fd = new FormData();
    fd.append('token', token);
    if (ownerSecret) fd.append('ownerSecret', ownerSecret);
    const response = await fetch(window.emitServerUrl('/drop-cancel'), { method: 'POST', body: fd });
    if (!response.ok) {
      throw new Error(`The server could not delete this link: ${await response.text()}`);
    }
    if (ownerSecret) {
      const currentSecrets = JSON.parse(localStorage.getItem('emit-hosted-secrets') || '{}');
      if (currentSecrets[token] === ownerSecret) {
        delete currentSecrets[token];
        localStorage.setItem('emit-hosted-secrets', JSON.stringify(currentSecrets));
      }
    }
  },
  animateHostedLinkRemoval(token) {
    const el = document.getElementById(`activity-hosted-${token}`);
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const ghost = el.cloneNode(true);
    ghost.id = `activity-hosted-ghost-${token}`;
    ghost.style.position = 'fixed';
    ghost.style.left = `${rect.left}px`;
    ghost.style.top = `${rect.top}px`;
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    ghost.style.margin = '0';
    ghost.style.zIndex = '9999';
    ghost.style.pointerEvents = 'none';
    document.body.appendChild(ghost);
    ghost.classList.add('vanish-sand');
    setTimeout(() => {
      ghost.remove();
    }, 800);
  },
  reopenHostedTransfer(token) {
    const link = this.state.hostedLinks[token];
    if (!link) return;

    localStorage.setItem('emit-active-hosted-token', token);
    localStorage.setItem('emit-active-hosted-state', link.status === 'ready' ? 'finished' : 'active');
    if (link.url) localStorage.setItem('emit-active-hosted-url', link.url);

    if (link.status !== 'ready' && typeof window.showHostedLiveUploadModal === 'function' && window.showHostedLiveUploadModal(token)) {
      return;
    }

    if (typeof window.restoreHostedTransferUI === 'function') {
      window.restoreHostedTransferUI(token, link.status === 'ready' ? 'finished' : 'active');
    }
  },
  async handleTransferAction(fileId) {
    if (await window.uiShared.CustomDialog.confirm('Cancel Transfer?', 'Stop this file transfer?')) {
      this.handleTransferClose(fileId);
    }
  },

  handleRoomClose(targetRoomId) {
    const el = document.getElementById(`activity-room-${targetRoomId}`);
    const performClose = () => {
      this.removeP2PRoom(targetRoomId);
      const activeRoomId = (typeof roomId !== 'undefined' && roomId) ? roomId : null;
      const activeSignalingId = (typeof signalingId !== 'undefined' && signalingId) ? signalingId : null;
      const cleanTarget = targetRoomId.toString().trim().toUpperCase();
      const cleanRoom = activeRoomId ? activeRoomId.toString().trim().toUpperCase() : '';
      const cleanSig = activeSignalingId ? activeSignalingId.toString().trim().toUpperCase() : '';
      const isCurrentActiveRoom = (cleanRoom && (cleanTarget === cleanRoom || cleanRoom.includes(cleanTarget) || cleanTarget.includes(cleanRoom))) ||
        (cleanSig && (cleanTarget === cleanSig || cleanSig.includes(cleanTarget) || cleanTarget.includes(cleanSig)));
      if (isCurrentActiveRoom && typeof window.forceLeave === 'function') {
        window.forceLeave(true);
      } else {
        if (typeof window.showScreen === 'function') window.showScreen('room');
      }
    };
    if (el) {
      if (typeof playProceduralSound === 'function') playProceduralSound('pop');
      el.classList.add('vanish-sand');
      setTimeout(performClose, 800);
    } else {
      performClose();
    }
  },

  async handleHostedLinkClose(token) {
    window.cancelHostedUpload?.(token);
    try {
      await this.cancelHostedLinkOnServer(token);
    } catch (error) {
      console.error('Could not delete hosted link:', error);
      if (typeof window.showToast === 'function') {
        window.showToast('Delete Failed', error.message || 'The hosted link could not be deleted.', 'error');
      }
      return false;
    }

    const isActiveHostedUpload = localStorage.getItem('emit-active-hosted-token') === token;
    if (isActiveHostedUpload) {
      localStorage.removeItem('emit-active-hosted-token');
      localStorage.removeItem('emit-active-hosted-state');
      localStorage.removeItem('emit-active-hosted-url');
      localStorage.removeItem('emit-active-hosted-filenames');
    }

    if (typeof playProceduralSound === 'function') playProceduralSound('pop');
    this.animateHostedLinkRemoval(token);
    this.removeHostedLink(token);
    if (typeof window.clearHostedResumeState === 'function') {
      window.clearHostedResumeState(token);
    }
    if (isActiveHostedUpload && typeof window.handleHostedModalClose === 'function') {
      window.handleHostedModalClose();
    }
    return true;
  },

  switchToRoom(targetRoomId) {
    const activeRoomId = typeof roomId !== 'undefined' ? roomId : null;
    const activeSignalingId = typeof signalingId !== 'undefined' ? signalingId : null;
    if (targetRoomId === activeRoomId || targetRoomId === activeSignalingId) {
      if (typeof showScreen === 'function') {
        showScreen('room');
      }
    } else {
      window.location.href = `/?workspace=${targetRoomId}`;
    }
  },

  handleTransferClose(fileId) {
    const el = document.getElementById(`activity-transfer-${fileId}`);
    if (el) {
      if (typeof playProceduralSound === 'function') playProceduralSound('pop');
      el.classList.add('vanish-sand');
      setTimeout(() => {
        this.removeTransfer(fileId);
        window.dispatchEvent(new CustomEvent('cancel-transfer', { detail: { fileId } }));
      }, 800);
    } else {
      this.removeTransfer(fileId);
      window.dispatchEvent(new CustomEvent('cancel-transfer', { detail: { fileId } }));
    }
  },

  formatUptime(ms) {
    const seconds = Math.floor(ms / 1000);
    if (seconds < 60) return `${seconds}s ago`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    return `${hours}h ago`;
  },

  formatTimeRemaining(ms) {
    if (window.uiShared && typeof window.uiShared.formatExpiryCountdown === 'function') {
      return window.uiShared.formatExpiryCountdown(ms);
    }
    if (ms <= 0) return 'Expired';
    const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(totalSeconds / 3600);
    const m = Math.floor((totalSeconds % 3600) / 60);
    const s = totalSeconds % 60;

    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${s.toString().padStart(2, '0')}s`;
    return `${s}s`;
  },

  formatBytes(bytes) {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return (bytes / Math.pow(k, i)).toFixed(2) + ' ' + sizes[i];
  },

  escapeHtml(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  },

  renderSpeedGraph(speedHistory = []) {
    if (!speedHistory || speedHistory.length === 0) return '';
    const maxSpeed = Math.max(...speedHistory, 1024 * 1024);
    const bars = speedHistory.map(speed => {
      const height = Math.max((speed / maxSpeed) * 100, 4);
      return `<div class="speed-bar" style="height: ${height}%; flex: 1;"></div>`;
    }).join('');
    return `<div class="speed-graph">${bars}</div>`;
  }
};

window.ActivityTracker = ActivityTracker;
window.ActivityTracker.setHostedLinkResuming = setHostedLinkResuming;
window.ActivityTracker.setP2PTransferResuming = setP2PTransferResuming;
