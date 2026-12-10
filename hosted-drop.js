
const CHUNKED_DROP_MAX_BYTES = 50 * 1024 * 1024 * 1024;
const HOSTED_CHUNK_SIZE_BYTES = 16 * 1024 * 1024;
const AES_GCM_TAG_BYTES = 16;
const IV_PREFIX_BYTES = 4;
const MEMORY_SAFE_DOWNLOAD_MAX_BYTES = 500 * 1024 * 1024;
const HOSTED_DOWNLOAD_RESUME_PREFIX = 'emit-download-resume-';
const MAX_CONCURRENT_HOSTED_CHUNKS = 2;
const activeHostedUploads = new Map();

function hostedUploadCancelledError() {
    const error = new Error('Hosted upload cancelled.');
    error.name = 'AbortError';
    return error;
}

window.cancelHostedUpload = (token) => {
    const upload = activeHostedUploads.get(token);
    if (!upload) return false;
    upload.cancelled = true;
    upload.controller.abort();
    upload.requests.forEach(xhr => xhr.abort());
    return true;
};
window.isHostedUploadRunning = (token) => activeHostedUploads.has(token);

async function createHostedOpfsTarget(identity, size) {
    const storage = navigator.storage;
    if (!storage || typeof storage.getDirectory !== 'function') {
        throw new Error('This browser cannot stream the download to temporary storage.');
    }
    if (typeof storage.estimate === 'function') {
        const estimate = await storage.estimate();
        if (Number.isFinite(estimate.quota) && Number.isFinite(estimate.usage)
            && estimate.quota - estimate.usage < size) {
            throw new Error('There is not enough browser storage space for this download.');
        }
    }
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity)));
    const suffix = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
    const directory = await storage.getDirectory();
    const handle = await directory.getFileHandle(`emit-drop-${suffix}.partial`, { create: true });
    const writable = await handle.createWritable();
    return { handle, writable };
}

function loadHostedDownloadResumeState(token) {
    try {
        const raw = localStorage.getItem(`${HOSTED_DOWNLOAD_RESUME_PREFIX}${token}`);
        return raw ? JSON.parse(raw) : null;
    } catch {
        return null;
    }
}

function saveHostedDownloadResumeState(token, state) {
    localStorage.setItem(`${HOSTED_DOWNLOAD_RESUME_PREFIX}${token}`, JSON.stringify(state));
}

function clearHostedDownloadResumeState(token) {
    localStorage.removeItem(`${HOSTED_DOWNLOAD_RESUME_PREFIX}${token}`);
}

async function createHostedResumableTarget(identity, token, size, chunkSize, chunkCount, keyFingerprint) {
    const storage = navigator.storage;
    if (!storage || typeof storage.getDirectory !== 'function') {
        throw new Error('This browser cannot save download progress for resuming.');
    }

    const saved = loadHostedDownloadResumeState(token);
    const savedChunks = saved
        && saved.identity === identity
        && saved.keyFingerprint === keyFingerprint
        && saved.size === size
        && saved.chunkSize === chunkSize
        && saved.chunkCount === chunkCount
        && Array.isArray(saved.chunks)
        && Number.isFinite(saved.updatedAt)
        && Date.now() - saved.updatedAt < 7 * 24 * 60 * 60 * 1000
        ? saved.chunks.filter(index => Number.isSafeInteger(index) && index >= 0 && index < chunkCount)
        : [];
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity)));
    const suffix = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
    const directory = await storage.getDirectory();
    const handle = await directory.getFileHandle(`emit-drop-${suffix}.partial`, { create: true });
    const existingFile = await handle.getFile();
    const expectedSize = savedChunks.reduce((maxSize, index) => {
        const start = index * chunkSize;
        return Math.max(maxSize, start + Math.min(chunkSize, size - start));
    }, 0);
    const canResume = savedChunks.length > 0
        && existingFile.size >= expectedSize
        && existingFile.size <= size;

    if (!canResume) {
        if (typeof storage.estimate === 'function') {
            const estimate = await storage.estimate();
            const available = Number.isFinite(estimate.quota) && Number.isFinite(estimate.usage)
                ? Math.max(0, estimate.quota - estimate.usage + existingFile.size)
                : null;
            if (available !== null && available < size) {
                throw new Error('There is not enough browser storage space for this download.');
            }
        }
        if (existingFile.size > 0) {
            const writable = await handle.createWritable();
            await writable.close();
        }
        clearHostedDownloadResumeState(token);
    }

    return {
        handle,
        completedChunks: new Set(canResume ? savedChunks : []),
        keepExistingData: canResume
    };
}

async function downloadHostedChunks(options) {
    const {
        token,
        identity,
        fileMeta,
        chunkSize,
        chunkCount,
        key,
        keyB64,
        ivPrefix4,
        onProgress
    } = options;
    const keyFingerprintBytes = new Uint8Array(await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(keyB64)
    ));
    const keyFingerprint = Array.from(keyFingerprintBytes, byte => byte.toString(16).padStart(2, '0')).join('');
    let target = null;
    let parts = null;
    try {
        target = await createHostedResumableTarget(
            identity,
            token,
            fileMeta.size,
            chunkSize,
            chunkCount,
            keyFingerprint
        );
    } catch (err) {
        const saved = loadHostedDownloadResumeState(token);
        const hasMatchingResume = saved?.identity === identity
            && saved.keyFingerprint === keyFingerprint
            && saved.size === fileMeta.size
            && saved.chunkSize === chunkSize
            && saved.chunkCount === chunkCount
            && Array.isArray(saved.chunks)
            && saved.chunks.length > 0
            && Number.isFinite(saved.updatedAt)
            && Date.now() - saved.updatedAt < 7 * 24 * 60 * 60 * 1000;
        if (hasMatchingResume || fileMeta.size > MEMORY_SAFE_DOWNLOAD_MAX_BYTES) throw err;
        parts = new Array(chunkCount);
    }

    const completedChunks = target ? target.completedChunks : new Set();
    for (let index = 0; index < chunkCount; index++) {
        if (onProgress) onProgress(index + 1, chunkCount);
        if (completedChunks.has(index)) continue;

        const response = await fetch(window.emitServerUrl(`/download-chunk/${token}/${index}`));
        if (!response.ok) throw new Error(`Failed to download chunk ${index + 1}.`);
        const cipher = await response.arrayBuffer();
        let plain;
        try {
            plain = await crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: deriveChunkIv(ivPrefix4, index) },
                key,
                cipher
            );
        } catch {
            throw new Error(`Decryption failed for chunk ${index + 1}.`);
        }

        if (target) {
            const writable = await target.handle.createWritable({ keepExistingData: target.keepExistingData });
            try {
                await writable.write({
                    type: 'write',
                    position: index * chunkSize,
                    data: new Uint8Array(plain)
                });
                await writable.close();
            } catch (err) {
                try {
                    await writable.abort();
                } catch (abortError) {
                    console.warn('Could not abort an incomplete hosted chunk write:', abortError);
                }
                throw err;
            }
            target.keepExistingData = true;
            completedChunks.add(index);
            saveHostedDownloadResumeState(token, {
                identity,
                keyFingerprint,
                size: fileMeta.size,
                chunkSize,
                chunkCount,
                chunks: Array.from(completedChunks),
                updatedAt: Date.now()
            });
        } else {
            parts[index] = new Blob([plain]);
        }
    }

    const file = target ? await target.handle.getFile() : new Blob(parts);
    if (file.size !== fileMeta.size) {
        throw new Error('The downloaded file is incomplete.');
    }
    const url = URL.createObjectURL(file);
    if (target) {
        clearHostedDownloadResumeState(token);
    }
    return {
        url,
        staged: !!target,
        cleanup: target ? () => removeHostedOpfsTarget(target.handle) : null
    };
}

function triggerHostedDownload(url, filename) {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
}

