// 墨游 · 离线缓存
// 只缓存本站的页面文件；API 请求一律不经过缓存。
// 先向服务器核验最新文件，取不到再用离线缓存；安装时绕过 HTTP 旧缓存。
const CACHE_PREFIX = 'moyu-v';
const CACHE = CACHE_PREFIX + '0.6.16.85';
const ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/app.css',
  './js/main.js',
  './js/search-terms.js',
  './js/guests.js',
  './js/views/guest-editor.js',
  './js/references.js',
  './js/views/reference-panel.js',
  './js/vision.js',
  './js/util.js',
  './js/state.js',
  './js/reading-colors.js',
  './js/db.js',
  './js/record-pool.js',
  './js/memory-links.js',
  './js/views/history.js',
  './js/personal.js',
  './js/inline.js',
  './js/rules.js',
  './js/attachments.js',
  './js/protagonist.js',
  './js/api.js',
  './js/cache.js',
  './js/reasoning.js',
  './js/relay.js',
  './js/prompt.js',
  './js/plot.js',
  './js/views/plot.js',
  './js/structured-memory.js',
  './js/lean-memory.js',
  './js/consolidation.js',
  './js/views/memory-edition.js',
  './js/continuity.js',
  './js/recall.js',
  './js/evidence.js',
  './js/pocket.js',
  './js/phone.js',
  './js/phone-ai.js',
  './js/chat-notes.js',
  './js/phone-memory.js',
  './js/views/phone.js',
  './js/views/journal.js',
  './js/views/phone-images.js',
  './js/cloud.js',
  './js/parse.js',
  './js/cost.js',
  './js/fanwai.js',
  './js/extra-playbooks.js',
  './js/extra-layout.js',
  './js/extra-options.js',
  './js/memory.js',
  './js/memory-request.js',
  './js/exporter.js',
  './js/tavern.js',
  './js/vertex.js',
  './js/discuss.js',
  './js/views/discuss.js',
  './js/views/attachment-ui.js',
  './js/views/rules-ui.js',
  './js/views/library.js',
  './js/views/backup-import.js',
  './js/views/story-edit.js',
  './js/views/story.js',
  './js/views/extras.js',
  './js/views/memory.js',
  './js/views/chars.js',
  './js/views/packs-ui.js',
  './js/views/play.js',
  './js/views/settings.js',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE)
    .then((c) => c.addAll(ASSETS.map((path) => new Request(new URL(path, self.location.href), { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function timeout(ms) {
  return new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms));
}

// 仅缓存清单内的静态资源。同源的模型、图片下载和云备份也不能进入离线缓存。
const staticFiles=new Set(ASSETS.map(path=>new URL(path,self.location.href).pathname));
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if(req.method!=='GET'||req.headers.has('authorization')||req.cache==='no-store')return;
  const url=new URL(req.url);
  if(url.origin!==self.location.origin||!staticFiles.has(url.pathname))return;
  if([...url.searchParams.keys()].some(k=>k!=='v'&&k!=='refresh'))return;
  const key=url.origin+url.pathname;
  e.respondWith((async()=>{
    const cache=await caches.open(CACHE);
    try{
      const response=await Promise.race([fetch(req,{cache:'no-cache'}),timeout(4000)]);
      if(response.ok&&!response.redirected&&!/no-store/i.test(response.headers.get('cache-control')||'')){
        const copy=response.clone();
        e.waitUntil(cache.put(key,copy).catch(()=>{}));
      }
      if(response.ok||response.status<500)return response;
      return (await cache.match(key))||response;
    }catch{
      const cached=await cache.match(key);
      if(cached)return cached;
      return req.mode==='navigate'?(await cache.match('./index.html'))||Response.error():Response.error();
    }
  })());
});
