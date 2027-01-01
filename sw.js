/* Legt die App vollständig ab, damit sie ohne Netz startet. VERSION und DATEIEN setzt der Bau. */
const VERSION = 'b21a728b47', CACHE = 'reiseplaner-' + VERSION, DATEIEN = ["./", "./index.html", "./manifest.webmanifest", "./icon-192.png", "./icon-512.png", "./apple-touch-icon.png", "./lokal.js?v=b21a728b47", "./pdf.js?v=b21a728b47", "./pdf-worker.js?v=b21a728b47", "./alegreya-400.woff2", "./alegreya-400-ext.woff2", "./alegreya-500.woff2", "./alegreya-500-ext.woff2", "./alegreya-700.woff2", "./alegreya-700-ext.woff2", "./fell-400.woff2", "./sarabun-400.woff2", "./sarabun-700.woff2", "./charm-400.woff2", "./pdf-schriften/FoxitDingbats.pfb", "./pdf-schriften/FoxitFixed.pfb", "./pdf-schriften/FoxitFixedBold.pfb", "./pdf-schriften/FoxitFixedBoldItalic.pfb", "./pdf-schriften/FoxitFixedItalic.pfb", "./pdf-schriften/FoxitSerif.pfb", "./pdf-schriften/FoxitSerifBold.pfb", "./pdf-schriften/FoxitSerifBoldItalic.pfb", "./pdf-schriften/FoxitSerifItalic.pfb", "./pdf-schriften/FoxitSymbol.pfb", "./pdf-schriften/LiberationSans-Bold.ttf", "./pdf-schriften/LiberationSans-BoldItalic.ttf", "./pdf-schriften/LiberationSans-Italic.ttf", "./pdf-schriften/LiberationSans-Regular.ttf"];
self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil((async () => {
  const c = await caches.open(CACHE);
  await Promise.all(DATEIEN.map(async p => { const a = await fetch(new Request(p, { cache: 'reload' })); if (!a.ok) throw Error(p + ' ' + a.status); await c.put(p, a); }));
})()); });
// Nur eigene Zwischenspeicher aufräumen: Unter derselben Adresse laufen weitere Apps.
self.addEventListener('activate', e => e.waitUntil((async () => { for (const n of await caches.keys()) if (n.startsWith('reiseplaner-') && n !== CACHE) await caches.delete(n); await self.clients.claim(); })()));
self.addEventListener('fetch', e => {
  const r = e.request; if (r.method !== 'GET' || !r.url.startsWith(self.registration.scope)) return;
  if (r.mode === 'navigate') e.respondWith((async () => {
    const c = await caches.open(CACHE), da = await c.match('./index.html');
    try { const a = await fetch(r.url, { cache: 'no-cache', ...(da ? { signal: AbortSignal.timeout(3000) } : {}) }); if (a.ok) return a; } catch {}
    return da || fetch(r);
  })());
  else e.respondWith((async () => (await (await caches.open(CACHE)).match(r)) || fetch(r))());
});
