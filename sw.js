/**
 * オフライン対応。1回開けば、次からは通信なしで動く。
 *
 * - 版は中身から決まる。ファイルを変えたら `npm run sw` で下の一覧を作り直す（忘れるとテストが失敗する）
 * - 保存の前に、届いた中身が一覧と同じか確かめる。フィルターや公衆Wi-Fiの案内ページ、
 *   古い版と新しい版が混ざったものは保存しない
 * - 新しい版は、開いているタブがすべて閉じたあと、次に開いたときに切り替わる。
 *   書いている途中で切り替えないため、skipWaiting は使わない
 * - 同じドメインのほかのアプリのキャッシュには触れない
 */

// <files> ここから </files> までは npm run sw が書きかえる
const VERSION = '0ed4ee1f0fd2';
const FILES = {
  './': 'aa183e3a5e6c46c424eb49184052aab839889cd4a6ac76a6e5f0a008b467f2f9',
  './src/styles.css': '5c2b12816ee37c4df5ed16bd374139d8ee0a1be6ddf2a3a611055d1f6163ddc7',
  './src/ui.js': 'f0abee8ba1e45d3824595d15634873527644c4292d1d853ba86fced65863025b',
  './src/sync.js': 'ce5cc57fff6d7f3542b16ba055439dfd9d134bfb7be717f81848982fad4d0451',
  './src/layout.js': '632a4a959853b48cc36ddfd6875ae644dce554c3e732e310cfae72aeb07592e1',
  './src/storage.js': '4c1e05aad0b393ac571d032076803d130d22b19433c77781cacb98646e8000e5',
  './src/offline.js': 'd98771ee76fadadca1800be244d46c1a4aa497c5c0dddde5460249459d3d6ce1',
};
// </files>

const PREFIX = 'sakubun-kun-v';
const CACHE = PREFIX + VERSION;
const urlOf = (path) => new URL(path, self.registration.scope).href;

async function download(path) {
  const response = await fetch(urlOf(path), { cache: 'reload', credentials: 'omit' });
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
  const body = await response.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', body);
  const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (hash !== FILES[path]) throw new Error(`${path}: 中身が違う`);
  return new Response(body, { headers: { 'Content-Type': response.headers.get('Content-Type') } });
}

async function install() {
  const paths = Object.keys(FILES);
  const responses = await Promise.all(paths.map(download));   // 全部そろってから保存する
  const existed = await caches.has(CACHE);
  try {
    const cache = await caches.open(CACHE);
    await Promise.all(paths.map((path, i) => cache.put(urlOf(path), responses[i])));
  } catch (e) {
    if (!existed) await caches.delete(CACHE);
    throw e;
  }
}

async function removeOldVersions() {
  const names = await caches.keys();
  await Promise.all(names
    .filter((name) => name.startsWith(PREFIX) && name !== CACHE)
    .map((name) => caches.delete(name)));
}

async function answer(request, key) {
  const cache = await caches.open(CACHE);
  return (await cache.match(key)) ?? fetch(request);
}

self.addEventListener('install', (e) => e.waitUntil(install()));
self.addEventListener('activate', (e) => e.waitUntil(removeOldVersions()));
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  url.search = '';
  url.hash = '';
  let key = url.href;
  if (key === urlOf('./index.html')) key = urlOf('./');
  if (Object.keys(FILES).some((path) => urlOf(path) === key)) e.respondWith(answer(e.request, key));
});