async function removeHostedOpfsTarget(handle) {
    if (!handle || !navigator.storage || typeof navigator.storage.getDirectory !== 'function') return;
    try {
        const directory = await navigator.storage.getDirectory();
        await directory.removeEntry(handle.name);
    } catch (err) {
        if (err.name !== 'NotFoundError') {
            console.warn('Could not remove incomplete hosted download:', err);
        }
    }
}

async function generateDropKey() {
    return await crypto.subtle.generateKey(
        { name: 'AES-GCM', length: 256 },
        true,
        ['encrypt', 'decrypt']
    );
}

async function exportDropKey(key) {
    const raw = await crypto.subtle.exportKey('raw', key);
    return btoa(String.fromCharCode(...new Uint8Array(raw)));
}

function uint8ToB64Url(u8) {
    return btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64UrlToUint8(str) {
    let b64 = str.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
}

async function importDropKey(b64, usages = ['decrypt']) {
    let raw;
    if (typeof b64 === 'string') {
        let normalized = b64.replace(/-/g, '+').replace(/_/g, '/');
        while (normalized.length % 4) normalized += '=';
        raw = Uint8Array.from(atob(normalized), c => c.charCodeAt(0));
    } else {
        raw = b64;
    }
    return await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM', length: 256 }, false, usages);
}

window.loadHostedResumeState = function (token) {
    if (!token) return null;
    try {
        const raw = localStorage.getItem(`emit-resume-${token}`);
        return raw ? JSON.parse(raw) : null;
    } catch {
        return null;
    }
};

function saveHostedResumeState(token, state) {
    if (!token) return;
    try {
        localStorage.setItem(`emit-resume-${token}`, JSON.stringify(state));
    } catch {
    }
}

function clearHostedResumeState(token) {
    if (!token) return;
    try {
        localStorage.removeItem(`emit-resume-${token}`);
    } catch {
    }
}
window.clearHostedResumeState = clearHostedResumeState;

function buildHostedResumeState(token, keyB64, ivPrefix4, chunkCount, uploadedChunks, file, chunkSize) {
    return {
        token,
        keyB64,
        ivPrefix4: uint8ToB64(ivPrefix4),
        chunkCount,
        chunkSize: chunkSize || null,
        chunks: Array.from(uploadedChunks),
        fileName: file?.name || '',
        fileSize: file?.size || 0
    };
}

function uint8ToB64(u8) {
    return btoa(String.fromCharCode(...u8));
}

function b64ToUint8(b64) {
    return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
}

function deriveChunkIv(ivPrefix4, chunkIndex) {




    const iv = new Uint8Array(12);
    iv.set(ivPrefix4, 0);
    const dv = new DataView(iv.buffer);
    dv.setUint32(8, chunkIndex >>> 0, false);
    return iv;
}

async function createHostedUploadSession(file, durationMs, requestedToken = null, options = {}) {
    const fd = new FormData();
    fd.append('name', file.name);
    fd.append('size', file.size.toString());
    fd.append('expiry', durationMs.toString());
    if (loadHostedResumeState(requestedToken)?.chunkSize) {
        fd.append('resumeChunkSize', loadHostedResumeState(requestedToken).chunkSize.toString());
    }
    if (requestedToken) {
        fd.append('token', requestedToken);
        try {
            const secrets = JSON.parse(localStorage.getItem('emit-hosted-secrets') || '{}');
            if (secrets[requestedToken]) fd.append('ownerSecret', secrets[requestedToken]);
        } catch (e) { }
    }
    if (options.accessWindowStart) fd.append('accessWindowStart', options.accessWindowStart);
    if (options.accessWindowEnd) fd.append('accessWindowEnd', options.accessWindowEnd);

    const res = await fetch(window.emitServerUrl('/upload-session'), { method: 'POST', body: fd });
    if (!res.ok) throw new Error('Failed to create upload session: ' + (await res.text()));
    return await res.json();
}

async function uploadHostedChunk({ token, index, cipherBuf, onProgress, upload }) {
    if (upload?.cancelled) throw hostedUploadCancelledError();
    const fd = new FormData();
    fd.append('token', token);
    fd.append('index', index.toString());
    fd.append('chunk', new Blob([cipherBuf]), `chunk-${index}.enc`);

    await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        upload?.requests.add(xhr);
        xhr.open('POST', window.emitServerUrl('/upload-chunk'));
        xhr.upload.onprogress = (e) => {
            if (!onProgress) return;
            if (!e.lengthComputable) return;
            onProgress(e.loaded, e.total);
        };
        xhr.onload = () => {
            if (xhr.status === 200) resolve();
            else reject(new Error('Chunk upload failed: ' + xhr.statusText));
        };
        xhr.onerror = () => reject(new Error('Network error during chunk upload'));
        xhr.onabort = () => reject(hostedUploadCancelledError());
        xhr.onloadend = () => upload?.requests.delete(xhr);
        xhr.send(fd);
    });
}

async function finalizeHostedUploadSession(token, payload = null, isCollection = false, burnOnDownload = false, options = {}) {
    const fd = new FormData();
    fd.append('token', token);
    if (payload) fd.append('payload', JSON.stringify(payload));
    if (isCollection) fd.append('isCollection', 'true');
    if (burnOnDownload) fd.append('burnOnDownload', 'true');
    if (options.totalSize) fd.append('totalSize', options.totalSize.toString());
    if (options.displayName) fd.append('displayName', options.displayName);
    const res = await fetch(window.emitServerUrl('/upload-finalize'), {
        method: 'POST',
        body: fd,
        signal: options.signal
    });
    if (!res.ok) throw new Error('Failed to finalize upload: ' + (await res.text()));
    return await res.json();
}

async function fetchHostedDropInfo(token) {
    const res = await fetch(window.emitServerUrl(`/drop-info/${token}`), { cache: 'no-store' });
    if (!res.ok) throw new Error('Failed to load finalized drop info');
    return await res.json();
}

