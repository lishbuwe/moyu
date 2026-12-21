// 墨游 · 讨论页：列表 + 单个讨论

import { openReferencePanel, receipt } from './reference-panel.js';
import { getScope, resolveRefs, referenceBlock } from '../references.js';
import { compressPhoto, validPhoto, MAX_IMAGES } from '../vision.js';
import { db } from '../db.js';
import { el, toast, sheet, menu, promptText, autoGrow, ago, pickRawFile } from '../util.js';
import { go, getConnections, resolveConnection, connLabel, getGlobalMemo, setGlobalMemo, getPrefs } from '../state.js';
import { inlineText } from '../inline.js';
import { stripReasoning } from '../reasoning.js';
import { pageRequest } from '../memory-request.js';
import { ApiError } from '../api.js';
import { normalizeUsage, computeCost, fmtMoney, recordUsage } from '../cost.js';
import { openStoryEditor } from './story-edit.js';
import { readAttachment } from '../attachments.js';
import { attachmentCard } from './attachment-ui.js';
import {
  listDiscussions, getDiscussion, saveDiscussion, deleteDiscussion, newDiscussion,
  buildDiscussContext, chatMessages, changesPrompt, parseChanges, describeChange, applyChanges,
  loadStoryState, getUndo, undoLast, NEWSTORY_PROMPT, parseNewStory,
} from '../discuss.js';

export async function render(root, { id }) {
  if (id) return renderChat(root, id);
  return renderList(root);
}

// ───────────── 列表 ─────────────
async function renderList(root) {
  const [list, stories, memo] = await Promise.all([listDiscussions(), db.all('stories'), getGlobalMemo()]);
  const titleOf = new Map(stories.map((s) => [s.id, s.title || '未命名故事']));
  const wrap = el('div', { class: 'wrap' });

  const start = async () => {
    const items = [{ key: '', label: '🌐 全局', hint: '所有故事通用的写法、规则、偏好；也能聊出新故事' }];
    stories.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).forEach((s) => items.push({ key: s.id, label: '📖 ' + (s.title || '未命名故事'), hint: '读这个故事的设定、角色卡和前情档案' }));
    const k = await menu('讨论什么？', items);
    if (k === null) return;
    const d = newDiscussion(k, k ? titleOf.get(k) : '全局');
    await saveDiscussion(d);
    go('discuss/' + encodeURIComponent(d.id));
  };

  wrap.append(
    el('button', { class: 'btn primary block', style: { margin: '4px 0 12px' }, onclick: start }, '＋ 新讨论'),
    el('div', { class: 'card', style: { cursor: 'pointer' }, onclick: async () => {
      const v = await promptText({ title: '全局备忘', value: memo, hint: '所有故事每一轮都会带上这里的内容，越短越省钱。讨论里“整理成修改”选了“全局”的规则会追加到这里。', okText: '保存' });
      if (v === null) return;
      await setGlobalMemo(v.trim());
      toast('已保存');
      go('discuss');
    } },
      el('div', { style: { fontWeight: '600' } }, '🌐 全局备忘'),
      el('div', { class: 'hint', style: { marginTop: '4px' }, text: memo ? `${memo.length} 字 · 每个故事每轮都会带上 · 点开修改` : '空的。所有故事每一轮都会带上这里的内容。' })),
  );

  if (!list.length) wrap.append(el('div', { class: 'empty' }, '还没有讨论。', el('br'), '可以选一个故事，聊人设、纠正剧情，聊完一键写回。'));
  for (const x of list) {
    const scope = x.storyId ? (titleOf.get(x.storyId) || '（故事已删除）') : '全局';
    wrap.append(el('div', { class: 'card story-card', onclick: () => go('discuss/' + encodeURIComponent(x.id)) },
      el('div', { class: 't' }, el('span', { text: x.title || scope }),
        el('button', { class: 'icon-btn', 'aria-label': '更多', onclick: async (e) => {
          e.stopPropagation();
          const k = await menu(x.title || scope, [{ key: 'rename', label: '重命名' }, { key: 'del', label: '删除', danger: true }]);
          if (k === 'rename') {
            const d = await getDiscussion(x.id);
            const v = await promptText({ title: '重命名', value: d.title, multiline: false });
            if (v?.trim()) { d.title = v.trim(); await saveDiscussion(d); go('discuss'); }
          } else if (k === 'del' && confirm('删除这个讨论？已经写回的修改不受影响。')) { await deleteDiscussion(x.id); go('discuss'); }
        } }, '⋯')),
      el('div', { class: 'm', text: (x.storyId ? '📖 ' : '🌐 ') + scope + ` · ${x.count || 0} 条` }),
      el('div', { class: 'd', text: ago(x.updatedAt) })));
  }

  root.append(el('div', { class: 'view' },
    el('div', { class: 'topbar' }, el('div', { class: 'title', style: { paddingLeft: '6px', minHeight: '36px', display: 'flex', alignItems: 'center' } }, '讨论')),
    el('div', { class: 'scroll' }, wrap)));
}

