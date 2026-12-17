import {layoutDocument,getPageView} from './layout.js';
import { createCore } from './sync.js';

const core = createCore();
const $ = id => document.getElementById(id);
const body = $('body');
const state = core.getState;
const make = (tag, cls = '', text = '') => {
  const el = document.createElement(tag);
  el.className = cls;
  el.textContent = text;
  return el;
};
const focusBody = () => body.focus({preventScroll:true});
let shownPage = 1, pageView, failed = false, dirty = new Set(), full = true;
let previewLines, activeLine, previousTarget, fontSize = 24;
const thumbnails = new Map();

function sheet(root) {
  root.replaceChildren();
  root.className = 'sheet';
  const lines = [];
  for (let i = 0; i < 20; i++) {
    if (i === 10) root.append(make('div','fold'));
    const col = make('div','line');
    for (let c = 0; c < 20; c++) col.append(make('div','cell'));
    root.append(col);
    lines.push(col);
  }
  return lines;
}

// CellView の座標にだけ字を置く。空き・禁則・数字はすべてコアが決める。
function paintLine(col, row, style) {
  col.classList.toggle('nameRow',row.region==='name');
  const cells = col.children;
  for (let i = 0; i < 20; i++) {
    const box = cells[i];
    box.replaceChildren();
    box.className = i < row.indent && row.region === 'body' ? 'cell indent' : 'cell';
  }
  for (const item of row.cells) {
    const box = cells[item.cell-1];
    box.append(make('span','glyph '+item.kind,item.glyph));
    if (item.composing) box.classList.add('composing');
  }
  if (row.hang.length) {
    const last = cells[19];
    last.classList.add(style);
    const hang = make('span',row.hang.length > 1 ? 'hang multi' : 'hang');
    for (const item of row.hang) {
      hang.append(make('span',item.kind,item.glyph));
      if (item.composing) last.classList.add('composing');
    }
    last.append(hang);
  }
}

function fill(root, page) {
  const lines = sheet(root);
  for (const row of page.lines) paintLine(lines[row.line-1], row, page.hangStyle);
  return lines;
}

function decorate(s, target) {
  const root = $('sheet');
  root.querySelectorAll('.mark').forEach(el => el.remove());
  root.querySelectorAll('.current,.selected,.ime').forEach(el => el.classList.remove('current','selected','ime'));
  const inPage = r => r.page === shownPage;
  activeLine = inPage(target) ? target.line : null;
  if (activeLine) previewLines[activeLine-1].classList.add('current');
  for (const [ranges,cls] of [[s.selection,'selected'],[s.composition.ranges,'ime']]) {
    for (const r of ranges.filter(inPage)) {
      const col = previewLines[r.line-1];
      for (let i=r.fromCell; i<=r.toCell; i++) col.children[i-1].classList.add(cls);
    }
  }
  const unit = s.anchorCell?.unit ?? [{...target,fromCell:target.cell,toCell:target.cell}];
  unit.forEach((r,i) => {
    if (!inPage(r)) return;
    const mark = make('div',r.fromCell===r.toCell && unit.length===1?'mark single':'mark');
    if (i) mark.classList.add('continued');
    if (i < unit.length-1) mark.classList.add('more');
    mark.style.top = 'calc(var(--u) * '+(r.fromCell-1)+')';
    mark.style.height = 'calc(var(--u) * '+(r.toCell-r.fromCell+1)+')';
    previewLines[r.line-1].append(mark);
  });
  const zoom = $('zoom');
  zoom.replaceChildren();
  if (activeLine) zoom.append(previewLines[activeLine-1].cloneNode(true));
  zoom.hidden = !activeLine || !small;
  centerZoom(target);
}

function centerZoom(target) {
  const zoom = $('zoom');
  if (!zoom.hidden) zoom.scrollTop = (target.cell-.5)*20 + 16 - zoom.clientHeight/2;
}

function mini(canvas, page) {
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0,0,80,80);
  ctx.fillStyle = '#c5d6ce';
  ctx.fillRect(39,0,2,80);
  ctx.fillStyle = '#00675e';
  page.occupiedMask.forEach((used,i) => {
    if (used) ctx.fillRect((19-Math.floor(i/20))*4,(i%20)*4,3,4);
  });
  const end = page.lastUsedCell;
  if (end) {
    ctx.fillStyle = '#9e4a22';
    ctx.fillRect((20-end.line)*4,end.cell*4-3,4,3);
  }
}