async function hostedDrop(file, onProgress, durationMs = 60 * 60 * 1000, nickname = '', options = {}) {
    if (!file) throw new Error('Missing file');
    if (file.size > CHUNKED_DROP_MAX_BYTES) {
        throw new Error(`File too large for hosted drop (max 50 GB). Use P2P for larger files.`);
    }

    const requestedToken = options.token || null;
    const existingResume = requestedToken ? loadHostedResumeState(requestedToken) : null;
    const key = existingResume?.keyB64 ? await importDropKey(existingResume.keyB64, ['encrypt', 'decrypt']) : await generateDropKey();
    const keyB64 = existingResume?.keyB64 || await exportDropKey(key);

    if (window.auditLog) auditLog(`🔒 Hosted-drop chunk encryption for "${file.name}"`);

    const session = await createHostedUploadSession(file, durationMs, requestedToken, options);
    const token = session.token;
    if (session.ownerSecret) {
        try {
            const secrets = JSON.parse(localStorage.getItem('emit-hosted-secrets') || '{}');
            secrets[token] = session.ownerSecret;
            localStorage.setItem('emit-hosted-secrets', JSON.stringify(secrets));
        } catch (e) { }
    }
    const chunkSize = session.chunkSize || HOSTED_CHUNK_SIZE_BYTES;
    const chunkCount = session.chunkCount;

    if (existingResume) {
        if (existingResume.fileName !== file.name || existingResume.fileSize !== file.size) {
            throw new Error('Resume failed: File mismatch. Please select the original file.');
        }
        if (existingResume.chunkCount !== chunkCount) {
            throw new Error('Resume failed: Chunk count mismatch. Try re-uploading.');
        }
    }

    const upload = {
        token,
        cancelled: false,
        controller: new AbortController(),
        requests: new Set()
    };
    activeHostedUploads.set(token, upload);

    if (typeof ActivityTracker !== 'undefined' && !options.skipActivity) {
        ActivityTracker.addHostedLink(token, {
            name: options.isCollection ? (nickname || 'Shared Workspace') : file.name,
            nickname: nickname,
            size: options.totalSize || file.size,
            durationMs,
            expiresAt: null,
            status: 'preparing',
            isCollection: options.isCollection
        });
    }

    const ivPrefix4 = existingResume?.ivPrefix4 ? b64ToUint8(existingResume.ivPrefix4) : crypto.getRandomValues(new Uint8Array(IV_PREFIX_BYTES));
    const payload = [1, keyB64, uint8ToB64(ivPrefix4), chunkSize, chunkCount];

    let completedChunks = 0;
    let uploadedChunks = new Set();
    let isResuming = false;

    const savedResume = loadHostedResumeState(token);
    if (savedResume && savedResume.chunkCount === chunkCount) {
        uploadedChunks = new Set(savedResume.chunks || []);
        completedChunks = uploadedChunks.size;
        isResuming = true;
    }

    if (session.partsReceived && Array.from(session.partsReceived).length > 0) {
        session.partsReceived.forEach(idx => uploadedChunks.add(idx));
        completedChunks = uploadedChunks.size;
        isResuming = true;
    }

    saveHostedResumeState(token, buildHostedResumeState(token, keyB64, ivPrefix4, chunkCount, uploadedChunks, file, chunkSize));

    if (isResuming) {
        if (typeof ActivityTracker !== 'undefined') ActivityTracker.setHostedLinkResuming(token, true);
        onProgress?.('resuming', (completedChunks / chunkCount) * 100, { chunkCount });
        if (window.auditLog) auditLog(`♻️ Resuming upload: ${completedChunks}/${chunkCount} chunks ready.`);
    }

    const MAX_RETRIES = 5;
    if (!window._hostedActiveChunks) window._hostedActiveChunks = 0;

    let activeChunkProgress = {};
    let chunkRetries = {};
    let fatalUploadError = null;
    const notifyGranularProgress = () => {
        let uploadedBytes = 0;
        uploadedChunks.forEach(idx => {
            const start = idx * chunkSize;
            const end = Math.min(start + chunkSize, file.size);
            uploadedBytes += (end - start);
        });
        for (const idx in activeChunkProgress) {
            uploadedBytes += activeChunkProgress[idx];
        }
        const totalPct = Math.min(100, (uploadedBytes / file.size) * 100);
        if (typeof ActivityTracker !== 'undefined') ActivityTracker.updateHostedLinkProgress(token, totalPct);
        onProgress?.('uploading', totalPct, { uploadedBytes, totalSize: file.size });
    };
    const uploadQueue = [];
    for (let i = 0; i < chunkCount; i++) {
        if (!uploadedChunks.has(i)) uploadQueue.push(i);
    }

    if (uploadQueue.length > 0) {
        const startupPct = (completedChunks / chunkCount) * 100;
        if (typeof ActivityTracker !== 'undefined') ActivityTracker.updateHostedLinkProgress(token, startupPct);
        onProgress?.('encrypting', startupPct, {
            currentChunk: uploadQueue[0] + 1,
            totalChunks: chunkCount
        });
    }

    async function processQueue() {
        while (uploadQueue.length > 0 && !fatalUploadError && !upload.cancelled) {
            if (window._hostedActiveChunks >= MAX_CONCURRENT_HOSTED_CHUNKS) {
                await new Promise(r => setTimeout(r, 100));
                continue;
            }

            const i = uploadQueue.shift();
            window._hostedActiveChunks++;

            const start = i * chunkSize;
            const end = Math.min(start + chunkSize, file.size);
            const chunkBlob = file.slice(start, end);
            const iv = deriveChunkIv(ivPrefix4, i);
            onProgress?.('encrypting', (completedChunks / chunkCount) * 100, {
                currentChunk: i + 1,
                totalChunks: chunkCount
            });

            (async () => {
                try {
                    const plainBuf = await chunkBlob.arrayBuffer();
                    const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plainBuf);
                    if (upload.cancelled) throw hostedUploadCancelledError();
                    await uploadHostedChunk({
                        token,
                        index: i,
                        cipherBuf,
                        upload,
                        onProgress: (loaded) => {
                            activeChunkProgress[i] = loaded;
                            notifyGranularProgress();
                        }
                    });

                    delete activeChunkProgress[i];
                    uploadedChunks.add(i);
                    saveHostedResumeState(token, buildHostedResumeState(token, keyB64, ivPrefix4, chunkCount, uploadedChunks, file, chunkSize));
                    completedChunks++;
                    notifyGranularProgress();
                    chunkRetries[i] = 0;
                } catch (err) {
                    delete activeChunkProgress[i];
                    if (upload.cancelled) {
                        fatalUploadError = hostedUploadCancelledError();
                    } else if (!fatalUploadError) {
                        console.error('Chunk upload failed', err);
                        chunkRetries[i] = (chunkRetries[i] || 0) + 1;
                        if (chunkRetries[i] < MAX_RETRIES) {
                            uploadQueue.push(i);
                        } else {
                            fatalUploadError = new Error(`Chunk ${i + 1} upload failed after ${MAX_RETRIES} retries.`);
                            if (typeof showToast === 'function') {
                                showToast('Upload Failed', `Chunk ${i + 1} failed after ${MAX_RETRIES} retries.`, 'error');
                            }
                        }
                    }
                } finally {
                    window._hostedActiveChunks--;
                    processQueue();
                }
            })();
        }
    }

    await processQueue();
    while (completedChunks < chunkCount && !fatalUploadError && !upload.cancelled) {
        await new Promise(r => setTimeout(r, 200));
    }
    if (fatalUploadError || upload.cancelled) {
        if (typeof ActivityTracker !== 'undefined') ActivityTracker.setHostedLinkResuming(token, false);
        activeHostedUploads.delete(token);
        throw fatalUploadError || hostedUploadCancelledError();
    }

    let finalizedInfo;
    try {
        if (upload.cancelled) throw hostedUploadCancelledError();
        const finalizeResult = await finalizeHostedUploadSession(token, payload, !!options.isCollection, !!options.burnOnDownload, {
            totalSize: options.totalSize,
            displayName: options.displayName || nickname,
            signal: upload.controller.signal
        });
        finalizedInfo = (finalizeResult && finalizeResult.expires)
            ? finalizeResult
            : await fetchHostedDropInfo(token);
    } catch (err) {
        if (typeof ActivityTracker !== 'undefined') ActivityTracker.setHostedLinkResuming(token, false);
        activeHostedUploads.delete(token);
        throw err;
    }

    activeHostedUploads.delete(token);
    clearHostedResumeState(token);
    if (typeof ActivityTracker !== 'undefined') ActivityTracker.setHostedLinkResuming(token, false);

    if (window.auditLog) auditLog(`✅ Chunked drop stored. Token: ${token}`);

    const rawKey = await crypto.subtle.exportKey('raw', key);
    const packedKeyBytes = new Uint8Array(rawKey.byteLength + ivPrefix4.byteLength);
    packedKeyBytes.set(new Uint8Array(rawKey), 0);
    packedKeyBytes.set(ivPrefix4, rawKey.byteLength);
    const compactKey = uint8ToB64Url(packedKeyBytes);

    const url = `${window.emitServerOrigin()}/h/${token}#${compactKey}`;
    if (typeof ActivityTracker !== 'undefined') {
        ActivityTracker.updateHostedLinkUrl(token, url, finalizedInfo?.expires || null);
    }
    if (typeof recordStreakActivity === 'function') recordStreakActivity();
    return { url, token, keyB64, expires: finalizedInfo?.expires || null };
}

function triggerDustExplosion(element, particleCount = 40) {
    if (!element) return;
    element.classList.add('vanish-sand');
    const rect = element.getBoundingClientRect();
    for (let i = 0; i < particleCount; i++) {
        const p = document.createElement('div');
        p.className = 'sand-particle';
        p.style.left = (rect.left + Math.random() * rect.width) + 'px';
        p.style.top = (rect.top + Math.random() * rect.height) + 'px';
        p.style.setProperty('--tx', ((Math.random() - 0.5) * 150) + 'px');
        p.style.setProperty('--ty', (Math.random() * 150 + 50) + 'px');
        p.style.setProperty('--rot', (Math.random() * 360) + 'deg');
        document.body.appendChild(p);
        setTimeout(() => p.remove(), 1200);
    }
}

