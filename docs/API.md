# sakubun-kun コア ⇄ UI API v1.3

2026-12-17 ／ Astraへの引き渡し用 ／ 設計書 v2 ＋ 凍結時の裁定に対応

v1.1までの文書と`sakubun-kun_API_v1.0.d.ts`は、この文書に置きかえる。

## 1. 使い方

```js
import { createCore } from './sync.js';

const core = createCore();
core.on('layout:changed', ({ changedLines }) => { /* 変わった行だけ描く */ });
core.on('caret:moved', ({ caret, anchorCell }) => {
  const target = anchorCell ?? caret;   // 角枠を付けるマス
});
core.attach(document.querySelector('textarea'));

const state = core.getState();          // 起動時の状態は、イベントではなくここから読む
await core.dispatch('text:wrapKagi');   // { ok: true } か { ok: false, reason }
```

## 2. 守ってほしいこと

1. **入力欄の値をUIから書きかえない。** 変えるときは命令を使う。
2. **印刷には必ず`getPrintPages()`を使う。** 画面の用紙には名前が出ていることがある。`Ctrl+P`で画面がそのまま印刷されないよう、印刷用CSSで`#print-root`以外を隠し、`beforeprint`で中身を作る。
3. **「」をいれるボタンは`pointerdown`で`preventDefault()`する。** 入力欄のフォーカスとキーボードを保つため。
4. `<textarea>`に`autocomplete="off"`を付ける。ブラウザが前の文章を自動で戻すのを防ぐため。
5. 題名欄の取り消しは、ブラウザ標準にまかせる。`history:undo`につながない。題名は「いれる」まで送られないため、つなぐと本文のほうが戻ってしまう。

## 3. 変更点

### 3.1 v1.1 → v1.2

| 種類 | 項目 | v1.1 | v1.2 | UIがすること |
|---|---|---|---|---|
| 型の追加 | `LineView.paragraphStart` | なし | 本文の段落の1行目だけ`true`。空の段落も`true`。題名・名前・空き行は`false` | `ひとマスあけ`の判定に使う |
| 型の追加 | `AppState.copyMode.resumed` | なし | 続きから開いた直後の判定。`copy:move`・`copy:goto`で`null` | `このあたりから`の判定に使える |
| 動作 | `copy:start`（`from: 'resume'`） | 開いただけで続き位置を上書き | 動かすまで上書きしない。`approximate`で閉じて開き直すと、また`approximate` | なし |
| 動作 | 清書の終了通知 | `view`が`'copy'`のまま届く | `copy:changed`（`active: false`）の時点で`view`は切替後、`copyMode`は`null` | なし |
| 動作 | `doc:create`・`doc:open` | 保存に失敗しても切り替え、作文が消えた | `{ ok: false, reason: 'storage' }`を返し、今の作文を残す | 失敗を受けて画面を切り替えない |
| 動作 | 「戻る」などでページが丸ごと復元されたとき | 前の作文と名前が出た | 保存して白紙に戻し、名前を消す。`view`は`'write'`になる | `doc:opened`で画面・題名欄・名前欄を`getState()`から作り直す |

- 命令とイベントの増減はない。
- 保存できない端末で「戻る」をしたときは、本文を残し、名前だけを消す。白紙に戻すと作文が失われるため。

**`ひとマスあけ`の判定**（改行した後のカーソル行を`line`とする）

```js
const opened = line.paragraphStart && (
  line.cells.length > 0 ? line.indent === 1          // 段落の途中で改行した
                        : state.caret.cell === 2     // 文末で改行した（空の段落は indent が 0）
);
```

会話文の2行目以降は`indent`が1でも`paragraphStart`が`false`なので、当てはまらない。

### 3.2 v1.2 → v1.2.1（型・イベント・命令の変更なし）

