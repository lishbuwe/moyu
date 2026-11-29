import { db } from '../db.js';
import { el, sheet, toast } from '../util.js';
import { memoryRequest } from '../memory-request.js';
import { computeCost, normalizeUsage, recordUsage } from '../cost.js';
import { inputBudgetChars } from '../prompt.js';
import { activeEdition, consolidationBatches, editorGuide, parseSuggestions } from '../consolidation.js';

// 整合的运行登记：一次整合不绑在弹窗上——关掉弹窗、切走页面，它都继续跑；
// 回来重新打开弹窗就能接着看进度。只有点“暂停”才停。
const runs = new Map();        // key -> { storyId, ctrl, draft, batches, listeners }
const runListeners = new Set();
export function editionRunning(storyId) { let n = 0; for (const r of runs.values()) if (r.storyId === storyId) n++; return n; }
export function editionRunInfo(storyId) { for (const r of runs.values()) if (r.storyId === storyId) return { done: r.draft.done, total: r.batches.length }; return null; }
export function onEditionRunChange(fn) { runListeners.add(fn); return () => runListeners.delete(fn); }
function notifyRun(run) {
  if (run) run.listeners.forEach((f) => { try { f(); } catch {} });
  runListeners.forEach((f) => { try { f(); } catch {} });
}

