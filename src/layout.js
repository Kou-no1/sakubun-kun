/**
 * 組版エンジン。DOM にも保存にも触れない純粋関数だけを置く。
 * 同じ入力と設定なら、必ず同じ結果になる。子どもが打った文章は書きかえない。
 * 仕様: 設計書 v2 第1章・第2章
 */

export const CELLS_PER_LINE = 20;
export const LINES_PER_PAGE = 20;
export const CELLS_PER_PAGE = CELLS_PER_LINE * LINES_PER_PAGE;

const TITLE_INDENT = 3;
const MAX_HANG = 2;
const MAX_PUSH = 3;
const SIDES = ['before', 'hang', 'after'];

export const DEFAULT_LAYOUT_SETTINGS = Object.freeze({
  autoIndent: true,
  dialogueStart: 'top',
  dialogueContinuationIndent: 1,
  afterDialogue: 'auto',
  joinKutenKakko: true,
  kinsoku: 'share',
  kinsokuSmallKana: false,
  openBracketAtLineEnd: 'keep',
  numberStyle: 'kanji',
  latinStyle: 'auto',
});

// ───────── 文字の分類 ─────────

const NO_HEAD = new Set('、。，．！？」』）】〉》・：；');
const SMALL_KANA = new Set('っゃゅょぁぃぅぇぉゎッャュョァィゥェォヮー');
const OPEN = new Set('「『（【〈《');
const CLOSE = new Set('」』）】〉》');
const INVISIBLE = new Set('\u2060\u200b\ufeff\u200d\ufe0e\ufe0f\u20e3');
const KANJI_DIGITS = '〇一二三四五六七八九';

const TO_FULL = {
  ',': '、', '.': '。', '!': '！', '?': '？', '(': '（', ')': '）', ':': '：', '%': '％',
  '｡': '。', '､': '、', '｢': '「', '｣': '」', '･': '・', '-': 'ー', '~': '〜',
  ' ': '　', '\t': '　',
};

// 会話文を受ける「と」。当てはまらない「と…」は新しい段落とみなす
const CONTINUES_DIALOGUE = new RegExp(
  '^(と、|と(言|話|聞|答|思|叫|呼|返)|とい[いっうわ]|とこた|ときい[たてき]' +
  '|ときき(ま|か)|とさけ|とおも|とはな|とよ[びんば]|って[、言い])',
);

const isBlankGlyph = (g) => g === '　';
const toFullWidth = (s) =>
  s.replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
const toHalfWidth = (s) =>
  s.replace(/[０-９Ａ-Ｚａ-ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));

// ───────── 見た目の1文字 ─────────

const segmenter =
  typeof Intl !== 'undefined' && Intl.Segmenter
    ? new Intl.Segmenter('ja', { granularity: 'grapheme' })
    : null;

const isCombining = (c) =>
  (c >= 0x300 && c < 0x370) || c === 0x3099 || c === 0x309a || c === 0x200d ||
  c === 0x20e3 || (c >= 0xfe00 && c < 0xfe10);

/** text の i 番目から始まる、見た目の1文字。ふつうの字は Segmenter を使わず速く進む */
function graphemeAt(text, i) {
  const c = text.charCodeAt(i);
  const plain = c < 0x3100 || (c >= 0x4e00 && c < 0xa000) || c >= 0xff00;
  if (plain && !isCombining(text.charCodeAt(i + 1))) return text[i];
  if (segmenter) {
    return segmenter.segment(text.slice(i, i + 40))[Symbol.iterator]().next().value.segment;
  }
  return String.fromCodePoint(text.codePointAt(i));
}

/** 空白・改行・見えない印を除いた字数。数字は打った桁数で数える（25 は 2 字） */
export function countChars(text) {
  let n = 0;
  for (let i = 0; i < text.length;) {
    const g = graphemeAt(text, i);
    if (!/^\s+$/.test(g) && !INVISIBLE.has(g)) n += 1;
    i += g.length;
  }
  return n;
}

// ───────── 文字 → ユニット（1ユニット＝1マスに入るもの） ─────────

function kanjiNumber(n) {
  if (n === 0) return '〇';
  let out = '';
  [[1000, '千'], [100, '百'], [10, '十'], [1, '']].forEach(([unit, name]) => {
    const d = Math.floor(n / unit) % 10;
    if (d) out += (d === 1 && unit > 1 ? '' : KANJI_DIGITS[d]) + name;
  });
  return out;
}

