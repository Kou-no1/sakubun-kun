/**
 * 端末の中だけの保存。外部へは何も送らない。
 * - 触るのは `sakubun-kun:` で始まるキーだけ（同じドメインの他アプリを壊さない）
 * - 名前は、どの関数も受け取らない・書かない
 * 仕様: 設計書 v2 第4章、裁定 K1・K2
 */
import { countChars, DEFAULT_LAYOUT_SETTINGS } from './layout.js';

export const PREFIX = 'sakubun-kun:';
const DOC = `${PREFIX}doc:`;
const SETTINGS = `${PREFIX}settings`;
const TAB = `${PREFIX}tab`;                    // sessionStorage。作文の ID だけを置く

export const DRAFT_MIN_CHARS = 10;
export const IMPORT_MAX_BYTES = 200 * 1024;

export const DEFAULT_SETTINGS = Object.freeze({
  ...DEFAULT_LAYOUT_SETTINGS,
  header: Object.freeze({ allowNameInput: false }),
  live: true,
});

const CHOICES = {
  autoIndent: [true, false],
  dialogueStart: ['top', 'indent'],
  dialogueContinuationIndent: [0, 1],
  afterDialogue: ['auto', 'top', 'indent'],
  joinKutenKakko: [true, false],
  kinsoku: ['share', 'outside', 'push', 'none'],
  kinsokuSmallKana: [true, false],
  openBracketAtLineEnd: ['keep', 'push'],
  numberStyle: ['kanji', 'tcy', 'asis'],
  latinStyle: ['auto', 'upright'],
  live: [true, false],
};

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** 設定に変更を重ねる。知らない項目や値があれば null */
export function mergeSettings(base, patch) {
  if (!isObject(patch)) return null;
  const next = { ...base, header: { ...base.header } };
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'header') {
      if (!isObject(value) || Object.keys(value).some((k) => k !== 'allowNameInput')) return null;
      if (value.allowNameInput === undefined) continue;
      if (typeof value.allowNameInput !== 'boolean') return null;
      next.header.allowNameInput = value.allowNameInput;
    } else if (Object.hasOwn(CHOICES, key) && CHOICES[key].includes(value)) next[key] = value;
    else return null;
  }
  return next;
}

/** 保存されていた設定から、使える項目だけを拾う */
function restoreSettings(raw) {
  let settings = DEFAULT_SETTINGS;
  if (!isObject(raw)) return settings;
  for (const [k, v] of Object.entries(raw)) settings = mergeSettings(settings, { [k]: v }) ?? settings;
  return settings;
}

function cleanAnchor(a) {
  if (!isObject(a) || !['title', 'name', 'body'].includes(a.region)) return null;
  if (a.region === 'name') return { region: 'name', offset: 0, before: '', after: '' };
  if (!Number.isInteger(a.offset) || a.offset < 0) return null;
  if (typeof a.before !== 'string' || typeof a.after !== 'string') return null;
  return { region: a.region, offset: a.offset, before: a.before.slice(-8), after: a.after.slice(0, 16) };
}

export const normalizeText = (s) => s.replace(/\r\n?/g, '\n');

/** 決まった項目だけを写す。ほかの項目（名前など）が混ざっていても捨てる */
function cleanDoc(raw) {
  if (!isObject(raw) || raw.schema !== 1) return null;
  if (typeof raw.id !== 'string' || typeof raw.title !== 'string' || typeof raw.body !== 'string') return null;
  const doc = {
    schema: 1,
    id: raw.id,
    rev: Number.isInteger(raw.rev) ? raw.rev : 0,
    createdAt: String(raw.createdAt ?? ''),
    updatedAt: String(raw.updatedAt ?? ''),
    title: raw.title.replace(/[\r\n]+/g, ' '),
    nameRow: raw.nameRow === true,
    body: normalizeText(raw.body),
  };
  const anchor = cleanAnchor(raw.copyAnchor);
  if (anchor) doc.copyAnchor = anchor;
  return doc;
}

const summarize = ({ id, updatedAt, body }) => ({ id, updatedAt, charCount: countChars(body) });

/**
 * 「つづきから」の候補を1つ選ぶ（K2）。
 * 10字以上の下書きがあれば、その中で一番新しいもの。なければ全体で一番新しいもの。
 */
export function pickDraft(summaries, excludeId = null) {
  const list = summaries.filter((d) => d.id !== excludeId);
  const long = list.filter((d) => d.charCount >= DRAFT_MIN_CHARS);
  return (long.length ? long : list)
    .reduce((best, d) => (!best || d.updatedAt > best.updatedAt ? d : best), null);
}

