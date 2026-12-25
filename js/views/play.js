import {carryMarks,indexOrigins} from '../memory-links.js';
import { plotState, liveDirections, correction, correctionTurns, rewriteInstructions, repeatedBody, setPlot } from '../plot.js';
import { openPlot } from './plot.js';
import { phoneArchive, editChapterText, beginPhoneContinuation, finishPhoneContinuation, inheritPhoneHistory } from '../phone.js';
// 墨游 · 游玩页

import { appendGuestQuotes } from '../guests.js';
import { enrich, describeEvidence } from '../evidence.js';
import { db, exportStory } from '../db.js';
import { thoughtPanel, el, uid, toast, menu, promptText, sheet, saveFile, autoGrow, insertAtCursor, approxTokens } from '../util.js';
import { resolveConnection, getConnections, connLabel, getPrefs, go, getModules, setCurrentStory, getGlobalMemo, watchStory } from '../state.js';
import { streamWithRetry, ApiError } from '../api.js';
import { cancelRelayJob } from '../relay.js';
import { branchCards,buildContext, inputBudgetChars, CONTINUE_MSG, rewriteMsg, selectExtras, splitNames, latestCheckpoint } from '../prompt.js';
import { migrateCheckpoints, withCorrection } from '../structured-memory.js';
import { pendingChapters, runArchivist, archiveRecovery, archivingNow } from '../memory.js';
import { archiveConn, DEFAULT_EVERY } from './memory.js';
import { getDiscussion, newDiscussion, saveDiscussion } from '../discuss.js';
import { parseReply, paragraphs } from '../parse.js';
import { stripReasoning } from '../reasoning.js';
import { OPTION_GUIDE } from '../personal.js';
import { inlineText } from '../inline.js';
import { openExportDialog } from '../exporter.js';
import { normalizeUsage, computeCost, fmtMoney, fmtTokens, recordUsage, getMonthSpend, getBudget, hasPrice, priceMode, CUR, getUsageLog } from '../cost.js';

function danmuName(name, colored) {
  if (!name) return null;
  const label = el('b', {text:name});
  if (colored) {
    let hash = 2166136261;
    for (const ch of name.trim().normalize('NFC')) hash = Math.imul(hash ^ ch.codePointAt(0),16777619);
    label.className = 'colored-name';
    label.style.setProperty('--name-hue', String((hash >>> 0) % 360));
  }
  return label;
}