function convertNumber(half, prev, next) {
  if (!/^\d{1,4}$/.test(half)) return null;                // 小数・カンマ入り・5桁以上
  if (half.length > 1 && half[0] === '0') return null;     // 007
  if (/[A-Za-z]/.test(prev) || /[A-Za-z%％]/.test(next)) return null; // 100m, 50%
  if (half.length === 4 && next === '年') return [...half].map((d) => KANJI_DIGITS[d]).join('');
  return kanjiNumber(Number(half));
}

/**
 * @param composing 変換中の範囲。数字を漢数字にせず、末尾に残ったローマ字は隠す
 */
function toUnits(text, settings, composing) {
  const units = [];
  const push = (glyph, kind, start, end, group) => {
    const unit = {
      glyph, kind, start, end,
      composing: Boolean(composing) && start < composing.end && end > composing.start,
    };
    if (group) [unit.groupStart, unit.groupEnd] = group;
    units.push(unit);
  };

  let hideFrom = Infinity;
  let hideTo = -1;
  if (composing) {
    const tail = text.slice(composing.start, composing.end).match(/[A-Za-zＡ-Ｚａ-ｚ]+$/);
    if (tail && tail[0].length <= 3) {
      hideTo = composing.end;
      hideFrom = hideTo - tail[0].length;
    }
  }

  const number = /[0-9０-９]+(?:[.．,，][0-9０-９]+)*/y;
  const latin = /[A-Za-zＡ-Ｚａ-ｚ]+(?: [A-Za-z]+)*/y;

  for (let i = 0; i < text.length;) {
    if (i >= hideFrom && i < hideTo) { i = hideTo; continue; }

    number.lastIndex = i;
    const num = number.exec(text);
    if (num) {
      const raw = num[0];
      const end = i + raw.length;
      const half = toHalfWidth(raw);
      const isComposing = composing && i < composing.end && end > composing.start;
      const kanji = settings.numberStyle === 'kanji' && !isComposing
        ? convertNumber(half, toHalfWidth(text[i - 1] ?? ''), toHalfWidth(text[end] ?? ''))
        : null;
      if (kanji) {
        const last = raw.length - 1;
        [...kanji].forEach((g, k, all) => {
          const s = i + Math.min(k, last);
          const e = k === all.length - 1 ? end : i + Math.min(k + 1, last);
          push(g, 'num', s, e, [i, end]);
        });
      } else if (settings.numberStyle === 'tcy' && !isComposing && /^\d\d$/.test(half)) {
        push(half, 'tcy', i, end);
      } else {
        for (let k = 0; k < raw.length; k += 1) push(toFullWidth(raw[k]), 'char', i + k, i + k + 1);
      }
      i = end;
      continue;
    }

    latin.lastIndex = i;
    const word = latin.exec(text);
    if (word) {
      const end = Math.min(i + word[0].length, i < hideFrom ? hideFrom : Infinity);
      const half = toHalfWidth(text.slice(i, end));
      if (settings.latinStyle === 'upright' || half.length === 1 || /^[A-Z]+$/.test(half)) {
        for (let k = 0; k < half.length; k += 1) {
          push(half[k] === ' ' ? '　' : toFullWidth(half[k]), 'char', i + k, i + k + 1);
        }
      } else {
        for (let k = 0; k < half.length; k += 2) {
          push(half.slice(k, k + 2), 'rotated', i + k, Math.min(i + k + 2, end));
        }
      }
      i = end;
      continue;
    }

    if (text.startsWith('...', i)) { push('…', 'char', i, i + 3); i += 3; continue; }

    const g = graphemeAt(text, i);
    if (!INVISIBLE.has(g)) push((TO_FULL[g] ?? g).normalize('NFC'), 'char', i, i + g.length);
    i += g.length;
  }

  if (!settings.joinKutenKakko) return units;
  const joined = [];
  for (const u of units) {
    const prev = joined[joined.length - 1];
    if (prev && prev.glyph === '。' && CLOSE.has(u.glyph)) {
      joined[joined.length - 1] = {
        glyph: `。${u.glyph}`, kind: 'pair', start: prev.start, end: u.end,
        composing: prev.composing || u.composing,
      };
    } else joined.push(u);
  }
  return joined;
}

// ───────── ユニット → 行 ─────────

