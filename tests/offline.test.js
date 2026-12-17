/** sw.js の自動テスト。Service Worker の環境を、小さな代用品で再現する */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';
import { buildFiles, fileBlock, PATHS } from '../tools/update-sw.mjs';

const root = new URL('../', import.meta.url);
const source = readFileSync(new URL('sw.js', root), 'utf8');
const SCOPE = 'https://example.test/sakubun-kun/';
const CURRENT = `sakubun-kun-v${buildFiles().version}`;

function worker({ replace = {}, offline = false, caches: stores = new Map(), putFails = false } = {}) {
  const on = {};
  const fetched = [];
  const context = {
    URL, Response, Promise, Uint8Array, Object, Error, crypto: webcrypto,
    self: { registration: { scope: SCOPE }, addEventListener: (type, f) => { on[type] = f; } },
    caches: {
      has: async (n) => stores.has(n),
      keys: async () => [...stores.keys()],
      delete: async (n) => stores.delete(n),
      open: async (n) => {
        if (!stores.has(n)) stores.set(n, new Map());
        const m = stores.get(n);
        return {
          put: async (k, v) => { if (putFails) throw new Error('quota'); m.set(k, v); },
          match: async (k) => m.get(k)?.clone(),
        };
      },
    },
    fetch: async (input, options) => {
      const url = input.url ?? input;
      fetched.push({ url, options });
      if (offline) throw new TypeError('offline');
      const path = `./${url.slice(SCOPE.length)}`;
      if (path in replace) return replace[path]();
      return new Response(readFileSync(new URL(path === './' ? './index.html' : path, root)), {
        headers: { 'Content-Type': path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html' },
      });
    },
  };
  vm.runInNewContext(source, context);
  const wait = (type) => { let p; on[type]({ waitUntil: (x) => { p = x; } }); return p; };
  const get = (url, method = 'GET') => {
    let p = null;
    on.fetch({ request: { url, method }, respondWith: (x) => { p = x; } });
    return p;
  };
  return { wait, get, stores, fetched };
}

test('sw.js の一覧が、今のファイルの中身と合っている（合わないときは npm run sw）', () => {
  assert.ok(source.includes(fileBlock(buildFiles())), 'npm run sw を実行する');
});

test('画面が読み込むファイルは、すべて一覧に入っている', () => {
  const html = readFileSync(new URL('index.html', root), 'utf8');
  const needed = new Set([...html.matchAll(/(?:src|href)="(\.\/[^"]+)"/g)].map((m) => m[1]));
  for (const path of PATHS.filter((p) => p.endsWith('.js'))) {
    const code = readFileSync(new URL(path, root), 'utf8');
    for (const m of code.matchAll(/from\s+'\.\/([^']+)'/g)) needed.add(`./src/${m[1]}`);
  }
  assert.deepEqual([...needed].filter((p) => !PATHS.includes(p)), []);
});

test('保存したあとは、通信なしで全ファイルを返す', async () => {
  const online = worker();
  await online.wait('install');
  assert.ok(online.fetched.every((f) => f.options.cache === 'reload'), 'ブラウザの古い控えを使わない');
  const w = worker({ offline: true, caches: online.stores });
  for (const path of [...PATHS.map((p) => p.slice(2)), 'index.html', '?x=1', '#/otona']) {
    const r = await w.get(SCOPE + path);
    const file = /^(index\.html|\?.*|#.*)?$/.test(path) ? 'index.html' : path;
    assert.equal(await r.text(), readFileSync(new URL(file, root), 'utf8'), path);
  }
  assert.match((await w.get(`${SCOPE}src/ui.js`)).headers.get('Content-Type'), /javascript/);
  assert.equal(w.fetched.length, 0);
});

test('案内ページ・まざった版・404・保存の失敗では、何も残さない', async () => {
  const blockPage = () => new Response('<h1>このページは表示できません</h1>', { headers: { 'Content-Type': 'text/html' } });
  for (const options of [
    { replace: { './src/ui.js': blockPage } },
    { replace: { './': blockPage } },
    { replace: { './src/sync.js': () => new Response('', { status: 404 }) } },
    { offline: true },
    { putFails: true },
  ]) {
    const w = worker(options);
    await assert.rejects(w.wait('install'));
    assert.equal(w.stores.size, 0);
  }
});

test('同じ版の保存し直しに失敗しても、動いている控えを消さない', async () => {
  const first = worker();
  await first.wait('install');
  const again = worker({ caches: first.stores, putFails: true });
  await assert.rejects(again.wait('install'));
  assert.equal(first.stores.get(CURRENT).size, PATHS.length);
});

test('切り替えのとき、このアプリの古い版だけを消す', async () => {
  const stores = new Map([['sakubun-kun-vold', new Map()], ['kazoekata-v3', new Map()], ['sakubun-kunren-v1', new Map()]]);
  const w = worker({ caches: stores });
  await w.wait('install');
  await w.wait('activate');
  assert.deepEqual([...stores.keys()].sort(), ['kazoekata-v3', CURRENT, 'sakubun-kunren-v1'].sort());
});

test('一覧にないもの・ほかの場所・GET以外には手を出さない', () => {
  const w = worker();
  for (const [url, method] of [
    [`${SCOPE}docs/API.md`], [`${SCOPE}sw.js`], ['https://example.test/'], ['https://other.test/sakubun-kun/'], [SCOPE, 'POST'],
  ]) assert.equal(w.get(url, method), null);
});

test('控えが消されていたら、通信で取りに行く', async () => {
  const w = worker();
  assert.equal(await (await w.get(SCOPE)).text(), readFileSync(new URL('index.html', root), 'utf8'));
  assert.equal(w.fetched.length, 1);
});

test('書いている途中で切り替える命令を使っていない', () => {
  assert.doesNotMatch(source.replace(/\/\*[\s\S]*?\*\//g, ''), /skipWaiting|clients/);
});

test('プログラムが動くまで入力欄は閉じていて、知らせが用意されている', () => {
  const html = readFileSync(new URL('index.html', root), 'utf8');
  const ui = readFileSync(new URL('src/ui.js', root), 'utf8');
  assert.match(html, /<textarea id="body" disabled /);
  assert.match(html, /<div id="loadError" role="alert">/);
  assert.ok(ui.indexOf('body.disabled=false') > ui.indexOf('core.attach(body)'), '準備が終わってから開く');
  assert.match(ui, /\$\('loadError'\)\.remove\(\)/);
});