function updateTabs(s, target, pages) {
  const tabs = $('tabs');
  const single = s.totalPages === 1;
  if (single !== (tabs.firstChild?.tagName === 'SPAN')) {
    tabs.replaceChildren();
    thumbnails.clear();
  }
  while (tabs.childElementCount > s.totalPages) {
    thumbnails.delete(tabs.childElementCount);
    tabs.lastChild.remove();
  }
  const linked = new Set(s.anchorCell?.unit.map(r => r.page));
  for (let n=1;n<=s.totalPages;n++) {
    let tab = thumbnails.get(n);
    if (!tab) {
      tab = make(single?'span':'button');
      const canvas = make('canvas');
      canvas.width = canvas.height = 80;
      canvas.setAttribute('aria-hidden','true');
      tab.append(canvas,document.createTextNode(n+'まいめ'));
      if (!single) {
        tab.onclick = () => visit(n);
        tab.onkeydown = e => {
          const next = n + (e.key==='ArrowLeft'?1:e.key==='ArrowRight'?-1:0);
          if (next!==n && thumbnails.has(next)) {
            e.preventDefault();
            thumbnails.get(next).focus();
            visit(next);
          }
        };
      }
      tabs.append(tab);
      thumbnails.set(n,tab);
      pages.add(n);
    }
    if (pages.has(n)) {
      const page = n===shownPage?pageView:core.getPage(n);
      mini(tab.firstChild,page);
      tab.dataset.end = page.lastUsedCell?.line ?? '';
    }
    const current = n===shownPage;
    if (!single) {
      tab.setAttribute('aria-pressed',String(current));
      tab.tabIndex = current ? 0 : -1;
    }
    tab.classList.toggle('linked',linked.has(n) && !current);
    tab.classList.toggle('writing',n===target.page && !current);
    tab.setAttribute('aria-label',n+'まいめ'+(tab.dataset.end?'、みぎから'+tab.dataset.end+'ぎょうめまで':''));
  }
  if (previousTarget!==shownPage) {
    thumbnails.get(shownPage)?.scrollIntoView({block:'nearest',inline:'nearest'});
    if (previousTarget) $('notice').textContent=shownPage+'まいめ';
    previousTarget=shownPage;
  }
}

async function visit(n) {
  await core.dispatch('follow:set',{follow:n===(state().anchorCell??state().caret).page});
  shownPage=n;
  render();
}

function controls(s) {
  $('chars').textContent=s.counts.chars;
  $('undo').disabled=!s.history.canUndo || s.composition.active;
  $('resume').hidden=!s.hasDraft;
  $('copy').disabled=failed || s.composition.active || (!s.counts.chars && !s.doc.title.trim());
  $('follow').hidden=s.followCaret;
  if (s.doc.body) body.removeAttribute('placeholder');
}

function errorPaper() {
  failed=true;
  full=true;
  $('sheet').hidden=$('zoom').hidden=$('hint').hidden=true;
  $('retry').hidden=false;
  $('copy').disabled=true;
  $('tabs').replaceChildren();
  thumbnails.clear();
  $('notice').textContent='かみがとまりました';
}

function render() {
  if (failed) return;
  try {
    const s=state();
    controls(s);
    if (s.view!=='write') return;
    const target=s.anchorCell??s.caret;
    if (s.followCaret) shownPage=target.page;
    if (shownPage>s.totalPages) shownPage=s.totalPages;
    const pages=new Set([...dirty].map(r=>r.page));
    const replace=full || pageView?.page!==shownPage;
    if (replace || pages.has(shownPage)) {
      pageView=core.getPage(shownPage);
      if (replace) previewLines=fill($('sheet'),pageView);
      else for (const r of dirty) {
        if (r.page===shownPage) paintLine(previewLines[r.line-1],pageView.lines[r.line-1],pageView.hangStyle);
      }
    }
    if (full) { thumbnails.clear(); $('tabs').replaceChildren(); }
    decorate(s,target);
    updateTabs(s,target,pages);
    dirty.clear();
    full=false;
    const line = pageView.lines[s.caret.line-1];
    const opened = line.paragraphStart && (
      line.cells.length > 0 ? line.indent === 1 : s.caret.cell === 2
    );
    if (discover && s.caret.page===shownPage && opened) {
      $('hint').hidden=false;
      named=true;
    }
    discover=false;
  } catch { errorPaper(); }
}