function fillLines(units, firstIndent, nextIndent, settings) {
  const lines = [];
  let line;
  let depth = 0;
  const open = (indent) => { line = { indent, cells: [], hang: [] }; lines.push(line); };
  const noHead = (u) =>
    NO_HEAD.has(u.glyph[0]) || (settings.kinsokuSmallKana && SMALL_KANA.has(u.glyph[0]));
  const track = (u) => {
    if (OPEN.has(u.glyph[0])) depth += 1;
    if (CLOSE.has(u.glyph[u.glyph.length - 1])) depth = Math.max(0, depth - 1);
  };

  open(firstIndent);
  for (const u of units) {
    const used = line.indent + line.cells.length;
    if (used >= CELLS_PER_LINE) {
      const hangs = settings.kinsoku === 'share' || settings.kinsoku === 'outside';
      if (noHead(u) && hangs && line.hang.length < MAX_HANG) {
        line.hang.push(u);
        track(u);
        continue;
      }
      const carried = [];
      if (noHead(u) && settings.kinsoku === 'push') {
        while (line.cells.length > 1 && carried.length < MAX_PUSH) {
          const moved = line.cells.pop();
          carried.unshift(moved);
          if (!noHead(moved)) break;
        }
      }
      open(nextIndent(depth));
      line.cells.push(...carried);
    } else if (
      settings.openBracketAtLineEnd === 'push' &&
      used === CELLS_PER_LINE - 1 && line.cells.length > 0 && OPEN.has(u.glyph[0])
    ) {
      open(nextIndent(depth));
    }
    line.cells.push(u);
    track(u);
  }
  return lines.map(sealLine);
}

/** 行の見た目を1本の文字列にして持たせる。変わった行を探すときに使う */
function sealLine({ indent, cells, hang }) {
  const mark = (u) => `${u.kind[0]}${u.composing ? '*' : ''}${u.glyph}`;
  return { indent, cells, hang, look: `${indent}|${cells.map(mark).join(' ')}|${hang.map(mark).join(' ')}` };
}

// ───────── 段落 ─────────

const encodePos = (line, cell0, side) => line * 64 + cell0 * 3 + side;

function layoutParagraph(text, afterDialogue, settings, composing, key) {
  const units = toUnits(text, settings, composing);
  const first = units[0]?.glyph[0];
  const startsWithKagi = first === '「' || first === '『';

  // 書き出しの位置（設計書 1.3）。字のない段落でも「次に字が入る所」として求めておく
  let start = 1;
  if (text[0] === '\u2060' || !settings.autoIndent || (first && isBlankGlyph(first))) start = 0;
  else if (startsWithKagi) start = settings.dialogueStart === 'top' ? 0 : 1;
  else if (afterDialogue && settings.afterDialogue === 'top') start = 0;
  else if (afterDialogue && settings.afterDialogue === 'auto' && CONTINUES_DIALOGUE.test(text)) start = 0;

  const lines = fillLines(
    units,
    units.length ? start : 0,
    (depth) => (startsWithKagi && depth > 0 ? settings.dialogueContinuationIndent : 0),
    settings,
  );

  // 文字位置 → マス
  const pos = new Uint32Array(text.length + 1);
  const filled = new Uint8Array(text.length + 1);
  lines.forEach((line, li) => {
    const put = (u, cell0, side) => {
      for (let o = u.start; o < Math.max(u.end, u.start + 1); o += 1) {
        if (!filled[o]) { pos[o] = encodePos(li, cell0, side); filled[o] = 1; }
      }
    };
    line.cells.forEach((u, ci) => put(u, line.indent + ci, 0));
    line.hang.forEach((u) => put(u, CELLS_PER_LINE - 1, 1));
  });
  const tail = lines[lines.length - 1];
  const used = units.length ? tail.indent + tail.cells.length : start;
  pos[text.length] = used >= CELLS_PER_LINE
    ? encodePos(lines.length - 1, CELLS_PER_LINE - 1, 2)
    : encodePos(lines.length - 1, used, 0);
  // 表示しない字（見えない印・変換中のローマ字）は、次の字と同じ位置
  for (let o = text.length - 1; o >= 0; o -= 1) if (!filled[o]) pos[o] = pos[o + 1];

  const lastGlyph = units.length ? units[units.length - 1].glyph : '';
  return {
    key,
    isDialogue: startsWithKagi && CLOSE.has(lastGlyph[lastGlyph.length - 1]),
    lines,
    pos,
  };
}

// ───────── 題名・名前 ─────────