export function newId() {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  return [...c.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * @param local   localStorage 相当。使えない端末では null
 * @param session sessionStorage 相当。使えない端末では null
 */
export function createDocStore(local, session) {
  const keys = (area) => {
    const out = [];
    for (let i = 0; i < area.length; i += 1) {
      const k = area.key(i);
      if (k?.startsWith(PREFIX)) out.push(k);
    }
    return out;
  };
  const read = (key) => {
    try { return JSON.parse(local.getItem(key)); } catch { return null; }
  };
  const write = (key, value) => {
    try {
      if (!local) return 'blocked';
      local.setItem(key, JSON.stringify(value));
      return null;
    } catch (e) {
      return e?.name === 'QuotaExceededError' || e?.name === 'NS_ERROR_DOM_QUOTA_REACHED' ? 'quota' : 'blocked';
    }
  };

  const load = (id) => cleanDoc(read(DOC + id));

  return {
    load,

    /** 新しい順。本文も題名も含まない */
    list() {
      let found = [];
      try { found = keys(local).filter((k) => k.startsWith(DOC)); } catch { /* 保存が使えない端末 */ }
      return found
        .map((k) => load(k.slice(DOC.length)))
        .filter(Boolean)
        .map(summarize)
        .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    },

    /**
     * 保存する。読んだ時点の rev と違えば、別のタブが更新している。
     * そのときは上書きせず、新しい ID の作文として残す。
     * @returns { doc, error, conflict }
     */
    save(input) {
      const stored = load(input.id);
      const conflict = input.rev > 0 && stored !== null && stored.rev !== input.rev;
      const doc = cleanDoc({
        ...input,
        schema: 1,
        id: conflict ? newId() : input.id,
        rev: conflict ? 1 : input.rev + 1,
      });
      const error = write(DOC + doc.id, doc);
      return { doc: error ? null : doc, error, conflict };
    },

    /** 書いた字をぜんぶ消したとき。別のタブが更新していたら消さない */
    remove(id, expectedRev = null) {
      try {
        if (expectedRev !== null && load(id)?.rev !== expectedRev) return false;
        local.removeItem(DOC + id);
        return true;
      } catch { return false; }
    },

    loadSettings: () => restoreSettings(local ? read(SETTINGS) : null),
    saveSettings: (settings) => write(SETTINGS, settings),

    /** 同じタブの読み直しで戻るための印（K1） */
    rememberTab(id) {
      try {
        if (id) session.setItem(TAB, id); else session.removeItem(TAB);
      } catch { /* 使えない端末では、白紙から始まるだけ */ }
    },
    recallTab() {
      try { return session.getItem(TAB); } catch { return null; }
    },

    /** 全消去。このアプリのキーだけを消す */
    clearAll() {
      let ok = true;
      for (const area of [local, session]) {
        try { keys(area).forEach((k) => area.removeItem(k)); } catch { ok = ok && !area; }
      }
      return ok;
    },
  };
}

/**
 * 画面の読み直しで起動したか（K1）。
 * 新しく開いた・リンクから来た場合は false。分からないときも false（白紙のほうが安全）。
 */
export function isReload(win = globalThis) {
  if (win.document?.wasDiscarded === true) return true;
  return win.performance?.getEntriesByType?.('navigation')?.[0]?.type === 'reload';
}

// ───────── 書き出し・読み込み ─────────

export function exportDoc({ title, nameRow, body }, format, date) {
  const base = `sakubun_${date}`;
  if (format === 'json') {
    return {
      filename: `${base}.json`,
      mimeType: 'application/json',
      text: JSON.stringify({ app: 'sakubun-kun', schema: 1, title, nameRow, body }, null, 2),
    };
  }
  const plain = (s) => s.replace(/\u2060/g, '');
  return {
    filename: `${base}.txt`,
    mimeType: 'text/plain;charset=utf-8',
    text: (title.trim() ? `${plain(title)}\n\n` : '') + plain(body),
  };
}

/** @returns { title, nameRow, body } または { error } */
export function parseImport(bytes, filename) {
  if (bytes.byteLength > IMPORT_MAX_BYTES) return { error: 'size' };
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    try { text = new TextDecoder('shift_jis', { fatal: true }).decode(bytes); } catch { return { error: 'encoding' }; }
  }
  if (!/\.json$/i.test(filename)) return { title: '', nameRow: false, body: normalizeText(text) };
  let raw;
  try { raw = JSON.parse(text); } catch { return { error: 'format' }; }
  const doc = cleanDoc({ ...(isObject(raw) ? raw : {}), id: 'import' });
  if (!doc || raw.app !== 'sakubun-kun') return { error: 'format' };
  return { title: doc.title, nameRow: doc.nameRow, body: doc.body };
}
