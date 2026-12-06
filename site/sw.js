const C = 'ave-arckret-v5-1-2-netlify';
const STATIC_ASSETS = [
  'icon.svg',
  'icon-192.png',
  'icon-512.png',
  'icon-maskable-512.png',
  'apple-touch-icon.png',
  'ave-logo.png',
  'badge-1.png',
  'badge-2.png',
  'badge-3.png',
  'badge-4.png',
  'badge-5.png'
];

const OFFLINE_HTML = `<!doctype html>
<html lang="uz">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AVE ARCKRET 5.1.2 — Internet aloqasi mavjud emas</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:radial-gradient(circle at top,#1a2456,#0a0e1a 70%);color:#f3f6ff}
  .card{max-width:440px;width:100%;padding:28px 24px;border-radius:24px;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.16);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);text-align:center;box-shadow:0 24px 60px rgba(0,0,0,.45)}
  .ico{font-size:48px;margin-bottom:10px}
  h1{margin:0 0 10px;font-size:21px;line-height:1.3}
  p{margin:0 0 18px;font-size:14px;line-height:1.55;color:#c7d2fe}
  .badge{display:inline-block;padding:5px 12px;border-radius:999px;background:rgba(239,68,68,.18);border:1px solid rgba(239,68,68,.4);color:#fca5a5;font-size:12px;font-weight:700;margin-bottom:14px}
  button{width:100%;padding:13px 18px;border:0;border-radius:14px;background:linear-gradient(135deg,#4f7cff,#3b5bdb);color:#fff;font-size:15px;font-weight:700;cursor:pointer}
  button:active{transform:scale(.98)}
</style>
</head>
<body>
  <div class="card">
    <div class="ico">📡</div>
    <div class="badge">SERVER-FIRST HIMOYA FAOL</div>
    <h1>Internet aloqasi mavjud emas</h1>
    <p>AVE ARCKRET 5.1.2 xavfsizlik va server autentifikatsiyasi uchun faol internet aloqasini talab qiladi. Oflayn kesh orqali tizimga kirish o‘chirilgan.</p>
    <button onclick="location.reload()">🔄 Qayta urinish</button>
  </div>
  <script>window.addEventListener("online",()=>location.reload());</script>
</body>
</html>`;

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(C)
      .then(c => c.addAll(STATIC_ASSETS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('ave-') && k !== C).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET') return;

  const url = new URL(r.url);

  if (url.origin !== self.location.origin) return;

  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/.netlify/identity/')) {
    e.respondWith(fetch(r));
    return;
  }

  if (r.mode === 'navigate' || url.pathname.endsWith('/') || url.pathname.endsWith('index.html')) {
    e.respondWith(
      fetch(r, { cache: 'no-store' }).catch(() => new Response(OFFLINE_HTML, {
        status: 503,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
      }))
    );
    return;
  }

  const isStaticMedia = STATIC_ASSETS.some(a => url.pathname.endsWith('/' + a) || url.pathname === '/' + a);
  if (isStaticMedia) {
    e.respondWith(
      fetch(r).then(res => {
        if (res.ok) {
          const cp = res.clone();
          caches.open(C).then(c => c.put(r, cp)).catch(() => {});
        }
        return res;
      }).catch(() => caches.match(r))
    );
    return;
  }

  e.respondWith(fetch(r));
});
