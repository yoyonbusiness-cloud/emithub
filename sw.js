const CACHE_NAME = 'emithub-shell-v28';
const APP_SHELL = [
    '/',
    '/index.html',
    '/drop.html',
    '/patch-notes.html',
    '/styles.css',
    '/styles.css?v=24',
    '/dialog-components.css',
    '/dialog-components.css?v=1',
    '/app.js',
    '/shared.js',
    '/webrtc.js',
    '/hosted-drop.js',
    '/activity-tracker.js',
    '/lofi-radio.js',
    '/shared.js?v=3',
    '/activity-tracker.js?v=5',
    '/hosted-drop.js?v=5',
    '/app.js?v=13',
    '/webrtc.js?v=7',
    '/vendor/qrcode.min.js',
    '/vendor/jszip.min.js',
    '/vendor/socket.io.min.js',
    '/vendor/fontawesome/css/all.min.css',
    '/vendor/fontawesome/webfonts/fa-brands-400.woff2',
    '/vendor/fontawesome/webfonts/fa-regular-400.woff2',
    '/vendor/fontawesome/webfonts/fa-solid-900.woff2',
    '/vendor/fontawesome/webfonts/fa-v4compatibility.woff2',
    '/manifest.json',
    '/favicon.png',
    '/icon-192.png',
    '/icon-512.png'
];

function isDynamicRequest(pathname) {
    return pathname.startsWith('/socket.io/') ||
        pathname.startsWith('/api/') ||
        pathname.startsWith('/upload') ||
        pathname.startsWith('/drop-') ||
        pathname.startsWith('/download') ||
        pathname.startsWith('/h/');
}

self.addEventListener('install', (event) => {
    event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    const request = event.request;
    if (request.method !== 'GET') return;

    const url = new URL(request.url);
    if (url.origin !== self.location.origin || isDynamicRequest(url.pathname)) return;

    if (request.mode === 'navigate') {
        event.respondWith(
            fetch(request)
                .then((response) => {
                    const copy = response.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
                    return response;
                })
                .catch(() => caches.match(request).then((cached) => cached || caches.match('/index.html')))
        );
        return;
    }

    event.respondWith(
        fetch(request)
            .then((response) => {
                if (response.ok) {
                    const copy = response.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
                }
                return response;
            })
            .catch(() => caches.match(request))
    );
});