| 命令 | 場面 | v1.2 | v1.2.1 |
|---|---|---|---|
| `doc:delete` | 保存に失敗している、**編集中の作文**を消す | 消え、元に戻せない | `{ ok: false, reason: 'storage' }`。消さない |
| `doc:delete` | 保存に失敗しているとき、**ほかの作文**を消す | 消える | 消える。そのあと、編集中の作文をもう一度保存する |
| `data:clear-all` | 消去に失敗した | 画面の作文と設定まで初期化された | `reason: 'storage'`。画面の作文と設定を残し、名前だけ消す。`data:cleared`は出ない |

全消去に失敗したとき、消せた作文は元に戻らない。一覧は`listDocs()`で作り直す。

### 3.3 v1.2.1 → v1.3（命令を1つ追加。ほかの変更なし）

**`header:apply`**：題名・名前の行・名前をまとめて入れる。`{ title, nameRow, name? }`

| 場面 | 結果 |
|---|---|
| 名前が19マスを超える | `{ ok: false, reason: 'invalid' }`。題名も名前の行も変わらず、履歴・保存・イベントも0件 |
| 許可がない、または`nameRow: false`で`name`を渡す | `{ ok: false, reason: 'not-available' }`。何も変わらない |
| 題名と名前の行を同時に変える | 履歴は1件。「もどす」1回で両方戻る |
| 名前だけを変える | 紙にだけ出る。履歴にも保存にも残らない |
| `name`を省く | 今の名前のまま。`nameRow: false`なら名前は消える |

「だいと なまえ」の小窓では、この命令だけを使う。マス数はUIで数えない。`header:setTitle`・`header:setNameRow`・`header:setSessionName`はそのまま使える。

### 3.4 v1.0 → v1.1

| 変更 | 内容 |
|---|---|
| 題名・名前 | `settings.header.title`と`settings.header.name`を廃止。作文ごとの`doc.title`・`doc.nameRow`と、おとなの設定`settings.header.allowNameInput`に分けた |
| 追加した命令 | `header:setNameRow` |
| 追加したイベント | `header:changed`、`print:ready`、`export:ready`、`import:done` |
| 追加した関数 | `getPrintPages()`、`createExport()`。どちらも名前を含まない |
| `view:set` | `copy`を受け付けない。清書は`copy:start`で始める |
| 白紙・改行直後の`caret` | 次に字が入るマスを指す。自動の1マス下げがONなら**2マス目** |

### 3.5 題名と名前の行の組み合わせ（確定）

| 題名 | 名前の行 | 1行目 | 2行目 | 本文の始まり |
|---|---|---|---|---|
| なし | OFF | 本文 | 本文 | 1行目 |
| あり | OFF | 題名 | 本文 | 2行目 |
| なし | ON | 空ける | 名前の行 | 3行目 |
| あり | ON | 題名 | 名前の行 | 3行目 |

題名が17マスを超えると、題名が2行以上になり、その分だけ後ろへ下がる。

## 4. イベント一覧

| イベント | いつ |
|---|---|
| `layout:changed` | 表示が変わった（1フレームに1回まで） |
| `layout:page-added` / `layout:page-removed` | 枚が増えた・減った |
| `layout:hang` | 新しくぶら下げが起きた |
| `caret:moved` | カーソル・選択が動いた |
| `composition:changed` | 変換の開始・更新・終了 |
| `history:changed` | もどす・すすむの可否が変わった |
| `save:changed` | 保存の状態が変わった |
| `draft:changed` | 「つづきから」の候補が出た・閉じた |
| `header:changed` | 題名・名前の行・名前の許可が変わった |
| `copy:changed` | 清書の開始・移動・終了 |
| `settings:changed` | 設定が変わった |
| `doc:opened` / `doc:deleted` / `data:cleared` | 作文を開いた・消した・全消去した |
| `print:ready` / `export:ready` | 印刷・書き出しの中身を取り出せる |
| `import:done` / `import:failed` | 読み込めた・読み込めなかった |