function layoutHeader({ title, nameRow, name }, settings) {
  const lines = [];
  const titleUnits = toUnits(title, settings, null);
  const hasTitle = titleUnits.some((u) => !isBlankGlyph(u.glyph));
  if (hasTitle) {
    lines.push(...fillLines(titleUnits, TITLE_INDENT, () => TITLE_INDENT, settings));
  } else if (nameRow) {
    lines.push(sealLine({ indent: 0, cells: [], hang: [] }));   // 題名の行を空けておく
  }
  const titleLines = lines.length;
  if (nameRow) {
    const units = nameUnits(name);
    const indent = units.length ? CELLS_PER_LINE - 1 - units.length : 0; // 下を1マス空ける
    lines.push(sealLine({ indent, cells: units, hang: [] }));
  }
  return { titleLines, nameLines: nameRow ? 1 : 0, totalLines: lines.length, lines };
}

function nameUnits(name) {
  return toUnits(name, { ...DEFAULT_LAYOUT_SETTINGS, numberStyle: 'asis', latinStyle: 'upright' }, null);
}

/** 名前が1行（下1マス空け）に収まるか */
export const nameFits = (name) => nameUnits(name).length <= CELLS_PER_LINE - 1;

// ───────── 文章全体 ─────────

const sources = new WeakMap();   // DocumentLayout → { title, body }

export const createLayoutCache = () => ({ paragraphs: new Map(), revision: 0 });

/**
 * @param doc { body, title?, nameRow?, name?, composing?: {start,end} }
 * @param cache createLayoutCache() の戻り値。渡すと、変わっていない段落を使い回す
 */
export function layoutDocument(doc, settings = DEFAULT_LAYOUT_SETTINGS, cache = createLayoutCache()) {
  const { body, title = '', nameRow = false, name = '', composing = null } = doc;
  const s = { ...DEFAULT_LAYOUT_SETTINGS, ...settings };
  const settingsKey = Object.keys(DEFAULT_LAYOUT_SETTINGS).map((k) => s[k]).join(',');
  const header = layoutHeader({ title, nameRow, name }, s);

  const texts = body.split('\n');
  const paragraphs = [];
  const offsets = new Uint32Array(texts.length);
  const firstLines = new Uint32Array(texts.length);
  const used = new Map();
  let offset = 0;
  let line = header.totalLines;
  let afterDialogue = false;

  texts.forEach((text, i) => {
    let local = null;
    if (composing && composing.end > composing.start &&
        composing.start <= offset + text.length && composing.end >= offset) {
      const start = Math.max(0, composing.start - offset);
      const end = Math.min(text.length, composing.end - offset);
      if (end > start) local = { start, end };
    }
    const key = `${settingsKey}|${afterDialogue ? 1 : 0}|${local ? `${local.start}-${local.end}` : ''}|${text}`;
    const p = used.get(key) ?? cache.paragraphs.get(key) ??
      layoutParagraph(text, afterDialogue, s, local, key);
    used.set(key, p);
    paragraphs.push(p);
    offsets[i] = offset;
    firstLines[i] = line;
    offset += text.length + 1;
    line += p.lines.length;
    afterDialogue = p.isDialogue;
  });

  cache.paragraphs = used;
  cache.revision += 1;
  const layout = {
    revision: cache.revision,
    header, paragraphs, offsets, firstLines,
    hangStyle: s.kinsoku === 'outside' ? 'outside' : 'share',
    totalLines: line,
    totalPages: Math.max(1, Math.ceil(line / LINES_PER_PAGE)),
  };
  sources.set(layout, { title, body });
  return layout;
}

// ───────── 位置の計算 ─────────

/** 並んだ数の中で、value 以下の最後の場所 */
function lastAtMost(sorted, value) {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (sorted[mid] <= value) lo = mid; else hi = mid - 1;
  }
  return lo;
}

const pageOf = (globalLine) => ({
  page: Math.floor(globalLine / LINES_PER_PAGE) + 1,
  line: (globalLine % LINES_PER_PAGE) + 1,
});

const clampOffset = (layout, offset) =>
  Math.max(0, Math.min(offset, sources.get(layout).body.length));

/** 文字位置 → 次に字が入るマス */
export function positionAt(layout, offset) {
  const o = clampOffset(layout, offset);
  const i = lastAtMost(layout.offsets, o);
  const code = layout.paragraphs[i].pos[o - layout.offsets[i]];
  const rest = code % 64;
  return {
    ...pageOf(layout.firstLines[i] + Math.floor(code / 64)),
    cell: Math.floor(rest / 3) + 1,
    side: SIDES[rest % 3],
  };
}