function triggerFullPageExplosion() {
    if (typeof playProceduralSound === 'function') playProceduralSound('chime');
    const children = Array.from(document.body.children).filter(el => {
        const tag = el.tagName.toLowerCase();
        return tag !== 'script' && tag !== 'style';
    });

    children.forEach(child => {
        triggerDustExplosion(child, 60);
    });
}

async function receiveHostedDrop() {
    const params = new URLSearchParams(window.location.search);
    let token = params.get('t');
    if (!token) {
        const match = window.location.pathname.match(/^\/h\/([a-zA-Z0-9_-]+)/);
        if (match) token = match[1];
    }
    const hash = window.location.hash || '';
    if (!token) return false;

    let meta;
    try {
        const r = await fetch(window.emitServerUrl(`/drop-info/${token}`));
        if (!r.ok) throw new Error('expired');
        meta = await r.json();
    } catch {
        if (typeof window.showDropDeletedState === 'function') {
            window.showDropDeletedState();
        } else {
            if (typeof triggerFullPageExplosion === 'function') triggerFullPageExplosion();
            setTimeout(() => {
                window.location.href = '/';
            }, 1200);
        }
        return true;
    }

    let fragPayload = null;
    let keyB64 = null;
    let ivB64 = null;

    if (hash.startsWith('#key=')) {
        try { fragPayload = JSON.parse(decodeURIComponent(hash.slice(5))); } catch { fragPayload = null; }
    } else if (hash.startsWith('#k=')) {
        const rawHashKey = hash.slice(3);
        try {
            const packed = b64UrlToUint8(rawHashKey);
            if (packed.length >= 36) {
                keyB64 = uint8ToB64(packed.slice(0, 32));
                ivB64 = uint8ToB64(packed.slice(32, 36));
                fragPayload = [1, keyB64, ivB64];
            } else {
                keyB64 = uint8ToB64(packed.slice(0, 32));
            }
        } catch { }
    } else if (hash.length > 1) {
        const rawHashKey = hash.slice(1);
        try {
            const packed = b64UrlToUint8(rawHashKey);
            if (packed.length >= 36) {
                keyB64 = uint8ToB64(packed.slice(0, 32));
                ivB64 = uint8ToB64(packed.slice(32, 36));
                fragPayload = [1, keyB64, ivB64];
            } else if (packed.length === 32) {
                keyB64 = uint8ToB64(packed);
            }
        } catch { }
    }

    if (!fragPayload && meta.payload) {
        try { fragPayload = typeof meta.payload === 'string' ? JSON.parse(meta.payload) : meta.payload; } catch { fragPayload = meta.payload; }
    }

    const isChunked = !!(meta.mode === 'chunked' || (fragPayload && (
        (fragPayload.v === 1 && fragPayload.k && fragPayload.iv) ||
        (Array.isArray(fragPayload) && fragPayload[0] === 1)
    )));

    if (!keyB64) {
        const rawFrag = hash.startsWith('#key=') ? decodeURIComponent(hash.slice(5)) : '';
        keyB64 = isChunked ? (Array.isArray(fragPayload) ? fragPayload[1] : (fragPayload ? fragPayload.k : rawFrag)) : rawFrag;
    }
    if (!ivB64 && fragPayload) {
        ivB64 = Array.isArray(fragPayload) ? fragPayload[2] : fragPayload.iv;
    }

    const statusEl = document.getElementById('drop-status');
    const downloadBtn = document.getElementById('drop-download-btn');
    const filenameEl = document.getElementById('drop-filename');
    const sizeEl = document.getElementById('drop-size');
    const expiryTimerEl = document.getElementById('expiry-timer');
    const expiryTextEl = document.getElementById('expiry-text');
    const accessPolicyEl = document.getElementById('drop-access-policy');
    const accessDetailEl = document.getElementById('drop-access-detail');
    const directionEl = document.getElementById('drop-direction-indicator');
    const statusTextEl = document.getElementById('drop-status-text');

    const applyMeta = (nextMeta) => {
        meta = nextMeta;
        const windowOpen = meta.downloadAvailable !== false;
        const windowLabel = meta.accessWindow
            ? `${meta.accessWindow.start}–${meta.accessWindow.end} server time`
            : '';
        if (accessPolicyEl) {
            accessPolicyEl.textContent = meta.accessWindow
                ? (windowOpen ? 'Timed daily window' : 'Outside download window')
                : (meta.burnOnDownload ? 'Removed after download' : 'Available until expiry');
        }
        if (accessDetailEl) {
            accessDetailEl.textContent = meta.accessWindow
                ? `Downloads open ${windowLabel}.`
                : meta.burnOnDownload
                    ? (meta.isCollection
                        ? 'The link closes after every file is downloaded.'
                        : 'The link closes after a successful download.')
                    : 'The owner can also remove this link early.';
        }
        if (downloadBtn) {
            downloadBtn.disabled = !windowOpen;
            downloadBtn.title = windowOpen ? '' : `Downloads open daily: ${windowLabel}`;
        }
        const isCol = !!meta.isCollection;
        if (filenameEl) {
            if (isCol) {
                if (meta.displayName) {
                    filenameEl.textContent = meta.displayName;
                } else if (meta.filename) {
                    const cleanName = meta.filename.replace(/\.json$/i, '');
                    filenameEl.textContent = (cleanName === 'collection' || cleanName === 'workspace') ? 'Shared Workspace' : cleanName;
                } else {
                    filenameEl.textContent = 'Shared Workspace';
                }
            } else {
                filenameEl.textContent = meta.filename;
            }
        }
        if (sizeEl) {
            if (isCol && meta.totalSize) {
                sizeEl.textContent = typeof uiShared !== 'undefined' && uiShared.formatBytes ? uiShared.formatBytes(meta.totalSize) : `${(meta.totalSize / 1e6).toFixed(2)} MB`;
            } else if (isCol) {
                sizeEl.textContent = 'Workspace Collection';
            } else {
                sizeEl.textContent = typeof uiShared !== 'undefined' && uiShared.formatBytes ? uiShared.formatBytes(meta.size) : `${(meta.size / 1e6).toFixed(2)} MB`;
            }
        }
        if (directionEl && statusTextEl) {
            let iconClass = '';
            let label = '';
            if (meta.status === 'uploading') {
                iconClass = 'hosted-direction-icon';
                directionEl.style.backgroundImage = 'var(--hosted-indicator-upload)';
                label = 'Uploading…';
            } else if (meta.status === 'downloadable' || meta.status === 'ready') {
                iconClass = 'hosted-direction-icon';
                directionEl.style.backgroundImage = 'var(--hosted-indicator-download)';
                label = windowOpen ? 'Ready to Download' : `Downloads open ${windowLabel}`;
            } else if (meta.status === 'downloading') {
                iconClass = 'hosted-direction-icon';
                directionEl.style.backgroundImage = 'var(--hosted-indicator-download)';
                label = 'Downloading…';
            } else {
                iconClass = 'hosted-direction-icon';
                directionEl.style.backgroundImage = 'var(--hosted-indicator-download)';
                label = 'Waiting…';
            }
            directionEl.className = iconClass;
            statusTextEl.textContent = label;
        } else if (statusEl) {
            statusEl.textContent = meta.status === 'uploading'
                ? 'Preparing secure download…'
                : 'Ready to download.';
        }
    };

    applyMeta(meta);
    if (!meta.isCollection && loadHostedDownloadResumeState(token)?.chunks?.length && downloadBtn) {
        downloadBtn.innerHTML = '<i class="fa-solid fa-rotate-right"></i> Resume Download';
    }

    let timerHandle = null;
    let pollHandle = null;
    let dropClosed = false;

    const closeDropPage = () => {
        if (dropClosed) return;
        dropClosed = true;
        if (timerHandle) clearTimeout(timerHandle);
        if (pollHandle) clearTimeout(pollHandle);
        if (typeof window.showDropDeletedState === 'function') {
            window.showDropDeletedState();
        } else {
            window.location.replace('/');
        }
    };

    const pollDropInfo = async () => {
        if (dropClosed) return;
        try {
            const r = await fetch(window.emitServerUrl(`/drop-info/${token}`), { cache: 'no-store' });
            if (!r.ok) {
                closeDropPage();
                return;
            }
            const nextMeta = await r.json();
            applyMeta(nextMeta);
        } catch {
            closeDropPage();
            return;
        }
        pollHandle = setTimeout(pollDropInfo, 1000);
    };


    function updateTimer() {
        if (dropClosed) return;
        if (!meta.expires) {
            if (expiryTextEl) expiryTextEl.textContent = 'Preparing secure download…';
            if (expiryTimerEl) expiryTimerEl.style.display = 'inline-flex';
            timerHandle = setTimeout(updateTimer, 1000);
            return;
        }

        const diff = meta.expires - Date.now();
        if (diff <= 0) {
            if (expiryTextEl) expiryTextEl.textContent = 'Expired';
            closeDropPage();
            return;
        }

        if (window.uiShared && typeof window.uiShared.formatExpiryCountdown === 'function') {
            expiryTextEl.textContent = 'Expires in ' + window.uiShared.formatExpiryCountdown(diff);
        } else {
            const totalSeconds = Math.max(0, Math.ceil(diff / 1000));
            const h = Math.floor(totalSeconds / 3600);
            const m = Math.floor((totalSeconds % 3600) / 60);
            const s = totalSeconds % 60;
            if (h > 0) {
                if (m > 0) {
                    expiryTextEl.textContent = `Expires in ${h} hr${h > 1 ? 's' : ''} ${m} min${m > 1 ? 's' : ''}`;
                } else {
                    expiryTextEl.textContent = `Expires in ${h} hr${h > 1 ? 's' : ''}`;
                }
            } else if (m > 0) {
                expiryTextEl.textContent = `Expires in ${m} min${m > 1 ? 's' : ''}`;
            } else {
                expiryTextEl.textContent = `Expires in ${s} sec${s > 1 ? 's' : ''}`;
            }
        }
        if (expiryTimerEl) expiryTimerEl.style.display = 'inline-flex';

        timerHandle = setTimeout(updateTimer, 1000);
    }
    updateTimer();
    pollDropInfo();

    const detailedTimerCheckbox = document.getElementById('settings-detailed-timer');
    if (detailedTimerCheckbox) {
        detailedTimerCheckbox.addEventListener('change', () => {
            updateTimer();
        });
    }
    window.addEventListener('storage', (e) => {
        if (e.key === 'ys_detailed_timer') {
            updateTimer();
        }
        if (e.key === 'emit-direct-disk' && directDiskCheckbox) {
            directDiskCheckbox.checked = e.newValue === 'true';
        }
    });

    const directDiskCheckbox = document.getElementById('settings-direct-disk');
    if (directDiskCheckbox) {
        directDiskCheckbox.checked = localStorage.getItem('emit-direct-disk') === 'true';
        directDiskCheckbox.addEventListener('change', () => {
            localStorage.setItem('emit-direct-disk', directDiskCheckbox.checked ? 'true' : 'false');
        });
    }

    const isLargeChunked = isChunked && meta.size > MEMORY_SAFE_DOWNLOAD_MAX_BYTES;
    if (isLargeChunked) {
        if (statusEl) statusEl.textContent = typeof window.showSaveFilePicker === 'function'
            ? 'Large file needs a save destination to stream safely.'
            : 'Large file will be staged in browser storage before download.';
    }

    if (meta.isCollection || (meta.filename && meta.filename.endsWith('.json'))) {
        try {
            const collectionKey = await importDropKey(keyB64);
            let rawJson = null;

            if (isChunked && meta.chunkCount) {
                const cChunkCount = meta.chunkCount;
                const cIvB64 = Array.isArray(fragPayload) ? fragPayload[2] : fragPayload.iv;
                const cIvPrefix4 = b64ToUint8(cIvB64);
                const cParts = [];

                for (let ci = 0; ci < cChunkCount; ci++) {
                    const cResp = await fetch(window.emitServerUrl(`/download-chunk/${token}/${ci}`));
                    if (!cResp.ok) throw new Error('chunk fetch failed');
                    const cCipherBuf = await cResp.arrayBuffer();
                    const cIv = deriveChunkIv(cIvPrefix4, ci);
                    const cPlain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: cIv }, collectionKey, cCipherBuf);
                    cParts.push(new Uint8Array(cPlain));
                }

                const totalLen = cParts.reduce((s, p) => s + p.length, 0);
                const merged = new Uint8Array(totalLen);
                let off = 0;
                for (const p of cParts) {
                    merged.set(p, off);
                    off += p.length;
                }
                rawJson = new TextDecoder().decode(merged);
            } else {
                const cResp = await fetch(window.emitServerUrl(`/download/${token}`));
                if (!cResp.ok) throw new Error('fetch failed');
                const cPackedBuf = await cResp.arrayBuffer();
                const cIv = new Uint8Array(cPackedBuf, 0, 12);
                const cCipher = cPackedBuf.slice(12);
                const cPlain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: cIv }, collectionKey, cCipher);
                rawJson = new TextDecoder().decode(cPlain);
            }
            const collectionJson = JSON.parse(rawJson);
            if (collectionJson && Array.isArray(collectionJson.files)) {
                const card = document.querySelector('.card');
                if (card) {
                    card.style.maxWidth = '640px';
                }
                if (mainIconEl) {
                    mainIconEl.innerHTML = '<i class="fa-solid fa-layer-group"></i>';
                }
                const totalFilesCount = collectionJson.files.length;
                const totalCalculatedBytes = collectionJson.files.reduce((acc, f) => acc + (f.size || 0), 0);
                const totalSizeFormatted = typeof uiShared !== 'undefined' && uiShared.formatBytes ? uiShared.formatBytes(totalCalculatedBytes) : `${(totalCalculatedBytes / (1024 * 1024)).toFixed(2)} MB`;
                const rawName = collectionJson.name || (meta.displayName || '') || (meta.filename ? meta.filename.replace(/\.json$/i, '') : '') || 'Shared Workspace';
                const cleanName = (rawName === 'collection' || rawName === 'workspace') ? 'Shared Workspace' : rawName;
                const finalDisplayName = cleanName.includes(`(${totalFilesCount} files)`) ? cleanName : `${cleanName} (${totalFilesCount} files)`;

                if (filenameEl) filenameEl.textContent = finalDisplayName;
                if (sizeEl) sizeEl.textContent = `${totalFilesCount} files · ${totalSizeFormatted}`;
                if (statusEl) statusEl.textContent = 'Each file is decrypted locally in your browser.';
                const collectionDiv = document.getElementById('collection-list');
                const itemsDiv = document.getElementById('collection-items');
                const countBadge = document.getElementById('collection-count-badge');
                const dlAllHeaderBtn = document.getElementById('collection-download-all-btn');

                if (downloadBtn) {
                    downloadBtn.style.display = 'inline-flex';
                    downloadBtn.innerHTML = `<i class="fa-solid fa-arrow-down"></i> Download All (${totalFilesCount} Files)`;
                }

                async function downloadCollectionItem(file, onProgress, targetWritable = null) {
                    const canStreamToDisk = typeof window.showSaveFilePicker === 'function';
                    const isDirectDisk = (targetWritable !== null)
                        || localStorage.getItem('emit-direct-disk') === 'true'
                        || file.size > MEMORY_SAFE_DOWNLOAD_MAX_BYTES;
                    let writable = targetWritable;
                    let ownsWritable = false;
                    let opfsHandle = null;

                    if (!writable && isDirectDisk && canStreamToDisk) {
                        try {
                            const handle = await window.showSaveFilePicker({ suggestedName: file.name || 'download' });
                            writable = await handle.createWritable();
                            ownsWritable = true;
                        } catch (err) {
                            if (err.name === 'AbortError') throw err;
                            console.warn('File picker failed, using browser storage instead', err);
                        }
                    }

                    const fileUrl = new URL(file.url, window.emitServerOrigin());
                    let fileToken = file.token || fileUrl.searchParams.get('t');
                    if (!fileToken) {
                        const match = fileUrl.pathname.match(/\/h\/([a-zA-Z0-9_-]+)/);
                        if (match) fileToken = match[1];
                    }
                    let fileKeyB64 = null;
                    let fileIvB64 = null;
                    const fileHash = fileUrl.hash || '';
                    if (fileHash.startsWith('#key=')) {
                        try {
                            const fileRawFrag = decodeURIComponent(fileHash.slice(5));
                            const fileFrag = JSON.parse(fileRawFrag);
                            fileKeyB64 = Array.isArray(fileFrag) ? fileFrag[1] : fileFrag.k;
                            fileIvB64 = Array.isArray(fileFrag) ? fileFrag[2] : fileFrag.iv;
                        } catch { }
                    } else if (fileHash.length > 1) {
                        const rawKeyPart = fileHash.replace(/^#(k=)?/, '');
                        try {
                            const packed = b64UrlToUint8(rawKeyPart);
                            if (packed.length >= 36) {
                                fileKeyB64 = uint8ToB64(packed.slice(0, 32));
                                fileIvB64 = uint8ToB64(packed.slice(32, 36));
                            } else {
                                fileKeyB64 = uint8ToB64(packed);
                            }
                        } catch { }
                    }
                    const fileKey = await importDropKey(fileKeyB64);

                    const fileInfoResp = await fetch(window.emitServerUrl(`/drop-info/${fileToken}`));
                    if (!fileInfoResp.ok) throw new Error('File expired or not found');
                    const fileMeta = await fileInfoResp.json();

                    if (fileMeta.mode === 'chunked' && fileMeta.chunkCount && !targetWritable) {
                        const result = await downloadHostedChunks({
                            token: fileToken,
                            identity: `${fileToken}:${fileMeta.filename || file.name}`,
                            fileMeta,
                            chunkSize: fileMeta.chunkSize || HOSTED_CHUNK_SIZE_BYTES,
                            chunkCount: fileMeta.chunkCount,
                            key: fileKey,
                            keyB64: fileKeyB64,
                            ivPrefix4: b64ToUint8(fileIvB64),
                            onProgress
                        });
                        triggerHostedDownload(result.url, fileMeta.filename || file.name || 'download');
                        setTimeout(async () => {
                            URL.revokeObjectURL(result.url);
                            if (result.cleanup) await result.cleanup();
                        }, 60000);
                        return;
                    }

                    if (!writable && isDirectDisk) {
                        const target = await createHostedOpfsTarget(`${fileToken}:${fileMeta.filename || file.name}`, fileMeta.size || 0);
                        writable = target.writable;
                        opfsHandle = target.handle;
                        ownsWritable = true;
                    }

                    try {
                        if (fileMeta.mode === 'chunked' && fileMeta.chunkCount) {
                            const fIvPrefix4 = b64ToUint8(fileIvB64);
                            const fParts = writable ? null : [];
                            for (let fi = 0; fi < fileMeta.chunkCount; fi++) {
                                if (onProgress) onProgress(fi + 1, fileMeta.chunkCount);
                                const fResp = await fetch(window.emitServerUrl(`/download-chunk/${fileToken}/${fi}`));
                                if (!fResp.ok) throw new Error('Chunk failed');
                                const fCipherBuf = await fResp.arrayBuffer();
                                const fIv = deriveChunkIv(fIvPrefix4, fi);
                                const fPlain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fIv }, fileKey, fCipherBuf);
                                if (writable) {
                                    await writable.write(new Uint8Array(fPlain));
                                } else {
                                    fParts.push(new Blob([fPlain]));
                                }
                            }
                            if (writable && ownsWritable) {
                                await writable.close();
                                if (opfsHandle) {
                                    const staged = await opfsHandle.getFile();
                                    const url = URL.createObjectURL(staged);
                                    triggerHostedDownload(url, fileMeta.filename || file.name || 'download');
                                    setTimeout(() => URL.revokeObjectURL(url), 60000);
                                }
                            } else if (!writable) {
                                const fileBlob = new Blob(fParts);
                                const fA = document.createElement('a');
                                const blobUrl = URL.createObjectURL(fileBlob);
                                fA.href = blobUrl;
                                fA.download = fileMeta.filename || file.name || 'download';
                                document.body.appendChild(fA);
                                fA.click();
                                setTimeout(() => {
                                    fA.remove();
                                    URL.revokeObjectURL(blobUrl);
                                }, 20000);
                            }
                        } else {
                            if (onProgress) onProgress(1, 1);
                            const fResp = await fetch(window.emitServerUrl(`/download/${fileToken}`));
                            if (!fResp.ok) throw new Error('Download failed');
                            const fPackedBuf = await fResp.arrayBuffer();
                            const fIv = new Uint8Array(fPackedBuf, 0, 12);
                            const fCipher = fPackedBuf.slice(12);
                            const fPlain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fIv }, fileKey, fCipher);
                            if (writable) {
                                await writable.write(new Uint8Array(fPlain));
                                if (ownsWritable) {
                                    await writable.close();
                                    if (opfsHandle) {
                                        const staged = await opfsHandle.getFile();
                                        const url = URL.createObjectURL(staged);
                                        triggerHostedDownload(url, fileMeta.filename || file.name || 'download');
                                        setTimeout(() => URL.revokeObjectURL(url), 60000);
                                    }
                                }
                            } else {
                                const fileBlob = new Blob([fPlain]);
                                const fA = document.createElement('a');
                                const blobUrl = URL.createObjectURL(fileBlob);
                                fA.href = blobUrl;
                                fA.download = fileMeta.filename || file.name || 'download';
                                document.body.appendChild(fA);
                                fA.click();
                                setTimeout(() => {
                                    fA.remove();
                                    URL.revokeObjectURL(blobUrl);
                                }, 20000);
                            }
                        }
                    } catch (err) {
                        if (opfsHandle) {
                            try { await writable.abort(); } catch (abortError) {
                                console.warn('Could not abort incomplete hosted download:', abortError);
                            }
                            await removeHostedOpfsTarget(opfsHandle);
                        }
                        throw err;
                    }
                }

                let isDownloadingAll = false;
                async function downloadAllCollectionFiles() {
                    if (isDownloadingAll) return;
                    isDownloadingAll = true;

                    const canStreamToDisk = typeof window.showSaveFilePicker === 'function';
                    const canPickDir = typeof window.showDirectoryPicker === 'function';
                    const isDirectDisk = canStreamToDisk && (localStorage.getItem('emit-direct-disk') === 'true' || totalCalculatedBytes > MEMORY_SAFE_DOWNLOAD_MAX_BYTES);

                    let dirHandle = null;
                    if (isDirectDisk && canPickDir) {
                        if (statusEl) statusEl.textContent = 'Please choose destination folder for direct disk streaming...';
                        try {
                            dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
                        } catch (err) {
                            if (err.name === 'AbortError') {
                                isDownloadingAll = false;
                                if (downloadBtn) {
                                    downloadBtn.disabled = false;
                                    downloadBtn.innerHTML = `<i class="fa-solid fa-arrow-down"></i> Download All (${totalFilesCount} Files)`;
                                }
                                if (dlAllHeaderBtn) {
                                    dlAllHeaderBtn.disabled = false;
                                    dlAllHeaderBtn.innerHTML = '<i class="fa-solid fa-download"></i> Download All';
                                }
                                if (statusEl) statusEl.textContent = 'Download cancelled.';
                                return;
                            }
                            console.warn('Directory picker failed, proceeding with standard downloads', err);
                        }
                    }

                    if (downloadBtn) {
                        downloadBtn.disabled = true;
                        downloadBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Downloading all files...';
                    }
                    if (dlAllHeaderBtn) {
                        dlAllHeaderBtn.disabled = true;
                        dlAllHeaderBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Downloading...';
                    }

                    let successCount = 0;
                    const totalFiles = collectionJson.files.length;

                    for (let i = 0; i < totalFiles; i++) {
                        const file = collectionJson.files[i];
                        const itemEl = itemsDiv ? itemsDiv.children[i] : null;
                        const dlBtn = itemEl ? itemEl.querySelector('.collection-dl-btn') : null;

                        if (downloadBtn) {
                            downloadBtn.textContent = `Downloading ${i + 1}/${totalFiles}: ${file.name}`;
                        }
                        if (dlAllHeaderBtn) {
                            dlAllHeaderBtn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> ${i + 1}/${totalFiles}`;
                        }
                        if (statusEl) {
                            statusEl.textContent = `Downloading file ${i + 1} of ${totalFiles}: ${file.name}...`;
                        }
                        if (dlBtn) {
                            dlBtn.disabled = true;
                            dlBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
                        }

                        let targetWritable = null;
                        if (dirHandle) {
                            try {
                                const fileHandle = await dirHandle.getFileHandle(file.name, { create: true });
                                targetWritable = await fileHandle.createWritable();
                            } catch (e) {
                                console.warn('Could not create file handle in directory:', e);
                            }
                        }

                        try {
                            await downloadCollectionItem(file, (part, total) => {
                                if (total > 1) {
                                    if (dlBtn) dlBtn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> ${part}/${total}`;
                                    if (downloadBtn) downloadBtn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> File ${i + 1}/${totalFiles} (${part}/${total})`;
                                }
                            }, targetWritable);

                            if (targetWritable) {
                                try { await targetWritable.close(); } catch {}
                            }

                            if (dlBtn) {
                                dlBtn.innerHTML = '<i class="fa-solid fa-check"></i>';
                                dlBtn.style.background = 'var(--accent-emerald)';
                            }
                            successCount++;
                            if (typeof playProceduralSound === 'function') playProceduralSound('pop');
                        } catch (err) {
                            if (targetWritable) {
                                try { await targetWritable.close(); } catch {}
                            }
                            showToast('Download Failed', err.message || `Could not save ${file.name}.`, 'error');
                            if (dlBtn) {
                                dlBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
                                dlBtn.style.background = 'var(--accent-red, #ef4444)';
                                dlBtn.disabled = false;
                            }
                        }

                        if (i < totalFiles - 1) {
                            await new Promise(r => setTimeout(r, 400));
                        }
                    }

                    if (downloadBtn) {
                        if (successCount === totalFiles) {
                            downloadBtn.textContent = `All Files ${dirHandle ? 'Saved to Disk' : 'Downloaded'}`;
                            downloadBtn.style.background = 'var(--accent-emerald)';
                        } else {
                            downloadBtn.disabled = false;
                            downloadBtn.textContent = `Retry Failed (${successCount}/${totalFiles} saved)`;
                        }
                    }
                    if (dlAllHeaderBtn) {
                        if (successCount === totalFiles) {
                            dlAllHeaderBtn.innerHTML = '<i class="fa-solid fa-check"></i> Downloaded';
                            dlAllHeaderBtn.style.background = 'var(--accent-emerald)';
                        } else {
                            dlAllHeaderBtn.disabled = false;
                            dlAllHeaderBtn.innerHTML = '<i class="fa-solid fa-rotate-right"></i> Retry';
                        }
                    }
                    if (statusEl) {
                        if (successCount === totalFiles) {
                            statusEl.textContent = `✓ All ${totalFiles} files ${dirHandle ? 'streamed directly to disk' : 'downloaded'} successfully.`;
                        } else {
                            statusEl.textContent = `Downloaded ${successCount} of ${totalFiles} files.`;
                        }
                    }

                    if (meta.burnOnDownload && successCount === totalFiles) {
                        fetch(window.emitServerUrl('/drop-burn'), { method: 'POST', body: new URLSearchParams({ token }) }).catch(() => {});
                        const card = document.querySelector('.card') || document.body;
                        if (typeof triggerDustExplosion === 'function') triggerDustExplosion(card);
                        if (statusEl) statusEl.textContent = '🔥 Burned: This link has self-destructed.';
                        if (downloadBtn) {
                            downloadBtn.disabled = true;
                            downloadBtn.innerHTML = '🔥 Burned';
                            downloadBtn.style.background = 'var(--accent-danger, #ef4444)';
                        }
                        if (dlAllHeaderBtn) {
                            dlAllHeaderBtn.disabled = true;
                            dlAllHeaderBtn.innerHTML = '🔥 Burned';
                            dlAllHeaderBtn.style.background = 'var(--accent-danger, #ef4444)';
                        }
                    }

                    isDownloadingAll = false;
                }

                if (downloadBtn) {
                    downloadBtn.onclick = downloadAllCollectionFiles;
                }
                if (dlAllHeaderBtn) {
                    dlAllHeaderBtn.onclick = downloadAllCollectionFiles;
                }

                if (collectionDiv && itemsDiv) {
                    collectionDiv.style.display = 'block';
                    if (countBadge) countBadge.textContent = collectionJson.files.length;
                    itemsDiv.innerHTML = '';
                    collectionJson.files.forEach((file, index) => {
                        const item = document.createElement('div');
                        item.className = 'collection-item';
                        item.setAttribute('data-index', index.toString());

                        const ext = file.name.split('.').pop().toLowerCase();
                        let icon = 'fa-file';
                        if (['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(ext)) icon = 'fa-file-image';
                        else if (['mp4', 'webm', 'mov'].includes(ext)) icon = 'fa-file-video';
                        else if (['mp3', 'wav', 'ogg'].includes(ext)) icon = 'fa-file-audio';
                        else if (['pdf'].includes(ext)) icon = 'fa-file-pdf';
                        else if (['zip', 'rar', '7z'].includes(ext)) icon = 'fa-file-zipper';

                        const sizeStr = file.size ? (typeof uiShared !== 'undefined' && uiShared.formatBytes ? uiShared.formatBytes(file.size) : (file.size / (1024 * 1024)).toFixed(2) + ' MB') : 'Size unknown';

                        item.innerHTML = `
                            <div class="file-info">
                                <div class="file-icon"><i class="fa-solid ${icon}"></i></div>
                                <div class="file-details">
                                    <div class="collection-name"></div>
                                    <div class="file-meta"></div>
                                </div>
                            </div>
                            <button class="btn-pill btn-primary btn-sm collection-dl-btn" style="padding: 0.6rem 1.2rem; font-size: 0.8rem;">
                                <i class="fa-solid fa-download"></i>
                            </button>
                        `;
                        item.querySelector('.collection-name').textContent = file.name || 'file';
                        item.querySelector('.file-meta').textContent = sizeStr;
                        const dlBtn = item.querySelector('.collection-dl-btn');
                        dlBtn.onclick = async () => {
                            dlBtn.disabled = true;
                            dlBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
                            try {
                                await downloadCollectionItem(file, (part, total) => {
                                    if (total > 1) {
                                        dlBtn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> ${part}/${total}`;
                                    }
                                });
                                dlBtn.innerHTML = '<i class="fa-solid fa-check"></i>';
                                dlBtn.style.background = 'var(--accent-emerald)';
                                if (typeof playProceduralSound === 'function') playProceduralSound('pop');
                            } catch (err) {
                                if (err && err.name === 'AbortError') {
                                    dlBtn.disabled = false;
                                    dlBtn.innerHTML = '<i class="fa-solid fa-download"></i>';
                                    return;
                                }
                                showToast('Download Failed', err.message || 'Could not save this file.', 'error');
                                const fileUrl = new URL(file.url, window.emitServerOrigin());
                                const failedToken = file.token || fileUrl.searchParams.get('t')
                                    || fileUrl.pathname.match(/\/h\/([a-zA-Z0-9_-]+)/)?.[1];
                                const hasSavedProgress = !!(failedToken
                                    && loadHostedDownloadResumeState(failedToken)?.chunks?.length);
                                dlBtn.innerHTML = hasSavedProgress
                                    ? '<i class="fa-solid fa-rotate-right"></i> Resume'
                                    : '<i class="fa-solid fa-xmark"></i>';
                                dlBtn.style.background = hasSavedProgress
                                    ? ''
                                    : 'var(--accent-red, #ef4444)';
                                dlBtn.disabled = false;
                            }
                        };
                        itemsDiv.appendChild(item);
                    });
                }
                return true;
            }
        } catch (e) {
        }
    }

    const executeDownload = async () => {
        if (downloadBtn) downloadBtn.disabled = true;
        downloadBtn.textContent = isChunked ? 'Preparing...' : 'Downloading...';

        const canStreamToDisk = typeof window.showSaveFilePicker === 'function';
        const isDirectDisk = localStorage.getItem('emit-direct-disk') === 'true'
            || meta.size > MEMORY_SAFE_DOWNLOAD_MAX_BYTES;

        let writable = null;
        let opfsHandle = null;
        let opfsCompleted = false;
        if (isDirectDisk && !isChunked) {
            downloadBtn.textContent = 'Streaming to Disk...';
            if (canStreamToDisk) {
                if (statusEl) statusEl.textContent = 'Please choose where to save the file...';
                try {
                    const handle = await window.showSaveFilePicker({ suggestedName: meta.filename });
                    writable = await handle.createWritable();
                } catch (e) {
                    if (e.name === 'AbortError') {
                        if (downloadBtn) {
                            downloadBtn.disabled = false;
                            downloadBtn.innerHTML = '<i class="fa-solid fa-arrow-down"></i> Download';
                        }
                        if (statusEl) statusEl.textContent = 'Download cancelled.';
                        return;
                    }
                    console.warn('File picker failed, using browser storage instead', e);
                }
            }
            if (!writable) {
                try {
                    const target = await createHostedOpfsTarget(token, meta.size || 0);
                    writable = target.writable;
                    opfsHandle = target.handle;
                } catch (err) {
                    downloadBtn.disabled = false;
                    downloadBtn.textContent = 'Download Failed';
                    if (statusEl) statusEl.textContent = err.message || 'Could not prepare browser storage.';
                    return;
                }
            }
        }

        const key = await importDropKey(keyB64);
        if (!isChunked || !meta.chunkCount) {
            try {
                downloadBtn.textContent = 'Downloading...';
                const resp = await fetch(window.emitServerUrl(`/download/${token}`));
                if (!resp.ok) throw new Error('Download failed');
                const packedBuf = await resp.arrayBuffer();

                downloadBtn.textContent = 'Decrypting...';
                const iv = new Uint8Array(packedBuf, 0, 12);
                const cipher = packedBuf.slice(12);
                const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);

                if (writable) {
                    await writable.write(new Uint8Array(plain));
                    await writable.close();
                    if (opfsHandle) {
                        const staged = await opfsHandle.getFile();
                        const url = URL.createObjectURL(staged);
                        triggerHostedDownload(url, meta.filename);
                        setTimeout(() => URL.revokeObjectURL(url), 60000);
                        opfsCompleted = true;
                    }
                } else {
                    const blob = new Blob([plain]);
                    const a = document.createElement('a');
                    a.href = URL.createObjectURL(blob);
                    a.download = meta.filename;
                    a.click();
                }
                downloadBtn.textContent = opfsHandle ? 'Download' : writable ? 'Saved to Disk' : 'Downloaded';
                if (typeof playProceduralSound === 'function') playProceduralSound('pop');
                if (statusEl) statusEl.textContent = opfsHandle
                    ? '✓ Download is ready and was saved temporarily in browser storage.'
                    : `✓ ${writable ? 'Streamed directly to disk' : 'Download complete'}.`;
            } catch (err) {
                if (writable) {
                    try { await writable.abort(); } catch (abortError) {
                        console.warn('Could not abort failed hosted download:', abortError);
                    }
                }
                if (opfsHandle) await removeHostedOpfsTarget(opfsHandle);
                downloadBtn.textContent = 'Download Failed';
                downloadBtn.disabled = false;
                if (statusEl) statusEl.textContent = `Error: ${err.message}`;
                return;
            }
            if (meta.burnOnDownload) {
                dropClosed = true;
                if (timerHandle) clearTimeout(timerHandle);
                if (pollHandle) clearTimeout(pollHandle);
                fetch(window.emitServerUrl('/drop-burn'), { method: 'POST', body: new URLSearchParams({ token }) }).catch(() => {});
                const card = document.querySelector('.card') || document.querySelector('.drop-card') || document.querySelector('.sleek-card') || document.body;
                if (typeof triggerDustExplosion === 'function') triggerDustExplosion(card);
                if (statusEl) statusEl.textContent = '🔥 Burned: This link has self-destructed.';
                downloadBtn.disabled = true;
                downloadBtn.textContent = '🔥 Burned';
                downloadBtn.style.background = 'var(--accent-danger, #ef4444)';
            }
            return;
        }

        const chunkSize = meta.size > 0
            ? (meta.chunkSize || (Array.isArray(fragPayload) ? fragPayload[3] : fragPayload.cs) || HOSTED_CHUNK_SIZE_BYTES)
            : HOSTED_CHUNK_SIZE_BYTES;
        const chunkCount = meta.chunkCount;
        const ivPrefix4 = b64ToUint8(ivB64);
        const startingResumeChunks = loadHostedDownloadResumeState(token)?.chunks?.length || 0;
        try {
            const result = await downloadHostedChunks({
                token,
                identity: `${token}:${meta.filename}`,
                fileMeta: meta,
                chunkSize,
                chunkCount,
                key,
                keyB64,
                ivPrefix4,
                onProgress: (completed, total) => {
                    downloadBtn.textContent = `${startingResumeChunks ? 'Resuming' : 'Downloading'} ${completed}/${total}...`;
                    if (statusEl) statusEl.textContent = `${startingResumeChunks ? 'Resuming' : 'Decrypting'} ${completed}/${total}...`;
                }
            });
            triggerHostedDownload(result.url, meta.filename);
            setTimeout(async () => {
                URL.revokeObjectURL(result.url);
                if (result.cleanup) await result.cleanup();
            }, 60000);

            downloadBtn.textContent = result.staged ? 'Download' : 'Downloaded';
            if (typeof playProceduralSound === 'function') playProceduralSound('pop');
            if (statusEl) statusEl.textContent = result.staged
                ? '✓ Download is ready and was saved temporarily in browser storage.'
                : '✓ Download complete.';
            if (meta.burnOnDownload) {
                dropClosed = true;
                if (timerHandle) clearTimeout(timerHandle);
                if (pollHandle) clearTimeout(pollHandle);
                fetch(window.emitServerUrl('/drop-burn'), { method: 'POST', body: new URLSearchParams({ token }) }).catch(() => {});
                const card = document.querySelector('.card') || document.querySelector('.drop-card') || document.querySelector('.sleek-card') || document.body;
                if (typeof triggerDustExplosion === 'function') triggerDustExplosion(card);
                if (statusEl) statusEl.textContent = '🔥 Burned: This link has self-destructed.';
                downloadBtn.disabled = true;
                downloadBtn.textContent = '🔥 Burned';
                downloadBtn.style.background = 'var(--accent-danger, #ef4444)';
            }
        } catch (e) {
            console.error('Download failed', e);
            const hasSavedProgress = !!loadHostedDownloadResumeState(token)?.chunks?.length;
            downloadBtn.innerHTML = hasSavedProgress
                ? '<i class="fa-solid fa-rotate-right"></i> Resume Download'
                : '<i class="fa-solid fa-arrow-down"></i> Download Failed';
            if (statusEl) statusEl.textContent = 'Error: ' + e.message;
            downloadBtn.disabled = false;
        }
    };

    downloadBtn?.addEventListener('click', () => executeDownload());

    return true;
}

async function resumeHostedDrop(files, token) {
    if (!files || !files.length || !token) throw new Error('Missing file or token to resume');
    return await hostedDrop(files[0], null, 60 * 60 * 1000, '', { token });
}

window.hostedDrop = hostedDrop;
window.resumeHostedDrop = resumeHostedDrop;
window.receiveHostedDrop = receiveHostedDrop;