// ───────────── 单个讨论 ─────────────
async function renderChat(root, id) {
  const d = await getDiscussion(id);
  if (!d) { toast('找不到这个讨论'); go('discuss'); return; }
  const storyTitle = d.storyId ? ((await db.get('stories', d.storyId))?.title || '（故事已删除）') : '全局';
  let conn = null;
  const pickConn = async () => {
    const list = await getConnections();
    conn = (d.connId && list.find((c) => c.id === d.connId)) || (d.storyId ? await resolveConnection(await db.get('stories', d.storyId)) : await resolveConnection(null));
  };
  await pickConn();
  let ctrl = null;
  let destroyed = false;
  d.pendingAttachments = d.pendingAttachments || [];
  let scope=await getScope(id),manual=[],loadingPhoto=false;
  d.pendingImages=Array.isArray(d.pendingImages)?d.pendingImages.filter(validPhoto):[];
  const refBtn=el('button',{class:'chip',onclick:()=>{
    if (jobs) return toast('等本轮结束后再改引用');
    openReferencePanel(d,scope,manual,ta.value,(config,hits)=>{
      scope=config;manual=hits;drawPending();
    }).catch(e=>toast(e.message));
  }});
  async function addPhotos(files,reuse) {
    if(loadingPhoto || jobs || attachBtn.disabled) return toast('请稍候再添加图片');
    if (!files.length && !reuse) return;
    if (d.pendingImages.length+(reuse?1:files.length)>MAX_IMAGES) return toast('每轮最多 4 张图片');
    loadingPhoto=true;photoBtn.disabled=true;
    try {
      const photos=[];
      if(reuse) photos.push(reuse);
      for(const file of files) photos.push(await compressPhoto(file));
      d.pendingImages.push(...photos);
      try { await saveDiscussion(d); } catch(e) { d.pendingImages.splice(-photos.length);throw e; }
      drawPending();
    } catch(e) { toast(e.message,4500); }
    finally { loadingPhoto=false;photoBtn.disabled=false; }
  }
  const photoBtn=el('button',{class:'chip',onclick:()=>{
    const input=el('input',{type:'file',accept:'image/*',multiple:true});
    input.onchange=()=>addPhotos([...input.files]);input.click();
  }},'图片');
  function gallery(images,pending=false) {
    if(!Array.isArray(images) || !images.some(validPhoto)) return null;
    return el('div',{class:'mx-images'},...images.filter(validPhoto).map((pic,i)=>{
      const preview=()=>{
        const s=sheet({title:'查看图片'});
        s.body.append(el('img',{class:'mx-preview',src:pic.data,alt:'讨论图片'}));
        if (!pending) s.foot.append(el('button',{class:'btn primary',onclick:()=>{s.close();addPhotos([],pic);}},'再次附上'));
      };
      return el('div',{class:'mx-thumb'},el('button',{onclick:preview},el('img',{alt:'查看图片 '+(i+1),src:pic.data,loading:'lazy'})),
        pending?el('button',{class:'mx-remove','aria-label':'移除图片 '+(i+1),onclick:async()=>{
          if (jobs || loadingPhoto) return;
          const prev=d.pendingImages;d.pendingImages=prev.filter((_,j)=>i!==j);
          try {await saveDiscussion(d);} catch(e){d.pendingImages=prev;toast(e.message);}
          drawPending();
        }},'×'):null);
    }));
  }
  const pendingFiles = el('div', { class: 'pending-attachments' });
  const drawPending = () => {
    refBtn.textContent='资料库'+(manual.length?' · 本轮 '+manual.length:scope.auto?' · 自动':'');
    refBtn.classList.toggle('on',!!manual.length||scope.auto);
    pendingFiles.replaceChildren(...(d.pendingImages.length?[gallery(d.pendingImages,true),
      el('div',{class:'hint'},'图片仅本轮发送，需视觉模型，可能额外计费。压缩图随讨论备份。')]:[]),...d.pendingAttachments.map(a => attachmentCard(a, {
    storyId: d.storyId, onChange: () => saveDiscussion(d).catch(e => toast('附件保存失败：' + e.message)),
    onRemove: async () => { d.pendingAttachments = d.pendingAttachments.filter(x => x.id !== a.id); await saveDiscussion(d); drawPending(); },
  })));
  };
  const attachBtn = el('button', { class: 'chip', onclick: async () => {
    if (jobs || loadingPhoto) return toast('请稍候再添加附件');
    const file = await pickRawFile('.png,.json,.txt,.md'); if (!file) return;
    attachBtn.disabled = true;
    try {
      const attachment = await readAttachment(file);
      d.pendingAttachments.push(attachment);
      try { await saveDiscussion(d); } catch (e) { d.pendingAttachments.pop(); throw e; }
      drawPending(); toast('已在本机拆解，未调用API');
    } catch (e) { toast('附件读取失败：' + e.message, 5000); }
    finally { attachBtn.disabled = false; }
  } }, '📎 上传并拆卡');

  const titleEl = el('div', { class: 'title' });
  const chip = el('button', { class: 'model-chip', onclick: () => chooseConn() });
  const feed = el('div', { class: 'feed disc-feed' });
  const scroller = el('div', { class: 'scroll' }, feed);
  const ta = el('textarea', { rows: 1, placeholder: '自由输入…' });
  const sendBtn = el('button', { class: 'send', onclick: () => (ctrl ? ctrl.abort() : onSend()) }, '发送');
  const chipChanges = el('button', { class: 'chip', onclick: () => { if (!jobs && !ctrl) onSendJob(makeChanges); } }, '✍️ 整理成修改');
  const chipNew = el('button', { class: 'chip', onclick: () => { if (!jobs && !ctrl) onSendJob(makeNewStory); } }, '＋ 生成新故事');
  const chipCh = el('button', { class: 'chip', onclick: () => chooseChapters() });
  const composer = el('div', { class: 'composer' },
    pendingFiles,
    el('div', { class: 'bar' }, refBtn,photoBtn,attachBtn, chipChanges, d.storyId ? chipCh : null, chipNew),
    el('div', { class: 'inrow' }, ta, sendBtn));
  const draftBar = el('div', { class: 'bar' });
  // 待确认草稿入口：整理成修改 / 生成新故事的结果先存进讨论，切走或关窗都不丢，回来点开确认
  function drawPendingDrafts() {
    draftBar.replaceChildren();
    if (d.pendingChanges?.changes?.length)
      draftBar.append(el('button', { class: 'chip', onclick: () => openPendingChanges() }, `📝 ${d.pendingChanges.changes.length} 条修改待确认`));
    if (d.pendingNewStory)
      draftBar.append(el('button', { class: 'chip', onclick: () => openPendingNewStory() }, '📖 新故事草稿待确认'));
    draftBar.style.display = draftBar.childElementCount ? '' : 'none';
  }
  ta.addEventListener('paste',e=>{
    const files=[...(e.clipboardData?.files||[])].filter(f=>f.type.startsWith('image/'));
    if(files.length){e.preventDefault();addPhotos(files);}
  });
  autoGrow(ta);
  drawPending();
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); onSend(); } });

  root.append(el('div', { class: 'view' },
    el('div', { class: 'topbar' },
      el('button', { class: 'icon-btn', 'aria-label': '返回', onclick: () => go('discuss') }, '‹'),
      titleEl, chip,
      el('button', { class: 'icon-btn', 'aria-label': '更多', onclick: () => moreMenu() }, '⋯')),
    scroller, draftBar, composer));

  async function header() {
    let chars = 0;
    try { chars = (await buildDiscussContext(d)).system.length; } catch {}
    titleEl.replaceChildren(d.title || storyTitle, el('div', { class: 'sub', text: `${d.storyId ? '📖 ' + storyTitle : '🌐 全局'} · 资料约 ${chars} 字` }));
    chip.textContent = conn ? connLabel(conn) : '未连接';
    chip.classList.toggle('warn', !conn);
    chipCh.textContent = d.chapters ? `带原文 ${d.chapters} 章` : '不带原文';
    chipCh.classList.toggle('on', !!d.chapters);
  }

  function bubble(m) {
    if (m.role === 'note') {
      return el('div', { class: 'disc-note' }, el('div', { text: m.content }),
        m.undo ? el('button', { class: 'btn small ghost', style: { marginTop: '6px' }, onclick: async () => {
          const u = await getUndo();
          if (!u || u.at !== m.undo) { toast('只能撤销最近一次写回'); return; }
          if (!confirm('撤销这次写回？设定、角色卡、前情档案和全局备忘会回到写回之前。')) return;
          try { await undoLast(); } catch(e){toast(e.message);return;}
          m.content += '\n（已撤销）';
          delete m.undo;
          await saveDiscussion(d);
          draw();
          toast('已撤销');
        } }, '撤销这次写回') : null);
    }
    const body = el('div', { class: 'disc-text' }, inlineText((m.role==='assistant'?stripReasoning(m.content,{streaming:true}):m.content) || (m.streaming ? '…' : ''), getPrefs().emphasis !== false, getPrefs().dialogueTint !== false));
    const meta = [m.cost ? fmtMoney(m.cost) : '', m.error || ''].filter(Boolean).join(' · ');
    return el('div', { class: 'disc-msg ' + (m.role === 'user' ? 'me' : 'ai') + (m.error ? ' err' : '') }, body,
      gallery(m.images),
      Array.isArray(m.references) && m.references.length ? receipt(m.references) : null,
      ...(m.attachments || []).map(a => attachmentCard(a, { storyId: d.storyId, onChange: () => saveDiscussion(d).catch(e => toast(e.message)) })),
      meta ? el('div', { class: 'disc-meta', text: meta }) : null);
  }

  function draw(stick = true, force = false) {
    if (!d.messages.length) {
      feed.replaceChildren(el('div', { class: 'empty' },
        d.storyId ? `会带上「${storyTitle}」的设定、角色卡和前情档案。` : '会带上全局备忘、默认规则和规则模块库。',
        el('br'), '聊完点下面的“整理成修改”，确认后写回。'));
      return;
    }
    // 贴底只在用户本来就在底部附近时发生；打开/切回页面用 force 直接落到最后一条
    const near = scroller.clientHeight === 0 || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
    feed.replaceChildren(...d.messages.map(bubble));
    if (stick && (force || near)) requestAnimationFrame(() => { scroller.scrollTop = scroller.scrollHeight; });
  }

  async function callModel(system, messages, maxTokens, onText) {
    if (!conn) { toast('先在设置里添加一个连接'); throw new Error('no conn'); }
    ctrl = new AbortController();
    sendBtn.textContent = '停止';
    sendBtn.classList.add('stop');
    try {
      const r = await pageRequest(conn, { system, messages, maxTokens, signal: ctrl.signal, onText: (_, full) => onText && onText(full) });
      const inChars = system.length + messages.reduce((a, m) => a + m.content.length, 0);
      const u = normalizeUsage(r.usage, { inChars, outChars: r.text.length });
      return { text: r.text, cost: computeCost(u, conn), usage: u };
    } finally {
      ctrl = null;
      sendBtn.textContent = '发送';
      sendBtn.classList.remove('stop');
    }
  }

  let jobs = 0;
  const idleCbs = new Set();
  async function onSend() {
    if (ctrl || jobs) return;
    if(loadingPhoto || attachBtn.disabled) return toast('附件仍在处理中');
    return onSendJob(onSendInner);
  }
  async function onSendJob(action) {
    jobs++;
    try { return await action(); } catch (e) { toast(e.message,5000); }
    finally { jobs--; if (!jobs) idleCbs.forEach((f) => { try { f(); } catch {} }); }
  }
  async function onSendInner() {
    const original=ta.value;
    const text = original.trim() || (d.pendingImages.length?'请结合这次附上的图片讨论。':'') || (d.pendingAttachments.length ? '请根据我勾选的附件内容进行讨论。' : '');
    if (!text) return;
    if (!conn) { toast('先在设置里添加一个连接'); return; }
    const references=await resolveRefs(scope,id,text,manual);
    const user = { role: 'user', content: text, attachments: d.pendingAttachments,images:d.pendingImages };
    if (chatMessages({ messages: [...d.messages, user] }).reduce((n,m) => n + m.content.length, 0) > 200000) {
      toast('讨论资料超过20万字，请少选附件内容或关闭旧附件携带', 5000); return;
    }
    const restore=()=>{
      d.pendingAttachments=[...user.attachments,...d.pendingAttachments];
      d.pendingImages=[...user.images,...d.pendingImages];
      drawPending();
    };
    d.messages.push(user); d.pendingAttachments = [];d.pendingImages=[];
    try { await saveDiscussion(d); } catch (e) { d.messages.pop(); restore(); toast('保存失败，请重试', 4000); return; }
    if (ta.value===original) ta.value = '';
    ta.dispatchEvent(new Event('input'));
    drawPending();
    if (d.messages.filter((m) => m.role === 'user').length === 1 && (!d.title || d.title === storyTitle)) d.title = text.slice(0, 18);
    const a = { role: 'assistant', content: '', streaming: true };
    d.messages.push(a);
    draw();
    let last = 0;
    try {
      await saveDiscussion(d);
      const { system } = await buildDiscussContext(d);
      const msgs = chatMessages({ messages: d.messages.slice(0, -1) });
      if (user.images.length) msgs.at(-1).images=user.images;
      if (references.length) a.references=references.map(({label,text})=>({label,text}));
      const r = await callModel(system+referenceBlock(references), msgs, Number(conn.maxTokens) || 8000, (full) => {
        a.content = full;
        const node = feed.lastChild?.querySelector('.disc-text');
        if (node) node.replaceChildren(inlineText(full, getPrefs().emphasis !== false, getPrefs().dialogueTint !== false));
        if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120) scroller.scrollTop = scroller.scrollHeight;
        if (Date.now() - last > 1500) { last = Date.now(); saveDiscussion(d).catch(() => {}); }
      });
      a.content = r.text;
      a.cost = r.cost;
      recordUsage({ kind: '讨论', storyId: d.storyId, model: conn.model, usage: r.usage, cost: r.cost });
    } catch (e) {
      if (e?.message !== 'no conn') {
        a.content = e?.partial || a.content || '';
        a.error = e instanceof ApiError && e.kind === 'aborted' ? '已停止' : '出错：' + (e?.message || e);
        if (!a.content.trim()) { d.messages.pop(); d.messages.pop(); restore(); ta.value = [text,ta.value].filter(Boolean).join('\n'); ta.dispatchEvent(new Event('input')); toast(a.error, 4000); }
      }
    }
    delete a.streaming;
    if(d.messages.includes(a)) { manual=[];drawPending(); }
    await saveDiscussion(d);
    if (!destroyed) draw();
  }

  async function makeChanges() {
    if (ctrl) { toast('等这条回复写完再整理'); return; }
    if (!d.messages.some((m) => m.role === 'assistant' && m.content?.trim())) { toast('先聊几句再整理'); return; }
    if (d.pendingChanges?.changes?.length && !confirm('已有一份没确认的修改草稿，再次整理会覆盖它。继续？')) return;
    let sheetOpen = true;
    let cancelled = false;
    const s = sheet({ host: root, title: '整理成修改', onClose: () => { sheetOpen = false; } });
    const status = el('div', { class: 'hint', text: '正在整理…（只调用一次，量不大）。关掉这个窗口不会停，整理完会存成待确认草稿。' });
    s.body.append(status);
    s.foot.append(el('button', { class: 'btn ghost', onclick: () => { cancelled = true; ctrl?.abort(); s.close(); } }, '取消'));
    try {
      const { system } = await buildDiscussContext(d);
      const msgs = chatMessages(d);
      msgs.push({ role: 'user', content: changesPrompt(d) });
      if (msgs.length > 1 && msgs[msgs.length - 2].role === 'user') msgs.splice(msgs.length - 1, 0, { role: 'assistant', content: '（继续）' });
      const r = await callModel(system, msgs, 4000);
      if (cancelled) return;   // 取消按下的瞬间回复刚好到齐：以取消为准，不留草稿
      recordUsage({ kind: '整理修改', storyId: d.storyId, model: conn.model, usage: r.usage, cost: r.cost });
      const changes = parseChanges(r.text, !!d.storyId);
      if (!changes.length) {
        if (sheetOpen) status.textContent = '讨论里没有找到可以写回的结论。';
        else toast('整理完了：讨论里没有可以写回的结论', 4000);
        return;
      }
      // 先落盘成待确认草稿，再展示：中途切走、关窗、页面被回收都不丢；仍须律律确认才写回
      d.pendingChanges = { at: Date.now(), cost: r.cost || 0, changes };
      await saveDiscussion(d);
      drawPendingDrafts();
      if (sheetOpen) { s.close(); void openPendingChanges(); }
      else toast(`整理完成：${changes.length} 条修改待确认`, 4000);
    } catch (e) {
      if (e instanceof ApiError && e.kind === 'aborted') return;
      if (sheetOpen) status.textContent = '整理失败：' + (e?.message || e);
      else toast('整理失败：' + (e?.message || e), 4000);
    }
  }

  // 待确认草稿的确认界面：勾选、改字、改去向都会存回草稿，关窗不丢；点“写回”才落字
  async function openPendingChanges() {
    const pending = d.pendingChanges;
    if (!pending?.changes?.length) return;
    const changes = pending.changes;
    const state = d.storyId ? await loadStoryState(d.storyId) : null;
    if (d.pendingChanges !== pending) return;   // 等待期间草稿被处理掉了
    const s = sheet({ host: root, title: '待确认的修改' });
    const status = el('div', { class: 'hint', text: `${changes.length} 条修改，默认全选。不要的取消勾选，文字可以直接改。${pending.cost ? '（这次整理 ' + fmtMoney(pending.cost) + '）' : ''}` });
    const list = el('div');
    const applyBtn = el('button', { class: 'btn primary' });
    const count = () => { const n = changes.filter((c) => c.on).length; applyBtn.textContent = n ? `写回 ${n} 条` : '写回'; applyBtn.disabled = !n; };
    const persist = () => { saveDiscussion(d).catch(() => {}); };
    for (const c of changes) {
      const lbl = el('span', { class: 'chg-lbl', text: describeChange(c, state) });
      const cb = el('input', { type: 'checkbox' });
      cb.checked = c.on !== false;
      cb.addEventListener('change', () => { c.on = cb.checked; item.classList.toggle('off', !c.on); count(); persist(); });
      const txt = el('textarea', { class: 'chg-text' });
      txt.value = c.text;
      txt.addEventListener('input', () => { c.text = txt.value; });
      txt.addEventListener('change', persist);
      let dest = null;
      if (c.target === 'rules' && d.storyId) {
        const b1 = el('button', { class: 'seg' }, '本故事规则');
        const b2 = el('button', { class: 'seg' }, '全局');
        const set = (v) => { c.dest = v; b1.classList.toggle('on', v === 'story'); b2.classList.toggle('on', v === 'global'); lbl.textContent = describeChange(c, state); persist(); };
        b1.onclick = () => set('story');
        b2.onclick = () => set('global');
        set(c.dest || 'story');
        dest = el('div', { class: 'segs' }, b1, b2);
      }
      if (d.storyId && (c.target === 'direction' || (c.target === 'memory' && c.field === 'threads'))) {
        const guide = el('button',{class:'seg'},'持续引导');
        const thread = el('button',{class:'seg'},'普通暗线');
        const choose = (target) => {
          c.target = target;
          c.field = target === 'memory' ? 'threads' : '';
          guide.classList.toggle('on',target === 'direction');
          thread.classList.toggle('on',target === 'memory');
          lbl.textContent = describeChange(c,state);
        };
        guide.onclick = ()=>{choose('direction');persist();};
        thread.onclick = ()=>{choose('memory');persist();};
        thread.disabled = !state?.cp;
        choose(c.target);
        dest = el('div',{class:'segs'},guide,thread);
      }
      const item = el('div', { class: 'card chg' },
        el('label', { class: 'chg-head' }, cb, lbl),
        dest,
        c.target === 'world' && c.op === 'replace' && c.old ? el('div', { class: 'chg-old', text: '原文：' + c.old }) : null,
        txt,
        c.why ? el('div', { class: 'hint', text: c.why }) : null);
      item.classList.toggle('off', c.on === false);
      list.append(item);
      setTimeout(() => autoGrow(txt, 0.3), 0);
    }
    s.body.append(status, list);
    const discardBtn = el('button', { class: 'btn ghost', onclick: async () => {
      if (!confirm('丢弃这份修改草稿？还没写回的内容会没掉。')) return;
      d.pendingChanges = null;
      await saveDiscussion(d);
      drawPendingDrafts();
      s.close();
      toast('草稿已丢弃');
    } }, '丢弃草稿');
    s.foot.replaceChildren(discardBtn, el('button', { class: 'btn ghost', onclick: () => s.close() }, '先不写回'), applyBtn);
    count();
    applyBtn.onclick = async () => {
      applyBtn.disabled = true;
      try {
        const { done, newStory } = await applyChanges(d, changes);
        const u = await getUndo();
        if (done.length) d.messages.push({ role: 'note', content: '已写回：\n' + done.map((x) => '· ' + x).join('\n'), undo: u?.at });
        d.pendingChanges = null;
        await saveDiscussion(d);
        drawPendingDrafts();
        s.close();
        draw();
        header();
        toast('已写回');
        if (newStory) {
          const st = await openStoryEditor(null, newStory, root);
          if (st) go('play/' + encodeURIComponent(st.id));
        }
      } catch (e) { toast('写回失败：' + (e?.message || e), 4000); applyBtn.disabled = false; }
    };
  }

  // 点草稿入口先到这张小卡：可以丢弃，也可以打开编辑器；编辑器里取消不会清草稿
  async function openPendingNewStory() {
    const prefill = d.pendingNewStory;
    if (!prefill) return;
    const s = sheet({ host: root, title: '新故事草稿' });
    s.body.append(
      el('div', { class: 'hint', text: '这是根据讨论生成的草稿，还没建故事。打开编辑器确认后才会创建。' }),
      el('div', { class: 'card' },
        el('div', { text: prefill.title || '（未命名）' }),
        prefill.world ? el('div', { class: 'hint', text: prefill.world.slice(0, 120) }) : null));
    s.foot.append(
      el('button', { class: 'btn ghost', onclick: async () => {
        if (!confirm('丢弃这份新故事草稿？')) return;
        d.pendingNewStory = null;
        await saveDiscussion(d);
        drawPendingDrafts();
        s.close();
        toast('草稿已丢弃');
      } }, '丢弃草稿'),
      el('button', { class: 'btn primary', onclick: () => { s.close(); void openNewStoryEditor(); } }, '打开编辑器'));
  }

  async function openNewStoryEditor() {
    const prefill = d.pendingNewStory;
    if (!prefill) return;
    const st = await openStoryEditor(null, prefill, root);
    if (st) {
      d.pendingNewStory = null;
      await saveDiscussion(d);
      drawPendingDrafts();
      go('play/' + encodeURIComponent(st.id));
    }
  }

  async function makeNewStory() {
    if (ctrl) { toast('等这条回复写完再生成'); return; }
    if (!d.messages.some((m) => m.role === 'assistant' && m.content?.trim())) { toast('先聊一聊新故事的设定，再生成'); return; }
    if (d.pendingNewStory && !confirm('已有一份没确认的新故事草稿，再次生成会覆盖它。继续？')) return;
    toast('正在根据讨论整理新故事…', 4000);
    try {
      const { system } = await buildDiscussContext(d);
      const msgs = chatMessages(d);
      if (msgs.length && msgs[msgs.length - 1].role === 'user') msgs.push({ role: 'assistant', content: '（继续）' });
      msgs.push({ role: 'user', content: NEWSTORY_PROMPT });
      const r = await callModel(system, msgs, 6000);
      recordUsage({ kind: '生成新故事', storyId: d.storyId, model: conn.model, usage: r.usage, cost: r.cost });
      const prefill = parseNewStory(r.text);
      // 先存成待确认草稿：在前台就直接打开编辑器；切走了就留着，回来点草稿入口再开
      d.pendingNewStory = prefill;
      await saveDiscussion(d);
      drawPendingDrafts();
      if (!destroyed && document.visibilityState === 'visible') await openNewStoryEditor();
      else toast('新故事草稿已生成，回到讨论页点开确认', 4000);
    } catch (e) {
      if (!(e instanceof ApiError && e.kind === 'aborted') && e?.message !== 'no conn') toast('生成失败：' + (e?.message || e), 4000);
    }
  }

  async function chooseChapters() {
    const k = await menu('讨论时带上最近几章原文？', [
      { key: '0', label: '不带', hint: '只带设定、角色卡和前情档案，最省' },
      { key: '3', label: '最近 3 章' }, { key: '5', label: '最近 5 章' }, { key: '10', label: '最近 10 章', hint: '每条消息都会多发这些字，费用明显增加' },
    ]);
    if (k === null) return;
    d.chapters = Number(k);
    await saveDiscussion(d);
    header();
  }

  async function chooseConn() {
    const list = await getConnections();
    if (!list.length) { go('settings/new'); return; }
    const k = await menu('这个讨论用哪个连接', list.map((c) => ({ key: c.id, label: connLabel(c), hint: c.model })));
    if (k === null) return;
    d.connId = k;
    await saveDiscussion(d);
    await pickConn();
    header();
  }

  async function moreMenu() {
    const k = await menu(d.title || storyTitle, [
      { key: 'ctx', label: '查看发给模型的资料' },
      d.storyId ? { key: 'go', label: '去这个故事' } : null,
      { key: 'pop', label: '删掉最后一轮' },
      { key: 'rename', label: '重命名' },
      { key: 'del', label: '删除这个讨论', danger: true },
    ]);
    if (k === 'ctx') {
      const { parts } = await buildDiscussContext(d);
      const s = sheet({ title: '每条消息都会带上的资料' });
      for (const p of parts) s.body.append(el('details', { class: 'card', style: { padding: '10px 12px' } }, el('summary', { style: { cursor: 'pointer', fontSize: '14px' }, text: `${p.label} · ${p.chars} 字` }), el('pre', { class: 'raw', text: p.text })));
      s.foot.remove();
    } else if ((jobs || loadingPhoto) && ['pop','del'].includes(k)) return toast('请等当前操作结束');
    else if (k === 'go') go('play/' + encodeURIComponent(d.storyId));
    else if (k === 'pop') {
      if(d.pendingImages.length || d.pendingAttachments.length) return toast('请先处理待发送的附件');
      while (d.messages.length && d.messages[d.messages.length - 1].role !== 'user') d.messages.pop();
      const u = d.messages.pop();
      if (u) {
        d.pendingImages=Array.isArray(u.images)?u.images.filter(validPhoto):[];
        d.pendingAttachments=u.attachments||[];drawPending();
        ta.value = u.content; ta.dispatchEvent(new Event('input')); }
      await saveDiscussion(d);
      draw();
    } else if (k === 'rename') {
      const v = await promptText({ title: '重命名', value: d.title, multiline: false });
      if (v?.trim()) { d.title = v.trim(); await saveDiscussion(d); header(); }
    } else if (k === 'del' && confirm('删除这个讨论？已经写回的修改不受影响。')) { await deleteDiscussion(d.id); go('discuss'); }
  }

  // 上次生成中途离开的：标记一下
  for (const m of d.messages) if (m.streaming) { delete m.streaming; m.error = m.error || '生成被中断了'; }
  header();
  draw(true, true);
  drawPendingDrafts();
  const destroy = () => { destroyed = true; ctrl?.abort(); };
  destroy.busy = () => jobs > 0;
  destroy.onIdle = (fn) => { idleCbs.add(fn); return () => idleCbs.delete(fn); };
  destroy.show = () => { header(); draw(true, true); };
  return destroy;
}