let small=false;
function fit() {
  const vv=window.visualViewport;
  document.documentElement.style.setProperty('--vh',(vv?.height??innerHeight)+'px');
  const low=(vv?.height??innerHeight)<520;
  document.documentElement.classList.toggle('low',low);
  const dest=low?$('toolsDialog').firstElementChild:$('bar');
  if ($('undo').parentElement!==dest) dest.prepend($('undo'),$('wrap'));
  if (!$('desk').hidden) thumbnails.get(shownPage)?.scrollIntoView({block:'nearest',inline:'nearest'});
  for (const [stage,paper] of [['stage','sheet'],['copyStage','copySheet']]) {
    const area=$(stage);
    if (!area.clientWidth) continue;
    const size=Math.floor((Math.min(area.clientHeight,area.clientWidth)-(stage==='copyStage'?32:0))/22);
    if (stage==='copyStage') rulerSize();
    let u=size;
    if (stage==='stage') {
      small=size<18;
      $('zoom').hidden=!small || !activeLine || failed;
      if (!$('zoom').hidden) {
        u=Math.min(size,Math.floor((area.clientWidth-40)/22));
        centerZoom(state().anchorCell??state().caret);
      }
    }
    $(paper).style.setProperty('--u',Math.max(1,u)+'px');
  }
}
const resize=new ResizeObserver(fit);
resize.observe($('stage'));
resize.observe($('copyStage'));
window.visualViewport?.addEventListener('resize',fit);
window.addEventListener('resize',fit);

let named=false, discover=false, removedAt=-1;
body.addEventListener('beforeinput',e=>{
  if (e.isComposing || named) return;
  const pos=body.selectionStart;
  if (e.inputType==='deleteContentBackward' && body.value[pos-1]==='\n') removedAt=pos-1;
  else {
    discover=removedAt===pos && ['insertLineBreak','insertParagraph'].includes(e.inputType);
    removedAt=-1;
  }
});
function dismiss() { $('hint').hidden=$('approx').hidden=true; }
for (const type of ['pointerdown','keydown','beforeinput']) document.addEventListener(type,dismiss,true);
$('hint').onclick=()=>{dismiss();focusBody();};
$('retry').onclick=()=>{
  failed=false;
  $('sheet').hidden=false;
  $('retry').hidden=true;
  dirty.clear();
  render();
  fit();
  focusBody();
};
$('follow').onclick=async()=>{
  await core.dispatch('follow:set',{follow:true});
  render();
  focusBody();
};
for (const [id,command] of [['undo','history:undo'],['wrap','text:wrapKagi'],['resume','doc:resumeDraft']]) {
  $(id).onpointerdown=e=>e.preventDefault();
  $(id).onclick=async()=>{
    if ($('toolsDialog').open) $('toolsDialog').close();
    const result = await core.dispatch(command);
    if (result.ok) focusBody();
  };
}
$('toolsOpen').onclick=()=>$('toolsDialog').showModal();
$('closeTools').onclick=()=>$('toolsDialog').close();
function sizeBy(by) {
  fontSize=Math.max(20,Math.min(32,fontSize+by));
  body.style.setProperty('--fs',fontSize+'px');
  $('bigger').disabled=fontSize===32;
  $('smaller').disabled=fontSize===20;
}
$('bigger').onclick=()=>sizeBy(4);
$('smaller').onclick=()=>sizeBy(-4);

