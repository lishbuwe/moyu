import { el, sheet, toast } from '../util.js';
import { db } from '../db.js';
import { cardText } from '../prompt.js';
import { entities, guestCard, readBranch, saveGuest, snapshot, forgetPermit } from '../guests.js';

export async function openGuest(host,old,onSave) {
  const panel=sheet({title:old?'更新客串资料':'跨世界客串'});
  const source=el('select',{'aria-label':'来源故事'},el('option',{value:''},'选择其他故事'));
  const who=el('select',{'aria-label':'来源人物'});
  const form=el('div'),status=el('div',{class:'hint',role:'status'});
  const field=(title,control)=>el('div',{class:'field'},el('label',{},title),control);
  panel.body.append(field('来源故事',source),field('来源人物',who),form,status);
  const save=el('button',{class:'btn primary',disabled:true},old?'确认更新':'加入本局');
  if (old) panel.foot.append(el('button',{class:'btn',onclick:async()=>{
    try {
    const fresh=await db.get('stories',host.id);
    const card=fresh?.cards.find(c=>c.id===old.id);
    if (!card || card.guest?.revision!==old.guest.revision) return toast('角色已变化，请重新打开');
    delete card.guest;
    await db.put('stories',fresh);
    await forgetPermit(host.id,old.id);
    onSave(fresh);panel.close();toast('已保留本局卡片，今后不再关联来源');
    } catch(e) {toast(e.message,4000);}
  }},'转为本局角色'));
  panel.foot.append(save);
  let loaded,read,seq=0;
  function paint() {
    form.replaceChildren();save.disabled=true;read=null;
    if (!loaded || !who.value) return;
    let snap;
    try { snap=snapshot(loaded,who.value); }
    catch(e){status.textContent=e.message;return;}
    const name=el('input',{'aria-label':'本局姓名',value:old?.name||snap.who.name});
    if(old) name.readOnly=true;
    const aliases=el('input',{'aria-label':'本局别名',value:old?.aliases??snap.who.names.slice(1).join('、')});
    const more=el('details',{class:'card'},el('summary',{},'原世界其他人物的称呼'));
    const fields=snap.all.filter(p=>p.key!==snap.key).map(p=>{
      const input=el('input',{value:old?.guest.names?.[p.key]||'',placeholder:'重名时自动加「原世界的」'});
      more.append(field(p.name,input));return [p.key,input];
    });
    const checks=snap.events.map((x,i)=>el('input',{type:'checkbox',checked:old?old.guest.selected?.includes(x.tag):i<3}));
    const link=el('input',{type:'checkbox',checked:!!old?.guest.linked});
    const preview=el('pre',{class:'raw'});
    form.append(el('div',{class:'hint'},'截至第 '+snap.cutoff+' 章。来源今后的进度不会自动同步。'),
      field('本局姓名',name),field('本局别名',aliases),fields.length?more:null,
      snap.events.length?el('div',{class:'section-title'},'带走哪些经历'):null,
      ...checks.map((input,i)=>el('label',{class:'mx-choice'},input,'第 '+snap.events[i].no+' 章 · '+snap.events[i].text)),
      el('label',{class:'mx-choice'},link,'被提到时，在本机补查截至此处的来源原文'),
      el('div',{class:'hint'},'最多补查两段，随正文发送。导出故事只保留卡片，不附来源正文库。'),
      el('details',{class:'card'},el('summary',{},'预览客串角色卡'),preview),
      old?el('div',{class:'hint'},'更新会替换来源底稿和选中的经历，保留本局状态、关系与变化轨迹。'):null);
    const options=()=>({name:name.value,aliases:aliases.value,linked:link.checked,
      names:Object.fromEntries(fields.filter(([,v])=>v.value.trim()).map(([k,v])=>[k,v.value.trim()])),
      events:checks.flatMap((c,i)=>c.checked?[i]:[])});
    read=()=>({snap,options:options()});
    form.oninput=()=>{
      try {
        preview.textContent=cardText(guestCard(host,snap,options(),old).card);
        status.textContent='';save.disabled=false;
      } catch(e) {preview.textContent='';status.textContent=e.message;save.disabled=true;}
    };
    form.oninput();
  }
  const load=async()=>{
    const turn=++seq;
    loaded=null;form.replaceChildren();who.replaceChildren();save.disabled=true;read=null;status.textContent='';
    if (!source.value) return;
    const next=await readBranch(source.value);
    if (turn!==seq) return;
    if (!next) {status.textContent='来源不可用，原来的卡片仍保留。';return;}
    loaded=next;
    for (const p of entities(next.story)) who.append(el('option',{value:p.key},p.name+(p.key==='player'?' · 主角':'')));
    if (old) who.value=old.guest.key;
    if (!who.value) {status.textContent='找不到可用的来源角色。';return;}
    paint();
  };
  source.onchange=()=>load().catch(e=>{status.textContent=e.message;});who.onchange=paint;
  save.onclick=async()=>{
    if (!read || save.disabled) return;
    if(old && !confirm('更新会替换客串底稿、手改的固定栏和所选旧事，保留本局的动态状态、关系和变化轨迹。确认更新？')) return;
    const {snap,options}=read();save.disabled=true;
    try {
      await saveGuest(host.id,snap,options,old);
      onSave(await db.get("stories",host.id));panel.close();toast(old?'已更新客串资料':'已加入本局');
    } catch(e) {status.textContent=e.message;save.disabled=false;}
  };
  for (const s of await db.all('stories')) if (s.id!==host.id)
    source.append(el('option',{value:s.id},s.title||'未命名故事'));
  if (old) {
    source.value=old.guest.sourceId; source.disabled=who.disabled=true;
    if (source.value) await load();
    else status.textContent='来源已删除，原来的卡片仍保留。';
  } else if (source.options.length===1) status.textContent='本机还没有其他故事。';
}