## 5. 命令一覧

| 画面 | 命令 |
|---|---|
| 子ども | `text:wrapKagi`、`history:undo`、`history:redo`（キーだけ）、`doc:resumeDraft`、`header:apply`、`header:setTitle`、`header:setNameRow`、`header:setSessionName`、`copy:start`、`copy:move`、`copy:goto`、`copy:end`、`view:set`、`follow:set` |
| おとな | `settings:update`、`settings:reset`、`print:open`、`doc:create`、`doc:open`、`doc:delete`、`doc:restore`、`data:export`、`data:import`、`data:clear-all` |
| MVPでは無効 | `caret:set`、`paragraph:indent`（`disabled`を返す） |

## 6. 型定義（全文）

```ts
/**
 * sakubun-kun コア ⇄ UI API 型定義  v1.3
 * 2026-12-17 ／ 設計書 v2 ＋ 凍結時の裁定に対応 ／ 型だけで、実装は含まない
 *
 * 共通の決まり
 *  - page / line / cell は 1 始まり。line は「その枚の中の行」(1〜20)、cell は 1〜20。
 *  - offset は本文 (doc.body) の UTF-16 位置。textarea.selectionStart と同じ単位。
 *  - 受け取った値は読み取り専用。UI 側で組版し直さない。
 *  - イベントに、作文の文字・題名・名前は入れない。文字は getPage() だけから得る。
 */

// ───────────── 1. 設定 ─────────────

export interface LayoutSettings {
  autoIndent: boolean;                                   // 初期 true
  dialogueStart: 'top' | 'indent';                       // 初期 'top'
  dialogueContinuationIndent: 0 | 1;                     // 初期 1
  afterDialogue: 'auto' | 'top' | 'indent';              // 初期 'auto'（J4）
  joinKutenKakko: boolean;                               // 初期 true
  kinsoku: 'share' | 'outside' | 'push' | 'none';        // 初期 'share'（J3）
  kinsokuSmallKana: boolean;                             // 初期 false（J1）
  openBracketAtLineEnd: 'keep' | 'push';                 // 初期 'keep'
  numberStyle: 'kanji' | 'tcy' | 'asis';                 // 初期 'kanji'（J5）
  latinStyle: 'auto' | 'upright';                        // 初期 'auto'
}

export interface AppSettings extends LayoutSettings {
  header: { allowNameInput: boolean };                   // 初期 false。true で名前の行が ON のときだけ名前を入力できる
  live: boolean;                                         // 初期 true。false は変換の確定後に左へ反映
}

// ───────────── 2. 位置と範囲 ─────────────

/** before: 次の字が入る／この字の前  hang: ぶら下げの前  after: 20マス目まで埋まった段落の終わり */
export type CaretSide = 'before' | 'hang' | 'after';

/** カーソル（次に字が入る所） */
export interface CellPosition {
  readonly page: number;
  readonly line: number;
  readonly cell: number;
  readonly side: CaretSide;
}

/** 1行の中の連続したマス。選択が複数行なら配列になる */
export interface CellRange {
  readonly page: number;
  readonly line: number;
  readonly fromCell: number;
  readonly toCell: number;                               // この値のマスを含む
  readonly includesHang: boolean;
}

/**
 * カーソルの直前の字が入っているマス。角枠を付ける相手。
 * 折り返しただけの行頭では null にならず、前の行の 20 マス目を指す。
 */
export interface AnchorCell {
  readonly page: number;
  readonly line: number;
  readonly cell: number;
  readonly slot: 'cell' | 'hang';                        // hang: 20マス目にぶら下げた句読点など
  /** 同じまとまり（25 → 二十五 など）。行をまたぐと 2 要素以上 */
  readonly unit: readonly CellRange[];
}

// ───────────── 3. 組版結果（コア内部。UI は型を知るだけでよい） ─────────────

export type UnitKind = 'char' | 'pair' | 'num' | 'tcy' | 'rotated';

export interface CellUnit {
  readonly glyph: string;                                // 表示する文字。例 '二' '。」' 'He'
  readonly kind: UnitKind;
  readonly start: number;                                // 段落の先頭から数えた元の範囲
  readonly end: number;
  readonly composing: boolean;
  readonly groupStart?: number;                          // 漢数字のまとまり（25 → 二・十・五）
  readonly groupEnd?: number;
}

export interface LayoutLine {
  readonly indent: number;                               // 自動の空きマス数
  readonly cells: readonly CellUnit[];
  readonly hang: readonly CellUnit[];                    // 最大 2
  readonly look: string;                                 // 変わった行を探すための文字列
}

export interface ParagraphLayout {
  readonly key: string;                                  // キャッシュ用
  readonly isDialogue: boolean;
  readonly lines: readonly LayoutLine[];
  /** 長さ＝段落の文字数+1。値＝段落内の行×64 + (マス−1)×3 + (before:0 / hang:1 / after:2) */
  readonly pos: Uint32Array;
}

export interface HeaderLayout {
  readonly titleLines: number;                           // 題名が空で名前の行だけ ON のときは、空の 1 行
  readonly nameLines: 0 | 1;
  readonly totalLines: number;                           // 本文の前にある行数
  readonly lines: readonly LayoutLine[];
}

export interface DocumentLayout {
  readonly revision: number;                             // 組版のたびに +1
  readonly header: HeaderLayout;
  readonly paragraphs: readonly ParagraphLayout[];
  readonly offsets: Uint32Array;                         // 各段落の先頭の offset
  readonly firstLines: Uint32Array;                      // 各段落の先頭の通し行番号（0始まり、見出し込み）
  readonly hangStyle: 'share' | 'outside';
  readonly totalLines: number;                           // 見出し込み
  readonly totalPages: number;                           // 最小 1
}

// ───────────── 4. 1枚分の表示データ（左の紙・小図・清書・印刷で共用） ─────────────

export interface CellView {
  readonly cell: number;
  readonly glyph: string;                                // 自分で打った空白は '　'
  readonly kind: UnitKind;
  readonly composing: boolean;                           // 変換中の字
}

export interface LineView {
  readonly line: number;
  readonly region: 'title' | 'name' | 'body' | 'empty';  // empty: 文章の終わりより後ろ
  readonly paragraphStart: boolean;                      // 本文の段落の1行目。空の段落も true
  readonly indent: number;                               // 自動の空きマス数（題名・名前では 2 以上もある）
  readonly cells: readonly CellView[];                   // 字のあるマスだけ。空きマスは入らない
  readonly hang: readonly Omit<CellView, 'cell'>[];      // 20 マス目に重ねる、または欄外
  readonly anchor: LineAnchor | null;                    // region が 'empty' のとき null
}

export interface PageView {
  readonly revision: number;
  readonly page: number;
  readonly totalPages: number;
  readonly hangStyle: 'share' | 'outside';
  readonly lines: readonly LineView[];                   // 必ず 20 行。[0] が 1 行目（右端）
  /**
   * 20×20 の文字有無。長さ 400、添字 = (line−1)×20 + (cell−1)。1:字がある 0:空き。
   * 自動の字下げ・自分で打った空白・空けてある題名・名前の行は 0。ぶら下げは 20 マス目の 1 に含まれる。
   */
  readonly occupiedMask: Uint8Array;
  /** 最後に字があるマス。1 字もない枚は null。途中の空行は数えない */
  readonly lastUsedCell: { readonly line: number; readonly cell: number } | null;
}

// ───────────── 5. 清書の続き位置 ─────────────

/** 行番号ではなく文章の場所で覚える。編集や設定変更で行がずれても戻れる */
export interface LineAnchor {
  readonly region: 'title' | 'name' | 'body';
  readonly offset: number;                               // その行の最初の字。name では常に 0
  readonly before: string;                               // 直前 8 字まで。name では常に ''
  readonly after: string;                                // 直後 16 字まで。name では常に ''
}

export interface ResolvedAnchor {
  readonly page: number;
  readonly line: number;
  /**
   * exact: 場所も前後の字も同じ  moved: 文章の中で移動していたが見つかった
   * approximate: 見つからず近い場所を返した（UI は「このあたり」と扱う）
   */
  readonly status: 'exact' | 'moved' | 'approximate';
}

// ───────────── 6. 保存する作文 ─────────────

/** A34 と形式をそろえる。名前の項目は作らない（J2） */
export interface StoredDoc {
  schema: 1;
  id: string;
  rev: number;
  createdAt: string;                                     // ISO 8601
  updatedAt: string;
  title: string;
  nameRow: boolean;                                      // 名前の行を空けるか。初期 false
  body: string;
  copyAnchor?: LineAnchor;                               // region:'name' でも名前の字は入らない
}

/** 一覧や復元候補に使う。本文も題名も含まない */
export interface DocSummary {
  readonly id: string;
  readonly updatedAt: string;
  readonly charCount: number;
}

// ───────────── 7. 状態 ─────────────

export interface AppState {
  readonly view: 'write' | 'copy' | 'otona';
  readonly doc: { readonly id: string | null; readonly title: string; readonly nameRow: boolean; readonly body: string };
  readonly sessionName: string;                          // メモリ上だけ。保存・書き出し・記録は禁止
  readonly totalPages: number;
  readonly caret: CellPosition;
  readonly anchorCell: AnchorCell | null;
  readonly selection: readonly CellRange[];
  readonly composition: { readonly active: boolean; readonly ranges: readonly CellRange[] };
  readonly followCaret: boolean;
  readonly history: { readonly canUndo: boolean; readonly canRedo: boolean };
  readonly save: 'idle' | 'pending' | 'saved' | 'failed';
  readonly hasDraft: boolean;
  readonly draftInfo: DocSummary | null;                 // hasDraft=false なら null
  readonly copyMode: {
    readonly page: number;
    readonly line: number;
    readonly resumed: ResolvedAnchor['status'] | null;   // 続きから開いた直後だけ。動かすと null
  } | null;
  readonly counts: { readonly chars: number; readonly lines: number; readonly pages: number };
  readonly settings: Readonly<AppSettings>;
}

export type PrintKind = 'final' | 'guide' | 'blank';
export type ExportFormat = 'txt' | 'json';

/** 名前は決して含まない */
export interface ExportFile {
  readonly filename: string;
  readonly mimeType: string;
  readonly text: string;
}

// ───────────── 8. コア → UI イベント ─────────────

export interface CoreEvents {
  /** 1フレームに1回まで。changedLines の行だけ描き直せばよい */
  'layout:changed': {
    revision: number;
    changedLines: readonly { page: number; line: number }[];
    totalPages: number;
  };
  'layout:page-added': { page: number };
  'layout:page-removed': { page: number };
  'layout:hang': { page: number; line: number };
  /** layout:changed の後に届く。anchorCell が null なら caret に角枠を付ける */
  'caret:moved': {
    revision: number;
    caret: CellPosition;
    anchorCell: AnchorCell | null;
    selection: readonly CellRange[];
    cause: 'input' | 'navigation' | 'command';
  };
  'composition:changed': { active: boolean; ranges: readonly CellRange[] };
  'history:changed': { canUndo: boolean; canRedo: boolean };
  'save:changed': { status: AppState['save']; reason?: 'quota' | 'blocked' | 'conflict' };
  'draft:changed': { hasDraft: boolean; draftInfo: DocSummary | null };
  'copy:changed': {
    active: boolean;
    page: number;
    line: number;
    resumed: ResolvedAnchor['status'] | null;            // 始めから開いたときは null
  };
  'settings:changed': { settings: Readonly<AppSettings> };
  /** 題名か名前の行が、もどす・作文の切替で変わった。値は getState() から読む */
  'header:changed': { nameRow: boolean; nameInputAllowed: boolean };
  'doc:opened': { id: string | null };                   // null は白紙
  'doc:deleted': { id: string; undoUntil: string };
  'data:cleared': Record<string, never>;
  'print:ready': { kind: PrintKind; totalPages: number };  // 受けたら getPrintPages(kind) を描いて印刷する
  'export:ready': { format: ExportFormat };              // 受けたら createExport(format) をファイルにする
  'import:done': { id: string };
  'import:failed': { reason: 'size' | 'format' | 'encoding' };
}

// ───────────── 9. UI → コア 命令 ─────────────

/** 子ども画面の MVP で使う命令 */
export interface ChildCommands {
  'text:wrapKagi': void;                                 // 「」をいれる
  'history:undo': void;
  'history:redo': void;                                  // ボタンは出さない。キー操作だけ
  'doc:resumeDraft': void;
  'copy:start': { from: 'resume' | 'beginning' };
  'copy:move': { by: 1 | -1 };
  'copy:goto': { page: number; line: number };
  'copy:end': void;
  'view:set': { view: 'write' | 'otona' };               // 清書へは copy:start を使う
  'follow:set': { follow: boolean };
  /** 「どうぐ → だいと なまえ」で使う */
  'header:apply': { title: string; nameRow: boolean; name?: string };  // まとめて入れる。だめなら何も変えない
  'header:setTitle': { title: string };                  // 題名欄の変換が確定してから送る
  'header:setNameRow': { on: boolean };                  // OFF にすると名前も消える
  'header:setSessionName': { name: string };             // 許可と名前の行の両方が ON のときだけ。19 マスまで
}

/** おとなの画面 (#/otona) だけで使う命令 */
export interface AdultCommands {
  'settings:update': { patch: Partial<AppSettings> };
  'settings:reset': void;
  'print:open': { kind: PrintKind };
  'doc:create': void;
  'doc:open': { id: string };
  'doc:delete': { id: string };
  'doc:restore': { id: string };
  'data:export': { format: ExportFormat };
  'data:import': { file: File };
  'data:clear-all': void;
}

/**
 * コアには残すが MVP では UI から呼ばない。呼ぶと { ok:false, reason:'disabled' }。
 *  caret:set        … 左の紙は見る専用
 *  paragraph:indent … 1マス下げる／上げる
 */
export interface DisabledInMvp {
  'caret:set': { position: CellPosition };
  'paragraph:indent': { mode: 'down' | 'up' };
}

export type Commands = ChildCommands & AdultCommands & DisabledInMvp;

export type CommandResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: 'disabled' | 'not-available' | 'storage' | 'invalid';
    };

// ───────────── 10. コア本体 ─────────────

export interface SakubunCore {
  /** 右の入力欄をつなぐ。戻り値を呼ぶと外れる。入力・変換・カーソルの監視はコアが行う */
  attach(input: HTMLTextAreaElement): () => void;
  getState(): AppState;
  getPage(page: number): PageView;                       // 範囲外は RangeError
  /** 印刷・PDF 用。sessionName があっても、名前の行は必ず空く */
  getPrintPages(kind?: PrintKind): readonly PageView[];
  createExport(format: ExportFormat): ExportFile;
  resolveAnchor(anchor: LineAnchor): ResolvedAnchor;
  listDocs(): readonly DocSummary[];                     // おとなの画面用
  on<K extends keyof CoreEvents>(type: K, handler: (e: CoreEvents[K]) => void): () => void;
  dispatch<K extends keyof Commands>(
    type: K,
    ...payload: Commands[K] extends void ? [] : [Commands[K]]
  ): Promise<CommandResult>;
}

export declare function createCore(): SakubunCore;       // import { createCore } from './sync.js'
```
