import { db } from '../db.js';
import { el, sheet, toast, pickRawFile } from '../util.js';
import { listDiscussions } from '../discuss.js';
import { editTopic, topicList, searchRefs, saveScope, resolveRefs } from '../references.js';

const button=(title,onclick,cls='btn small')=>el('button',{class:cls,onclick:async e=>{
  const b=e.currentTarget;
  if(b.disabled) return;
  b.disabled=true;
  try { await onclick(); } catch(err) { toast(err.message,4500); } finally { b.disabled=false; }
}},title);
const hint=text=>el('div',{class:'hint',text});
function noteEditor(old,initial,change) {
  const s=sheet({title:old?'编辑笔记':'新建笔记'});
  const title=el('input',{placeholder:'标题',maxlength:80,value:initial.title});
  const text=el('textarea',{placeholder:'人物考据、写作参考或讨论结论…',rows:10,maxlength:100000});
  text.value=initial.text||'';
  s.body.append(el('div',{class:'field'},title),el('div',{class:'field'},text),
    hint('保存后可在其他讨论里选用，保留最近三版。'));
  if(old?.history.length) s.body.append(el('details',{class:'card'},el('summary',{},'历史版本'),
    ...old.history.map(v=>el('div',{class:'card'},el('strong',{},v.title),el('div',{class:'raw',text:v.text}),
      button('填入编辑框',()=>{title.value=v.title;text.value=v.text;})))));
  if(old) s.foot.append(button('删除',async()=>{
    if(confirm('从资料库删除这条笔记？历史回复中的引用仍保留。')) {
      change(await editTopic(old,null));s.close();
    }
  }));
  s.foot.append(button('保存笔记',async()=>{
    const list=await editTopic(old,{title:title.value,text:text.value});
    change(list,list[0].id);s.close();
  },'btn primary'));
}
export function receipt(refs) {
  return el('details',{class:'mx-receipt'},el('summary',{},'本轮引用 · '+refs.length+' 条'),
    ...refs.map((r,i)=>el('div',{class:'card'},el('strong',{},'['+(i+1)+'] '+r.label),
      el('div',{class:'raw',text:r.text}),button('存为笔记',()=>noteEditor(null,{title:r.label.slice(0,80),text:r.text},()=>toast('已存入资料库'))))));
}
export async function openReferencePanel(d,scope,manual,query,done) {
  const [stories,chats,notes]=await Promise.all([db.all('stories'),listDiscussions(),topicList()]);
  const s=sheet({title:'讨论资料库'});
  const cfg=structuredClone(scope),selected=new Map(manual.map(h=>[h.key,h]));
  const topics=el('div'),out=el('div'),tray=el('div');
  const q=el('input',{type:'search',placeholder:'输入关键词，在本机查找',value:query});
  let generation=0;
  function reset(){generation++;out.replaceChildren();}
  function choice(key,label,id) {
    const box=el('input',{type:'checkbox',checked:id?cfg[key].includes(id):cfg[key]});
    box.onchange=()=>{
      if(id) cfg[key]=box.checked?[...cfg[key],id]:cfg[key].filter(x=>x!==id);
      else cfg[key]=box.checked;
      reset();
    };
    return el('label',{class:'mx-choice'},box,label);
  }
  function showNotes(list,pick) {
    cfg.topics=cfg.topics.filter(id=>list.some(t=>t.id===id));
    if(pick && !cfg.topics.includes(pick)) cfg.topics.push(pick);
    topics.replaceChildren(...list.map(t=>el('div',{class:'row'},choice('topics',t.title,t.id),button('编辑',()=>noteEditor(t,t,showNotes)))));
    reset();
  }
  function drawTray() {
    tray.replaceChildren(...[...selected.values()].map(h=>button('移除 · '+h.label,()=>{selected.delete(h.key);drawTray();},'chip')));
  }
  async function find() {
    const turn=++generation;
    out.replaceChildren(hint('查找中…'));
    const hits=await searchRefs(cfg,d.id,q.value);
    if (generation!==turn) return;
    out.replaceChildren(...hits.map(h=>el('div',{class:'card'},el('strong',{},h.label),
      el('div',{class:'raw',text:h.text}),button('加入本轮',()=>{
        if (!selected.has(h.key) && selected.size>=3) return toast('每轮最多 3 条');
        selected.set(h.key,h);drawTray();toast('已选 '+selected.size+' 条');
      }))));
    if(!hits.length) out.append(hint('没有找到匹配内容。请勾选来源，输入至少两个字的关键词。'));
  }
  showNotes(notes);drawTray();
  s.body.append(hint('这里的额外引用只对这次讨论生效，原有本局资料照常发送。故事查当前分支的正文、档案、设定和角色卡。本轮手选优先，最多三条。'),
    choice('auto','每轮按问题自动查找并发送相关片段'),
    el('details',{class:'card',open:true},el('summary',{},'故事'),
      ...stories.map(t=>choice('stories',(t.title||'未命名故事')+(t.id===d.storyId?' · 本局':''),t.id)),
      choice('extras','同时查这些故事的番外（非正史）')),
    el('details',{class:'card'},el('summary',{},'其他讨论（非正史）'),
      ...chats.filter(x=>x.id!==d.id).map(x=>choice('chats',x.title||'未命名讨论',x.id))),
    el('div',{class:'card'},el('strong',{},'共享笔记'),topics,
      el('div',{class:'row'},button('新建笔记',()=>noteEditor(null,{},showNotes)),button('导入 TXT / MD',async()=>{
        const f=await pickRawFile('.txt,.md');if(!f)return;
        if(f.size>400000) throw Error('请先拆分为 10 万字以内的文件');
        noteEditor(null,{title:f.name.replace(/\.(txt|md)$/i,'').slice(0,80),text:await f.text()},showNotes);
      }))),
    el('div',{class:'field'},q),button('查找片段',find,'btn block'),out);
  s.foot.append(el('div',{class:'mx-tray'},tray,button('保存范围与选择',async()=>{
    const hits=[...selected.values()];
    if(hits.length) await resolveRefs(cfg,d.id,'',hits);
    await saveScope(d.id,cfg);done(cfg,hits);s.close();
  },'btn primary block')));
}
