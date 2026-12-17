/**
 * 入力欄と組版・保存をつなぐコア。UI は getState / getPage / on / dispatch だけを使う。
 * 仕様: 設計書 v2 第2章・第4章・第6章、API v1.3
 *
 * 守ること
 * - 変換中は textarea.value に書き込まない
 * - 名前 (sessionName) はメモリの1か所だけ。保存・履歴・出力・イベントに渡さない
 */
import {
  anchorCellAt, countChars, createLayoutCache, diffLayouts, getPageView, layoutDocument,
  LINES_PER_PAGE, nameFits, positionAt, rangesOf, resolveAnchor,
} from './layout.js';
import {
  createDocStore, DEFAULT_SETTINGS, exportDoc, IMPORT_MAX_BYTES, isReload, mergeSettings, newId,
  parseImport, pickDraft, PREFIX,
} from './storage.js';

export const HISTORY_LIMIT = 200;
export const SAVE_DELAY_MS = 800;
export const COALESCE_MS = 1000;
export const RESTORE_MS = 10000;
const COMPOSITION_WAIT_MS = 150;

const OK = Object.freeze({ ok: true });
const fail = (reason) => ({ ok: false, reason });
const oneLine = (text) => text.replace(/[\r\n]+/g, ' ');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function browserStorage(name) {
  try { return globalThis[name] ?? null; } catch { return null; }
}

