/**
 * 自動テスト。Node だけで動く（外部ライブラリなし）。
 *   node --test tests/layout.test.js
 * 入力欄は本物のブラウザではなく、下の FakeTextarea で代用している。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  anchorCellAt, countChars, createLayoutCache, getPageView, layoutDocument, offsetAt,
  positionAt, rangesOf, resolveAnchor,
} from '../src/layout.js';
import { createDocStore, parseImport, pickDraft } from '../src/storage.js';
import { createCore, HISTORY_LIMIT, SAVE_DELAY_MS } from '../src/sync.js';

// ═════════ 道具 ═════════

const N18 = 'あいうえおかきくけこさしすせそたちつ';
const N19 = `${N18}て`;
const at = (page, line, cell, side = 'before') => ({ page, line, cell, side });

/** 行を文字で書く。□:自動の空き [ ]:1マスに複数 < >:20マス目へのぶら下げ */
function show(body, settings) {
  const l = layoutDocument({ body }, settings);
  return l.paragraphs.flatMap((p) => p.lines.map((row) =>
    '□'.repeat(row.indent) +
    row.cells.map((u) => (u.glyph.length > 1 ? `[${u.glyph}]` : u.glyph)).join('') +
    (row.hang.length ? `<${row.hang.map((u) => u.glyph).join('｜')}>` : '')));
}