export async function openEdition(story, path, cp, conn, reload, { resumeOnly = false, host } = {}) {
  const anchor = path.at(-1).id;
  const key = 'memoryDraft.' + story.id + '.' + cp.node.id;
  async function fingerprint(value) {
    const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2,'0')).join('');
  }
  const previous = await db.kvGet(key, null);
  if (resumeOnly && (!previous || !await db.kvGet(key + '.request.' + previous.sourceVersion, null))) return;
  const expected = JSON.stringify(cp.mem);
  const batches = consolidationBatches(cp.mem);
  const sourceVersion = await fingerprint(expected);
  const live = runs.get(key);
  const draft = live ? live.draft : (previous?.sourceVersion === sourceVersion ? previous : { sourceVersion, done:0, groups:[], doubts:[] });
  const requestKey = key + '.request.' + sourceVersion;
  const interrupted = await db.kvGet(requestKey,null);
  if (resumeOnly && !live && (!interrupted || interrupted.batch !== draft.done || !(interrupted.job || interrupted.result))) return;
  const edition = activeEdition(path);
  let closed = false;
  const panel = sheet({host,title:'整合已有记忆', onClose:() => { closed = true; document.removeEventListener('visibilitychange',recover); document.removeEventListener('click',guardBackdrop,true); runs.get(key)?.listeners.delete(draw); }});
  const backdrop = panel.panel.parentElement;
  // 整合进行中点弹窗外空白不关窗，防误触；关窗走 ✕ 或“关掉窗口”按钮，关了也不停
  function guardBackdrop(e) {
    if (runs.has(key) && e.target === backdrop) { e.stopPropagation(); e.preventDefault(); }
  }
  document.addEventListener('click',guardBackdrop,true);
  const hint = el('div',{class:'hint'});
  const preview = el('div');
  panel.body.append(hint, preview);
  function button(label, action) {
    return el('button',{class:'btn',onclick:async e => {
      e.currentTarget.disabled = true;
      try { await action(); } catch (err) { if (!closed) toast(err.message,4500); }
      finally { if (!closed) draw(); }
    }},label);
  }
  const write = async value => {
    await db.setMemoryEdition(anchor,story.id,anchor,cp.node.id,expected,value);
    await reload(); panel.close();
  };
  function draw() {
    if (closed) return;
    const run = runs.get(key);
    hint.textContent = (edition ? '当前正文使用整合版。' : '当前正文使用原档。') + '第1–' + cp.mem.upTo + '章 · '+ batches.flat().length +' 条候选 · '+draft.done+'/'+batches.length+' 批。每个新批次最多调用一次，已处理的相同批次直接复用。使用 '+(conn?.model || '未选择连接')+'。关掉窗口或切走都不会停，回来打开这里看进度。';
    if (!run && interrupted && !interrupted.job && !interrupted.result && interrupted.batch === draft.done) hint.textContent += ' 此批中断，可手动继续。';
    preview.replaceChildren(); panel.foot.replaceChildren();
    if (run) {
      panel.foot.append(
        button('暂停',async()=>run.ctrl.abort('user')),
        el('button',{class:'btn ghost',onclick:() => panel.close()},'关掉窗口，后台继续'));
      return;
    }
    if (draft.done < batches.length && conn) panel.foot.append(button(draft.done ? '继续整合' : '生成草稿',startRun));
    if (!conn && draft.done < batches.length) preview.append(el('p',{text:'请先设置整理用的连接。'}));
    const details = el('details', {}, el('summary', { text: `查看 ${draft.groups.length} 项整合建议` }));
    if (draft.groups.length) {
      const before = draft.groups.flatMap(g => g.sources).reduce((n, r) => n + r.text.length, 0);
      const after = draft.groups.reduce((n, g) => n + g.text.length, 0);
      preview.append(el('p', { text: `涉及条目的字数：${before} → ${after}` }), details);
    }
    for (const group of draft.groups) {
      details.append(el('details',{class:'card'},el('summary',{text:group.kind+' · '+group.text}),
        ...group.sources.map(s=>el('p',{text:s.text}))));
    }
    if (draft.doubts.length) preview.append(el('details',{},el('summary',{text:'待确认（保留原条）'}),el('p',{text:draft.doubts.join('\n')})));
    if (draft.done === batches.length && draft.groups.length)
      panel.foot.append(button('应用整合版',()=>write({groups:draft.groups})));
    if (draft.done === batches.length && !draft.groups.length) preview.append(el('p',{text:'没有可合并的建议，原有记忆继续生效。'}));
    if (edition) panel.foot.append(button('还原原档',()=>write(null)));
  }
  async function startRun() {
    if (runs.has(key) || !conn) return;
    const run = { storyId: story.id, ctrl: new AbortController(), draft, batches, listeners: new Set() };
    runs.set(key, run);
    run.listeners.add(draw);
    notifyRun(run); draw();
    async function ask(user, sourceChars) {
      await db.kvSet(key, draft);
      if (user.length + editorGuide.length > inputBudgetChars(conn)) throw Error('此批超过连接输入预算，可提高整理连接的输入预算后继续');
      const result = await memoryRequest(requestKey,conn,{system:editorGuide,messages:[{role:'user',content:user}],signal:run.ctrl.signal,maxTokens:Math.min(4000, 300 + sourceChars * 2)},{batch:draft.done});
      const usage = normalizeUsage(result.usage,{inChars:user.length+editorGuide.length,outChars:result.text.length});
      await recordUsage({kind:'整合旧记忆',storyId:story.id,model:conn.model,usage,cost:computeCost(usage,conn)});
      return result.text;
    }
    try {
      while (draft.done < batches.length && !run.ctrl.signal.aborted) {
        const batch = batches[draft.done];
        const user = batch.map((r,i)=>i+'｜第'+r.sourceFrom+'–'+r.sourceTo+'章｜'+r.event).join('\n');
        const cacheKey = 'memoryBatch.v2.' + story.id + '.' + await fingerprint(JSON.stringify(batch.map(r => [r.id,r.sourceFrom,r.sourceTo,r.event])));
        let result = await db.kvGet(cacheKey, null);
        if (!result) {
          const raw = await ask(user, batch.reduce((n, r) => n + r.event.length, 0));
          try { result = parseSuggestions(raw,batch); } catch (e) { await db.del('kv',requestKey); throw e; }
          await db.kvSet(cacheKey,result);
        }
        const next = {...draft, done:draft.done+1, groups:[...draft.groups,...result.groups], doubts:[...draft.doubts,...result.doubts]};
        await db.kvSet(key,next); Object.assign(draft,next);
        await db.del('kv',requestKey);
        notifyRun(run);
      }
    } catch (e) {
      if (run.ctrl.signal.reason !== 'user') toast(e.message, 4500);
    } finally {
      runs.delete(key);
      notifyRun(run);
      if (!closed) draw();
    }
  }
  if (live) live.listeners.add(draw);
  draw();
  async function recover() {
    if (runs.has(key) || closed || document.visibilityState !== 'visible') return;
    const pending = await db.kvGet(requestKey,null);
    if (!closed && conn && pending?.batch === draft.done && (pending.job || pending.result)) {
      try { await startRun(); } catch (e) { if (!closed) toast(e.message); }
      if (!closed) draw();
    }
  }
  document.addEventListener('visibilitychange',recover);
  await recover();
}
