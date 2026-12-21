import { sheet, el, toast, promptText } from '../util.js';
import { db } from '../db.js';
import { activeEdition, editionMemory } from '../consolidation.js';
import { plotMemory, plotState, setPlot } from '../plot.js';

const btn = (text, onclick, primary = false) => el('button', { class:'btn small' + (primary ? ' primary' : ''), onclick }, text);
const hint = text => el('div', { class:'hint', text });
const group = (...children) => el('div', { class:'row', style:{flexWrap:'wrap'} }, ...children);

export function openPlot(story, path, { once, next, refresh, threads = false, seed } = {}) {
  const anchor = story.headId || null;
  const cp = path.findLast(n => n.checkpoint)?.checkpoint;
  const mem = cp && editionMemory(cp, activeEdition(path));
  const s = sheet({title: threads ? '整理暗线' : '导演'});
  let saving = false;
  async function save(changes) {
    if (saving || !changes.length) return;
    if (anchor !== (story.headId || null)) { s.close(); toast('分支已变化，请重新打开'); return; }
    saving = true;
    const before = story.plotEvents;
    setPlot(story, changes, anchor);
    try { await db.put('stories', story); }
    catch { story.plotEvents = before; return; }
    finally { saving = false; }
    refresh?.();
    draw();
    toast('已保存到当前分支');
  }
  async function edit(row = {}, value = '') {
    const text = await promptText({ title:'持续引导', value: row.text || value,
      placeholder:'让他慢慢察觉我在躲他，先试探，别急着摊牌。',
      hint:'每章都会带上，按人物动机和时机推进。只写你确定的方向，保留选择余地。',
      okText:'保存走向' });
    if (!text?.trim()) return;
    if (plotState(story,path).some(x => x.id !== row.id && !x.onlyThread && x.status !== 'done' && x.text === text.trim())) {
      toast('这条走向已有记录'); return;
    }
    await save([{...row, text, status:row.status || 'active'}]);
  }
  function draw() {
    const rows = plotState(story,path);
    const active = rows.filter(r => !r.onlyThread && ['active','paused'].includes(r.status));
    const done = rows.filter(r => r.status === 'done');
    const visible = plotMemory(mem,rows);
    const pending = [...new Set([...(visible?.threads || []), ...(visible?.records || [])
      .filter(r => r.column === 'threads' && r.invalidatedAt == null).map(r => r.event)])];
    const wasOpen = s.body.querySelector('details')?.open;
    s.body.replaceChildren();
    if (next) s.body.append(group(btn('仅下一轮', () => { s.close(); next(); }), btn('＋ 持续引导', () => edit(), true)),
      hint(once ? '下一轮 · ' + once : '临时要求用「仅下一轮」。想让剧情慢慢往某个方向走，用「持续引导」。'));
    if (active.length) s.body.append(el('div',{class:'section-title',text:'持续引导'}));
    for (const r of active) {
      const change = status => save([{...r,status}]);
      s.body.append(el('div',{class:'card'}, el('div',{text:r.text}),
        hint(r.status === 'paused' ? '已暂停' : '每章生效 · 整理前情时核对进展'),
        group(btn('修改',()=>edit(r)),r.status === 'paused' ? btn('恢复',()=>change('active')) : btn('暂停',()=>change('paused')),
          btn('已完成',()=>change('done')))));
    }
    const box = el('details',{class:'card'},el('summary',{text:'待处理暗线 · ' + pending.length}));
    box.open = wasOpen ?? threads;
    if (!pending.length) box.append(hint('目前没有待处理的暗线。'));
    else {
      const selected = new Set();
      const finish = btn('勾选后批量收起', () => save([...selected].map(thread =>
        ({thread, text:thread, onlyThread:true, status:'done'}))),true);
      finish.disabled = true;
      box.append(hint('已走完的可以一起收起。转为引导后会从待处理里移出，原档保留。'), finish);
      for (const thread of pending) {
        const check = el('input',{type:'checkbox', onchange:()=>{
          if (check.checked) selected.add(thread); else selected.delete(thread);
          finish.disabled = !selected.size;
          finish.textContent = selected.size ? '收起已完成的 ' + selected.size + ' 条' : '勾选后批量收起';
        }});
        const last = rows.findLast(r=>r.onlyThread && r.thread === thread);
        box.append(el('div',{class:'card'},el('label',{},check,' '+thread),
          group(btn('已完成',()=>save([{id:last?.id,thread,text:thread,onlyThread:true,status:'done'}])),
            btn('转为持续引导',()=>edit({thread},thread)))));
      }
    }
    s.body.append(box);
    const history = el('details',{class:'card'},el('summary',{text:'已收起 · '+done.length}));
    for (const row of done) {
      const e = row.evidence;
      history.append(el('div',{class:'card'},el('div',{text:row.text}),
        hint(e ? '第 '+e.chapter+' 章 · '+e.quote : row.onlyThread ? '暗线' : '持续引导'),
        btn(row.onlyThread?'恢复暗线':'重新引导',()=>save([{...row,status:row.onlyThread?'restored':'active'}]))));
    }
    if (done.length) s.body.append(history);
    const reviewed = (mem?.records || []).filter(r=>r.column === 'threads' && r.resolution && r.invalidatedAt != null);
    if (reviewed.length) {
      const log = el('details',{class:'card'},el('summary',{text:'存档员核对记录 · '+reviewed.length}));
      for (const {event,resolution:r} of reviewed.reverse()) log.append(el('div',{class:'card'},
        el('div',{text:event}), hint('第 '+r.chapter+' 章 · '+r.quote),
        hint(r.next ? '剩余事项 · '+r.next : '已结案'),
        btn('转为持续引导',()=>edit({},event))));
      s.body.append(log);
    }
  }
  draw();
  if (seed) void edit({},seed);
}