// 离开正文后，回到同一故事同一断点才恢复输入。草稿仅在本次页面会话中保留。
const playDrafts = new Map();
export function hasPlayDrafts(){return playDrafts.size>0;}
if (typeof window !== 'undefined') window.addEventListener('moyu:story-deleted',e=>playDrafts.delete(e.detail?.id));
export async function render(root, { id }) {
  const story = await db.get('stories', id);
  if (!story) { toast('找不到这个故事'); setCurrentStory(null); go(''); return; }
  const nodes = new Map((await db.byStory(id)).map((n) => [n.id, n]));
  const migration = await migrateCheckpoints(nodes, db);
  if (migration.failed) toast(`${migration.failed} 份旧档案暂未迁移，已保留原文；请检查设备存储空间`, 5000);

  // 上次没写完就被打断的（切走应用、刷新页面），标成“中断”保留下来
  for (const n of nodes.values()) {
    if (n.status === 'streaming' && !n.relayJob) {
      n.status = n.text?.trim() ? 'partial' : 'error';
      n.error = { kind: 'interrupted', message: '生成被中断了', hint: n.text?.trim() ? '可能是切走了应用或刷新了页面。已收到的部分保留着，可以点“续写”。' : '可能是切走了应用或刷新了页面，可以点“重试”。' };
      db.put('nodes', n).catch(() => {});
    }
  }

  const st = {
    streaming: null, ooc: false, conn: await resolveConnection(story), lastCtx: null, lastCtxNodeId: null, pendingFrame: 0,
    pick: null,      // 正在“选一段往后重写”的回复 id
    undoHead: null,  // 回退前的位置，用来撤销
    modules: await getModules(),
    globalMemo: await getGlobalMemo(),
    archiving: null,   // 后台整理前情 { ctrl, text }
    archiveError: null,
    sending: false,
  };
  story.manualOn = story.manualOn || {};
  const manualMods = () => [...st.modules, ...(story.localModules || [])].filter((m) => m.mode === 'manual' && story.modules?.[m.id]);
  const prefs = getPrefs();
  let feedPainted = false;   // 正文列表画过一次之后，跟随关时重画要保住用户的滚动位置
  const followStream = () => getPrefs().followStream === true;   // 设置里的“生成时自动跟随到底部”，默认关

  // ───── 树结构工具 ─────
  const pathTo = (nodeId) => {
    const out = [];
    let cur = nodeId ? nodes.get(nodeId) : null;
    const seen = new Set();
    while (cur && !seen.has(cur.id)) { seen.add(cur.id); out.unshift(cur); cur = cur.parentId ? nodes.get(cur.parentId) : null; }
    return out;
  };
  const headPath = () => pathTo(story.headId);
  const childrenOf = (id) => [...nodes.values()].filter((n) => n.parentId === id).sort((a, b) => a.createdAt - b.createdAt);
  const isOoc = (n) => n.kind === 'ooc';
  const siblingsOf = (n) => [...nodes.values()]
    .filter((m) => m.parentId === n.parentId && m.role === n.role && isOoc(m) === isOoc(n))
    .sort((a, b) => a.createdAt - b.createdAt);
  const leafOf = (n) => {
    let cur = n;
    for (;;) {
      const ch = childrenOf(cur.id);
      if (!ch.length) return cur;
      cur = ch.reduce((a, b) => ((b.updatedAt || b.createdAt) > (a.updatedAt || a.createdAt) ? b : a));
    }
  };
  const isPlayReply = (n) => n.role === 'assistant' && !isOoc(n) && !!n.text?.trim();
  const chapterCount = (path) => path.filter(isPlayReply).length;
  const saveStory = () => db.put('stories', story).catch(() => {});
  const touch = (n) => { n.updatedAt = Date.now(); };

  // ───── 页面骨架 ─────
  const titleEl = el('div', { class: 'title' });
  const chip = el('button', { class: 'model-chip', onclick: () => pickConnection() });
  const feed = el('div', { class: 'feed' });
  const scroller = el('div', { class: 'scroll play-scroll' }, feed);
  const ta = el('textarea', { rows: '1', enterkeyhint: 'enter' });
  const sendBtn = el('button', { class: 'send', onclick: () => onSend() });
  const chipQuote = el('button', { class: 'bracket-btn', 'aria-label': '插入台词引号', onmousedown: (e) => e.preventDefault(), onclick: () => insertAtCursor(ta, '“', '”') }, '“ ”');
  const chipDanmu = el('button', { class: 'chip', role: 'switch', 'aria-label': '弹幕', onclick: async () => {
    const before = story.danmu;
    chipDanmu.disabled = true;
    story.danmu = story.danmu === false;
    try {
      await db.put('stories', story);
      renderFeed({ keepScroll: true });
      toast(story.danmu ? '已打开弹幕' : '已关闭弹幕，之后生成也不写弹幕');
    } catch { story.danmu = before; }
    finally { chipDanmu.disabled = false; updateComposer(); }
  } });
  const nextAnchor = () => headPath().findLast(n=>!isOoc(n))?.id || null;
  const nextDirection = () => story.nextDirections?.find(d=>d.anchor === nextAnchor())?.text || '';
  function setNext(anchor, text) {
    story.nextDirections = (story.nextDirections || []).filter(d=>d.anchor !== anchor);
    if (text.trim()) story.nextDirections.push({anchor,text:text.trim()});
  }
  async function saveNext(text, anchor = nextAnchor()) {
    if (anchor !== nextAnchor()) { toast('章节已变化，请重新打开'); return; }
    const before = story.nextDirections;
    setNext(anchor,text);
    try { await db.put('stories',story); }
    catch { story.nextDirections = before; return; }
    switchInput(false);
    updateComposer();
  }
  const chipCont = el('button', { class: 'chip', onclick: () => send('continue', '') }, '继续');
  const drafts = { play: '', ooc: '' };
  function switchInput(on) {
    if (on === st.ooc) return;
    drafts[st.ooc ? 'ooc' : 'play'] = ta.value;
    st.ooc = on;
    ta.value = drafts[on ? 'ooc' : 'play'];
    fit();
    updateComposer();
  }
  const chipOoc = el('button', { class: 'chip', onclick: () => {
    switchInput(!st.ooc); if (st.ooc) ta.focus();
  } }, '出戏');
  const chipDir = el('button', { class: 'chip', onclick: () => managePlot() }, '导演');
  const chipMem = el('button', { class: 'chip', onclick: () => go('memory/' + encodeURIComponent(story.id)) }, '记忆');
  const statusRow = el('div', { class: 'status-row' });
  const composer = el('div', { class: 'composer' },
    statusRow,
    el('div', { class: 'bar' }, chipDanmu, chipOoc, chipDir, chipMem, el('span', { class: 'spacer' }), chipCont),
    el('div', { class: 'inrow' }, el('div', { class: 'input-shell' }, ta, chipQuote), sendBtn)
  );
  const savedDraft=playDrafts.get(id);
  if(savedDraft?.head===story.headId && savedDraft) {
    ta.value=savedDraft.text;st.ooc=savedDraft.ooc;Object.assign(drafts,savedDraft.drafts);
  }
  playDrafts.delete(id);
  const fit = autoGrow(ta);
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); onSend(); } });

  root.append(el('div', { class: 'view' },
    el('div', { class: 'topbar' },
      el('button', { class: 'icon-btn', 'aria-label': '返回', onclick: () => go('') }, '‹'),
      titleEl, chip,
      el('button', { class: 'icon-btn', 'aria-label': '更多', onclick: () => storyMenu() }, '⋯')
    ),
    scroller, composer
  ));

  function updateHeader() {
    const n = chapterCount(headPath());
    titleEl.replaceChildren(story.title || '未命名故事', n ? el('div', { class: 'sub', text: `第 ${n} 章` }) : '');
    chip.textContent = st.conn ? connLabel(st.conn) : '未连接';
    chip.classList.toggle('warn', !st.conn);
  }

  function updateComposer() {
    chipDanmu.textContent = story.danmu !== false ? '弹幕：开' : '弹幕：关';
    chipDanmu.setAttribute('aria-checked', String(story.danmu !== false));
    const started = headPath().length > 0;
    const busy = !!st.streaming;
    chipOoc.disabled = !started || busy;
    chipOoc.classList.toggle('on', st.ooc);
    chipOoc.setAttribute('aria-pressed', String(st.ooc));
    const count = liveDirections(plotState(story,headPath())).length;
    chipDir.textContent = count ? '导演·' + count : '导演';
    chipDir.classList.toggle('on', !!nextDirection().trim() || !!count);
    chipDir.disabled = busy;
    sendBtn.textContent = busy ? '停止' : (started ? '发送' : '开始');
    sendBtn.classList.toggle('stop', busy);
    statusRow.replaceChildren(...[
      st.lastCtxNodeId === story.headId && st.lastCtx?.info.coreOmitted ? el('div', {class:'status',text:'上轮核心记忆有 '+st.lastCtx.info.coreOmitted+' 条未带入'}) : null,
      st.ooc ? el('div', { class: 'status ooc' },
        el('span', { class: 'lbl', text: '出戏：这一句是场外话，不推进剧情' }),
        el('button', { 'aria-label': '关掉出戏', onclick: () => { switchInput(false); } }, '✕')) : null,
      nextDirection().trim() ? el('div', { class: 'status' },
        el('span', { class: 'lbl', onclick: () => editDirector(), text: '导演：' + nextDirection().trim() }),
        el('button', { 'aria-label': '清除导演指令', onclick: () => saveNext('') }, '✕')) : null,
      (() => {
        const a = st.archiving || archivingNow(story.id);
        st.extShown = !st.archiving && !!a;
        if (!a) return null;
        return el('div', { class: 'status ooc' },
          el('span', { class: 'lbl', onclick: () => go(`memory/${encodeURIComponent(story.id)}`), text: a.text + '（后台进行，可以继续玩）' }),
          el('button', { 'aria-label': '停止整理', onclick: () => a.ctrl?.abort('user') }, '✕'));
      })(),
      st.archiveError ? el('div', { class: 'status' },
        el('span', { class: 'lbl', onclick: () => autoArchive(true), text: '整理前情失败：' + st.archiveError + '（点这里重试）' }),
        el('button', { 'aria-label': '关掉', onclick: () => { st.archiveError = null; updateComposer(); } }, '✕')) : null,
      ...manualMods().filter((m) => story.manualOn[m.id]).map((m) => el('div', { class: 'status' },
        el('span', { class: 'lbl', text: `情境：${m.name}（每轮都会带上，直到关掉）` }),
        el('button', { 'aria-label': '关掉情境', onclick: () => { story.manualOn[m.id] = false; saveStory(); updateComposer(); } }, '✕'))),
    ].filter(Boolean));
    ta.classList.toggle('ooc', st.ooc);
    ta.placeholder = !started ? '写下开场…' : st.ooc ? '输入场外消息…' : '动作或心理，台词加“引号”';
    chipCont.style.display = started && !st.ooc ? '' : 'none';
    chipCont.disabled = busy;
    chipCont.style.opacity = busy ? .45 : 1;
  }

  // ───── 渲染 ─────
  const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 160;
  const toBottom = () => { scroller.scrollTop = scroller.scrollHeight; };

  function versionCtl(n) {
    const sibs = siblingsOf(n);
    if (sibs.length < 2) return null;
    const i = sibs.findIndex((s) => s.id === n.id);
    const prev = el('button', { 'aria-label': '上一个版本', onclick: (e) => { e.stopPropagation(); switchVersion(sibs[i - 1]); } }, '‹');
    const next = el('button', { 'aria-label': '下一个版本', onclick: (e) => { e.stopPropagation(); switchVersion(sibs[i + 1]); } }, '›');
    prev.disabled = i <= 0 || !!st.streaming;
    next.disabled = i >= sibs.length - 1 || !!st.streaming;
    return el('span', { class: 'ver' }, prev, `${i + 1}/${sibs.length}`, next);
  }

  function moreBtn(onclick) {
    return el('button', { class: 'more', 'aria-label': '这一轮的操作', onclick: (e) => { e.stopPropagation(); if (!st.streaming) onclick(); } }, '⋯');
  }

  function renderUser(n, { isLast }) {
    if (n.kind === 'start') {
      return el('div', { class: 'turn', 'data-id': n.id },
        el('div', { class: 'start-mark', text: '— 开 场 —' }),
        n.text?.trim() ? el('div', { class: 'you' }, el('span', { class: 'tag', text: '开场' }), n.text.trim(), moreBtn(() => userMenu(n))) : null,
        isLast && !st.streaming ? el('button',{class:'btn small primary',onclick:()=>generate(n)},'生成回复') : null);
    }
    const tag = n.kind === 'ooc' ? '出戏' : n.kind === 'continue' ? '继续' : '你';
    return el('div', { class: 'turn', 'data-id': n.id },
      el('div', { class: 'you' + (n.kind === 'ooc' ? ' ooc' : '') },
        el('span', { class: 'tag', text: tag }),
        n.kind === 'continue' ? el('span', { class: 'muted', text: '让剧情往前走' }) : (n.text || ''),
        n.director?.trim() ? el('span', { class: 'dir', text: '导演：' + n.director.trim() }) : null,
        n.kind === 'continue' ? null : moreBtn(() => userMenu(n)),
      ),
      siblingsOf(n).length > 1 ? el('div', { class: 'tools', style: { justifyContent: 'flex-end', marginTop: '2px' } }, versionCtl(n)) : null,
      isLast && !st.streaming ? el('div', { class: 'tools' }, el('button', { class: 'btn small primary', onclick: () => generate(n) }, '生成回复')) : null
    );
  }

  function errorBox(err) {
    if (!err) return null;
    const box = el('div', { class: 'err' }, el('div', { class: 'h', text: '⚠ ' + (err.message || '出错了') }));
    if (err.hint) box.append(el('div', { class: 'hint', text: err.hint }));
    if (err.detail || err.url) {
      const raw = [err.url ? '请求地址：' + err.url : '', err.detail || ''].filter(Boolean).join('\n');
      const pre = el('pre', { text: raw, style: { display: 'none' } });
      box.append(el('div', { class: 'row', style: { marginTop: '6px' } },
        el('button', { class: 'btn small ghost', onclick: () => { pre.style.display = pre.style.display === 'none' ? 'block' : 'none'; } }, '原始信息'),
        el('button', { class: 'btn small ghost', onclick: () => { navigator.clipboard?.writeText(`${err.message}\n${raw}`).then(() => toast('已复制'), () => toast('复制失败')); } }, '复制')
      ), pre);
    }
    return box;
  }

  function optionButtons(options) {
    const box = el('div', { class: 'options' });
    options.forEach((option, index) => box.append(el('button', {
      onclick: () => {
        switchInput(false);
        ta.value += (ta.value && !ta.value.endsWith('\n') ? '\n' : '') + option;
        fit();
        updateComposer();
      },
    }, el('span', { class: 'k', text: optionLabel(index) }), option)));
    return box;
  }

  function renderAssistant(n, { isLast, chapter }) {
    const live = st.streaming?.id === n.id;
    const picking = st.pick === n.id;
    const wrap = el('div', { class: 'turn', 'data-id': n.id });
    if (!live && getPrefs().showThought && typeof n.returnedThought === 'string') wrap.append(thoughtPanel(n.returnedThought));
    if (n.kind === 'ooc') {
      const box = el('div', { class: 'gm ooc' });
      for (const p of paragraphs(n.text)) box.append(el('p', {}, inlineText(p, getPrefs().emphasis !== false, getPrefs().dialogueTint !== false)));
      if (live && !n.text) box.append(el('div', { class: 'thinking', text: n.thinking ? '思考中' : '回复中' }));
      if (!live && n.text?.trim()) box.append(el('div', { class: 'row end' }, versionCtl(n), moreBtn(() => replyMenu(n, { isLast }))));
      if (isLast && !live && n.text?.trim() && n.status !== 'error') {
        const question = nodes.get(n.parentId)?.text || '';
        const exchange = [question, stripReasoning(n.text)].filter(Boolean).join('\n');
        const fix = correction(headPath());
        box.append(el('div', { class: 'ooc-actions' },
          fix && !n.relayJob ? el('button', {class:'btn small primary',onclick:()=>rewriteFromOoc(n)}, '重写本章') : null,
          el('button', { class: 'btn small', onclick: () => editDirector([nextDirection(), exchange].filter(Boolean).join('\n')) }, '下一章采用'),
          el('button',{class:'btn small',onclick:()=>{switchInput(true);ta.focus();}},'继续出戏'),
          el('button', {class:'btn small',onclick:()=>managePlot(question)}, '持续引导'),
          el('button', { class: 'btn small', onclick: async () => {
            const id = 'ooc-' + n.id;
            if (!await getDiscussion(id)) {
              const d = newDiscussion(story.id, question.slice(0, 32) || '出戏讨论');
              d.id = id;
              d.messages = fix ? fix.talk.map(x => ({role:x.role, content:x.text})) : [{ role: 'user', content: question }, { role: 'assistant', content: n.text }];
              await saveDiscussion(d);
            }
            go('discuss/' + encodeURIComponent(id));
          } }, '转到讨论')));
        const lastPlay = headPath().reverse().find(node => !isOoc(node));
        const options = lastPlay && isPlayReply(lastPlay) ? parseReply(lastPlay.text).options : [];
        if (story.options !== false && options.length) box.append(optionButtons(options));
      }
      wrap.append(box);
    } else {
      const g = el('div', { class: 'gm' + (picking ? ' picking' : '') });
      const p = parseReply(n.text || '');
      if (n.text?.trim() || live) {
        g.append(el('div', { class: 'chapter-row' },
          el('div', { class: 'chapter', text: `第 ${chapter} 章${n.edited ? ' · 已修改' : ''}` }),
          live ? null : versionCtl(n),
          live || !n.text?.trim() ? null : moreBtn(() => replyMenu(n, { isLast }))
        ));
      }
      if (isLast && !live && !picking && n.status==='done' && !n.edited && (n.oocRepeated || n.correctionNote)) {
        const legacy = !n.oocRepeated && correctionTurns(n).length;
        if (n.oocRepeated || legacy) g.append(el('div', {class:'ooc-actions'},
          el('span', {class:'hint', text:n.oocRepeated?'正文与上一版高度相似。':'已保留旧版出戏要求。'}),
          el('button', {class:'btn small', onclick:()=>regenerate(n)}, '按原纠错再写一次')));
      }
      if (picking) {
        g.append(el('div', { class: 'pick-bar' },
          el('span', { text: '点一下要从哪一段开始重写（这一段和后面的都会重写）' }),
          el('button', { class: 'btn small ghost', onclick: () => { st.pick = null; renderFeed({ keepScroll: true }); } }, '取消')));
      }
      if (p.title) g.append(el('h2', { text: p.title }));
      const paras = paragraphs(p.body);
      paras.forEach((t, i) => g.append(el('p', {
        class: [live && i === paras.length - 1 ? 'cursor' : '', picking ? 'pick' : ''].filter(Boolean).join(' ') || null,
        onclick: picking ? () => rewriteFrom(n, i) : null,
      }, inlineText(t, getPrefs().emphasis !== false, getPrefs().dialogueTint !== false || !!getPrefs().dialogueColor))));
      if (live && !n.text) g.append(el('div', { class: 'thinking', text: n.thinking ? '模型思考中' : '正在构思' }));
      if (story.danmu !== false && p.danmu.length && !picking) {
        const d = el('details', { class: 'danmu' }, el('summary', { text: `弹幕 · ${p.danmu.length}` }));
        if (prefs.danmuOpen) d.open = true;
        for (const m of p.danmu) d.append(el('div', { class: 'dm' }, danmuName(m.name,prefs.danmuNameColors), m.text));
        g.append(d);
      }
      if (isLast && !live && !picking && story.options !== false && p.options.length) {
        g.append(optionButtons(p.options));
      }
      // 模型没写选项（或格式认不出）：一键补选项，只发这一章，花费很小
      if (isLast && !live && !picking && !p.options.length && story.options !== false && n.kind !== 'ooc' && n.text?.trim() && n.status !== 'partial') {
        g.append(el('div', { class: 'no-opts' },
          st.addingOpts === n.id
            ? el('span', { class: 'thinking', text: '正在补选项' })
            : el('button', { class: 'btn small ghost', onclick: () => addOptions(n) }, '这一章没写选项 · 补选项')));
      }
      wrap.append(g);
    }
    if (!live) {
      if (n.stopped && n.text?.trim()) wrap.append(el('div', { class: 'note', text: '已停止，这一轮没写完。' }));
      else if (n.status === 'partial' && !n.error) wrap.append(el('div', { class: 'note', text: n.finish === 'interrupted'
        ? '接口没发结束标记。已保留收到的内容，可以点“续写”。'
        : '这一轮达到输出上限，没写完。可以点“续写”，或在连接设置里调大“输出上限”。' }));
      if (n.flagged) wrap.append(el('div', { class: 'note', text: '这一轮被接口中途截停了（内容审核）。' }));
      if (n.error && n.error.kind !== 'aborted') wrap.append(errorBox(n.error));
      if (isLast) wrap.append(toolsFor(n));
    }
    return wrap;
  }

  function optionLabel(index) {
    return index < 26 ? String.fromCharCode(65 + index) : String(index + 1);
  }

  async function addOptions(n) {
    if (st.streaming || st.addingOpts) return;
    const conn = await resolveConnection(story);
    if (!conn) { toast('先在设置里添加连接'); return; }
    st.addingOpts = n.id;
    renderFeed({ keepScroll: true });
    const p = parseReply(n.text);
    const { sentModules } = selectExtras(story, pathTo(n.id), st.modules);
    const countRules = [story.rules, story.world, st.globalMemo, ...sentModules.map((m) => m.text)]
      .filter(Boolean).flatMap((text) => text.split('\n')).filter((line) => /选项|参考行动|选择支/.test(line));
    const system = ['你在主持一场文字互动小说，玩家扮演“你”。', story.world?.slice(0, 2000), ...new Set(countRules)].filter(Boolean).join('\n');
    const user = '下面是刚写完的一章：\n\n' + (p.title ? '# ' + p.title + '\n' : '') + p.body +
      '\n\n请只为这一章的结尾补参考选项。\n' + OPTION_GUIDE + '\n只输出选项标题和各项。';
    try {
      const r = await streamWithRetry(conn, { system, messages: [{ role: 'user', content: user }], maxTokens: 3000 });
      const u = normalizeUsage(r.usage, { inChars: system.length + user.length, outChars: r.text.length });
      recordUsage({ kind: '补选项', storyId: story.id, model: conn.model, usage: u, cost: computeCost(u, conn) });
      let opts = parseReply(r.text).options;
      if (!opts.length) opts = r.text.split('\n').map((l) => l.trim()).filter((l) => l && !/选\s*项/.test(l));
      if (!opts.length) { toast('没补上，可以再试一次'); return; }
      editChapterText(pathTo(n.id),n,n.text.trimEnd() + '\n\n【选项】\n' + opts.map((o, i) => `${optionLabel(i)}. ${o}`).join('\n'));
      await db.put('nodes', n);
    } catch (e) {
      if (e?.kind !== 'aborted') toast('补选项失败：' + (e?.message || e), 3500);
    } finally {
      st.addingOpts = null;
      if (!destroyed) renderFeed({ keepScroll: true });
    }
  }

  function toolsFor(n) {
    const tools = el('div', { class: 'tools' });
    if (n.relayJob) {
      tools.append(el('button', { class: 'btn small primary', onclick: () => resumePending() }, '接回后台生成'),
        el('button', { class: 'btn small', onclick: async () => {
          if (st.streaming) { stop(); return; }
          try {
            await cancelRelayJob(n.relayJob, n.relayContext?.server);
            delete n.relayJob; delete n.relayContext;
            n.stopped = !!n.text?.trim(); n.status = n.stopped ? 'partial' : 'error';
            n.error = n.stopped ? null : { kind: 'stopped', message: '已停止', hint: '可以点“重试”。' };
            await db.put('nodes', n); renderFeed({ keepScroll: true });
          } catch (e) { toast(e.message, 4000); }
        } }, '停止后台生成'));
      return tools;
    }
    const hasText = !!n.text?.trim();
    if (!hasText && n.status === 'error') {
      tools.append(el('button', { class: 'btn small primary', onclick: () => retry(n) }, '重试'));
    } else {
      tools.append(el('button', { class: 'btn small', onclick: () => regenerate(n) }, isOoc(n) ? '重新回答出戏' : '重写这轮'));
      if (hasText && (!isOoc(n) || n.status === 'partial' || n.error)) {
        const needsContinue = n.status === 'partial' || n.error || n.flagged;
        tools.append(el('button', { class: 'btn small' + (needsContinue ? ' primary' : ''), onclick: () => cont(n) }, '续写'));
      }
    }
    const metaText = [n.model, n.cost ? fmtMoney(n.cost) : (n.usageN ? fmtTokens(n.usageN.input + n.usageN.output) + ' token' : '')].filter(Boolean).join(' · ');
    if (metaText) {
      tools.append(el('button', {
        class: 'meta', style: { border: 0, background: 'transparent', cursor: 'pointer', padding: '4px 0' },
        onclick: () => {
          const u = n.usageN;
          if (!u) return;
          toast(`${u.est ? '粗估' : ''}输入 ${fmtTokens(u.input)}${u.cached || u.cacheWrite ? `（命中 ${fmtTokens(u.cached)} / 写入 ${fmtTokens(u.cacheWrite)} / 普通 ${fmtTokens(u.uncached ?? u.input - u.cached)}）` : ''} · 输出 ${fmtTokens(u.output)}${n.cost ? ' · ' + fmtMoney(n.cost) : ''}`, 4000);
        },
      }, metaText));
    }
    return tools;
  }

  function renderFeed({ keepScroll = false, focusId = null } = {}) {
    const follow = followStream();
    const stick = !focusId && (follow ? (!keepScroll || nearBottom()) : !feedPainted);
    const prevTop = scroller.scrollTop;
    const path = headPath();
    feed.replaceChildren();
    if (!path.length) {
      feed.append(el('div', { class: 'empty' },
        el('div', { style: { fontSize: '17px', color: 'var(--text)', marginBottom: '8px' }, text: story.title || '未命名故事' }),
        story.world?.trim() ? '设定已就绪。' : '还没写设定，GM 会自由发挥。可以点右上角“⋯”补上。',
        el('br'), '在下面写开场要求（可以不写），然后点“开始”。'));
      if (story.opening?.trim() && !ta.value) { ta.value = story.opening; fit(); }
    }
    let chapter = 0;
    path.forEach((n, i) => {
      const isLast = i === path.length - 1;
      if (n.role === 'user') feed.append(renderUser(n, { isLast }));
      else {
        if (n.kind !== 'ooc' && (n.text?.trim() || st.streaming?.id === n.id)) chapter++;
        feed.append(renderAssistant(n, { isLast, chapter: chapter || 1 }));
        if (n.checkpoint) {
          feed.append(el('button', { class: 'cp-mark', onclick: () => go(`memory/${encodeURIComponent(story.id)}`) },
            `— 前情已整理到这里（第 ${chapter} 章）· 记忆 —`));
        }
      }
    });
    if (st.undoHead && !st.streaming) {
      const later = chapterCount(pathTo(leafOf(nodes.get(st.undoHead) || { id: '' })?.id)) - chapterCount(path);
      feed.append(el('div', { class: 'card notice', style: { fontFamily: 'var(--ui-font)', fontSize: '14px', marginTop: '10px' } },
        `已回到第 ${chapterCount(path)} 章。` + (later > 0 ? `原来后面的 ${later} 章保留在“⋯ → 分支”里。` : '') + '接着写就会开出一条新分支。',
        el('div', { class: 'row', style: { marginTop: '8px' } },
          el('button', { class: 'btn small', onclick: undoBack }, '撤销，回到原来的位置'))));
    }
    updateHeader();
    updateComposer();
    scroller.scrollLeft = 0;
    if (focusId) {
      requestAnimationFrame(() => {
        const target = [...feed.querySelectorAll('[data-id]')].find((n) => n.dataset.id === focusId);
        if (!target) return;
        scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientTop;
      });
    } else if (stick) requestAnimationFrame(toBottom);
    else if (!follow && feedPainted) requestAnimationFrame(() => { scroller.scrollTop = prevTop; });
    feedPainted = true;
  }

  function updateLive(n) {
    if (st.pendingFrame) return;
    st.pendingFrame = requestAnimationFrame(() => {
      st.pendingFrame = 0;
      const old = feed.querySelector(`[data-id="${CSS.escape(n.id)}"]`);
      if (!old) return;
      const stick = followStream() && nearBottom();
      const chapter = chapterCount(headPath().filter((x) => x.id !== n.id)) + 1;
      old.replaceWith(renderAssistant(n, { isLast: true, chapter }));
      if (stick) toBottom();
    });
  }

  // ───── 发送与生成 ─────
  async function onSend() {
    if (st.streaming) { stop(); return; }
    const started = headPath().length > 0;
    if (!started) { await send('start', ta.value); return; }
    const text = ta.value;
    if (!text.trim()) { toast(st.ooc ? '写点要说的话' : '写点什么，或者点“继续”'); return; }
    await send(st.ooc ? 'ooc' : 'play', text);
  }

  async function send(kind, text, options = {}) {
    if (st.sending || jobs || st.streaming) return;
    st.sending = true;
    try { await saveAndGenerate(kind, text, options); }
    finally {
      st.sending = false;
      if(!jobs)idleCbs.forEach(f=>{try{f();}catch{}});
    }
  }

  function composerTurn(kind, text, director = nextDirection(), inputFormat = 'quoted') {
    return { role: 'user', kind, text: text.trim(), director: kind === 'ooc' ? '' : director.trim(),
      ...(kind === 'play' && inputFormat ? { inputFormat } : {}) };
  }

  async function saveAndGenerate(kind, text, { parentId, director, inputFormat = 'quoted' }) {
    if (headPath().some((n) => n.relayJob)) { toast('先接回后台生成，或在章节下方停止它'); return; }
    const head = story.headId ? nodes.get(story.headId) : null;
    const u = {
      id: uid(), storyId: story.id, parentId: parentId !== undefined ? parentId : (head ? head.id : null), ...composerTurn(kind, text, director, inputFormat), createdAt: Date.now(),
    };
    touch(u);
    const oldHead=story.headId,oldNext=story.nextDirections;
    nodes.set(u.id, u);
    if (parentId === undefined && kind !== 'ooc' && nextDirection()) setNext(nextAnchor(),'');
    story.headId = u.id;
    try { await db.putTurn(story,u,oldHead); }
    catch(e){
      nodes.delete(u.id);
      if(story.headId===u.id){story.headId=oldHead;story.nextDirections=oldNext;}
      toast('这次输入未保存，尚未请求模型。'+(e?.message||'请检查存储空间后再试'),5000);
      return;
    }
    st.undoHead = null;
    if (parentId === undefined && kind !== 'continue') {
      playDrafts.delete(id);
      ta.value = '';
      switchInput(false);
      fit();
    }
    await generate(u);
  }

  /**
   * 生成一条回复。
   * reuse：重试时复用失败的那条；continueNode：续写（已有的接着写）或“从某段重写”（新建的带前文）
   * extraDirector：这次额外的要求；rewriteNote：从某段重写时的要求
   */
  // 正在进行的生成数：切到别的页面时，有生成在跑就把这一页留在后台接着写
  let jobs = 0;
  let reconnectRequested = false;
  // 后台任务断线后的自动接回：次数有上限，接上并有新内容就清零
  let relayRetry = 0;
  let relayTimer = null;
  const scheduleResume = () => {
    clearTimeout(relayTimer);
    if (destroyed || relayRetry >= 40) return;
    const wait = Math.min(10000, 1500 * 2 ** Math.min(relayRetry, 3));
    relayRetry++;
    relayTimer = setTimeout(() => { if (!destroyed && document.visibilityState === 'visible') void resumePending(); }, wait);
  };
  const idleCbs = new Set();
  async function generate(...args) {
    if (jobs) return;
    jobs++;
    try { return await generateInner(...args); }
    finally {
      jobs--;
      if (reconnectRequested && !destroyed) { reconnectRequested = false; void resumePending(); }
      if (!jobs&&!st.sending) idleCbs.forEach((f) => { try { f(); } catch {} });
    }
  }
  async function generateInner(userNode, { previous=null, reuse = null, continueNode = null, extraDirector = '', oocFix = [], carry = [], rewriteNote = null, resumeJob = null } = {}) {
    if (st.streaming) return;
    st.conn = await resolveConnection(story);
    const saved = resumeJob && reuse?.relayContext;
    const original = saved ? (await getConnections()).find((c) => c.id === saved.connectionId) : st.conn;
    const conn = saved ? { ...original, ...saved.connection } : st.conn;
    let a;
    if (continueNode) a = {...continueNode};
    else if (reuse) { a = {...reuse}; if (!resumeJob) a.text = ''; }
    else a = { id: uid(), storyId: story.id, parentId: userNode.id, role: 'assistant', kind: userNode.kind === 'ooc' ? 'ooc' : 'play', text: '', createdAt: Date.now() };
    const originalNode=nodes.get(a.id),oldHead=story.headId,oldPlot=story.plotEvents;
    if(continueNode&&!resumeJob&&rewriteNote==null)beginPhoneContinuation([...pathTo(a.parentId),a],a);
    if(previous)carryMarks(previous,a,!!continueNode);
    if(previous && continueNode && rewriteNote==null && !isOoc(a)){
      try { await inheritPhoneHistory(pathTo(previous.id),a); }
      catch { toast('读取手机记录失败，尚未续写，请重试');return; }
    }
    if (oocFix.length) {
      a.oocFix=oocFix;
      a.oocSource=previous.id;
      a.oocAttempt=previous.oocFix || previous.correctionNote ? (previous.oocAttempt||0)+1 : 0;
    }
    delete a.oocRepeated;
    const source=nodes.get(a.oocSource);
    const fix=rewriteInstructions(a,source);
    if (carry.length) setPlot(story, carry, a.id);
    const base = stripReasoning(saved ? saved.base || '' : continueNode ? (a.text || '') : '',{streaming:true});
    const previousText = stripReasoning(a.text,{streaming:true});
    const continuation = saved ? saved.continuation : !!continueNode;
    const usageKind = saved?.usageKind || (a.kind === 'ooc' ? '出戏' : continueNode ? '续写' : '正文');
    a.status = 'streaming';
    a.error = null; a.stopped = false; a.flagged = false; a.thinking = false;
    a.finish = null;
    if (!resumeJob) delete a.recallRefs;
    a.model = conn?.model || a.model || '';
    touch(a);
    nodes.set(a.id, a);
    story.headId = a.id;
    try { await db.putTurn(story,a,oldHead,originalNode); }
    catch(e){
      if(originalNode)nodes.set(a.id,originalNode);else nodes.delete(a.id);
      if(story.headId===a.id){story.headId=oldHead;story.plotEvents=oldPlot;}
      toast('无法保存生成进度，本次没有请求模型。'+(e?.message||'请检查存储空间后再试'),5000);
      if(!destroyed)renderFeed({keepScroll:true});
      return;
    }
    st.pick = null;

    const budgetChars = inputBudgetChars(conn);
    const continuationMessages = continueNode && base.trim()
      ? [{ role: 'assistant', content: base }, { role: 'user', content: rewriteNote != null ? rewriteMsg(rewriteNote) : CONTINUE_MSG }]
      : [];
    const inputPath=pathTo(a.parentId);
    const phone=resumeJob||isOoc(a)?'':await phoneArchive(story.id,inputPath);
    const ctx = buildContext(story, inputPath, { phone, plotNode:a, correctionNote:fix.note, correctionQuery:fix.query, showThought: getPrefs().showThought, budgetChars, modules: st.modules, extra: extraDirector || '', globalMemo: st.globalMemo, continuationMessages });
    ctx.info.historyChars = ctx.messages.reduce((sum, m) => sum + m.content.length, 0);
    ctx.info.totalChars = ctx.system.length + ctx.info.historyChars;
    const freshRecall = (ctx.info.continuity?.automatic || []).filter((hit) => hit.fresh)
      .map(({ nodeId, key, quote, reason }) => ({ nodeId, key, quote, reason }));
    if (!resumeJob) { st.lastCtx = ctx; st.lastCtxNodeId = a.id; }
    if (ctx.info.trimmed) toast(`剧情太长，最早的 ${ctx.info.trimmed} 条没有发给模型`);

    const ctrl = new AbortController();
    st.streaming = { id: a.id, ctrl };
    // 跟随关（默认）：把刚发的这条滚到顶部，生成过程不再动滚动位置，从新章节开头往下读；接回后台任务时不跳
    renderFeed(followStream() || resumeJob ? {} : { focusId: userNode.id });

    let lastSave = 0;
    let usageRaw = null;
    let pendingRelay = false;
    let autoResume = false;
    const persist = () => db.put('nodes', a).then(()=>true,()=>false);
    const onHide = () => { if (document.visibilityState === 'hidden') persist(); };
    document.addEventListener('visibilitychange', onHide);
    try {
      // 接回只订阅已创建的任务，不重新发送模型请求。
      if (!resumeJob && ctx.info.totalChars > budgetChars) {
        const largest = [...ctx.info.parts,{label:'最近对话与本轮输入',chars:ctx.info.historyChars}]
          .sort((a,b)=>b.chars-a.chars).slice(0,3).map(p=>p.label+' '+p.chars.toLocaleString()+' 字');
        throw new ApiError('input_budget', '本轮输入超过连接的预算，尚未发送请求', {
          hint: `已裁剪可选内容，仍超出 ${(ctx.info.totalChars-budgetChars).toLocaleString()} 字（预算 ${budgetChars.toLocaleString()} 字）。占用最多的是${largest.join('、')}。可在故事设定或角色页精简对应内容，或在设置 → 连接中提高输入预算。`,
        });
      }
      if (!resumeJob && !continueNode && !reuse && !isOoc(a)) {
        const path = pathTo(a.parentId);
        const scene = path.findLast(n => n.role === 'assistant' && !isOoc(n) && n.text);
        const query = [fix.query, userNode.text, userNode.director, extraDirector, rewriteNote,
          scene && parseReply(scene.text).body.slice(-200)].filter(Boolean).join(' ');
        await appendGuestQuotes(story,ctx,query,budgetChars,ctrl.signal).catch(()=>{});
        await enrich({ story, ctx, path, query, writer: conn, budget: budgetChars, signal: ctrl.signal })
          .catch(() => { ctx.info.evidence = { status: '暂不可用，沿用原有资料' }; });
        if (ctrl.signal.aborted) throw new ApiError('aborted', '已停止');
      }
      const r = await streamWithRetry(conn, {
        backgroundRetry: !isOoc(a),
        collectThought: !!getPrefs().showThought, system: ctx.system, cachePrefix: ctx.cachePrefix, messages: ctx.messages, signal: ctrl.signal,
        onCacheCreate: (data) => {
          const n = Number(data.usageMetadata?.totalTokenCount) || 0;
          if (n) return recordUsage({ kind: '缓存创建', storyId: story.id, model: conn.model,
            usage: { input: n, cached: 0, cacheWrite: n, uncached: 0, output: 0, est: false } });
        },
        resumeJob, relayServer: saved?.server || '',
        onJob: async (jobId, server) => {
          if (freshRecall.length) a.recallRefs = freshRecall;
          a.relayJob = jobId;
          a.relayContext = { server, connectionId: conn.id, base, continuation, usageKind,
            inChars: ctx.info.totalChars,
            connection: Object.fromEntries(['format', 'model', 'stream', 'priceMode', 'pricePerCall', 'priceIn', 'priceOut', 'priceCache', 'currency'].map((k) => [k, conn[k]])) };
          try { await db.put('nodes', a); }
          catch { throw new ApiError('storage', '无法保存后台任务', { hint: '请先检查设备存储空间，再重试。' }); }
        },
        onText: (_d, full) => {
          // 接回时服务器从头重放：没追上之前不动画面，免得正文倒回去再长出来
          if (resumeJob && base.length + full.length < previousText.length) return;
          a.text = base + full; a.thinking = false;
          updateLive(a);
          const now = Date.now();
          if (now - lastSave > 1500) { lastSave = now; persist(); }
        },
        onThinking: () => { if (!a.thinking && !a.text) { a.thinking = true; updateLive(a); } },
      }, {
        onRetry: (e) => toast(`${e.message}，自动重试中…`),
        onConnPatch: (p) => { if (conn) { Object.assign(conn, p); db.put('connections', { ...conn }).catch(() => {}); } },
      });
      if (typeof r.thought === 'string') a.returnedThought = r.thought;
      else delete a.returnedThought;
      a.text = base + r.text;
      if (!resumeJob && freshRecall.length) a.recallRefs = freshRecall;
      a.status = r.truncated || r.interrupted ? 'partial' : 'done';
      a.finish = r.interrupted ? 'interrupted' : r.finish || null;
      usageRaw = r.usage || null;
      a.flagged = !!r.flagged;
      if (!continuation && a.status==='done' && source?.text && fix.note && repeatedBody(source.text,a.text,fix.local)) {
        a.oocRepeated=true;
      }
    } catch (e) {
      const err = e instanceof ApiError ? e.toJSON() : { kind: 'unknown', message: String(e?.message || e) };
      const received = base + (e?.partial || '');
      a.text = a.relayJob && previousText.length > received.length ? previousText : received;
      const hasText = !!a.text.trim();
      pendingRelay = !!a.relayJob && (['relay_network', 'relay_auth', 'relay_config'].includes(err.kind) || (err.kind === 'aborted' && ['leave', 'reconnect'].includes(ctrl.signal.reason)));
      if (pendingRelay) {
        a.status = 'streaming';
        autoResume = err.kind === 'relay_network';
        a.error = { ...err, message: autoResume && relayRetry < 40 ? '连接断了，正在自动接回…' : '后台生成待接回', hint: '服务器仍会继续生成。恢复网络后会自动接回，也可以点“接回后台生成”；保留时间取决于转发服务器版本。' };
      } else if (err.kind === 'aborted') {
        a.stopped = hasText;
        a.status = hasText ? 'partial' : 'error';
        a.error = hasText ? null : { kind: 'stopped', message: '已停止', hint: '还没写出内容就停下了，可以点“重试”。' };
      } else {
        a.status = hasText ? 'partial' : 'error';
        a.error = err;
      }
    } finally {
      document.removeEventListener('visibilitychange', onHide);
      if (st.pendingFrame) { cancelAnimationFrame(st.pendingFrame); st.pendingFrame = 0; }
      a.thinking = false;
      st.streaming = null;
      // 用量与花费：这一次请求写出了内容才记账
      const outChars = Math.max(0, (a.text || '').length - base.length);
      if (!pendingRelay && (outChars > 0 || usageRaw)) {
        const inChars = a.relayContext?.inChars ?? ctx.info.totalChars;
        const u = normalizeUsage(usageRaw, { inChars, outChars });
        const c = computeCost(u, conn);
        // 续写/从某段重写：把这次的花费累加到同一条上
        if (continuation && a.usageN) {
          a.usageN = { input: a.usageN.input + u.input, cached: (a.usageN.cached || 0) + u.cached,
            cacheWrite: (a.usageN.cacheWrite || 0) + u.cacheWrite, uncached: (a.usageN.uncached ?? a.usageN.input - (a.usageN.cached || 0)) + u.uncached,
            output: a.usageN.output + u.output, est: a.usageN.est || u.est };
          a.cost = c && a.cost && a.cost.currency === c.currency ? { ...c, amount: a.cost.amount + c.amount, est: a.cost.est || c.est } : (c || a.cost || null);
        } else { a.usageN = u; a.cost = c; }
        await recordUsage({ kind: usageKind, storyId: story.id, model: conn?.model || a.model, usage: u, cost: c,
          requestId: a.relayJob ? (a.relayContext?.server || '') + '/' + a.relayJob : null });
      }
      if (!pendingRelay) { delete a.relayJob; delete a.relayContext; relayRetry = 0; clearTimeout(relayTimer); }
      else if ((a.text || '').length > previousText.length) relayRetry = 0;
      if (autoResume) scheduleResume();
      if(continuation)finishPhoneContinuation(a);
      touch(a);
      const stored=await persist();
      if (a.kind !== 'ooc' && a.text?.trim()) {
        const p = parseReply(a.text);
        if (p.title) story.lastTitle = p.title;
      }
      story.chapters = chapterCount(headPath());
      story.updatedAt = Date.now();
      if(stored)await saveStory();
      if (!destroyed) {
        renderFeed({ keepScroll: true });
        if(!stored)unsavedTurn(a);
      }
      if (stored && a.kind !== 'ooc' && a.text?.trim() && a.status === 'done') autoArchive(false);
    }
  }

  function unsavedTurn(node){
    const panel=sheet({host:root,title:'本轮回复未完整保存'});
    const area=el('textarea',{rows:8,readonly:true,'aria-label':'本轮回复原文'});
    area.value=node.text||'';
    const status=el('div',{class:'hint',text:'请先复制原文，检查本机空间后重试保存。关闭页面可能丢失这段内容。重试保存不会请求模型。'});
    const retry=el('button',{class:'btn primary',onclick:async()=>{
      retry.disabled=true;
      try{
        const last=await db.get('nodes',node.id);
        if(story.headId!==node.id||last?.status!=='streaming'||last.storyId!==id||
          !(node.text||'').startsWith(last.text||''))throw Error('本章已有变化，请先复制原文，避免覆盖新内容。');
        await db.putTurn(story,node,node.id,last);
        panel.close();toast('已保存本轮回复');
      }catch(e){status.textContent=e?.message||'未能保存，请先复制原文';}
      finally{retry.disabled=false;}
    }},'重试保存');
    panel.body.append(status,el('div',{class:'field'},area));
    panel.foot.append(retry);
  }

  /** 到了该整理的章数就在后台整理；force：手动触发，有一章没整理就整理 */
  async function autoArchive(force) {
    if (st.archiving || destroyed || archivingNow(story.id)) return;
    const every = story.memEvery ?? DEFAULT_EVERY;
    const { pending } = pendingChapters(headPath());
    if (!pending.length) { if (force) toast('没有需要整理的章节'); return; }
    if (!force && (!every || pending.length < every)) return;
    const conn = await archiveConn(story);
    if (!conn) return;
    const ctrl = new AbortController();
    st.archiving = { ctrl, text: `正在整理第 ${pending[0].no}–${pending[pending.length - 1].no} 章的前情` };
    st.archiveError = null;
    updateComposer();
    try {
      const r = await runArchivist(story, nodes, headPath(), conn, {
        signal: ctrl.signal, ctrl, automatic: !force,
        onProgress: (t) => { if (st.archiving) { st.archiving.text = t; updateComposer(); } },
      });
      if (r.paused) st.archiveError = r.paused;
      if (r.newCards?.length) toast(`前情已整理到第 ${r.to} 章，新登场的 ${r.newCards.join('、')} 已经建了角色卡（底部“角色”里过目）`, 5000);
      else if (r.written.length) toast(`前情已整理到第 ${r.to} 章，点“记忆”可以查看和修改`, 3500);
    } catch (e) {
      if (e?.kind !== 'aborted' && e?.kind !== 'busy') st.archiveError = e?.message || String(e);
    } finally {
      st.archiving = null;
      if (!destroyed) { renderFeed({ keepScroll: true }); }
    }
  }

  function stop() { st.streaming?.ctrl.abort('user'); }

  function resumePending() {
    if (destroyed || jobs || st.streaming) return;
    const node = headPath().findLast((n) => n.relayJob);
    const user = node && nodes.get(node.parentId);
    if (node && user) return generate(user, { reuse: node, resumeJob: node.relayJob });
  }

  const laterChapters = (n) => chapterCount(pathTo(leafOf(n).id)) - chapterCount(pathTo(n.id));

  async function rewriteFromOoc(n) {
    const path = headPath();
    if (jobs || st.sending || st.streaming || path.at(-1)?.id !== n.id || path.some(x=>x.relayJob)) return;
    const fix = correction(path);
    if (!fix) return;
    const chapter = fix.chapter;
    let user = nodes.get(chapter.parentId);
    // 导入的章节可能没有对应的玩家输入。生成独立分支，不给原稿补写历史。
    if (user?.role !== 'user' || isOoc(user)) {
      user = { id:uid(), storyId:id, parentId:chapter.parentId || null, role:'user',
        kind:chapter.parentId ? 'continue' : 'start', text:'', createdAt:Date.now() };
      st.sending = true;
      try { await db.put('nodes',user); nodes.set(user.id,user); }
      catch {
        st.sending=false;
        idleCbs.forEach(f=>{try{f();}catch{}});
        return;
      }
      st.sending=false;
    }
    switchInput(false);
    const tail = new Set([chapter,...fix.talk].map(x=>x.id));
    const carry = plotState(story,path).filter(r=>tail.has(r.anchor));
    await generate(user,{previous:chapter,oocFix:fix.turns,carry});
  }

  async function regenerate(n, extraDirector = '') {
    const u = nodes.get(n.parentId);
    if (!u) return;
    const later = laterChapters(n);
    const carry = plotState(story,pathTo(n.id)).filter(r=>r.anchor === n.id);
    await generate(u, { previous:n, extraDirector, carry, oocFix:correctionTurns(n) }); // 新版本，旧版本保留，可左右切换
    if (later > 0) toast(`原来后面的 ${later} 章留在旧版本那条分支里`);
  }
  async function retry(n) {
    const u = nodes.get(n.parentId);
    if (u) await generate(u, { reuse: n });
  }
  async function cont(n) {
    const u = nodes.get(n.parentId);
    if (!u || n.relayJob || !n.text?.trim() || story.headId !== n.id || st.addingOpts) return;
    const parsed = n.status === 'done' && !isOoc(n) ? parseReply(n.text) : null;
    const hasFooter = parsed && (parsed.danmu.length || parsed.options.length);
    if (n.checkpoint || childrenOf(n.id).length || archivingNow(story.id) || hasFooter) {
      // 完成章的弹幕和选项随新结尾重写；保留原版及其分支。
      const text = hasFooter
        ? [parsed.title && '# ' + parsed.title, parsed.body].filter(Boolean).join('\n\n') + '\n\n'
        : n.text;
      const version = { id: uid(), storyId: n.storyId, parentId: n.parentId, role: n.role, kind: n.kind, text, createdAt: Date.now() };
      await generate(u, { previous:n, continueNode: version, carry:plotState(story,pathTo(n.id)).filter(r=>r.anchor === n.id) });
    } else {
      await generate(u, { continueNode: n });
    }
  }
  async function switchVersion(target) {
    if (!target || st.streaming) return;
    story.headId = leafOf(target).id;
    st.undoHead = null;
    await saveStory();
    renderFeed();
  }

  // ───── 每一轮的操作 ─────
  async function replyMenu(n, { isLast }) {
    if (n.kind === 'ooc') {
      const k = await menu('场外回复', [
        { key: 'copy', label: '复制' },
        isLast ? null : { key: 'back', label: '回到这里', hint: '从这里接着往下，后面的内容保留在分支里' },
      ]);
      if (k === 'copy') copyText(n.text);
      else if (k === 'back') backTo(n);
      return;
    }
    const later = laterChapters(n);
    const branchHint = !isLast && later > 0 ? `，后面的 ${later} 章留在原来的分支里` : '';
    const k = await menu('这一章', [
      { key: 'edit', label: '修改这一章', hint: '改完直接算数，之后模型看到的就是改过的版本' },
      { key: 'cut', label: '从某一段往后重写', hint: '前面的段落保留，选一段从那里重新写' + branchHint },
      { key: 'redo', label: '按要求重写这一章', hint: '写一句要求，整章重写；原版本保留，可以左右切换' + branchHint },
      { key: 'fix', label: '这不像他（纠正人设）', hint: '写进角色卡的性格与底线；可以顺手重写这一章' },
      isLast ? null : { key: 'back', label: '回到这里', hint: `从这一章重新往后玩${later > 0 ? `，后面的 ${later} 章放进分支` : ''}` },
      { key: 'copy', label: '复制正文' },
      { key: 'pin', label: n.continuityPins?.length ? '管理保留的互动' : '保留这段互动', hint: '选段原文供后续正文接续参考' },
    ]);
    if (k === 'fix') correctChar(n);
    else if (k === 'edit') editReply(n);
    else if (k === 'pin') pinInteraction(n);
    else if (k === 'cut') { st.pick = n.id; renderFeed({ focusId: n.id }); }
    else if (k === 'redo') {
      const note = await promptText({ title: '按要求重写这一章', placeholder: '例：他别这么快服软；多写一点环境；对话再短一些', hint: '只对这次重写生效。', okText: '重写' });
      if (note != null) regenerate(n, note);
    } else if (k === 'back') backTo(n);
    else if (k === 'copy') {
      const p = parseReply(n.text);
      copyText([p.title, ...paragraphs(p.body)].filter(Boolean).join('\n\n'));
    }
  }

  async function userMenu(n) {
    const k = await menu(n.kind === 'start' ? '开场' : '你的输入', [
      { key: 'edit', label: '修改', hint: '可以只改文字，也可以改完从这里重新生成' },
      { key: 'copy', label: '复制' },
    ]);
    if (k === 'copy') copyText(n.text);
    else if (k === 'edit') editUser(n);
  }

  function copyText(t) {
    navigator.clipboard?.writeText(t || '').then(() => toast('已复制'), () => toast('复制失败'));
  }

  function pinInteraction(n) {
    const body = parseReply(n.text).body;
    const separator = /\n\s*\n/.test(body) ? /\n\s*\n/ : /\n/;
    const candidates = body.split(separator).map((part) => part.trim()).filter((part) => part.length >= 6);
    const existing = Array.isArray(n.continuityPins) ? n.continuityPins : [];
    const s = sheet({ title: '保留这段互动' });
    s.body.append(el('div', { class: 'hint', text: '选最多三段。它们会在本分支的正文里优先作为较早互动参考，受输入预算限制。' }));
    const choices = [...new Set([...existing.filter((quote) => body.includes(quote)), ...candidates.map((part) => Array.from(part).slice(0, 360).join(''))])]
      .map((quote) => {
        const input = el('input', { type: 'checkbox' });
        input.checked = existing.includes(quote);
        s.body.append(el('label', { class: 'card row', style: { alignItems: 'flex-start', flexWrap: 'nowrap' } },
          input, el('span', { style: { minWidth: 0, overflowWrap: 'anywhere' }, text: quote })));
        return { input, quote };
      });
    s.foot.append(el('button', { class: 'btn ghost', onclick: s.close }, '取消'),
      el('button', { class: 'btn primary', onclick: async (e) => {
        const selected = choices.filter(({ input }) => input.checked).map(({ quote }) => quote);
        if (selected.length > 3) { toast('最多保留三段'); return; }
        if (st.streaming?.id === n.id) { toast('等这一章写完再保存'); return; }
        const save = e.currentTarget;
        save.disabled = true;
        try {
          const current = nodes.get(n.id);
          if (!current || current.text !== n.text) { toast('章节已变化，请重新选段'); return; }
          const before = current.continuityPins;
          current.continuityPins = selected;
          try { await db.put('nodes', current); }
          catch (error) { current.continuityPins = before; throw error; }
          s.close();
          renderFeed({ keepScroll: true });
          toast(selected.length ? '已保留互动' : '已取消保留');
        } catch { toast('保存失败'); }
        finally { save.disabled = false; }
      } }, '保存'));
  }

  function editReply(n) {
    const s = sheet({ title: '修改这一章' });
    const area = el('textarea', { style: { minHeight: '46vh' } });
    area.value = n.text || '';
    s.body.append(el('div', { class: 'field' }, area,
      el('div', { class: 'hint', text: '第一行“# ”后面是标题；【弹幕】和【选项】下面的内容会照常显示。改完下一轮模型看到的就是这个版本。' })));
    const keepPhone=el('input',{type:'checkbox'});
    keepPhone.checked=true;
    s.body.append(el('label',{},keepPhone,' 保留本章及后续手机记录和同步摘录'),
      el('div',{class:'hint',text:'改错字时保持勾选。若改动了剧情事实，取消勾选可隐藏原有记录。'}));
    s.foot.append(
      el('button', { class: 'btn ghost', onclick: () => s.close() }, '取消'),
      el('button', {
        class: 'btn primary',
        onclick: async () => {
          if (!area.value.trim()) { toast('内容不能为空'); return; }
          const saved={...n};
          editChapterText(pathTo(n.id),n,area.value,keepPhone.checked);
          n.edited = true;
          if (n.status === 'error') { n.status = 'done'; n.error = null; }
          touch(n);
          try { await db.put('nodes', n); } catch { delete n.phoneEdit; Object.assign(n,saved); return; }
          const p = parseReply(n.text);
          if (n.id === story.headId && p.title) story.lastTitle = p.title;
          await saveStory();
          s.close();
          toast('已修改');
          renderFeed({ focusId: n.id });
          // 这一章已经整理进记忆了：改的是事实的话，补一条勘误
          const cp = latestCheckpoint(headPath());
          const covered = cp && pathTo(cp.node.id).some((x) => x.id === n.id);
          if (covered) {
            const fix = await promptText({
              title: '要不要补一条勘误？',
              placeholder: '例：第12章他其实没有收下那支表',
              hint: '这一章已经整理进记忆了。如果你改的是事实（不只是措辞），写一句更正，记忆里会以它为准。只改措辞就点取消。',
              okText: '记下',
            });
            if (fix?.trim()) {
              const checkpoint=withCorrection(cp.mem,fix,cp.node.id);
              try {
                await db.put('nodes',{...cp.node,checkpoint});
                cp.node.checkpoint=checkpoint;
                toast('已记进勘误');
              } catch { /* 保存失败由数据库提示 */ }
            }
          }
        },
      }, '保存')
    );
  }

  function editUser(n) {
    const hasReply = childrenOf(n.id).length > 0;
    const s = sheet({ title: n.kind === 'start' ? '修改开场' : '修改你的输入' });
    const area = el('textarea', { style: { minHeight: '30vh' } });
    area.value = n.text || '';
    s.body.append(el('div', { class: 'field' }, area,
      el('div', { class: 'hint', text: hasReply
        ? '“只改文字”：保留后面的回复，只是之后模型看到的是改过的话。“改完重新生成”：从这里开一条新分支重写回复，原来的保留。'
        : '改完会用新的内容重新生成回复。' })));
    const saveOnly = async () => {
      n.text = area.value.trim(); n.edited = true; touch(n);
      await db.put('nodes', n).catch(() => {});
      s.close(); toast('已修改'); renderFeed({ keepScroll: true });
    };
    const saveAndRegen = async () => {
      const text = area.value.trim();
      if (!text && n.kind !== 'start') { toast('内容不能为空'); return; }
      s.close();
      if (hasReply) {
        const later = chapterCount(pathTo(leafOf(n).id)) - chapterCount(pathTo(n.parentId));
        await send(n.kind, text, { parentId: n.parentId ?? null, director: n.director || '', inputFormat: n.inputFormat || null });
        if (later > 0) toast(`原来的 ${later} 章留在旧分支里，可以左右切换`);
      } else {
        n.text = text; touch(n);
        await db.put('nodes', n).catch(() => {});
        story.headId = n.id;
        await saveStory();
        await generate(n);
      }
    };
    s.foot.append(...[
      el('button', { class: 'btn ghost', onclick: () => s.close() }, '取消'),
      hasReply ? el('button', { class: 'btn', onclick: saveOnly }, '只改文字') : null,
      el('button', { class: 'btn primary', onclick: saveAndRegen }, '改完重新生成'),
    ].filter(Boolean));
  }

  async function rewriteFrom(n, idx) {
    const p = parseReply(n.text);
    const paras = paragraphs(p.body);
    const keep = paras.slice(0, idx);
    const prefix = keep.length ? (p.title ? `# ${p.title}\n\n` : '') + keep.join('\n\n') : '';
    const note = await promptText({
      title: idx === 0 ? '整章重写' : `从第 ${idx + 1} 段往后重写`,
      placeholder: '想往哪个方向改？可以不填',
      hint: idx === 0 ? '从第一段开始重写，相当于整章重写。原来的版本会保留，可以左右切换。' : `前面 ${idx} 段保留，从这一段开始重新写。原来的版本会保留，可以左右切换。`,
      okText: '开始重写',
    });
    if (note == null) return;
    st.pick = null;
    const u = nodes.get(n.parentId);
    if (!u) return;
    if (!prefix) { await regenerate(n, note); return; }
    const later = laterChapters(n);
    const a = { id: uid(), storyId: story.id, parentId: u.id, role: 'assistant', kind: 'play', text: prefix, createdAt: Date.now() };
    await generate(u, { continueNode: a, rewriteNote: note, carry:plotState(story,pathTo(n.id)).filter(r=>r.anchor === n.id) });
    if (later > 0) toast(`原来后面的 ${later} 章留在旧版本那条分支里`);
  }

  // ───── 回退与分支 ─────
  async function backTo(n) {
    st.undoHead = story.headId;
    story.headId = n.id;
    await saveStory();
    renderFeed();
  }
  async function undoBack() {
    if (!st.undoHead || !nodes.get(st.undoHead)) { st.undoHead = null; renderFeed(); return; }
    story.headId = st.undoHead;
    st.undoHead = null;
    await saveStory();
    renderFeed();
  }

  function branchList() {
    const leaves = [...nodes.values()].filter((n) => !childrenOf(n.id).length);
    const headSet = new Set(headPath().map((n) => n.id));
    return leaves.map((leaf) => {
      const path = pathTo(leaf.id);
      const lastReply = [...path].reverse().find(isPlayReply);
      const lastUser = [...path].reverse().find((n) => n.role === 'user' && n.kind !== 'ooc');
      const said = !lastUser ? '' : lastUser.kind === 'start' ? '开场' : lastUser.kind === 'continue' ? '你：继续' : '你：' + (lastUser.text || '').replace(/\s+/g, ' ').slice(0, 40);
      const body = lastReply ? paragraphs(parseReply(lastReply.text).body)[0] || '' : '';
      return {
        leaf, path, said, snippet: body.slice(0, 36) + (body.length > 36 ? '…' : ''),
        chapters: chapterCount(path),
        title: lastReply ? parseReply(lastReply.text).title : '',
        current: leaf.id === story.headId,
        containsHead: headSet.has(leaf.id) || path.some((x) => x.id === story.headId),
        time: leaf.updatedAt || leaf.createdAt,
      };
    }).sort((a, b) => b.time - a.time);
  }

  async function showBranches() {
    const s = sheet({ title: '分支' });
    const draw = () => {
      s.body.replaceChildren();
      const list = branchList();
      const head = nodes.get(story.headId);
      if (head && childrenOf(head.id).length) {
        s.body.append(el('div', { class: 'card notice', style: { fontSize: '14px' } },
          `你现在停在第 ${chapterCount(headPath())} 章（回退后还没往下写）。`));
      }
      if (list.length <= 1 && !(head && childrenOf(head.id).length)) {
        s.body.append(el('div', { class: 'hint', style: { marginTop: 0 } }, '现在只有一条线。重写某一章、回到中间某一章再往下写，都会自动开出新分支，旧的会留在这里。'));
      }
      for (const b of list) {
        const delBtn = b.current || b.containsHead ? null : el('button', {
          class: 'btn small danger',
          onclick: async (e) => {
            e.stopPropagation();
            if (!confirm('删除这条分支？只删它独有的部分，和当前这条线共用的章节不受影响。')) return;
            await deleteBranch(b.leaf);
            draw();
            renderFeed({ keepScroll: true });
          },
        }, '删除');
        s.body.append(el('div', {
          class: 'card story-card',
          onclick: async () => { story.headId = b.leaf.id; st.undoHead = null; await saveStory(); s.close(); renderFeed(); },
        },
          el('div', { class: 't' }, el('span', { text: `第 ${b.chapters} 章${b.title ? ' · ' + b.title : ''}` }), b.current ? el('span', { class: 'badge', text: '当前' }) : null),
          b.said ? el('div', { class: 'm', text: b.said }) : null,
          b.snippet ? el('div', { class: 'm', style: { color: 'var(--text3)' }, text: b.snippet }) : null,
          el('div', { class: 'row', style: { marginTop: '6px' } },
            el('div', { class: 'd', style: { marginTop: 0, flex: 1 }, text: new Date(b.time).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) }),
            delBtn)
        ));
      }
    };
    draw();
    s.foot.append(el('button', { class: 'btn primary', onclick: () => s.close() }, '关闭'));
  }

  async function deleteBranch(leaf) {
    const keep = new Set(headPath().map((n) => n.id));
    const doomed = [];
    let cur = leaf;
    while (cur && !keep.has(cur.id)) {
      const parent = cur.parentId ? nodes.get(cur.parentId) : null;
      doomed.push(cur);
      if (!parent || childrenOf(parent.id).filter((c) => !doomed.includes(c)).length > 0) break;
      cur = parent;
    }
    for (const n of doomed) { nodes.delete(n.id); await db.del('nodes', n.id).catch(() => {}); }
    toast(`已删除 ${doomed.length} 条记录`);
  }

  // ───── 其他 ─────
  function managePlot(seed) {
    openPlot(story,headPath(),{once:nextDirection(), next:()=>editDirector(), refresh:updateComposer, seed});
  }
  async function editDirector(value = nextDirection()) {
    const anchor = nextAnchor();
    const v = await promptText({
      title: '导演指令', value,
      placeholder: '例：这一轮让他主动出手；节奏放慢一点；这轮写短些',
      hint: '只对下一轮生效，不会写进规则，也不会出现在正文里。',
      okText: '好',
    });
    if (v != null) await saveNext(v,anchor);
  }

  async function pickConnection() {
    const conns = await getConnections();
    if (!conns.length) { go('settings/new'); return; }
    const items = conns.map((c) => ({ key: c.id, label: connLabel(c) + (story.connectionId === c.id ? '  ✓' : ''), hint: c.model }));
    items.push({ key: '__default', label: '跟随默认连接' + (!story.connectionId ? '  ✓' : '') });
    items.push({ key: '__manage', label: '管理连接…' });
    const k = await menu('这个故事用哪个连接', items);
    if (!k) return;
    if (k === '__manage') { go('settings'); return; }
    story.connectionId = k === '__default' ? null : k;
    await saveStory();
    st.conn = await resolveConnection(story);
    updateHeader();
    toast('之后的回复用「' + connLabel(st.conn) + '」');
  }

  async function storyMenu() {
    const leaves = branchList().length;
    const k = await menu(story.title || '故事', [
      ...manualMods().map((m) => ({ key: 'mod:' + m.id, label: `情境：${m.name}${story.manualOn[m.id] ? '  ✓ 开着' : '（关着）'}`, hint: story.manualOn[m.id] ? '点一下关掉' : '点一下打开，之后每轮都带上这个模块' })),
      { key: 'edit', label: '世界设定与规则', hint: '世界设定、开场、弹幕/选项开关、规则和模块；角色在底部“角色”里' },
      { key: 'branch', label: `分支${leaves > 1 ? `（${leaves} 条）` : ''}`, hint: '重写或回退后留下的其他走向' },
      { key: 'cost', label: '花费', hint: '这个故事和本月花了多少' },
      { key: 'ctx', label: '查看发给模型的内容', hint: '排查“为什么他又不像他了”' },
      { key: 'transcript', label: '导出游玩记录', hint: 'JSON 或纯文本；可选带弹幕、选项、番外' },
      { key: 'export', label: '备份这个故事', hint: '含所有分支、手机私信和图片，不含密钥' },
      { key: 'refresh', label: '检查更新并刷新' },
    ]);
    if (!k) return;
    if (k.startsWith('mod:')) {
      const mid = k.slice(4);
      story.manualOn[mid] = !story.manualOn[mid];
      await saveStory();
      updateComposer();
      toast(story.manualOn[mid] ? '已打开，下一轮起带上' : '已关掉');
    } else if (k === 'edit') go(`story/${encodeURIComponent(story.id)}`);
    else if (k === 'branch') showBranches();
    else if (k === 'cost') showCost();
    else if (k === 'ctx') showContext();
    else if (k === 'transcript') openExportDialog(story.id, story.title);
    else if (k === 'refresh') window.dispatchEvent(new Event('moyu:refresh'));
    else if (k === 'export') {
      const data = await exportStory(story.id);
      const d = new Date();
      await saveFile(`墨游_${story.title}_备份_${d.getMonth() + 1}月${d.getDate()}日.json`, JSON.stringify(data));
    }
  }

  async function showCost() {
    const s = sheet({ title: '花费' });
    const logged = await getUsageLog(story.id);
    // 记账清单是新加的：更早的几章从章节上记的用量补进来
    // （记账发生在一章写完时，章节是开始写时建的，所以留 10 分钟余量，免得第一笔重复算）
    const cutoff = logged.length ? logged[0].at - 600000 : Infinity;
    const older = [...nodes.values()]
      .filter((n) => n.role === 'assistant' && n.usageN && (n.createdAt || 0) < cutoff)
      .map((n) => ({ at: n.createdAt || 0, kind: n.kind === 'ooc' ? '出戏' : '正文', model: n.model || '', input: n.usageN.input || 0, cached: n.usageN.cached || 0,
        cacheWrite: n.usageN.cacheWrite || 0, uncached: n.usageN.uncached ?? Math.max(0, (n.usageN.input || 0) - (n.usageN.cached || 0)),
        output: n.usageN.output || 0, est: !!n.usageN.est, cost: n.cost || null }));
    const log = [...older, ...logged].sort((a, b) => a.at - b.at);
    const month = await getMonthSpend();
    const budget = await getBudget();
    const money = (o) => ['CNY', 'USD'].filter((c) => o[c] > 0).map((c) => CUR[c] + (o[c] < 0.01 ? Number(o[c].toPrecision(2)) : o[c].toFixed(2))).join(' + ');
    // 这个故事：按用途汇总（正文 / 整理前情 / 拆角色卡 / 补选项 / 番外…）
    const by = new Map();
    const tot = { CNY: 0, USD: 0, input: 0, cached: 0, cacheWrite: 0, uncached: 0, output: 0, count: 0, est: false, unpriced: 0 };
    for (const x of log) {
      const g = by.get(x.kind) || { CNY: 0, USD: 0, input: 0, output: 0, count: 0 };
      for (const o of [g, tot]) {
        o.input += x.input; o.output += x.output; o.count++;
        o.cached = (o.cached || 0) + (x.cached || 0);
        o.cacheWrite = (o.cacheWrite || 0) + (x.cacheWrite || 0);
        o.uncached = (o.uncached || 0) + (x.uncached ?? Math.max(0, x.input - (x.cached || 0)));
        if (x.cost) o[x.cost.currency] = (o[x.cost.currency] || 0) + x.cost.amount;
      }
      if (x.est) tot.est = true;
      if (!x.cost) tot.unpriced++;
      by.set(x.kind, g);
    }
    const play = by.get('正文');
    const avgIn = play?.count ? Math.round(play.input / play.count) : 0;
    const noPrice = !hasPrice(st.conn);
    // 按次计价：没记上金额的早期调用，按现在的单价补算一个参考数
    const callMode = priceMode(st.conn) === 'call';
    const perCall = callMode ? Number(st.conn.pricePerCall) || 0 : 0;
    const callCount = log.filter((x) => x.kind !== '缓存创建').length;
    const callEst = callMode ? `按次：${callCount} 次 × ${CUR[st.conn.currency || 'CNY']}${perCall} ≈ ${CUR[st.conn.currency || 'CNY']}${(callCount * perCall).toFixed(2)}` : '';
    s.body.append(
      el('div', { class: 'section-title', style: { marginTop: 0 }, text: '这个故事' }),
      el('div', { class: 'card' },
        el('div', { style: { fontSize: '22px', fontWeight: '600' } }, callMode ? `${CUR[st.conn.currency || 'CNY']}${(callCount * perCall).toFixed(2)}` : money(tot) ? (tot.est ? '约 ' : '') + money(tot) : (noPrice ? '没设计价方式，算不出金额' : '—')),
        el('div', { class: 'hint', style: { whiteSpace: 'pre-wrap' } }, (callEst ? callEst + '\n' : '') + `共 ${tot.count} 次调用 · 输入 ${fmtTokens(tot.input)}（命中 ${fmtTokens(tot.cached)} / 写入 ${fmtTokens(tot.cacheWrite)} / 普通 ${fmtTokens(tot.uncached)}） · 输出 ${fmtTokens(tot.output)} token` +
          (avgIn ? `\n正文平均每轮总输入 ${fmtTokens(avgIn)} token；命中缓存的部分仍计入总输入。` : ''))),
      ...(by.size ? [el('div', { class: 'card' }, ...[...by.entries()].map(([k, g]) => el('div', { class: 'row', style: { justifyContent: 'space-between', flexWrap: 'nowrap', fontSize: '14px', padding: '3px 0' } },
        el('span', { text: `${k} × ${g.count}` }),
        el('span', { style: { color: 'var(--text2)' }, text: `入 ${fmtTokens(g.input)}（命中 ${fmtTokens(g.cached)} / 写入 ${fmtTokens(g.cacheWrite)} / 普通 ${fmtTokens(g.uncached)}） · 出 ${fmtTokens(g.output)}${money(g) ? ' · ' + money(g) : ''}` }))))] : []),
      log.length ? el('div', { class: 'section-title', text: '最近的调用' }) : null,
      log.length ? el('div', { class: 'card', style: { padding: '8px 14px' } }, ...log.slice(-30).reverse().map((x) => el('div', { class: 'row', style: { justifyContent: 'space-between', flexWrap: 'nowrap', fontSize: '13px', padding: '4px 0', borderBottom: '1px solid var(--line)' } },
        el('span', { style: { whiteSpace: 'nowrap' }, text: `${new Date(x.at).toTimeString().slice(0, 5)} ${x.kind}` }),
        el('span', { style: { color: 'var(--text2)', textAlign: 'right' }, text: `${x.est ? '约' : ''}入 ${fmtTokens(x.input)}（命中 ${fmtTokens(x.cached)} / 写入 ${fmtTokens(x.cacheWrite)} / 普通 ${fmtTokens(x.uncached ?? x.input - (x.cached || 0))}） · 出 ${fmtTokens(x.output)}${x.cost ? ' · ' + fmtMoney(x.cost) : ''}` })))) : null,
      el('div', { class: 'section-title', text: '本月（所有故事）' }),
      el('div', { class: 'card' },
        el('div', { style: { fontSize: '22px', fontWeight: '600' } }, money(month) || (month.count ? '没设计价方式，算不出金额' : '—')),
        el('div', { class: 'hint' }, `共 ${month.count} 次调用 · 输入 ${fmtTokens(month.input)} · 输出 ${fmtTokens(month.output)} token` +
          (budget.amount ? ` · 提醒线 ${CUR[budget.currency]}${budget.amount}` : ''))),
      el('div', { class: 'hint', style: { whiteSpace: 'pre-wrap' } },
        [noPrice ? '金额要在“设置 → 连接 → 编辑”里选计价方式：按次（每次多少钱）或按 token（每百万 token 多少钱）。不设就只统计次数和 token。' : '',
          tot.est ? '带“约”的是按字数粗估的：这个接口没有返回真实用量。' : '',
          '金额按你设的价格估算；Claude 缓存写入溢价和 Vertex 缓存存储费未计入。实际扣费以官方后台为准。'].filter(Boolean).join('\n'))
    );
    s.foot.append(el('button', { class: 'btn ghost', onclick: () => { s.close(); go('settings'); } }, '去设价格 / 提醒线'), el('button', { class: 'btn primary', onclick: () => s.close() }, '关闭'));
  }

  async function correctChar(n) {
    const cards = branchCards(story,pathTo(n.id)).filter((c) => c.name?.trim());
    if (!cards.length) {
      if (confirm('这个故事还没有角色卡。现在去建？')) go(`story/${encodeURIComponent(story.id)}/cards`);
      return;
    }
    const chapterNo = chapterCount(pathTo(n.id));
    const s = sheet({ title: '这不像他' });
    const sel = el('select');
    cards.forEach((c) => sel.append(el('option', { value: c.id }, c.name)));
    const hit = cards.find((c) => splitNames(c).some((x) => x.length >= 2 && (n.text || '').includes(x)));
    if (hit) sel.value = hit.id;
    const area = el('textarea', { placeholder: '他不会……（写成具体动作）\n例：不会当众道歉；不会一被拒绝就退回去' });
    const regen = el('input', { type: 'checkbox' }); regen.checked = true;
    s.body.append(
      el('div', { class: 'field' }, el('label', { text: '是谁' }), sel),
      el('div', { class: 'field' }, el('label', { text: '哪里不像' }), area,
        el('div', { class: 'hint', text: `会写进他的性格与底线，标上“第 ${chapterNo} 章纠正”。` })),
      el('div', { class: 'switch-row' }, el('div', { class: 'lbl' }, '记下后重写这一章', el('small', { text: '原版本保留，可以左右切换' })), el('label', { class: 'switch' }, regen, el('span'))),
    );
    s.foot.append(
      el('button', { class: 'btn ghost', onclick: () => s.close() }, '取消'),
      el('button', {
        class: 'btn primary',
        onclick: async () => {
          const text = area.value.trim().replace(/\n+/g, '；');
          if (!text) { toast('写一下哪里不像'); return; }
          const card = story.cards.find((c) => c.id === sel.value);
          if (!card) return;
          card.forbid = (card.forbid?.trim() ? card.forbid.trim() + '\n' : '') + `${text}（第${chapterNo}章纠正）`;
          card.updatedAt = Date.now();
          await saveStory();
          s.close();
          toast(`已写进「${card.name}」的性格与底线`);
          if (regen.checked) regenerate(n, `上一版里${card.name}不像他自己：${text}。按他的角色卡重写这一章。`);
        },
      }, '记下'));
    setTimeout(() => area.focus(), 80);
  }

  async function showContext() {
    const draft = ta.value.trim();
    const path = headPath();
    const previewPath = draft ? [...path, composerTurn(st.ooc ? 'ooc' : 'play', draft)] : path;
    const lastCtx = !draft && st.lastCtxNodeId === story.headId ? st.lastCtx : null;
    const ctx = lastCtx || buildContext(story, previewPath, { phone:st.ooc?'':await phoneArchive(story.id,previewPath), showThought: getPrefs().showThought, budgetChars: inputBudgetChars(st.conn), modules: st.modules, globalMemo: st.globalMemo });
    const s = sheet({ title: lastCtx ? (headPath().at(-1)?.error?.kind === 'input_budget' ? '上轮未发送的内容' : '上一轮发给模型的内容') : draft ? '本轮草稿将发送的内容' : '按当前分支预览上下文' });
    const i = ctx.info;
    const block = (label, text, open = false) => {
      const d = el('details', { class: 'card', style: { padding: '10px 12px' } }, el('summary', { style: { cursor: 'pointer', fontSize: '14px' }, text: label }), el('pre', { class: 'raw', text }));
      if (open) d.open = true;
      return d;
    };
    s.body.append(...[
      el('div', { class: 'hint', style: { marginTop: 0, marginBottom: '10px' } },
        `共约 ${i.totalChars.toLocaleString()} 字（粗估约 ${approxTokens(i.totalChars).toLocaleString()} token），输入预算 ${i.budgetChars.toLocaleString()} 字，${i.count} 条消息。` +
        (i.memoryPlan === 'lean' ? '精简方案。' + (i.fastPath ? '本轮无需检索。' : '') : '常规方案。') +
        (i.coreOmitted ? '核心记忆有 '+i.coreOmitted+' 条未带入。' : '') +
        (i.trimmed ? `最早的 ${i.trimmed} 条因为太长没有发送。` : '') +
        (i.memoryMode === 'layered' ? `核心栏带入 ${i.coreIncluded} 条，检索补回关键事实 ${i.coreRecalled} 条。` : '') +
        (i.continuity ? `按场景接续，召回 ${i.retrievalHits.length+(i.historyCount||0)} 条历史记忆。` : i.memoryMode === 'layered' ? '分层记忆模式。' : '整包档案模式。')),
      i.evidence ? el('div', { class:'hint', text:describeEvidence(i.evidence) }) : null,
      i.continuity ? el('div', { class: 'card', style: { fontSize: '14px', lineHeight: '1.6' } },
        el('div', { text: '原文章节：' + (i.continuity.kept.join('、') || '无') }),
        i.continuity.excerpts.length ? el('div', { text: '额外引用：第 ' + i.continuity.excerpts.join('、') + ' 章' }) : null,
        ...i.continuity.automatic.map((hit) => el('div', { text: i.memoryPlan === 'lean' ? '定向引用第 '+hit.chapter+' 章 · '+hit.reason : `自动找回第 ${hit.chapter} 章 · 线索：${hit.reason} · ${hit.fresh ? '本轮命中，之后保留 ' + hit.rounds + ' 轮' : '沿用，本场还可带 ' + hit.rounds + ' 轮（含本轮）'}` })),
        i.continuity.sceneOmitted.length ? el('div', { text: '当前场景中未带整章原文：' + i.continuity.sceneOmitted.join('、') }) : null,
        i.continuity.omitted.length ? el('div', { text: '未带整章原文的待整理章节：' + i.continuity.omitted.join('、') }) : null) : null,
      el('div', { class: 'card', style: { fontSize: '14px', lineHeight: 1.7 } },
        el('div', {}, '角色卡：', i.cards?.length ? i.cards.join('、') : '无'),
        el('div', {}, '在场：', i.present?.length ? i.present.join('、') : '无'),
        el('div', {}, '规则模块：', i.modules?.length ? i.modules.join('、') : '无')),
      i.omittedCore?.length ? block('核心栏未带入 · '+i.omittedCore.length+' 条', i.omittedCore.map(r => '第'+r.from+(r.from === r.to ? '' : '–'+r.to)+'章 · '+r.preview+(r.recalled ? '（检索已补回）' : '')).join('\n')) : null,
      i.materials?.length ? block('本轮选材依据', i.materials.map(m=>[m.source,m.chapter && '第'+(m.from && m.from!==m.chapter ? m.from+'–' : '')+m.chapter+'章',m.id,m.reason,m.chars+'字'].filter(Boolean).join(' · ')).join('\n')) : null,
      ...(i.parts || []).map((p) => block(`${p.label} · ${p.chars.toLocaleString()} 字`, p.text)),
      block(`剧情对话 · ${i.historyChars.toLocaleString()} 字`, ctx.messages.map((m) => `【${m.role === 'user' ? '玩家' : 'GM'}】\n${m.content}`).join('\n\n')),
      i.tail ? block('末尾提醒（贴在最后一条玩家消息里）', i.tail.trim(), true) : null,
    ].filter(Boolean));
    s.foot.append(el('button', {
      class: 'btn', onclick: () => navigator.clipboard?.writeText(`${ctx.system}\n\n${ctx.messages.map((m) => `【${m.role}】\n${m.content}`).join('\n\n')}`).then(() => toast('已复制'), () => toast('复制失败')),
    }, '复制全部'), el('button', { class: 'btn primary', onclick: () => s.close() }, '关闭'));
  }

  let destroyed = false;
  // 别处（记忆页）开始的整理：每秒刷新一下状态行，直到它结束
  const archTimer = setInterval(() => { if (!st.archiving && (st.extShown || archivingNow(story.id))) updateComposer(); }, 1000);
  const onCheckpoint = (e) => {
    const d = e.detail || {};
    if (d.storyId !== story.id) return;
    const n = nodes.get(d.nodeId);
    if(n&&d.milestones){n.milestones=d.milestones;indexOrigins(nodes);}
    if (n && n.checkpoint !== d.mem) { n.checkpoint = d.mem; if (!destroyed && !st.archiving) renderFeed({ keepScroll: true }); }
  };
  const onMarks=({detail:d})=>{
    if(d.storyId===story.id&&nodes.has(d.nodeId))nodes.get(d.nodeId).milestones=d.marks;
  };
  window.addEventListener('moyu:milestones',onMarks);
  window.addEventListener('moyu:checkpoint', onCheckpoint);
  // 存档员新建了角色卡（可能是别的页面发起的）：换成最新的卡，免得之后保存故事时把新卡覆盖掉
  const onCards = (e) => { if (e.detail?.storyId === story.id && Array.isArray(e.detail.cards)) story.cards = e.detail.cards; };
  window.addEventListener('moyu:cards', onCards);
  // 别的页面改了这个故事或某一章（角色卡、记忆、设定……）：换成最新的，免得后台写完时把别人的改动盖掉
  const unwatch = watchStory(story, () => { if (!destroyed) renderFeed({ keepScroll: true }); });
  let nodesDirty = false;
  const onPut = (e) => {
    const { store, obj } = e.detail || {};
    if (store !== 'nodes' || !obj || obj.storyId !== story.id) return;
    const mine = nodes.get(obj.id);
    if (mine === obj || obj.id === st.streaming?.id) return;
    nodes.set(obj.id, JSON.parse(JSON.stringify(obj)));
    if(obj.milestones||mine?.milestones)indexOrigins(nodes);
    nodesDirty = true;
  };
  window.addEventListener('moyu:put', onPut);
  const recoverArchive = async () => {
    if (destroyed || archivingNow(story.id)) return;
    const first = pendingChapters(headPath()).pending[0];
    if (await archiveRecovery(story.id, first?.id)) await autoArchive(true);
  };
  const onVisible = () => {
    if (document.visibilityState !== 'visible' || destroyed) return;
    void recoverArchive();
    const node = st.streaming && nodes.get(st.streaming.id);
    relayRetry = 0;
    if (node?.relayJob) { reconnectRequested = true; st.streaming.ctrl.abort('reconnect'); }
    else if (jobs) reconnectRequested = true; // 上一次正在收尾，收完马上接回
    else void resumePending();
  };
  const onOnline = () => { relayRetry = 0; if (!destroyed && !jobs && document.visibilityState === 'visible') void resumePending(); };
  window.addEventListener('online', onOnline);
  document.addEventListener('visibilitychange', onVisible);
  renderFeed();
  requestAnimationFrame(fit);
  void recoverArchive();
  void resumePending();
  const destroy = () => {
    if (destroyed) return;
    const other = st.ooc ? 'play' : 'ooc';
    if (ta.value || drafts[other]) playDrafts.set(id,{drafts,head:story.headId,text:ta.value,ooc:st.ooc});
    else playDrafts.delete(id);
    destroyed = true;
    clearInterval(archTimer);
    window.removeEventListener('moyu:milestones',onMarks);
    window.removeEventListener('moyu:checkpoint', onCheckpoint);
    window.removeEventListener('moyu:cards', onCards);
    window.removeEventListener('moyu:put', onPut);
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('online', onOnline);
    clearTimeout(relayTimer);
    unwatch();
    if (st.streaming) st.streaming.ctrl.abort('leave');
  };
  destroy.hasHiddenDraft = () => !!drafts[st.ooc?'play':'ooc'].trim();
  destroy.busy = () => jobs > 0 || st.sending;
  destroy.onIdle = (fn) => { idleCbs.add(fn); return () => idleCbs.delete(fn); };
  // 从后台切回来：连接、模块可能在设置里改过，重新拿一下；别处改过的章节重新画
  destroy.show = async () => {
    try { st.modules = await getModules(); } catch {}
    try { st.globalMemo = await getGlobalMemo(); } catch {}
    if (!st.streaming) { try { st.conn = await resolveConnection(story); } catch {} }
    if (nodesDirty || !st.streaming) { nodesDirty = false; renderFeed({ keepScroll: true }); }
    updateComposer();
    requestAnimationFrame(fit);
    void resumePending();
  };
  return destroy;
}