const header=$('headerDialog'), title=$('titleField'), row=$('row');
function nameField() {
  $('nameSlot').replaceChildren();
  if (!header.open || !row.checked || !state().settings.header.allowNameInput) return;
  const label=make('label','','なまえ');
  const input=title.cloneNode(false);
  input.id='temporary';
  input.removeAttribute('autofocus');
  input.value=state().sessionName;

  input.oninput=()=>input.removeAttribute('aria-invalid');
  input.oncopy=input.oncut=input.ondragstart=e=>e.preventDefault();
  label.append(input);
  $('nameSlot').append(label);
}
row.onchange=nameField;
$('headerOpen').onclick=()=>{
  $('toolsDialog').close();
  title.value=state().doc.title;
  row.checked=state().doc.nameRow;
  header.showModal();
  nameField();
  title.focus();
};
$('cancel').onclick=()=>header.close();
function resetHeader(s) {
  composing=false;
  const old=$('temporary');
  if (old) old.value='';
  $('nameSlot').replaceChildren();
  title.value=s.doc.title;
  row.checked=s.doc.nameRow;
  if (header.open) nameField();
}
header.onclose=()=>{
  if (header.open) return;
  const s=state();
  resetHeader(s);
  if (s.view==='write') focusBody();
};
let composing=false;
header.addEventListener('compositionstart',()=>composing=true);
header.addEventListener('compositionend',()=>composing=false);
header.querySelector('form').onsubmit=async e=>{
  e.preventDefault();
  if (composing) return;
  const input=$('temporary');
  const result=await core.dispatch('header:apply',{title:title.value,nameRow:row.checked,name:input?.value});
  if (!result.ok) {
    input?.setAttribute('aria-invalid','true');
    input?.focus();
    return;
  }
  header.close();
};

// 清書の行位置と再開判定はコアが管理する。
let zoomLevel=0, lock=null, requesting=false;
async function wake() {
  const wanted=()=>!document.hidden && state().view==='copy';
  if (!wanted()) {
    const old=lock;
    lock=null;
    if (old) await old.release().catch(()=>{});
    return;
  }
  if (!navigator.wakeLock || lock || requesting) return;
  requesting=true;
  try {
    const handle=await navigator.wakeLock.request('screen');
    if (!wanted()) await handle.release();
    else {
      lock=handle;
      handle.addEventListener('release',()=>{if (lock===handle) lock=null;});
    }
  } catch { /* 省電力・非対応時もそのまま清書できる */ }
  finally { requesting=false; }
}
document.addEventListener('visibilitychange',wake);