/** マス → 文字位置。空きマスは、その行の近い字へ寄せる（UI からは使わない） */
export function offsetAt(layout, { page, line, cell }) {
  const g = (page - 1) * LINES_PER_PAGE + line - 1;
  if (g < layout.header.totalLines) return 0;
  if (g >= layout.totalLines) return sources.get(layout).body.length;
  const i = lastAtMost(layout.firstLines, g);
  const row = layout.paragraphs[i].lines[g - layout.firstLines[i]];
  const base = layout.offsets[i];
  const k = cell - 1 - row.indent;
  if (row.cells.length === 0) return base;
  if (k < 0) return base + row.cells[0].start;
  if (k < row.cells.length) return base + row.cells[k].start;
  return base + [...row.cells, ...row.hang].pop().end;
}

/** カーソルのすぐ前の字のマス。段落の先頭と白紙では null */
export function anchorCellAt(layout, offset) {
  const o = clampOffset(layout, offset);
  const i = lastAtMost(layout.offsets, o);
  const local = o - layout.offsets[i];
  const { lines } = layout.paragraphs[i];
  for (let li = lines.length - 1; li >= 0; li -= 1) {
    const row = lines[li];
    const at = pageOf(layout.firstLines[i] + li);
    for (let k = row.hang.length - 1; k >= 0; k -= 1) {
      if (row.hang[k].start < local) {
        return {
          ...at, cell: CELLS_PER_LINE, slot: 'hang',
          unit: [{ ...at, fromCell: CELLS_PER_LINE, toCell: CELLS_PER_LINE, includesHang: true }],
        };
      }
    }
    for (let k = row.cells.length - 1; k >= 0; k -= 1) {
      const u = row.cells[k];
      if (u.start < local) {
        const cell = row.indent + k + 1;
        const unit = u.groupStart === undefined
          ? [{ ...at, fromCell: cell, toCell: cell, includesHang: false }]
          : groupRanges(layout, i, u.groupStart);
        return { ...at, cell, slot: 'cell', unit };
      }
    }
  }
  return null;
}

function groupRanges(layout, i, groupStart) {
  return lineRanges(layout, i, (u) => u.groupStart === groupStart);
}

function lineRanges(layout, i, match) {
  const out = [];
  layout.paragraphs[i].lines.forEach((row, li) => {
    let from = 0;
    let to = 0;
    row.cells.forEach((u, k) => {
      if (!match(u)) return;
      const cell = row.indent + k + 1;
      if (!from) from = cell;
      to = cell;
    });
    const includesHang = row.hang.some(match);
    if (includesHang) { from = from || CELLS_PER_LINE; to = CELLS_PER_LINE; }
    if (from) out.push({ ...pageOf(layout.firstLines[i] + li), fromCell: from, toCell: to, includesHang });
  });
  return out;
}

/** 選択範囲 → 行ごとのマス範囲 */
export function rangesOf(layout, start, end) {
  if (end <= start) return [];
  const out = [];
  for (let i = lastAtMost(layout.offsets, start); i < layout.offsets.length && layout.offsets[i] < end; i += 1) {
    const s = start - layout.offsets[i];
    const e = end - layout.offsets[i];
    out.push(...lineRanges(layout, i, (u) => u.start < e && (u.end > s || u.start >= s)));
  }
  return out;
}

// ───────── 1枚分の表示データ ─────────

function rowAt(layout, globalLine) {
  const { header } = layout;
  if (globalLine < header.titleLines) return { region: 'title', row: header.lines[globalLine], index: globalLine };
  if (globalLine < header.totalLines) return { region: 'name', row: header.lines[globalLine], index: 0 };
  if (globalLine >= layout.totalLines) return { region: 'empty', row: null, index: 0 };
  const i = lastAtMost(layout.firstLines, globalLine);
  const li = globalLine - layout.firstLines[i];
  return { region: 'body', row: layout.paragraphs[i].lines[li], index: li, paragraph: i };
}