/** options は試験用。ふだんは createCore() でよい */
export function createCore(options = {}) {
  const {
    storage = browserStorage('localStorage'),
    session = browserStorage('sessionStorage'),
    reloaded = isReload(),
    now = () => Date.now(),
    requestFrame = (f) => globalThis.requestAnimationFrame(f),
    cancelFrame = (id) => globalThis.cancelAnimationFrame(id),
    setTimer = (f, ms) => globalThis.setTimeout(f, ms),
    clearTimer = (id) => globalThis.clearTimeout(id),
  } = options;

  const store = createDocStore(storage, session);
  const handlers = new Map();
  const cache = createLayoutCache();

  let field = null;                       // つないだ textarea
  let settings = store.loadSettings();
  let view = 'write';
  let doc = blankDoc();                   // 確定した内容。変換中の字は含まない
  let sessionName = '';
  let selection = { start: 0, end: 0 };
  let composition = null;                 // { start, tail, text, selection }
  let follow = true;

  let history = [snapshot()];
  let historyAt = 0;
  let group = null;                       // まとめている入力 { kind, at }

  let layout = null;
  let copy = null;                        // { layout, line, resumed }  line は通し行番号
  let shown = {};                         // 最後に知らせた内容
  let frame = null;
  let cause = 'command';

  let saveTimer = null;
  let saveStatus = 'idle';
  let summaries = store.list();
  let resumed = false;
  let trash = null;                       // { doc, timer }

  // ───────── 基本 ─────────

  function blankDoc() {
    return { id: null, rev: 0, createdAt: '', updatedAt: '', title: '', nameRow: false, body: '', copyAnchor: null };
  }

  function emit(type, payload) {
    for (const h of [...(handlers.get(type) ?? [])]) {
      try { h(payload); } catch (e) { setTimer(() => { throw e; }, 0); }
    }
  }

  const isBlank = () => doc.body === '' && doc.title.trim() === '';
  const liveText = () => (composition && field ? field.value : doc.body);

  function readSelection() {
    if (field) selection = { start: field.selectionStart, end: field.selectionEnd };
  }

  function writeField(body, start, end = start) {
    selection = { start, end };
    if (!field) return;
    const { scrollTop } = field;
    if (field.value !== body) field.value = body;
    field.setSelectionRange(start, end);
    field.scrollTop = scrollTop;
  }

  // ───────── 描画の更新（1フレームに1回） ─────────

  function schedule(why) {
    cause = why;
    if (frame === null) frame = requestFrame(() => { frame = null; render(); });
  }

  function renderNow(why) {
    cause = why;
    if (frame !== null) { cancelFrame(frame); frame = null; }
    render();
  }

  function compositionRange() {
    if (!composition || !field) return null;
    const end = field.value.length - composition.tail;
    return end > composition.start ? { start: composition.start, end } : null;
  }

  function render() {
    const frozen = composition && !settings.live;
    const range = frozen ? null : compositionRange();
    const body = frozen ? composition.text : liveText();
    const sel = frozen ? composition.selection : selection;

    const prev = layout;
    const input = [body, doc.title, doc.nameRow, sessionName, settings, range?.start, range?.end];
    if (!prev || input.some((v, i) => v !== shown.input?.[i])) {
      layout = layoutDocument(
        { body, title: doc.title, nameRow: doc.nameRow, name: sessionName, composing: range },
        settings, cache,
      );
      shown.input = input;
      if (!copy) announceLayout(prev, layout);
    }

    const collapsed = sel.start === sel.end;
    const caret = {
      caret: positionAt(layout, sel.end),
      anchorCell: collapsed ? anchorCellAt(layout, sel.end) : null,
      selection: collapsed ? [] : rangesOf(layout, sel.start, sel.end),
    };
    if (!copy && (prev !== layout || !same(caret, shown.caret))) {
      shown.caret = caret;
      emit('caret:moved', { revision: layout.revision, ...caret, cause });
    }
    changed('composition', 'composition:changed', {
      active: composition !== null,
      ranges: range ? rangesOf(layout, range.start, range.end) : [],
    });
    changed('history', 'history:changed', historyState());
    changed('draft', 'draft:changed', draftState());
  }

  function changed(key, type, value) {
    if (same(shown[key], value)) return;
    shown[key] = value;
    emit(type, value);
  }

  function announceLayout(prev, next) {
    const before = prev?.totalPages ?? next.totalPages;
    for (let p = before + 1; p <= next.totalPages; p += 1) emit('layout:page-added', { page: p });
    for (let p = before; p > next.totalPages; p -= 1) emit('layout:page-removed', { page: p });
    const { changed: lines, hung } = diffLayouts(prev, next);
    if (lines.length || before !== next.totalPages) {
      emit('layout:changed', { revision: next.revision, changedLines: lines, totalPages: next.totalPages });
    }
    if (prev) hung.forEach((at) => emit('layout:hang', at));
  }

  // ───────── 履歴（名前は入れない） ─────────

  function snapshot() {
    return { title: doc.title, nameRow: doc.nameRow, body: doc.body, ...selection };
  }

  const historyState = () => ({
    canUndo: !copy && historyAt > 0,
    canRedo: !copy && historyAt < history.length - 1,
  });

  function resetHistory() {
    history = [snapshot()];
    historyAt = 0;
    group = null;
  }

  /**
   * 今の内容を履歴に足す。before は変更する直前の選択範囲で、「もどす」で戻る先になる。
   * 同じ種類の入力が1秒以内に続けば、1件にまとめる。
   */
  function record(kind, before) {
    const at = now();
    const merge = group && group.kind === kind && at - group.at < COALESCE_MS &&
      (kind === 'insert' || kind === 'delete' || kind === 'title') && historyAt === history.length - 1;
    if (merge) history[historyAt] = snapshot();
    else {
      history.length = historyAt + 1;
      Object.assign(history[historyAt], before);
      history.push(snapshot());
      if (history.length > HISTORY_LIMIT + 1) history.shift();
      historyAt = history.length - 1;
    }
    group = { kind, at };
  }

  function travel(step) {
    const to = history[historyAt + step];
    if (!to || composition || copy) return fail('not-available');
    historyAt += step;
    group = null;
    const headerMoved = doc.title !== to.title || doc.nameRow !== to.nameRow;
    Object.assign(doc, { title: to.title, nameRow: to.nameRow, body: to.body });
    if (!doc.nameRow) sessionName = '';
    if (headerMoved) emitHeader();
    writeField(to.body, to.start, to.end);
    contentChanged('command');
    return OK;
  }

  // ───────── 入力 ─────────

  let beforeInput = { start: 0, end: 0 };

  function commit(kind) {
    const before = beforeInput;
    readSelection();
    beforeInput = { ...selection };
    if (field.value === doc.body) return false;
    doc.body = field.value;
    record(kind, before);
    return true;
  }

  function kindOf(inputType = '') {
    if (inputType === 'insertLineBreak' || inputType === 'insertParagraph') return 'newline';
    if (inputType === 'insertFromPaste' || inputType === 'insertFromDrop') return 'paste';
    if (inputType.startsWith('delete')) return 'delete';
    return 'insert';
  }

  function onInput(e) {
    follow = true;
    if (composition) { readSelection(); schedule('input'); return; }
    if (commit(kindOf(e.inputType))) { scheduleSave(); }
    schedule('input');
  }

  function onCompositionStart() {
    readSelection();
    beforeInput = { ...selection };
    composition = {
      start: selection.start,
      tail: field.value.length - selection.end,
      text: doc.body,
      selection: { ...selection },
    };
    follow = true;
    schedule('input');
  }

  function onCompositionEnd() {
    if (!composition) return;
    beforeInput = composition.selection;
    composition = null;
    if (commit('composition')) scheduleSave();
    schedule('input');
  }

  function onSelection() {
    if (!field || field.ownerDocument.activeElement !== field) return;
    const prev = selection;
    readSelection();
    if (composition || same(prev, selection)) return;
    if (field.value === doc.body) beforeInput = { ...selection };
    if (frame === null) group = null;      // カーソルを動かしたら、次の入力は別の1件にする
    // 入力と同じフレームで届いたものは、入力による移動として扱う
    schedule(frame === null ? 'navigation' : cause);
  }

  function onBeforeInput(e) {
    if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') {
      e.preventDefault();
      dispatch(e.inputType === 'historyUndo' ? 'history:undo' : 'history:redo');
    }
  }

  function onKeyDown(e) {
    if (e.isComposing || composition || !(e.ctrlKey || e.metaKey) || e.altKey) return;
    const key = e.key.toLowerCase();
    const undo = key === 'z' && !e.shiftKey;
    const redo = (key === 'z' && e.shiftKey) || (key === 'y' && e.ctrlKey && !e.shiftKey);
    if (!undo && !redo) return;
    e.preventDefault();
    dispatch(undo ? 'history:undo' : 'history:redo');
  }

  // ───────── 保存と下書き ─────────

  function setSave(status, reason) {
    saveStatus = status;
    emit('save:changed', reason ? { status, reason } : { status });
  }

  function contentChanged(why) {
    scheduleSave();
    renderNow(why);
  }

  function scheduleSave() {
    if (saveTimer !== null) clearTimer(saveTimer);
    if (saveStatus !== 'pending') setSave('pending');
    saveTimer = setTimer(saveNow, SAVE_DELAY_MS);
  }

  /** まだ保存していない内容があれば保存する。前に失敗していたら、もう一度ためす。失敗なら false */
  function saveNow() {
    if (saveTimer !== null) clearTimer(saveTimer);
    saveTimer = null;
    if (saveStatus !== 'pending' && saveStatus !== 'failed') return true;
    if (isBlank()) {
      if (doc.id) store.remove(doc.id, doc.rev);
      Object.assign(doc, { id: null, rev: 0, createdAt: '', updatedAt: '', copyAnchor: null });
      store.rememberTab(null);
      setSave('idle');
    } else {
      const at = new Date(now()).toISOString();
      const { title, nameRow, body, copyAnchor } = doc;
      const result = store.save({
        id: doc.id ?? newId(), rev: doc.rev, createdAt: doc.createdAt || at, updatedAt: at,
        title, nameRow, body, copyAnchor,
      });
      if (result.error) setSave('failed', result.error);
      else {
        const { id, rev, createdAt, updatedAt } = result.doc;
        Object.assign(doc, { id, rev, createdAt, updatedAt });
        store.rememberTab(id);
        setSave('saved', result.conflict ? 'conflict' : undefined);
      }
    }
    refreshDrafts();
    return saveStatus !== 'failed';
  }

  function refreshDrafts() {
    summaries = store.list();
    changed('draft', 'draft:changed', draftState());
  }

  function draftState() {
    const open = isBlank() && !composition && !resumed && !copy;
    const draftInfo = open ? pickDraft(summaries, doc.id) : null;
    return { hasDraft: draftInfo !== null, draftInfo };
  }

  /** 今の作文を保存してから、別の作文（または白紙）を開く。保存できなければ、今の作文を残す */
  function open(next) {
    if (!saveNow()) return fail('storage');
    show(next);
    return OK;
  }

  /**
   * 「戻る」などで、ページが丸ごと復元されたとき（bfcache）。
   * 前の人の作文と名前を見せないよう、保存して白紙に戻す（K1）。
   * 保存できない端末では作文が失われるので、本文は残して名前だけ消す。
   */
  function onPageShow(e) {
    if (!e.persisted) return;
    if (composition) onCompositionEnd();
    if (copy) endCopy('write');
    view = 'write';
    resumed = false;
    if (open(null).ok) return;
    sessionName = '';
    emitHeader();
    renderNow('command');
  }

  function show(next) {
    if (copy) endCopy('write');
    doc = { ...blankDoc(), ...next };
    sessionName = '';
    composition = null;
    writeField(doc.body, doc.body.length);
    beforeInput = { ...selection };
    resetHistory();
    store.rememberTab(doc.id);
    setSave(doc.id ? 'saved' : 'idle');
    emit('doc:opened', { id: doc.id });
    emitHeader();
    renderNow('command');
  }

  function emitHeader() {
    emit('header:changed', {
      nameRow: doc.nameRow,
      nameInputAllowed: settings.header.allowNameInput && doc.nameRow,
    });
  }

  function emptyTrash() {
    if (trash) clearTimer(trash.timer);
    trash = null;
  }

  // ───────── 「」をいれる ─────────

  function wrapKagi() {
    if (composition && field) {
      // 変換を確定させてから入れる。フォーカスはすぐ戻す
      field.blur();
      field.focus();
      if (composition) {
        return new Promise((resolve) => {
          const done = () => {
            field?.removeEventListener('compositionend', done);
            clearTimer(timer);
            resolve(composition ? fail('not-available') : insertKagi());
          };
          const timer = setTimer(done, COMPOSITION_WAIT_MS);
          field.addEventListener('compositionend', done);
        });
      }
    }
    return insertKagi();
  }

  function insertKagi() {
    readSelection();
    const before = { ...selection };
    const { body } = doc;
    let { start, end } = selection;
    while (start < end && body[start] === '\n') start += 1;
    while (end > start && body[end - 1] === '\n') end -= 1;
    const caret = start === end ? start + 1 : end + 2;
    doc.body = `${body.slice(0, start)}「${body.slice(start, end)}」${body.slice(end)}`;
    writeField(doc.body, caret);
    beforeInput = { ...selection };
    record('command', before);
    follow = true;
    field?.focus();
    contentChanged('command');
    return OK;
  }

  // ───────── 清書 ─────────

  const copyPosition = () => ({
    page: Math.floor(copy.line / LINES_PER_PAGE) + 1,
    line: (copy.line % LINES_PER_PAGE) + 1,
  });

  /**
   * resumed が null でないのは「つづき」を開いた直後だけ。
   * そのときは覚えた場所を書きかえない。動かさずに閉じれば、次も同じ判定になる。
   */
  function moveCopy(line, resumedAs = null) {
    copy.line = line;
    copy.resumed = resumedAs;
    const at = copyPosition();
    if (resumedAs === null) {
      doc.copyAnchor = getPageView(copy.layout, at.page).lines[at.line - 1].anchor;
      if (doc.id) scheduleSave();
    }
    emit('copy:changed', { active: true, ...at, resumed: resumedAs });
    return OK;
  }

  function endCopy(nextView) {
    const at = copyPosition();
    copy = null;
    view = nextView;
    emit('copy:changed', { active: false, ...at, resumed: null });
  }

  // ───────── 命令 ─────────

  const commands = {
    'text:wrapKagi': () => (copy ? fail('not-available') : wrapKagi()),
    'history:undo': () => travel(-1),
    'history:redo': () => travel(1),

    'header:setTitle': ({ title }) => {
      if (typeof title !== 'string') return fail('invalid');
      if (copy) return fail('not-available');
      const next = oneLine(title);
      if (next === doc.title) return OK;
      doc.title = next;
      record('title', { ...selection });
      contentChanged('command');
      return OK;
    },
    'header:setNameRow': ({ on }) => {
      if (typeof on !== 'boolean') return fail('invalid');
      if (copy) return fail('not-available');
      if (on === doc.nameRow) return OK;
      doc.nameRow = on;
      if (!on) sessionName = '';
      record('command', { ...selection });
      emitHeader();
      contentChanged('command');
      return OK;
    },
    'header:setSessionName': ({ name }) => {
      if (typeof name !== 'string') return fail('invalid');
      if (copy || !settings.header.allowNameInput || !doc.nameRow) return fail('not-available');
      const next = oneLine(name);
      if (!nameFits(next)) return fail('invalid');
      sessionName = next;
      renderNow('command');
      return OK;
    },

    /**
     * 題名・名前の行・名前をまとめて入れる。先に全部を確かめ、1つでもだめなら何も変えない。
     * 履歴は1件。名前だけの変更は履歴にも保存にも残さない。name を省くと、今の名前のまま。
     */
    'header:apply': ({ title, nameRow, name }) => {
      if (typeof title !== 'string' || typeof nameRow !== 'boolean') return fail('invalid');
      if (name !== undefined && typeof name !== 'string') return fail('invalid');
      if (copy) return fail('not-available');
      if (name !== undefined && !(nameRow && settings.header.allowNameInput)) return fail('not-available');
      if (name !== undefined && !nameFits(oneLine(name))) return fail('invalid');

      const nextTitle = oneLine(title);
      const rowMoved = nameRow !== doc.nameRow;
      const moved = rowMoved || nextTitle !== doc.title;
      if (!nameRow) sessionName = '';
      else if (name !== undefined) sessionName = oneLine(name);
      if (!moved) { renderNow('command'); return OK; }
      Object.assign(doc, { title: nextTitle, nameRow });
      record('command', { ...selection });
      if (rowMoved) emitHeader();
      contentChanged('command');
      return OK;
    },

    'doc:resumeDraft': () => {
      const { hasDraft, draftInfo } = draftState();
      const found = hasDraft ? store.load(draftInfo.id) : null;
      if (!found) { refreshDrafts(); return fail('not-available'); }
      const result = open(found);
      if (result.ok) { resumed = true; refreshDrafts(); }
      return result;
    },
    'doc:create': () => {
      const result = open(null);
      if (result.ok) { resumed = false; refreshDrafts(); }
      return result;
    },
    'doc:open': ({ id }) => {
      if (!saveNow()) return fail('storage');
      const found = store.load(id);
      if (!found) return fail('not-available');
      resumed = true;
      show(found);
      return OK;
    },
    'doc:delete': ({ id }) => {
      // 編集中の作文を保存できないまま消すと、「もとにもどす」で最新の字が戻らない。
      // ほかの作文は、空き容量を作るために、保存に失敗していても消せる。
      if (!saveNow() && id === doc.id) return fail('storage');
      const found = store.load(id);
      if (!found) return fail('not-available');
      if (!store.remove(id)) return fail('storage');
      emptyTrash();
      trash = { doc: found, timer: setTimer(() => { trash = null; }, RESTORE_MS) };
      if (doc.id === id) show(null);
      else saveNow();                       // 空きができたら、保存できていなかった作文をためし直す
      refreshDrafts();
      emit('doc:deleted', { id, undoUntil: new Date(now() + RESTORE_MS).toISOString() });
      return OK;
    },
    'doc:restore': ({ id }) => {
      if (trash?.doc.id !== id) return fail('not-available');
      const { error } = store.save({ ...trash.doc, rev: 0 });
      if (error) return fail('storage');
      emptyTrash();
      refreshDrafts();
      return OK;
    },

    'copy:start': ({ from }) => {
      if (from !== 'resume' && from !== 'beginning') return fail('invalid');
      if (composition || copy || isBlank()) return fail('not-available');
      renderNow('command');
      let line = 0;
      let status = null;
      if (from === 'resume' && doc.copyAnchor) {
        const at = resolveAnchor(layout, doc.copyAnchor);
        line = (at.page - 1) * LINES_PER_PAGE + at.line - 1;
        ({ status } = at);
      }
      copy = { layout, line, resumed: status };
      view = 'copy';
      moveCopy(line, status);
      renderNow('command');
      return OK;
    },
    'copy:move': ({ by }) => {
      if (by !== 1 && by !== -1) return fail('invalid');
      const to = copy ? copy.line + by : -1;
      return copy && to >= 0 && to < copy.layout.totalLines ? moveCopy(to) : fail('not-available');
    },
    'copy:goto': ({ page, line }) => {
      if (!copy) return fail('not-available');
      const to = (page - 1) * LINES_PER_PAGE + line - 1;
      const valid = Number.isInteger(to) && line >= 1 && line <= LINES_PER_PAGE && to >= 0 && to < copy.layout.totalLines;
      return valid ? moveCopy(to) : fail('invalid');
    },
    'copy:end': () => {
      if (!copy) return fail('not-available');
      endCopy('write');
      renderNow('command');
      return OK;
    },

    'view:set': ({ view: next }) => {
      if (next !== 'write' && next !== 'otona') return fail('invalid');   // 清書は copy:start
      if (copy) endCopy(next);
      view = next;
      renderNow('command');
      return OK;
    },
    'follow:set': ({ follow: on }) => {
      if (typeof on !== 'boolean') return fail('invalid');
      follow = on;
      return OK;
    },

    'settings:update': ({ patch }) => applySettings(mergeSettings(settings, patch)),
    'settings:reset': () => applySettings(DEFAULT_SETTINGS),

    'print:open': ({ kind }) => {
      if (!['final', 'guide', 'blank'].includes(kind)) return fail('invalid');
      emit('print:ready', { kind, totalPages: printPages(kind).length });
      return OK;
    },
    'data:export': ({ format }) => {
      if (format !== 'txt' && format !== 'json') return fail('invalid');
      emit('export:ready', { format });
      return OK;
    },
    'data:import': async ({ file }) => {
      const parsed = file.size > IMPORT_MAX_BYTES
        ? { error: 'size' }
        : parseImport(new Uint8Array(await file.arrayBuffer()), file.name);
      if (parsed.error) { emit('import:failed', { reason: parsed.error }); return fail('invalid'); }
      const at = new Date(now()).toISOString();
      const { doc: saved, error } = store.save({ ...parsed, id: newId(), rev: 0, createdAt: at, updatedAt: at });
      if (error) return fail('storage');
      refreshDrafts();
      emit('import:done', { id: saved.id });
      return OK;
    },
    'data:clear-all': () => {
      if (saveTimer !== null) clearTimer(saveTimer);
      saveTimer = null;
      emptyTrash();
      if (!store.clearAll()) return keepAfterFailedClear();
      settings = DEFAULT_SETTINGS;
      resumed = false;
      summaries = [];
      show(null);
      emit('settings:changed', { settings });
      emit('data:cleared', {});
      return OK;
    },

    'caret:set': () => fail('disabled'),
    'paragraph:indent': () => fail('disabled'),
  };

  function applySettings(next) {
    if (!next) return fail('invalid');
    settings = next;
    if (!settings.header.allowNameInput) sessionName = '';
    const error = store.saveSettings(settings);
    emit('settings:changed', { settings });
    emitHeader();
    renderNow('command');
    return error ? fail('storage') : OK;
  }

  /** 全消去の途中で失敗したとき。画面の作文と設定は残し、消えた分を保存し直す。名前は消す */
  function keepAfterFailedClear() {
    sessionName = '';
    store.saveSettings(settings);
    if (!isBlank()) {
      if (!doc.id || !store.load(doc.id)) Object.assign(doc, { id: null, rev: 0 });
      setSave('pending');
      saveNow();
    }
    refreshDrafts();
    renderNow('command');
    return fail('storage');
  }

  async function dispatch(type, payload = {}) {
    try {
      return Object.hasOwn(commands, type) ? await commands[type](payload) : fail('invalid');
    } catch {
      return fail('invalid');
    }
  }

  /** 印刷・PDF 用。名前は渡さないので、名前の行は必ず空く */
  function printPages(kind) {
    const source = kind === 'blank'
      ? { body: '' }
      : { body: doc.body, title: doc.title, nameRow: doc.nameRow };
    const l = layoutDocument(source, settings);
    return Array.from({ length: l.totalPages }, (_, i) => getPageView(l, i + 1));
  }

  // ───────── 外から使う関数 ─────────

  function attach(input) {
    if (field) throw new Error('already attached');
    field = input;
    const document = input.ownerDocument;
    const window = document.defaultView;
    const flush = () => saveNow();
    const listeners = [
      [input, 'beforeinput', onBeforeInput],
      [input, 'input', onInput],
      [input, 'compositionstart', onCompositionStart],
      [input, 'compositionend', onCompositionEnd],
      [input, 'keydown', onKeyDown],
      [input, 'keyup', onSelection],
      [input, 'pointerup', onSelection],
      [input, 'select', onSelection],
      [document, 'selectionchange', onSelection],
      [document, 'visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); }],
      [window, 'pagehide', flush],
      [window, 'pageshow', onPageShow],
      [window, 'storage', (e) => { if (e.key === null || e.key.startsWith(PREFIX)) refreshDrafts(); }],
    ];
    listeners.forEach(([target, type, h]) => target.addEventListener(type, h));
    writeField(doc.body, selection.start, selection.end);
    renderNow('command');
    return () => {
      if (composition) onCompositionEnd();
      flush();
      listeners.forEach(([target, type, h]) => target.removeEventListener(type, h));
      if (frame !== null) { cancelFrame(frame); frame = null; }
      field = null;
    };
  }

  function getState() {
    const range = shown.composition ?? { active: false, ranges: [] };
    return {
      view,
      doc: { id: doc.id, title: doc.title, nameRow: doc.nameRow, body: doc.body },
      sessionName,
      totalPages: (copy?.layout ?? layout).totalPages,
      ...shown.caret,
      composition: range,
      followCaret: follow,
      history: historyState(),
      save: saveStatus,
      ...draftState(),
      copyMode: copy ? { ...copyPosition(), resumed: copy.resumed } : null,
      counts: { chars: countChars(doc.body), lines: layout.totalLines, pages: layout.totalPages },
      settings,
    };
  }

  // 起動。ふだんは白紙。同じタブの読み直しのときだけ、書いていた作文に戻る（K1）
  const tabDoc = reloaded ? store.load(store.recallTab()) : null;
  if (tabDoc) {
    doc = { ...blankDoc(), ...tabDoc };
    selection = { start: doc.body.length, end: doc.body.length };
    resumed = true;
    saveStatus = 'saved';
    resetHistory();
  } else store.rememberTab(null);
  beforeInput = { ...selection };
  render();

  return {
    attach,
    getState,
    getPage: (page) => getPageView(copy?.layout ?? layout, page),
    getPrintPages: (kind = 'final') => printPages(kind),
    createExport: (format) => exportDoc(doc, format, localDate(now())),
    resolveAnchor: (anchor) => resolveAnchor(layout, anchor),
    listDocs: () => store.list(),
    on(type, handler) {
      if (!handlers.has(type)) handlers.set(type, new Set());
      handlers.get(type).add(handler);
      return () => handlers.get(type).delete(handler);
    },
    dispatch,
  };
}

function localDate(ms) {
  const d = new Date(ms);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
}