function numbers(lines,guide=false) {
  lines.forEach((col,i)=>{
    col.dataset.line=i+1;
    for (let n=1;n<=20;n++) {
      if (guide || (i===0 && n%5===0)) col.children[n-1].dataset.cell=n;
    }
  });
}
function rulerSize() {
  const h=$('lineScroll').clientHeight;
  const base=Math.max(28,Math.min(40,Math.floor((h-16)/21)));
  $('ruler').style.setProperty('--u',[base,48,66][zoomLevel]+'px');
  $('minus').disabled=zoomLevel===0;
  $('plus').disabled=zoomLevel===2;
}
function drawCopy({page,line,resumed}) {
  const view=core.getPage(page);
  const row=view.lines[line-1];
  $('approx').hidden=resumed!=='approximate';
  $('position').textContent=page+'まいめ　'+line+'ぎょうめ';
  const lines=fill($('copySheet'),view);
  numbers(lines);
  const active=lines[line-1];
  active.classList.add('current');
  const col=active.cloneNode(true);
  col.removeAttribute('data-line');
  const samples=$('details');
  samples.replaceChildren();
  for (let n=1;n<=20;n++) {
    const cell=col.children[n-1];
    cell.dataset.cell=n;
    if (cell.querySelector('.pair,.hang,.tcy,.rotated')) {
      const detail=make('div','closeup');
      detail.append(make('b','',String(n)),cell.cloneNode(true));
      samples.append(detail);
    }
  }
  $('ruler').replaceChildren(col);
  $('lineScroll').scrollTop=samples.scrollTop=samples.scrollLeft=0;
  rulerSize();
  $('prev').disabled=page===1 && line===1;
  $('next').disabled=page===view.totalPages && (line===20 || view.lines[line].region==='empty');
}
core.on('copy:changed',e=>{
  if (e.active) drawCopy(e);
  else {
    $('approx').hidden=true;
    for (const id of ['copySheet','ruler','details']) $(id).replaceChildren();
    if ($('linePicker').open) $('linePicker').close();
  }
  wake();
});
function move(by) { return core.dispatch('copy:move',{by}); }
$('next').onclick=()=>move(1);
$('prev').onclick=()=>move(-1);
document.addEventListener('keydown',e=>{
  if (state().view!=='copy' || $('linePicker').open || e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
  if (!['ArrowLeft','ArrowRight',' '].includes(e.key)) return;
  if (e.key===' ' && e.target.closest('button')) return;
  e.preventDefault();
  if (!e.repeat) move(e.key==='ArrowRight'?-1:1);
});
for (const [id,by] of [['minus',-1],['plus',1]]) $(id).onclick=()=>{
  const scroll=$('lineScroll');
  const before=$('ruler').offsetHeight;
  const fraction=scroll.scrollTop/Math.max(1,before);
  zoomLevel=Math.min(2,Math.max(0,zoomLevel+by));
  rulerSize();
  scroll.scrollTop=fraction*$('ruler').offsetHeight;
};
for (const id of ['prev','minus','plus']) $(id).addEventListener('click',e=>{
  if (e.detail) $('lineScroll').focus({preventScroll:true});
});
function pick(page) {
  const selected=state().copyMode;
  const view=core.getPage(page);
  $('pickPages').replaceChildren();
  $('pickLines').replaceChildren();
  for (let p=1;p<=view.totalPages;p++) {
    const button=make('button',p===page?'primary':'',p+'まいめ');
    button.onclick=()=>pick(p);
    $('pickPages').append(button);
  }
  for (const row of view.lines) {
    const btn=make('button',selected.page===page && selected.line===row.line?'primary':'',String(row.line));
    btn.setAttribute('aria-label',row.line+'ぎょうめ');
    btn.disabled=row.region==='empty';
    btn.onclick=async()=>{
      const result=await core.dispatch('copy:goto',{page,line:row.line});
      if (result.ok) { $('linePicker').close(); $('lineScroll').focus({preventScroll:true}); }
    };
    $('pickLines').append(btn);
  }
}
$('chooseLine').onclick=()=>{pick(state().copyMode.page);$('linePicker').showModal();};
$('closePick').onclick=()=>$('linePicker').close();

function switchScreen() {
  finishPrint();
  const s=state();
  $('desk').hidden=s.view!=='write';
  $('reading').hidden=s.view!=='copy';
  $('adults').hidden=s.view!=='otona';
  if (s.view==='write') {
    full=true;
    render();
    focusBody();
  } else if (s.view==='copy') {
    $('approx').hidden=s.copyMode.resumed!=='approximate';
    $('lineScroll').focus({preventScroll:true});
    rulerSize();
  } else {
    // 設定変更中、直前の一時名が非表示の紙に残らないようにする。
    $('sheet').replaceChildren();
    $('zoom').replaceChildren();
    pageView=null;
    previewLines=[];
    full=true;
    adultScreen();
    document.querySelector('#adults .back').focus({preventScroll:true});
  }
  fit();
}
$('copy').onclick=async()=>{
  if ((await core.dispatch('copy:start',{from:'resume'})).ok) switchScreen();
};
// 作文の切替は成功した時だけ編集画面へ。保存失敗時は元の画面・本文を保つ。
let openingDocument=false;
export async function openDocument(command, payload) {
  if (command!=='doc:open' && command!=='doc:create') return {ok:false,reason:'invalid'};
  let result;
  openingDocument=true;
  try { result=await core.dispatch(command,payload); }
  finally { openingDocument=false; }
  if (!result.ok) return result;
  if (location.hash==='#/otona') history.replaceState(null,'',location.pathname+location.search);
  await route();
  return result;
}
async function route() {
  const result=await core.dispatch('view:set',{view:location.hash==='#/otona'?'otona':'write'});
  if (result.ok) switchScreen();
}
window.addEventListener('hashchange',route);
for (const button of document.querySelectorAll('.back')) button.onclick=async()=>{
  if (state().view==='copy') {
    await core.dispatch('copy:end');
    switchScreen();
  } else {
    history.replaceState(null,'',location.pathname+location.search);
    route();
  }
};

// 直接印刷とおとな画面からの印刷で同じ安全なデータ経路を使う。
let printKind='final';
function printPages() {
  const root=$('print-root');
  root.replaceChildren();
  for (const page of core.getPrintPages(printKind)) {
    const side=make('div','printPage');
    const paper=make('div');
    const lines=fill(paper,page);
    if (printKind==='guide') numbers(lines,true);
    side.append(paper);
    root.append(side);
  }
}
function finishPrint() {
  $('print-root').replaceChildren();
  printKind='final';
}
core.on('print:ready',({kind})=>{
  printKind=kind;
  printPages();
  try { window.print(); } catch { finishPrint(); message('印刷画面を開けませんでした。'); }
});
window.addEventListener('beforeprint',()=>{
  printPages();
  // 次の直接印刷に今回の種類を引き継がない。印刷用DOMは残す。
  printKind='final';
});
window.addEventListener('afterprint',finishPrint);
for (const btn of document.querySelectorAll('[data-print]')) {
  btn.onclick=()=>core.dispatch('print:open',{kind:btn.dataset.print});
}

function download({text,mimeType,filename}) {
  const url=URL.createObjectURL(new Blob([text],{type:mimeType}));
  const a=document.createElement('a');
  a.href=url;
  a.download=filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),60000);
}
core.on('export:ready',({format})=>download(core.createExport(format)));
for (const btn of document.querySelectorAll('[data-export]')) {
  btn.onclick=()=>core.dispatch('data:export',{format:btn.dataset.export});
}
$('rescue').onclick=()=>download(core.createExport('txt'));
let saveFailed=false;
function showSave(status) {
  if (status==='failed') saveFailed=true;
  if (status==='saved' || status==='idle') saveFailed=false;
  $('saveWarning').hidden=!saveFailed;
  document.documentElement.classList.toggle('unsaved',saveFailed);
}
core.on('save:changed',({status})=>{
  showSave(status);
  if (state().view==='otona' && status==='saved') docs();
});
// 見本は固定文のみ。行末の例は末尾3マスと次行の頭を抜き出す。
const bool=[[true,'する'],[false,'しない']];
const start=[['top','一番上'],['indent','１マス空ける']];
const long='あ'.repeat(19), fill18='あ'.repeat(18);
const rules=[
  ['autoIndent','段落の初めを１マス空ける',bool,'春です。'],
  ['dialogueStart','会話の始まり',start,'「はい。」'],
  ['dialogueContinuationIndent','会話が次の行に続くとき',[[0,'一番上'],[1,'１マス空ける']],'「'+long+'またね。」','next'],
  ['afterDialogue','会話の後の段落',[['auto','文に合わせる'],...start],'「はい。」\nと言った。\n「はい。」\n空は青い。','after'],
  ['joinKutenKakko','句点と閉じかぎを一緒にする',bool,'「春。」'],
  ['kinsoku','行末の次の句読点',[['share','同じマス'],['outside','欄外'],['push','前の字と次行へ'],['none','次行へ']],fill18+'た。春','end'],
  ['kinsokuSmallKana','小さい「っ」なども行頭で調整',bool,fill18+'かって','end'],
  ['openBracketAtLineEnd','行末の開きかぎ',[['keep','そのまま'],['push','次行へ']],fill18+'「空」','end'],
  ['numberStyle','数字の書き方',[['kanji','漢数字'],['tcy','２桁を横並び'],['asis','１桁ずつ']],'25日'],
  ['latinStyle','英字の向き',[['auto','語に合わせる'],['upright','１字ずつ立てる']],'Blue'],
  ['live','変換中も紙に映す',bool,'春の空','live'],
  ['allowNameInput','名前の入力を許す',[[true,'許す'],[false,'許さない']],'森','name']
];
function example(root,settings,text,type) {
  const bodyText=!settings.autoIndent && type==='end'?'あ'+text:text;
  const input={body:bodyText};
  if (type==='live') {
    if (settings.live) input.composing={start:1,end:3};
    else input.body='春';
  }
  if (type==='name') Object.assign(input,{nameRow:true,name:settings.header.allowNameInput?'見本':''});
  const view=getPageView(layoutDocument(input,settings),1);
  const cuts=type==='two'?[[0,0,5],[1,0,5]]:type==='end'?[[0,17,20],[1,0,3]]:
    type==='after'?[[1,0,5],[3,0,5]]:type==='name'?[[1,15,20]]:
    [[type==='next'?1:0,0,5]];
  root.replaceChildren();
  for (const [i,first,end] of cuts) {
    const row=view.lines[i];
    const col=make('div','line');
    for (let n=0;n<20;n++) col.append(make('div','cell'));
    paintLine(col,row,view.hangStyle);
    col.replaceChildren(...Array.from(col.children).slice(first,end));
    root.append(col);
  }
}
const settingRows=[];
function buildSettings() {
  for (const [key,label,options,text,type] of rules) {
    const section=make('section','rule');
    const controls=make('div','choices');
    const sample=make('div','sample');
    const heading=make('h4','',label+(type==='live'||type==='name'?'':' ★'));
    const optionsBox=make('div');
    optionsBox.append(heading,controls);
    section.append(optionsBox,sample);
    $('settings').append(section);
    controls.role='group';
    controls.setAttribute('aria-label',label);
    for (const [value,word] of options) {
      const btn=make('button','',word);
      btn.onclick=async()=>{
        const patch=key==='allowNameInput'?{header:{allowNameInput:value}}:{[key]:value};
        const result=await core.dispatch('settings:update',{patch});
        message(result.ok?'':'設定を保存できませんでした。');
      };
      controls.append(btn);
    }
    settingRows.push({key,options,controls,sample,text,type});
  }
  for (const [caption,text] of [['段落は右から左へ','春。\n花。'],['「25日」の書き方 ★','25日'],['会話の終わり ★','「春。」']]) {
    const item=make('div','example');
    item.append(make('span','',caption),make('div','sample'));
    item.dataset.text=text;
    $('examples').append(item);
  }
}
function settingsView(settings) {
  for (const {key,options,controls,sample,text,type} of settingRows) {
    const v=key==='allowNameInput'?settings.header.allowNameInput:settings[key];
    options.forEach(([value],i)=>controls.children[i].setAttribute('aria-pressed',String(value===v)));
    example(sample,settings,text,type);
  }
  for (const item of $('examples').children) {
    example(item.lastChild,settings,item.dataset.text,item.dataset.text.includes('\n')?'two':'');
  }
}
core.on('settings:changed',({settings})=>{
  if (!settings.header.allowNameInput) {
    if ($('temporary')) $('temporary').value='';
    $('nameSlot').replaceChildren();
  }
  if (settingRows.length) settingsView(settings);
});
$('defaults').onclick=async()=>{
  const result=await core.dispatch('settings:reset');
  message(result.ok?'初期設定に戻しました。':'初期設定を保存できませんでした。');
};
function message(text) { $('adultNote').textContent=text; }
function dataNote(text) { $('dataNote').textContent=text; }
const reasonText={
  storage:'端末に保存できません。今の作文を書き出してから空き容量をご確認ください。',
  'not-available':'対象の作文が見つからないか、操作できる時間を過ぎました。',
  invalid:'データを確認してください。'
};
async function changeDoc(command,payload) {
  const result=await openDocument(command,payload);
  if (!result.ok) dataNote(reasonText[result.reason]||'作文を開けませんでした。');
}
$('newDoc').onclick=()=>changeDoc('doc:create');
function docs() {
  const list=$('documents');
  list.replaceChildren();
  const items=core.listDocs();
  for (const item of items) {
    const row=make('div','docRow');
    const date=new Date(item.updatedAt).toLocaleString('ja-JP');
    const open=make('button','','開く');
    const remove=make('button','danger','消す');
    open.onclick=()=>changeDoc('doc:open',{id:item.id});
    remove.onclick=async()=>{
      if (state().doc.id===item.id && ['pending','failed'].includes(state().save)) {
        dataNote('保存が終わっていません。今の作文を書き出してから操作してください。');
        return;
      }
      const result=await core.dispatch('doc:delete',{id:item.id});
      if (!result.ok) dataNote(reasonText[result.reason]);
    };
    row.append(make('span','',date+'　'+item.charCount+'字'),open,remove);
    list.append(row);
  }
  if (!items.length) list.append(make('p','','保存した作文はありません。'));
}
let restoreTimer;
function removeRestore() {
  clearTimeout(restoreTimer);
  $('restore').hidden=true;
  $('restore').onclick=null;
}
core.on('doc:deleted',({id,undoUntil})=>{
  docs();
  dataNote('作文を消しました。');
  removeRestore();
  const until=Date.parse(undoUntil);
  const undo=$('restore');
  undo.hidden=false;
  undo.onclick=async()=>{
    const result=await core.dispatch('doc:restore',{id});
    dataNote(result.ok?'作文を戻しました。':reasonText[result.reason]);
    if (result.ok) { removeRestore(); docs(); }
  };
  restoreTimer=setTimeout(removeRestore,Math.max(0,until-Date.now()));
});
$('clearAll').onclick=()=>$('confirmClear').showModal();
$('keep').onclick=()=>$('confirmClear').close();
$('erase').onclick=async()=>{
  $('confirmClear').close();
  const result=await core.dispatch('data:clear-all');
  removeRestore();
  docs();
  dataNote(result.ok?'作文と設定をすべて消しました。':'一部のデータを消せませんでした。');
};
$('loadFile').onclick=()=>$('file').click();
$('file').onchange=async e=>{
  const file=e.target.files[0];
  e.target.value='';
  if (!file) return;
  dataNote('');
  const result=await core.dispatch('data:import',{file});
  if (!result.ok && !$('dataNote').textContent) dataNote(reasonText[result.reason]||'読み込めませんでした。');
};
core.on('import:done',()=>{docs();dataNote('一覧に追加しました。');});
core.on('import:failed',({reason})=>dataNote({
  size:'200KB以下のファイルを選んでください。',
  format:'さくぶんくんで書き出したJSONを選んでください。',
  encoding:'文字を読み取れません。UTF-8またはShift_JISの文章を選んでください。'
}[reason]));
function adultScreen() {
  if (!settingRows.length) buildSettings();
  settingsView(state().settings);
  docs();
}
core.on('layout:changed',({changedLines})=>changedLines.forEach(r=>dirty.add(r)));
core.on('caret:moved',render);
core.on('composition:changed',render);
for (const event of ['history:changed','draft:changed']) core.on(event,()=>controls(state()));
function refreshDocument() {
  // bfcacheから復帰した場合も、古い画面やダイアログの入力値を残さない。
  if (header.open) header.close();
  for (const id of ['confirmClear','linePicker']) if ($(id).open) $(id).close();
  showSave(state().save);
  if ($('toolsDialog').open) $('toolsDialog').close();
  resetHeader(state());
  dismiss();
  named=discover=failed=false;
  removedAt=-1;
  full=true;
  shownPage=1;
  previousTarget=pageView=activeLine=null;
  previewLines=[];
  dirty.clear();
  thumbnails.clear();
  for (const id of ['sheet','zoom','tabs','copySheet','details','ruler','print-root','position','notice']) {
    $(id).replaceChildren();
  }
  $('retry').hidden=$('zoom').hidden=true;
  $('sheet').hidden=false;
  body.placeholder=state().doc.body?'':'ここにかく';
  body.scrollTop=0;
  // doc:opened直後に続くコアの同期組版が完了してから表示する。
  if (!openingDocument) queueMicrotask(switchScreen);
}
core.on('doc:opened',refreshDocument);
core.on('header:changed',({nameInputAllowed})=>{
  if (!nameInputAllowed && !header.open) $('nameSlot').replaceChildren();
});
// キーボードで全選択した場合も、一時名を含む紙のコピーを止める。
document.addEventListener('copy',e=>{
  if (e.target instanceof Element && e.target.matches('input,textarea')) return;
  const selection=window.getSelection();
  if ([...document.querySelectorAll('.nameRow')].some(line=>selection.containsNode(line,true))) e.preventDefault();
});
core.attach(body);
showSave(state().save);
// コアのpageshow処理後、保存失敗時だけはdoc:openedが届かない。
window.addEventListener('pageshow',event=>{
  if (!event.persisted) return;
  removeRestore();
  dataNote('');
  message('');
  if (state().save==='failed') refreshDocument();
  if (state().view==='write' && location.hash==='#/otona') {
    history.replaceState(null,'',location.pathname+location.search);
  }
});
// ここまで動いたら書ける。途中で止まったときは、入力欄を閉じたまま知らせを出す。
body.disabled=false;
$('loadError').remove();
if (location.hash==='#/otona') route();
else switchScreen();