class MemoryStorage {
  #map = new Map();
  get length() { return this.#map.size; }
  key(i) { return [...this.#map.keys()][i] ?? null; }
  getItem(k) { return this.#map.get(k) ?? null; }
  setItem(k, v) { this.#map.set(k, String(v)); }
  removeItem(k) { this.#map.delete(k); }
  dump() { return JSON.stringify([...this.#map]); }
}

class FakeTextarea extends EventTarget {
  #value = '';
  #composing = null;
  writesWhileComposing = 0;
  scrollTop = 0;
  selectionStart = 0;
  selectionEnd = 0;
  constructor() {
    super();
    this.ownerDocument = Object.assign(new EventTarget(), { visibilityState: 'visible', activeElement: this });
    this.ownerDocument.defaultView = new EventTarget();
  }
  get value() { return this.#value; }
  set value(v) {
    if (this.#composing) this.writesWhileComposing += 1;
    this.#value = v;
    this.setSelectionRange(v.length, v.length);
  }
  setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; }
  focus() {}
  blur() { if (this.#composing) this.compositionEnd(); }
  #fire(type, props = {}) { this.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), props)); }
  #replace(s, e, text, inputType) {
    this.#value = this.#value.slice(0, s) + text + this.#value.slice(e);
    this.setSelectionRange(s + text.length, s + text.length);
    this.#fire('input', { inputType });
  }
  // ── 子どもの操作 ──
  type(text) { this.#replace(this.selectionStart, this.selectionEnd, text, text === '\n' ? 'insertLineBreak' : 'insertText'); }
  backspace() {
    const s = this.selectionStart === this.selectionEnd ? this.selectionStart - 1 : this.selectionStart;
    this.#replace(s, this.selectionEnd, '', 'deleteContentBackward');
  }
  select(s, e = s) { this.setSelectionRange(s, e); this.ownerDocument.dispatchEvent(new Event('selectionchange')); }
  compose(text) {
    if (!this.#composing) {
      this.#fire('compositionstart');
      this.#composing = { start: this.selectionStart, end: this.selectionEnd };
    }
    const { start, end } = this.#composing;
    this.#composing.end = start + text.length;
    this.#replace(start, end, text, 'insertCompositionText');
  }
  compositionEnd() { this.#composing = null; this.#fire('compositionend'); }
  confirm(text) { this.compose(text); this.compositionEnd(); }
  cancel() { this.compose(''); this.compositionEnd(); }
}

/** 画面1つ分。時計・フレーム・タイマーを手で進める */
function open({ storage = new MemoryStorage(), session = new MemoryStorage(), reloaded = false } = {}) {
  const env = { storage, session, time: Date.parse('2026-12-17T01:00:00Z'), frames: [], timers: new Map(), log: [] };
  let seq = 0;
  env.core = createCore({
    storage, session, reloaded,
    now: () => env.time,
    requestFrame: (f) => { env.frames.push(f); return env.frames.length; },
    cancelFrame: () => { env.frames.length = 0; },
    setTimer: (f, ms) => { seq += 1; env.timers.set(seq, { f, due: env.time + ms }); return seq; },
    clearTimer: (id) => env.timers.delete(id),
  });
  ['layout:changed', 'layout:page-added', 'layout:page-removed', 'layout:hang', 'caret:moved', 'composition:changed',
    'history:changed', 'save:changed', 'draft:changed', 'header:changed', 'copy:changed', 'settings:changed',
    'doc:opened', 'doc:deleted', 'data:cleared', 'import:done', 'import:failed', 'print:ready', 'export:ready',
  ].forEach((type) => env.core.on(type, (payload) => env.log.push({ type, payload })));
  env.field = new FakeTextarea();
  env.detach = env.core.attach(env.field);
  env.frame = () => env.frames.splice(0).forEach((f) => f());
  env.wait = (ms) => {
    env.time += ms;
    for (const [id, t] of [...env.timers]) if (t.due <= env.time) { env.timers.delete(id); t.f(); }
  };
  env.save = () => env.wait(SAVE_DELAY_MS);
  env.type = (text) => { env.field.type(text); env.frame(); env.wait(1500); };
  env.state = () => { env.frame(); return env.core.getState(); };
  env.run = (type, payload) => env.core.dispatch(type, payload);
  return env;
}

const glyphs = (pages) => pages.flatMap((p) => p.lines.flatMap((l) => [...l.cells, ...l.hang].map((c) => c.glyph))).join('');

function random(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ═════════ 1. 設計書 1.9 の期待値 ═════════

const FIXTURES = [
  ['T01 段落の1マス下げ', 'あいうえお', {}, ['□あいうえお']],
  ['T02 行頭の句点をぶら下げ', `${N19}。はい`, {}, [`□${N19}<。>`, 'はい']],
  ['T02b 追い出し', `${N19}。はい`, { kinsoku: 'push' }, [`□${N18}`, 'て。はい']],
  ['T03 会話文と、その後の文', '「おはよう。」\nと言いました。\nとつぜん、雨が', {}, ['「おはよう[。」]', 'と言いました。', '□とつぜん、雨が']],
  ['T04 会話文の2行目', `「${N18}なに。」`, {}, [`「${N18}な`, '□に[。」]']],
  ['T05 2つのぶら下げ', `${N19}」。はい`, {}, [`□${N19}<」｜。>`, 'はい']],
  ['T06 小さい「っ」は行頭でよい', `${N18}きっと`, {}, [`□${N18}き`, 'っと']],
  ['T06b 小書き禁則ON', `${N18}きって`, { kinsokuSmallKana: true }, [`□${N18}き<っ>`, 'て']],
  ['T07 漢数字', '3年2組は25人。', {}, ['□三年二組は二十五人。']],
  ['T07b 縦中横', '25人と100人', { numberStyle: 'tcy' }, ['□[25]人と１００人']],
  ['T08 英字', 'NHKとHelloとA', {}, ['□ＮＨＫと[He][ll]oとＡ']],
  ['T09 ちょうど埋まった行の改行', `${N19}\n次`, {}, [`□${N19}`, '□次']],
  ['T10 空行', 'あ\n\nい', {}, ['□あ', '', '□い']],
  ['T11 自分で空けた空白', '　自分で空けた', {}, ['　自分で空けた']],
  ['T12 字下げしない印', '\u2060上から', {}, ['上から']],
  ['T13 結合文字・三点リーダー', 'か\u3099っこう…...！？', {}, ['□がっこう……！？']],
  ['T14 ぶら下げは2つまで', `${N19}！！！！`, {}, [`□${N19}<！｜！>`, '！！']],
  ['T15 引用は会話文にしない', '「ありがとう」という言葉', {}, ['「ありがとう」という言葉']],
  ['T16 行末の始めかっこ', `${N18}「はい`, {}, [`□${N18}「`, 'はい']],
  ['T16b 始めかっこを送る', `${N18}「はい`, { openBracketAtLineEnd: 'push' }, [`□${N18}`, '「はい']],
  ['T17 白紙', '', {}, ['']],
  ['数字 1.5の変換規則', '2026年、12345円、007、100m、3.5点', {}, ['□二〇二六年、１２３４５円、００７、１０', '０ｍ、３．５点']],
];

test('1.9 組版の期待値', async (t) => {
  for (const [name, body, settings, expected] of FIXTURES) {
    await t.test(name, () => assert.deepEqual(show(body, settings), expected));
  }
  await t.test('T17 白紙でも1枚', () => assert.equal(layoutDocument({ body: '' }).totalPages, 1));
});

// ═════════ 2. 必ず成り立つ性質 ═════════

test('性質 ランダムな文章と設定で4つの性質が成り立つ', () => {
  const rand = random(20261217);
  const alphabet = [...'あいう漢字、。！？「」『』っょー…・　 \n\n0123aBc.,\u2060𠮷', '👨‍👩‍👧', 'か\u3099'];
  const settings = [
    {}, { kinsoku: 'outside' }, { kinsoku: 'push' }, { kinsoku: 'none', kinsokuSmallKana: true },
    { openBracketAtLineEnd: 'push', numberStyle: 'tcy' },
    { joinKutenKakko: false, numberStyle: 'asis', dialogueContinuationIndent: 0, latinStyle: 'upright' },
  ];
  const order = { before: 0, hang: 1, after: 2 };
  for (let i = 0; i < 20000; i += 1) {
    let body = '';
    for (let n = Math.floor(rand() * 90); n > 0; n -= 1) body += alphabet[Math.floor(rand() * alphabet.length)];
    const layout = layoutDocument({ body }, settings[i % settings.length]);
    const texts = body.split('\n');
    layout.paragraphs.forEach((p, k) => {
      let covered = 0;
      for (const row of p.lines) {
        assert.ok(row.indent + row.cells.length <= 20, '性質1 1行は20マス以下');
        for (const u of [...row.cells, ...row.hang]) {
          assert.match(texts[k].slice(covered, Math.max(covered, u.start)), /^[\u2060\u200d]*$/, '性質2 字が失われない');
          covered = Math.max(covered, u.end);
        }
      }
      assert.match(texts[k].slice(covered), /^[\u2060\u200d]*$/, '性質2 字が失われない');
    });
    let last = -1;
    for (let o = 0; o <= body.length; o += 1) {
      const p = positionAt(layout, o);
      assert.ok(p.cell >= 1 && p.cell <= 20 && p.line >= 1 && p.line <= 20 && p.page >= 1 && p.page <= layout.totalPages,
        '性質3 すべての位置からマスが求まる');
      const n = (((p.page - 1) * 20 + p.line) * 20 + p.cell) * 3 + order[p.side];
      assert.ok(n >= last, '性質4 位置が後ろへ戻らない');
      last = n;
    }
  }
});

test('性質 段落を使い回しても、全部組み直した結果と同じ', () => {
  const rand = random(7);
  const bits = ['あ', '「はい。」', '\n', '、', '25', 'と言った', '。', N19];
  const cache = createLayoutCache();
  let body = '';
  for (let i = 0; i < 2000; i += 1) {
    const where = Math.floor(rand() * (body.length + 1));
    body = rand() < 0.35
      ? body.slice(0, where) + body.slice(where + 1 + Math.floor(rand() * 20))
      : body.slice(0, where) + bits[Math.floor(rand() * bits.length)] + body.slice(where);
    const a = layoutDocument({ body }, {}, cache);
    const b = layoutDocument({ body });
    assert.deepEqual(a.paragraphs, b.paragraphs);
    assert.deepEqual(a.firstLines, b.firstLines);
  }
});

// ═════════ 3. 位置・角枠・小図 ═════════

test('照合例 春です。⏎花', () => {
  const broken = layoutDocument({ body: '春です。\n花' });
  assert.deepEqual(positionAt(broken, 5), at(1, 2, 2));
  assert.deepEqual(getPageView(broken, 1).lines[1].cells.map((c) => [c.glyph, c.cell]), [['花', 2]]);
  const joined = layoutDocument({ body: '春です。花' });
  assert.deepEqual(positionAt(joined, 4), at(1, 1, 6));
  assert.equal(getPageView(joined, 1).lines[0].cells.at(-1).glyph, '花');
});

test('カーソル ぶら下げの前後', () => {
  const l = layoutDocument({ body: `${N19}。はい` });
  assert.deepEqual([18, 19, 20].map((o) => positionAt(l, o)), [at(1, 1, 20), at(1, 1, 20, 'hang'), at(1, 2, 1)]);
  assert.deepEqual(positionAt(layoutDocument({ body: N19 }), 19), at(1, 1, 20, 'after'));
});

test('カーソル 字のない段落では、次に字が入るマスを指す', () => {
  assert.deepEqual(positionAt(layoutDocument({ body: '' }), 0), at(1, 1, 2));
  assert.deepEqual(positionAt(layoutDocument({ body: '' }, { autoIndent: false }), 0), at(1, 1, 1));
  assert.deepEqual(positionAt(layoutDocument({ body: 'あ\n' }), 2), at(1, 2, 2));
});

test('anchorCell 段落の先頭だけ null、折り返しの行頭では前の行の20マス目', () => {
  const cell = (body, o) => { const a = anchorCellAt(layoutDocument({ body }), o); return a && [a.page, a.line, a.cell, a.slot]; };
  assert.equal(cell('', 0), null);
  assert.equal(cell('あ\n', 2), null);
  assert.deepEqual(cell('あ', 1), [1, 1, 2, 'cell']);
  assert.deepEqual(cell(`${N19}はい`, 19), [1, 1, 20, 'cell']);
  assert.deepEqual(cell(`${N19}。はい`, 20), [1, 1, 20, 'hang']);
  assert.deepEqual(cell('「」', 1), [1, 1, 1, 'cell']);
});

test('小図 occupiedMask と lastUsedCell', () => {
  const p = getPageView(layoutDocument({ body: 'あ い\n\n「う。」\n\n' }), 1);
  const on = [...p.occupiedMask].flatMap((v, i) => (v ? [[Math.floor(i / 20) + 1, (i % 20) + 1]] : []));
  assert.deepEqual(on, [[1, 2], [1, 4], [3, 1], [3, 2], [3, 3]]);
  assert.deepEqual(p.lastUsedCell, { line: 3, cell: 3 });
  assert.equal(p.lines.length, 20);
  const blank = getPageView(layoutDocument({ body: '', nameRow: true }), 1);
  assert.equal(blank.lastUsedCell, null);
  assert.ok(blank.occupiedMask.every((v) => v === 0));
});

test('offsetAt マスから文字位置へ戻れる', () => {
  const body = `春です。25人\n「はい。」\n${N19}。つぎ`;
  const l = layoutDocument({ body, title: 'だい', nameRow: true });
  for (let o = 0; o < body.length; o += 1) {
    const p = positionAt(l, o);
    if (p.side === 'before') assert.deepEqual(positionAt(l, offsetAt(l, p)), p);
  }
});

test('清書の続き位置 前の編集と設定変更のあとも同じ字へ戻る', () => {
  const rand = random(99);
  for (let i = 0; i < 2000; i += 1) {
    let body = '';
    for (let k = 0; k < 300; k += 1) body += rand() < 0.04 ? '\n' : String.fromCharCode(0x4e00 + Math.floor(rand() * 2000));
    const l = layoutDocument({ body });
    const rows = getPageView(l, 1).lines.filter((r) => r.region === 'body' && r.anchor.offset > 10);
    const { anchor } = rows[Math.floor(rand() * rows.length)];
    const cut = Math.floor(rand() * (anchor.offset - 9));
    const edited = `${body.slice(0, cut)}つけたし。\n${body.slice(cut)}`;
    const l2 = layoutDocument({ body: edited }, { kinsoku: 'push' });
    const want = positionAt(l2, anchor.offset + 6);
    assert.deepEqual(resolveAnchor(l2, anchor), { page: want.page, line: want.line, status: 'moved' });
  }
  const l = layoutDocument({ body: 'まったく別の文' });
  assert.equal(resolveAnchor(l, { region: 'body', offset: 50, before: 'あいうえお', after: 'かきくけこ' }).status, 'approximate');
});

// ═════════ 4. Astra の追加受け入れ試験 ═════════

test('試験1 20マス目の句読点 share / outside の切替と削除', async () => {
  const e = open();
  e.type(`${N18}た、。`);
  const look = () => { const p = e.core.getPage(1); return [p.hangStyle, p.lines[0].cells.at(-1), p.lines[0].hang.map((h) => h.glyph)]; };
  const ta = { cell: 20, glyph: 'た', kind: 'char', composing: false };
  assert.deepEqual(look(), ['share', ta, ['、', '。']]);
  assert.deepEqual(await e.run('settings:update', { patch: { kinsoku: 'outside' } }), { ok: true });
  assert.deepEqual(look(), ['outside', ta, ['、', '。']]);
  await e.run('settings:update', { patch: { kinsoku: 'share' } });
  assert.deepEqual(look(), ['share', ta, ['、', '。']]);
  e.field.backspace(); e.frame();
  assert.deepEqual(look(), ['share', ta, ['、']]);
  e.field.backspace(); e.frame();
  assert.deepEqual(look(), ['share', ta, []]);
  assert.equal(e.state().totalPages, 1);
  assert.deepEqual(e.state().caret, at(1, 1, 20, 'after'));
});

test('試験2 数字 25 の変換中・確定・取消・またがり', async (t) => {
  await t.test('変換中は数字のまま、確定で二十五、unit は3マス', () => {
    const e = open();
    e.field.compose('25'); e.frame();
    assert.equal(glyphs([e.core.getPage(1)]), '２５');
    assert.equal(e.state().composition.active, true);
    assert.deepEqual(e.state().composition.ranges, [{ page: 1, line: 1, fromCell: 2, toCell: 3, includesHang: false }]);
    assert.equal(e.state().counts.chars, 0, '確定前は数えない');
    e.field.compositionEnd(); e.frame();
    assert.equal(glyphs([e.core.getPage(1)]), '二十五');
    assert.deepEqual(e.state().anchorCell, {
      page: 1, line: 1, cell: 4, slot: 'cell',
      unit: [{ page: 1, line: 1, fromCell: 2, toCell: 4, includesHang: false }],
    });
    assert.equal(e.state().doc.body, '25', '入力した字は書きかえない');
  });
  await t.test('取消すと元どおりで、履歴も増えない', () => {
    const e = open();
    e.type('あ');
    const before = e.state();
    e.field.compose('25'); e.frame();
    e.field.cancel(); e.frame();
    const after = e.state();
    assert.equal(glyphs([e.core.getPage(1)]), 'あ');
    assert.deepEqual([after.caret, after.anchorCell, after.composition], [before.caret, before.anchorCell, { active: false, ranges: [] }]);
    assert.deepEqual(after.history, { canUndo: true, canRedo: false });
  });
  await t.test('行末をまたぐ', () => {
    const l = layoutDocument({ body: `${N18}25` });
    assert.deepEqual(anchorCellAt(l, 20).unit, [
      { page: 1, line: 1, fromCell: 20, toCell: 20, includesHang: false },
      { page: 1, line: 2, fromCell: 1, toCell: 2, includesHang: false },
    ]);
  });
  await t.test('紙の終わりをまたぐ', () => {
    const body = `${'\n'.repeat(19)}${N18}25`;
    const a = anchorCellAt(layoutDocument({ body }), body.length);
    assert.deepEqual([a.page, a.line, a.cell], [2, 1, 2]);
    assert.deepEqual(a.unit, [
      { page: 1, line: 20, fromCell: 20, toCell: 20, includesHang: false },
      { page: 2, line: 1, fromCell: 1, toCell: 2, includesHang: false },
    ]);
  });
});

test('試験3 名前は保存先・履歴・出力・イベントのどこにも残らない', async (t) => {
  const NAME = '架空 花子';
  const traces = (e) => [
    e.storage.dump(), e.session.dump(), JSON.stringify(e.log),
    e.core.createExport('txt').text, e.core.createExport('json').text,
    glyphs(e.core.getPrintPages('final')), glyphs(e.core.getPrintPages('guide')),
  ].join('\n');
  const clean = (e) => { for (const c of '架空花子') assert.ok(!traces(e).includes(c), `「${c}」が残っている`); };

  await t.test('標準 名前の行も入力もない', async () => {
    const e = open();
    e.type('春です。');
    assert.equal(e.state().doc.nameRow, false);
    assert.equal(e.state().settings.header.allowNameInput, false);
    assert.deepEqual(await e.run('header:setSessionName', { name: NAME }), { ok: false, reason: 'not-available' });
    assert.equal(e.state().sessionName, '');
    assert.equal(e.core.getPage(1).lines[0].region, 'body');
    clean(e);
  });

  await t.test('空行のみ 題名が空なら1行目も空け、本文は3行目から', async () => {
    const e = open();
    e.type('春です。');
    await e.run('header:setNameRow', { on: true });
    assert.deepEqual(e.core.getPage(1).lines.slice(0, 4).map((l) => [l.region, l.cells.length]),
      [['title', 0], ['name', 0], ['body', 4], ['empty', 0]]);
    assert.deepEqual(await e.run('header:setSessionName', { name: NAME }), { ok: false, reason: 'not-available' });
    clean(e);
  });

  await t.test('題名だけ 1行目の4マス目から、本文は2行目から', async () => {
    const e = open();
    e.type('春です。');
    await e.run('header:setTitle', { title: '春の日' });
    const p = e.core.getPage(1);
    assert.deepEqual(p.lines[0].cells.map((c) => c.cell), [4, 5, 6]);
    assert.equal(p.lines[1].region, 'body');
    clean(e);
  });

  await t.test('許可時 画面にだけ出て、下を1マス空ける', async () => {
    const e = open();
    e.type('春です。');
    await e.run('settings:update', { patch: { header: { allowNameInput: true } } });
    assert.deepEqual(await e.run('header:setSessionName', { name: NAME }), { ok: false, reason: 'not-available' }, '名前の行がOFFなら受け付けない');
    await e.run('header:setNameRow', { on: true });
    assert.deepEqual(await e.run('header:setSessionName', { name: NAME }), { ok: true });
    const row = e.core.getPage(1).lines[1];
    assert.equal(row.cells.map((c) => c.glyph).join(''), '架空　花子');
    assert.equal(row.cells.at(-1).cell, 19);
    e.type('草'); e.save();
    assert.equal(e.state().save, 'saved');
    const printed = e.core.getPrintPages('final')[0];
    assert.deepEqual([printed.lines[1].region, printed.lines[1].cells], ['name', []], '印刷では名前の行が空く');
    assert.equal(printed.lines[2].cells.length, 5, '本文の位置は画面と同じ');
    assert.ok(printed.occupiedMask.slice(20, 40).every((v) => v === 0));
    clean(e);
    await e.run('history:undo');
    await e.run('history:redo');
    clean(e);
    await e.run('copy:start', { from: 'beginning' });
    await e.run('copy:move', { by: 1 });                  // 名前の行の位置を保存する
    e.save();
    assert.match(e.storage.dump(), /region\\*":\\*"name/);
    clean(e);
  });

  await t.test('許可解除 その場で消え、許可し直しても戻らない', async () => {
    const e = open();
    e.type('春です。');
    await e.run('settings:update', { patch: { header: { allowNameInput: true } } });
    await e.run('header:setNameRow', { on: true });
    await e.run('header:setSessionName', { name: NAME });
    await e.run('settings:update', { patch: { header: { allowNameInput: false } } });
    assert.equal(e.state().sessionName, '');
    assert.equal(e.core.getPage(1).lines[1].cells.length, 0);
    await e.run('settings:update', { patch: { header: { allowNameInput: true } } });
    assert.equal(e.state().sessionName, '');
    await e.run('header:setSessionName', { name: NAME });
    await e.run('history:undo');                           // 名前の行をONにする前へ
    await e.run('history:redo');
    assert.equal(e.state().sessionName, '', 'もどす・すすむでも戻らない');
    clean(e);
  });

  await t.test('別の作文を開く・全消去・読み直しでも残らない', async () => {
    const e = open();
    e.type('春です。');
    await e.run('settings:update', { patch: { header: { allowNameInput: true } } });
    await e.run('header:setNameRow', { on: true });
    await e.run('header:setSessionName', { name: NAME });
    e.save();
    const again = open({ storage: e.storage, session: e.session, reloaded: true });
    assert.equal(again.state().doc.body, '春です。');
    assert.equal(again.state().sessionName, '');
    await e.run('doc:create');
    assert.equal(e.state().sessionName, '');
  });

  await t.test('保存データに名前が混ざっていても読み書きで捨てる', () => {
    const s = new MemoryStorage();
    const store = createDocStore(s, null);
    store.save({ id: 'a', rev: 0, title: '', nameRow: true, body: 'あ', sessionName: NAME, name: NAME });
    assert.ok(!s.dump().includes('花子'));
  });
});

test('試験4 字数の集計', () => {
  assert.equal(countChars('あ 25 、\nい。'), 6);
  assert.equal(countChars('あ25、い。'), 6);
  assert.equal(countChars('あ25、い'), 5);
  const e = open();
  e.type('あ 25 、\nい。');
  assert.equal(e.state().counts.chars, 6);
  e.field.select(6, 7); e.field.backspace();              // 改行
  e.field.select(4, 5); e.field.backspace();              // 2つ目の空白
  e.field.select(1, 2); e.field.backspace();              // 1つ目の空白
  assert.equal(e.state().doc.body, 'あ25、い。');
  assert.equal(e.state().counts.chars, 6);
  e.field.select(6); e.field.backspace();
  assert.equal(e.state().counts.chars, 5);
});

test('試験5 20行目の終わり・改行・取消の枚数', async () => {
  const e = open();
  e.type('あ'.repeat(399));                                // 字下げ1マス＋399字＝400マス
  let s = e.state();
  assert.deepEqual([s.totalPages, s.caret, s.counts.chars], [1, at(1, 20, 20, 'after'), 399]);
  e.type('\n');
  s = e.state();
  assert.deepEqual([s.totalPages, s.caret, s.anchorCell, s.counts.chars], [2, at(2, 1, 2), null, 399]);
  const p2 = e.core.getPage(2);
  assert.deepEqual([p2.lines[0].region, p2.lines[0].cells, p2.lastUsedCell], ['body', [], null]);
  assert.ok(e.log.some((x) => x.type === 'layout:page-added' && x.payload.page === 2));
  await e.run('history:undo');
  s = e.state();
  assert.deepEqual([s.totalPages, s.counts.chars, s.caret], [1, 399, at(1, 20, 20, 'after')]);
  assert.ok(e.log.some((x) => x.type === 'layout:page-removed' && x.payload.page === 2));
});

// ═════════ 5. 入力・変換・履歴 ═════════

test('変換 ローマ字の残りは左に出さず、変換中は入力欄に書き込まず保存もしない', () => {
  const e = open();
  e.field.compose('ｋ'); e.frame();
  assert.equal(glyphs([e.core.getPage(1)]), '');
  e.field.compose('きｙ'); e.frame();
  assert.equal(glyphs([e.core.getPage(1)]), 'き');
  e.field.compose('きょう'); e.frame(); e.wait(5000);
  assert.ok(!e.storage.dump().includes('きょう'));
  assert.equal(e.state().hasDraft, false);
  e.field.confirm('今日'); e.frame(); e.save();
  assert.equal(glyphs([e.core.getPage(1)]), '今日');
  assert.ok(e.storage.dump().includes('今日'));
  assert.equal(e.field.writesWhileComposing, 0);
});

test('変換 live:false なら確定するまで左を変えない', async () => {
  const e = open();
  e.type('あ');
  await e.run('settings:update', { patch: { live: false } });
  e.field.compose('いう'); e.frame();
  assert.equal(glyphs([e.core.getPage(1)]), 'あ');
  e.field.compositionEnd(); e.frame();
  assert.equal(glyphs([e.core.getPage(1)]), 'あいう');
});

test('更新 1フレームに何度入力しても、通知は1回。変わった行だけを知らせる', () => {
  const e = open();
  e.type('一\n二\n三');
  e.log.length = 0;
  e.field.select(3);
  e.field.type('あ'); e.field.type('い'); e.frame();
  const changes = e.log.filter((x) => x.type === 'layout:changed');
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0].payload.changedLines, [{ page: 1, line: 2 }]);
  const moved = e.log.filter((x) => x.type === 'caret:moved');
  assert.deepEqual([moved.length, moved[0].payload.cause], [1, 'input']);
  e.log.length = 0;
  e.field.select(0); e.frame();
  assert.equal(e.log.find((x) => x.type === 'caret:moved').payload.cause, 'navigation');
  assert.ok(!e.log.some((x) => x.type === 'layout:changed'));
});

test('イベント 作文の字を含まない', async () => {
  const e = open();
  e.type('秘密の作文。');
  await e.run('header:setTitle', { title: '秘密' });
  await e.run('text:wrapKagi');
  e.save();
  assert.ok(!JSON.stringify(e.log).includes('密'));
});

test('選択 選んだマスの範囲が届き、anchorCell は null', () => {
  const e = open();
  e.type('春です。\n花が');
  e.field.select(1, 6);
  const s = e.state();
  assert.equal(s.anchorCell, null);
  assert.deepEqual(s.selection, [
    { page: 1, line: 1, fromCell: 3, toCell: 5, includesHang: false },
    { page: 1, line: 2, fromCell: 2, toCell: 2, includesHang: false },
  ]);
  assert.deepEqual(rangesOf(layoutDocument({ body: 'あ' }), 1, 1), []);
});

test('「」をいれる', async (t) => {
  await t.test('選択なし 対を入れて内側へ。1回で戻る', async () => {
    const e = open();
    e.type('ああ'); e.field.select(1);
    assert.deepEqual(await e.run('text:wrapKagi'), { ok: true });
    assert.deepEqual([e.field.value, e.field.selectionStart, e.field.selectionEnd], ['あ「」あ', 2, 2]);
    await e.run('history:undo');
    assert.deepEqual([e.field.value, e.field.selectionStart], ['ああ', 1]);
    await e.run('history:redo');
    assert.deepEqual([e.field.value, e.field.selectionStart], ['あ「」あ', 2]);
  });
  await t.test('選択あり 囲む。端の改行は入れない。選択も戻る', async () => {
    const e = open();
    e.type('ああおはよう\nい'); e.field.select(2, 7);
    await e.run('text:wrapKagi');
    assert.deepEqual([e.field.value, e.field.selectionStart], ['ああ「おはよう」\nい', 8]);
    await e.run('history:undo');
    assert.deepEqual([e.field.value, e.field.selectionStart, e.field.selectionEnd], ['ああおはよう\nい', 2, 7]);
  });
  await t.test('変換中 確定してから入れる。「」だけが1回で戻る', async () => {
    const e = open();
    e.field.compose('おはよう');
    assert.deepEqual(await e.run('text:wrapKagi'), { ok: true });
    assert.equal(e.field.value, 'おはよう「」');
    assert.equal(e.field.writesWhileComposing, 0);
    await e.run('history:undo');
    assert.equal(e.field.value, 'おはよう');
  });
  await t.test('続けて打った直後でも、打った字とは別の1件になる', async () => {
    const e = open();
    e.field.type('あ'); e.field.type('い');
    await e.run('text:wrapKagi');
    await e.run('history:undo');
    assert.equal(e.field.value, 'あい');
  });
});

test('履歴 まとめ方・200件・やり直しの破棄', async () => {
  const e = open();
  e.field.type('あ'); e.field.type('い'); e.field.type('う');
  await e.run('history:undo');
  assert.equal(e.field.value, '', '続けて打った字は1件');
  await e.run('history:redo');
  e.field.backspace(); e.field.type('\n');
  await e.run('history:undo');
  assert.equal(e.field.value, 'あい', '消す・改行は別の1件');
  e.field.type('え');
  assert.equal(e.state().history.canRedo, false);

  const many = open();
  for (let i = 0; i < HISTORY_LIMIT + 50; i += 1) many.type('あ');
  let steps = 0;
  while ((await many.run('history:undo')).ok) steps += 1;
  assert.equal(steps, HISTORY_LIMIT);
  assert.equal(many.field.value.length, 50);
});

test('履歴 Ctrl+Z / Ctrl+Y / ブラウザの取り消しを受け取る', () => {
  const e = open();
  e.type('あ');
  const press = (type, props) => {
    const ev = Object.assign(new Event(type, { cancelable: true }), props);
    e.field.dispatchEvent(ev);
    return ev.defaultPrevented;
  };
  assert.equal(press('keydown', { key: 'z', ctrlKey: true }), true);
  assert.equal(e.field.value, '');
  assert.equal(press('keydown', { key: 'y', ctrlKey: true }), true);
  assert.equal(e.field.value, 'あ');
  assert.equal(press('beforeinput', { inputType: 'historyUndo' }), true);
  assert.equal(e.field.value, '');
  assert.equal(press('keydown', { key: 'a', ctrlKey: true }), false);
});

test('MVPで無効の命令・知らない命令', async () => {
  const e = open();
  assert.deepEqual(await e.run('caret:set', { position: at(1, 1, 1) }), { ok: false, reason: 'disabled' });
  assert.deepEqual(await e.run('paragraph:indent', { mode: 'up' }), { ok: false, reason: 'disabled' });
  assert.deepEqual(await e.run('toString'), { ok: false, reason: 'invalid' });
  assert.deepEqual(await e.run('settings:update', { patch: { kinsoku: 'x' } }), { ok: false, reason: 'invalid' });
  assert.deepEqual(await e.run('settings:update'), { ok: false, reason: 'invalid' });
});

// ═════════ 6. 保存・起動・下書き ═════════

test('K1 同じタブの読み直しだけ自動で戻り、新しく開いたときは白紙', () => {
  const e = open();
  e.type('きのう、公園へ行きました。'); e.save();
  const reload = open({ storage: e.storage, session: e.session, reloaded: true });
  assert.equal(reload.field.value, 'きのう、公園へ行きました。');
  assert.equal(reload.field.selectionStart, 13);
  assert.deepEqual([reload.state().hasDraft, reload.state().history.canUndo], [false, false]);

  const sameTabNewOpen = open({ storage: e.storage, session: e.session, reloaded: false });
  assert.deepEqual([sameTabNewOpen.field.value, sameTabNewOpen.state().hasDraft], ['', true]);

  const newTab = open({ storage: e.storage, reloaded: true });
  assert.deepEqual([newTab.field.value, newTab.state().hasDraft], ['', true]);
});

test('K2 10字未満の下書きは、10字以上の下書きがあれば候補にしない', () => {
  const d = (id, charCount, day) => ({ id, charCount, updatedAt: `2026-12-${day}T00:00:00.000Z` });
  assert.equal(pickDraft([d('long', 10, 10), d('short', 9, 17)]).id, 'long');
  assert.equal(pickDraft([d('old', 300, 10), d('new', 10, 17)]).id, 'new');
  assert.equal(pickDraft([d('a', 1, 10), d('b', 2, 17)]).id, 'b');
  assert.equal(pickDraft([]), null);
});

test('下書き 打ち始めると候補が閉じ、白紙に戻ると再び出る。前の作文は残る', async () => {
  const old = open();
  old.type('きのう、公園へ行きました。'); old.save();
  const e = open({ storage: old.storage });
  assert.equal(e.state().hasDraft, true);
  assert.equal(e.state().draftInfo.charCount, 13);
  assert.ok(!JSON.stringify(e.state().draftInfo).includes('公園'));
  e.field.compose('あ'); assert.equal(e.state().hasDraft, false);
  e.field.cancel(); assert.equal(e.state().hasDraft, true);
  e.type('い');
  assert.deepEqual(await e.run('doc:resumeDraft'), { ok: false, reason: 'not-available' });
  e.save();
  assert.equal(e.core.listDocs().length, 2);
  e.field.backspace(); assert.equal(e.state().hasDraft, true);
  assert.deepEqual(await e.run('doc:resumeDraft'), { ok: true });
  assert.equal(e.field.value, 'きのう、公園へ行きました。');
  assert.equal(e.core.listDocs().length, 1, '白紙に戻した作文は残さない');
  assert.equal(e.state().history.canUndo, false, '復元は履歴に入れない');
});

test('保存 0.8秒後・画面が隠れたとき・全部消したとき', () => {
  const e = open();
  e.field.type('あ'); e.wait(799);
  assert.equal(e.core.listDocs().length, 0);
  e.wait(1);
  assert.equal(e.core.listDocs().length, 1);
  e.field.type('い');
  e.field.ownerDocument.defaultView.dispatchEvent(new Event('pagehide'));
  assert.equal(e.core.listDocs()[0].charCount, 2);
  e.field.backspace(); e.field.backspace(); e.save();
  assert.equal(e.core.listDocs().length, 0);
  assert.equal(e.state().save, 'idle');
});

test('保存 別のタブが更新していたら上書きせず、別の作文として残す', () => {
  const a = open();
  a.type('はじめ'); a.save();
  const b = open({ storage: a.storage, session: a.session, reloaded: true });
  b.type('B'); b.save();
  a.type('A'); a.save();
  assert.equal(a.log.filter((x) => x.type === 'save:changed').at(-1).payload.reason, 'conflict');
  const store = createDocStore(a.storage, null);
  assert.deepEqual(store.list().map((d) => store.load(d.id).body).sort(), ['はじめA', 'はじめB']);
});

test('保存 容量不足や保存禁止でも書き続けられる', () => {
  const full = new MemoryStorage();
  full.setItem = () => { throw Object.assign(new Error(), { name: 'QuotaExceededError' }); };
  for (const [storage, reason] of [[full, 'quota'], [null, 'blocked']]) {
    const e = open({ storage, session: null });
    e.type('あ'); e.save();
    assert.equal(e.state().save, 'failed');
    assert.equal(e.log.findLast((x) => x.type === 'save:changed').payload.reason, reason);
    e.type('い');
    assert.equal(e.field.value, 'あい');
  }
});

test('保存 こわれたデータや知らない設定があっても起動する', () => {
  const s = new MemoryStorage();
  s.setItem('sakubun-kun:doc:x', '{こわれ');
  s.setItem('sakubun-kun:doc:y', '{"schema":9}');
  s.setItem('sakubun-kun:settings', '{"kinsoku":"push","autoIndent":"はい","unknown":1}');
  const { settings, hasDraft } = open({ storage: s }).state();
  assert.deepEqual([settings.kinsoku, settings.autoIndent, hasDraft], ['push', true, false]);
});

test('消す 1つずつ・もとにもどす・全消去（ほかのアプリのデータは残す）', async () => {
  const s = new MemoryStorage();
  s.setItem('other-app', '大事');
  const e = open({ storage: s });
  e.type('春です。'); e.save();
  const { id } = e.state().doc;
  assert.deepEqual(await e.run('doc:delete', { id }), { ok: true });
  assert.deepEqual([e.field.value, e.core.listDocs().length], ['', 0]);
  assert.deepEqual(await e.run('doc:restore', { id }), { ok: true });
  assert.equal(e.core.listDocs().length, 1);
  await e.run('doc:delete', { id });
  e.wait(10000);
  assert.deepEqual(await e.run('doc:restore', { id }), { ok: false, reason: 'not-available' });
  e.type('夏です。'); e.save();
  await e.run('settings:update', { patch: { kinsoku: 'push' } });
  await e.run('data:clear-all');
  e.wait(60000);
  assert.deepEqual([s.length, s.getItem('other-app'), e.session.length], [1, '大事', 0]);
  assert.deepEqual([e.field.value, e.state().settings.kinsoku, e.state().history.canUndo], ['', 'share', false]);
});

test('清書 位置を LineAnchor で保存し、前に書き足しても続きから開ける', async () => {
  const e = open();
  e.type('一つ目の文です。\n二つ目の文です。\n三つ目の文です。'); e.save();
  assert.deepEqual(await e.run('view:set', { view: 'copy' }), { ok: false, reason: 'invalid' });
  await e.run('copy:start', { from: 'beginning' });
  await e.run('copy:move', { by: 1 });
  assert.deepEqual(e.state().copyMode, { page: 1, line: 2, resumed: null });
  assert.deepEqual(await e.run('text:wrapKagi'), { ok: false, reason: 'not-available' });
  await e.run('copy:end'); e.save();

  const next = open({ storage: e.storage });
  await next.run('doc:resumeDraft');
  next.field.select(0); next.type('はじめに。\n');
  await next.run('copy:start', { from: 'resume' });
  assert.deepEqual(next.state().copyMode, { page: 1, line: 3, resumed: 'moved' });
  assert.equal(next.log.findLast((x) => x.type === 'copy:changed').payload.resumed, 'moved');
  await next.run('copy:move', { by: 1 });
  assert.deepEqual(await next.run('copy:move', { by: 1 }), { ok: false, reason: 'not-available' }, '最後の行で止まる');
});

test('書き出し・読み込み', async () => {
  const e = open();
  e.type('\u2060春です。');
  await e.run('header:setTitle', { title: '春' });
  assert.equal(e.core.createExport('txt').text, '春\n\n春です。');
  assert.equal(e.core.createExport('json').filename, 'sakubun_2026-12-17.json');
  const bytes = new TextEncoder().encode(e.core.createExport('json').text);
  assert.deepEqual(parseImport(bytes, 'a.json'), { title: '春', nameRow: false, body: '\u2060春です。' });
  const sjis = Uint8Array.from([0x8f, 0x74, 0x0d, 0x0a, 0x89, 0xd4]);   // 春CRLF花
  assert.equal(parseImport(sjis, 'a.txt').body, '春\n花');
  assert.deepEqual(parseImport(new TextEncoder().encode('{}'), 'a.json'), { error: 'format' });
  assert.deepEqual(parseImport(new Uint8Array(200 * 1024 + 1), 'a.txt'), { error: 'size' });

  e.save();
  assert.deepEqual(await e.run('data:import', { file: new File(['夏です。'], 'b.txt') }), { ok: true });
  assert.equal(e.field.value, '\u2060春です。', '今の作文を上書きしない');
  assert.equal(e.core.listDocs().length, 2);
});

test('印刷 白い原稿用紙は1枚で、字がない', () => {
  const e = open();
  e.type('春です。');
  const [page, ...rest] = e.core.getPrintPages('blank');
  assert.deepEqual([rest.length, page.lastUsedCell, page.lines.length], [0, null, 20]);
});

test('外す detach のあとは入力欄に反応しない', () => {
  const e = open();
  e.field.type('あ');
  e.detach();
  assert.equal(e.core.listDocs().length, 1, '外すときに保存する');
  e.field.type('い'); e.frame();
  assert.equal(e.core.getState().doc.body, 'あ');
});

// ═════════ 7. API v1.2 の回帰テスト ═════════

const backForward = (e, persisted = true) => {
  const win = e.field.ownerDocument.defaultView;
  win.dispatchEvent(new Event('pagehide'));
  win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));
  e.frame();
};
const withName = async (e) => {
  await e.run('settings:update', { patch: { header: { allowNameInput: true } } });
  await e.run('header:setNameRow', { on: true });
  await e.run('header:setSessionName', { name: '架空 花子' });
};
const breakStorage = (s) => {
  const original = s.setItem;
  s.setItem = () => { throw Object.assign(new Error(), { name: 'QuotaExceededError' }); };
  return () => { s.setItem = original; };
};

test('C1 「戻る」で丸ごと復元されたら、保存して白紙に戻し、名前を消す', async (t) => {
  await t.test('書く画面', async () => {
    const e = open();
    e.type('きのう、公園へ行きました。');
    await withName(e);
    backForward(e);
    const s = e.state();
    assert.deepEqual([s.doc.id, s.doc.body, s.doc.nameRow, s.sessionName, e.field.value], [null, '', false, '', '']);
    assert.deepEqual([s.view, s.hasDraft, s.draftInfo.charCount, s.history.canUndo], ['write', true, 13, false]);
    assert.equal(glyphs([e.core.getPage(1)]), '');
    assert.equal(e.session.getItem('sakubun-kun:tab'), null);
    assert.deepEqual(await e.run('doc:resumeDraft'), { ok: true });
    assert.equal(e.field.value, 'きのう、公園へ行きました。');
    assert.equal(e.state().sessionName, '');
  });
  await t.test('一度復元した作文でも、もう一度「つづきから」が出る', async () => {
    const e = open();
    e.type('きのう、公園へ行きました。');
    backForward(e);
    await e.run('doc:resumeDraft');
    backForward(e);
    assert.deepEqual([e.field.value, e.state().hasDraft], ['', true]);
  });
  await t.test('清書・おとなの画面からでも書く画面に戻る', async () => {
    const e = open();
    e.type('春です。');
    await e.run('copy:start', { from: 'beginning' });
    backForward(e);
    assert.deepEqual([e.state().view, e.state().copyMode, e.field.value], ['write', null, '']);
    await e.run('view:set', { view: 'otona' });
    backForward(e);
    assert.equal(e.state().view, 'write');
  });
  await t.test('変換中に離れても、字を失わない', () => {
    const e = open();
    e.type('あ');
    e.field.compose('いう');
    e.field.blur();                                        // ページを離れると変換は確定する
    backForward(e);
    assert.equal(e.field.value, '');
    assert.equal(e.core.listDocs()[0].charCount, 3);
  });
  await t.test('保存できない端末では、本文を残して名前だけ消す', async () => {
    const e = open();
    await withName(e);
    breakStorage(e.storage);
    e.type('春です。');
    backForward(e);
    const s = e.state();
    assert.deepEqual([s.doc.body, s.sessionName, s.save], ['春です。', '', 'failed']);
  });
  await t.test('ふつうの表示では何もしない', () => {
    const e = open();
    e.type('春です。');
    backForward(e, false);
    assert.equal(e.field.value, '春です。');
  });
});

test('C2 保存できないときは作文を切り替えず、消さない', async () => {
  const e = open();
  e.type('先に書いた作文です。'); e.save();
  const first = e.state().doc.id;
  await e.run('doc:create');
  const repair = breakStorage(e.storage);
  e.type('大事な作文');
  assert.deepEqual(await e.run('doc:create'), { ok: false, reason: 'storage' });
  assert.deepEqual(await e.run('doc:open', { id: first }), { ok: false, reason: 'storage' });
  assert.deepEqual(await e.run('doc:create'), { ok: false, reason: 'storage' }, '何度押しても消えない');
  assert.deepEqual([e.field.value, e.state().save, e.state().history.canUndo], ['大事な作文', 'failed', true]);
  repair();
  assert.deepEqual(await e.run('doc:create'), { ok: true }, '直ったら、字を足さなくても保存し直す');
  assert.deepEqual([e.field.value, e.core.listDocs().length], ['', 2]);

  const blocked = open({ storage: null, session: null });
  blocked.type('あ');
  assert.deepEqual(await blocked.run('doc:create'), { ok: false, reason: 'storage' });
  assert.equal(blocked.field.value, 'あ');
});

test('C3 清書の終了通知の中で、view と copyMode がそろっている', async () => {
  for (const [type, payload, view] of [
    ['copy:end', undefined, 'write'], ['view:set', { view: 'otona' }, 'otona'], ['view:set', { view: 'write' }, 'write'],
    ['doc:create', undefined, 'write'],
  ]) {
    const e = open();
    e.type('春です。'); e.save();
    await e.run('copy:start', { from: 'beginning' });
    const seen = [];
    e.core.on('copy:changed', ({ active }) => {
      const s = e.core.getState();
      seen.push([active, s.view, s.copyMode]);
    });
    await e.run(type, payload);
    assert.deepEqual(seen, [[false, view, null]], type);
  }
});

test('C4 approximate のまま閉じたら、開き直しても approximate。動かすと消える', async () => {
  const e = open();
  e.type('一つ目の文です。\n二つ目の文です。\n三つ目の文です。');
  await e.run('copy:start', { from: 'beginning' });
  await e.run('copy:move', { by: 1 });
  await e.run('copy:end');
  e.field.select(0, e.field.value.length);
  e.type('ぜんぜんちがう話。\nもう一つ。\nおわり。');
  for (let i = 0; i < 2; i += 1) {
    await e.run('copy:start', { from: 'resume' });
    assert.equal(e.state().copyMode.resumed, 'approximate');
    assert.equal(e.log.findLast((x) => x.type === 'copy:changed').payload.resumed, 'approximate');
    await e.run('copy:end'); e.save();
  }
  const reload = open({ storage: e.storage, session: e.session, reloaded: true });
  await reload.run('copy:start', { from: 'resume' });
  assert.equal(reload.state().copyMode.resumed, 'approximate', '読み直したあとも同じ');
  await reload.run('copy:move', { by: 1 });
  assert.equal(reload.state().copyMode.resumed, null);
  await reload.run('copy:end');
  await reload.run('copy:start', { from: 'resume' });
  assert.equal(reload.state().copyMode.resumed, 'exact');
});

test('paragraphStart 段落の1行目だけ true', async () => {
  const rows = (body, settings) => getPageView(layoutDocument({ body, title: 'だい', nameRow: true }, settings), 1)
    .lines.slice(0, 8).map((l) => [l.region, l.paragraphStart, l.indent]);
  assert.deepEqual(rows(`「${N19}い。」\n\n\nあ`), [
    ['title', false, 3], ['name', false, 0],
    ['body', true, 0], ['body', false, 1],                 // 会話文の2行目は字下げがあっても false
    ['body', true, 0], ['body', true, 0],                  // 空の段落
    ['body', true, 1], ['empty', false, 0],
  ]);
  assert.deepEqual(rows('あ', { autoIndent: false })[2], ['body', true, 0]);
});

// ═════════ 8. v1.2.1 の回帰テスト ═════════

test('個別削除 保存できない編集中の作文は消さず、ほかの作文は消して保存し直す', async () => {
  const e = open();
  e.type('先に書いた作文です。'); e.save();
  const other = e.state().doc.id;
  await e.run('doc:create');
  e.type('今の作文'); e.save();
  const current = e.state().doc.id;
  breakStorage(e.storage);
  e.type('の続き');
  assert.deepEqual(await e.run('doc:delete', { id: current }), { ok: false, reason: 'storage' });
  assert.deepEqual([e.field.value, e.core.listDocs().length], ['今の作文の続き', 2]);
  assert.deepEqual(await e.run('doc:delete', { id: other }), { ok: true });
  assert.deepEqual([e.field.value, e.state().save, e.core.listDocs().length], ['今の作文の続き', 'failed', 1]);
});

test('個別削除 ほかの作文を消して空きができたら、字を足さなくても保存される', async () => {
  const e = open();
  e.type('先に書いた作文です。'); e.save();
  const other = e.state().doc.id;
  await e.run('doc:create');
  const write = e.storage.setItem;
  e.storage.setItem = function (k, v) {                    // 先の作文がある間は、空きがない
    if (this.getItem(`sakubun-kun:doc:${other}`)) throw Object.assign(new Error(), { name: 'QuotaExceededError' });
    write.call(this, k, v);
  };
  e.type('今の作文'); e.save();
  assert.equal(e.state().save, 'failed');
  assert.deepEqual(await e.run('doc:delete', { id: other }), { ok: true });
  assert.deepEqual([e.state().save, e.core.listDocs().map((d) => d.charCount)], ['saved', [4]]);
});

test('全消去 失敗したら画面の作文と設定を残し、名前だけ消す', async (t) => {
  const setup = async (blocked) => {
    const e = open();
    e.type('別の作文です。'); e.save();
    await e.run('doc:create');
    e.type('今の作文');
    await withName(e);
    await e.run('settings:update', { patch: { kinsoku: 'push' } });
    e.save();
    const { id } = e.state().doc;
    const original = e.storage.removeItem;
    e.storage.removeItem = function (k) {
      if (blocked(k, id)) throw new Error('blocked');
      original.call(this, k);
    };
    e.log.length = 0;
    const result = await e.run('data:clear-all');
    return { e, id, result, original };
  };
  for (const [name, blocked] of [
    ['何も消せない', () => true],
    ['ほかの作文だけ消せない', (k, id) => k.includes(':doc:') && !k.includes(id)],
    ['今の作文だけ消せない', (k, id) => k.includes(id)],
  ]) {
    await t.test(name, async () => {
      const { e, result, original } = await setup(blocked);
      assert.deepEqual(result, { ok: false, reason: 'storage' });
      const s = e.state();
      assert.deepEqual([e.field.value, s.settings.kinsoku, s.sessionName, s.save], ['今の作文', 'push', '', 'saved']);
      assert.ok(!e.log.some((x) => x.type === 'data:cleared'));
      assert.ok(createDocStore(e.storage, null).load(s.doc.id), '今の作文は端末にも残っている');
      assert.equal(createDocStore(e.storage, null).loadSettings().kinsoku, 'push');
      e.storage.removeItem = original;
      assert.deepEqual(await e.run('data:clear-all'), { ok: true }, '直ったら消せる');
      assert.deepEqual([e.field.value, e.storage.length], ['', 0]);
    });
  }
});

// ═════════ 9. v1.3 header:apply ═════════

test('header:apply だめな名前なら、履歴・保存・題名・イベントのどれも変わらない', async (t) => {
  const LONG = 'あ'.repeat(20);
  for (const [name, allow, payload, reason] of [
    ['20マスの名前', true, { title: 'だい', nameRow: true, name: LONG }, 'invalid'],
    ['空白を入れて20マス', true, { title: 'だい', nameRow: true, name: `${'あ'.repeat(9)} ${'い'.repeat(10)}` }, 'invalid'],
    ['許可がない', false, { title: 'だい', nameRow: true, name: '架空' }, 'not-available'],
    ['名前の行がOFF', true, { title: 'だい', nameRow: false, name: '架空' }, 'not-available'],
    ['型がちがう', true, { title: 'だい', nameRow: 'on' }, 'invalid'],
    ['題名がない', true, { nameRow: true }, 'invalid'],
  ]) {
    await t.test(name, async () => {
      const e = open();
      await e.run('settings:update', { patch: { header: { allowNameInput: allow } } });
      e.type('春です。'); e.save();
      const before = [e.state(), e.storage.dump()];
      e.log.length = 0;
      assert.deepEqual(await e.run('header:apply', payload), { ok: false, reason });
      assert.deepEqual([e.state(), e.storage.dump()], before);
      assert.deepEqual(e.log, []);
      await e.run('history:undo');
      assert.equal(e.field.value, '', '「もどす」1回で、直前の本文の入力が戻る');
    });
  }
});

test('header:apply 題名と名前の行は1回で戻り、やり直せる。やり直せる履歴は失敗しても残る', async () => {
  const e = open();
  await e.run('settings:update', { patch: { header: { allowNameInput: true } } });
  e.type('春です。');
  assert.deepEqual(await e.run('header:apply', { title: 'はる\nのひ', nameRow: true, name: 'あ'.repeat(19) }), { ok: true });
  let s = e.state();
  assert.deepEqual([s.doc.title, s.doc.nameRow, s.sessionName.length], ['はる のひ', true, 19]);
  assert.equal(e.core.getPage(1).lines[1].cells.at(-1).cell, 19);
  await e.run('history:undo');
  s = e.state();
  assert.deepEqual([s.doc.title, s.doc.nameRow, s.sessionName, s.doc.body], ['', false, '', '春です。']);
  await e.run('header:apply', { title: 'x', nameRow: true, name: 'あ'.repeat(20) });
  assert.equal(e.state().history.canRedo, true);
  await e.run('history:redo');
  s = e.state();
  assert.deepEqual([s.doc.title, s.doc.nameRow, s.sessionName], ['はる のひ', true, '']);
});

test('header:apply 名前だけの変更は履歴にも保存にも残らず、省けば今の名前のまま', async () => {
  const e = open();
  await e.run('settings:update', { patch: { header: { allowNameInput: true } } });
  e.type('春です。');
  await e.run('header:apply', { title: 'だい', nameRow: true });
  e.save();
  const before = [e.state().history, e.storage.dump()];
  await e.run('header:apply', { title: 'だい', nameRow: true, name: '架空 花子' });
  assert.match(glyphs([e.core.getPage(1)]), /架空　花子/);
  assert.deepEqual([e.state().history, e.storage.dump(), e.state().save], [...before, 'saved']);
  await e.run('header:apply', { title: 'べつのだい', nameRow: true });
  assert.equal(e.state().sessionName, '架空 花子');
  await e.run('header:apply', { title: 'べつのだい', nameRow: false });
  assert.equal(e.state().sessionName, '');
  e.save();
  for (const c of '架空花子') assert.ok(!(e.storage.dump() + JSON.stringify(e.log)).includes(c));
  await e.run('copy:start', { from: 'beginning' });
  assert.deepEqual(await e.run('header:apply', { title: 'a', nameRow: true }), { ok: false, reason: 'not-available' });
});