function makeAnchor(layout, at) {
  const { title, body } = sources.get(layout);
  if (at.region === 'empty') return null;
  if (at.region === 'name') return { region: 'name', offset: 0, before: '', after: '' };
  const start = at.row.cells[0]?.start ?? 0;
  const text = at.region === 'title' ? title : body;
  const offset = at.region === 'title' ? start : layout.offsets[at.paragraph] + start;
  return {
    region: at.region, offset,
    before: text.slice(Math.max(0, offset - 8), offset),
    after: text.slice(offset, offset + 16),
  };
}

export function getPageView(layout, page) {
  if (!Number.isInteger(page) || page < 1 || page > layout.totalPages) {
    throw new RangeError(`page ${page} is out of range`);
  }
  const occupiedMask = new Uint8Array(CELLS_PER_PAGE);
  let lastUsedCell = null;
  const lines = [];
  for (let l = 0; l < LINES_PER_PAGE; l += 1) {
    const at = rowAt(layout, (page - 1) * LINES_PER_PAGE + l);
    const cells = (at.row?.cells ?? []).map((u, k) => {
      const cell = at.row.indent + k + 1;
      if (!isBlankGlyph(u.glyph)) {
        occupiedMask[l * CELLS_PER_LINE + cell - 1] = 1;
        lastUsedCell = { line: l + 1, cell };
      }
      return { cell, glyph: u.glyph, kind: u.kind, composing: u.composing };
    });
    lines.push({
      line: l + 1,
      region: at.region,
      paragraphStart: at.region === 'body' && at.index === 0,
      indent: at.row?.indent ?? 0,
      cells,
      hang: (at.row?.hang ?? []).map(({ glyph, kind, composing }) => ({ glyph, kind, composing })),
      anchor: makeAnchor(layout, at),
    });
  }
  return {
    revision: layout.revision, page, totalPages: layout.totalPages,
    hangStyle: layout.hangStyle, lines, occupiedMask, lastUsedCell,
  };
}

/** 見た目が変わった行と、新しくぶら下げが起きた行 */
export function diffLayouts(prev, next) {
  const changed = [];
  const hung = [];
  const total = Math.max(prev?.totalPages ?? 0, next.totalPages) * LINES_PER_PAGE;
  const styleChanged = prev?.hangStyle !== next.hangStyle;
  for (let g = 0; g < total; g += 1) {
    const a = prev && g < prev.totalPages * LINES_PER_PAGE ? rowAt(prev, g) : null;
    const b = g < next.totalPages * LINES_PER_PAGE ? rowAt(next, g) : null;
    if (!b) break;
    const hangs = b.row?.hang.length ?? 0;
    if (!a || a.region !== b.region || a.row?.look !== b.row?.look || (styleChanged && hangs)) {
      changed.push(pageOf(g));
      if (hangs > (a?.row?.hang.length ?? 0)) hung.push(pageOf(g));
    }
  }
  return { changed, hung };
}

// ───────── 清書の続き位置 ─────────

function nearest(text, needle, shift, target) {
  let best = -1;
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) {
    const c = i + shift;
    if (best < 0 || Math.abs(c - target) < Math.abs(best - target)) best = c;
  }
  return best;
}

function locate(text, { offset, before, after }) {
  if (text.slice(offset, offset + after.length) === after &&
      text.slice(Math.max(0, offset - before.length), offset) === before) {
    return { offset: Math.min(offset, text.length), status: 'exact' };
  }
  let found = before + after ? nearest(text, before + after, before.length, offset) : -1;
  if (found < 0 && after.length >= 4) found = nearest(text, after, 0, offset);
  if (found < 0 && before.length >= 4) found = nearest(text, before, before.length, offset);
  return found >= 0
    ? { offset: found, status: 'moved' }
    : { offset: Math.min(offset, text.length), status: 'approximate' };
}

export function resolveAnchor(layout, anchor) {
  const { title, body } = sources.get(layout);
  const { header } = layout;
  const bodyTop = { ...pageOf(header.totalLines), status: 'approximate' };
  if (anchor.region === 'name') {
    return header.nameLines ? { ...pageOf(header.titleLines), status: 'exact' } : bodyTop;
  }
  if (anchor.region === 'title') {
    if (!header.titleLines) return bodyTop;
    const { offset, status } = locate(title, anchor);
    let line = 0;
    header.lines.slice(0, header.titleLines).forEach((row, i) => {
      if ((row.cells[0]?.start ?? 0) <= offset) line = i;
    });
    return { ...pageOf(line), status };
  }
  const { offset, status } = locate(body, anchor);
  const { page, line } = positionAt(layout, offset);
  return { page, line, status };
}
