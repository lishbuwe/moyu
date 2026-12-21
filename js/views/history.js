import {applyResolutions} from '../memory-links.js';
import { el, sheet, toast, uid } from '../util.js';
import { db } from '../db.js';
import { go } from '../state.js';
import { phoneArchive } from '../phone.js';
import { milestonesOn, milestoneKinds } from '../structured-memory.js';

const hint=text=>el('div',{class:'hint',text});
const button=(label,onclick)=>el('button',{class:'btn small',onclick},label);
const field=(label,input)=>el('label',{class:'field'},label,input);

export function historyCards(story,path,chapters,nodes){
  const end=nodes.get(chapters.at(-1)?.id);
  function card(phone){
    let rows=[],limit=15;
    const title=phone?'手机事件':'情感里程碑';
    const heading=el('summary',{text:title});
    const search=el('input',{type:'search',placeholder:'搜索人物、章号或关键词','aria-label':'搜索'+title});
    const list=el('div');
    const section=el('details',{class:'card'},heading,
      hint(phone?'只收录本分支确认同步的文字。撤销后不再调用这条摘录，已经写出的章节不变。':
        '整理新章节时，凭正文原句记下关系变化。旧章可手动补记。修改从本分支当前章起生效。'),
      phone?button('去手机管理同步',()=>go('phone/'+encodeURIComponent(story.id))):
        end?button('补记里程碑',()=>edit()):null,field('',search),list);
    async function save(mark){
      const marks=[...(end.milestones||[])],i=marks.findIndex(m=>m.id===mark.id);
      if(i<0)marks.push(mark);else marks[i]=mark;
      await db.updateMilestones(story.id,story.headId,end,marks);
      refresh();
    }
    function edit(old){
      const modal=sheet({title:old?'编辑里程碑':'补记里程碑'});
      const no=el('input',{type:'number',inputmode:'numeric',min:1,max:chapters.length,value:old?.sourceTo||chapters.length});
      const people=el('input',{placeholder:'用顿号分隔',value:old?.people.join('、')||''});
      const tags=el('input',{placeholder:'最多 5 个，用顿号分隔',value:(old?.tags||[]).join('、')});
      const called=el('select',{},el('option',{value:''},'不指定'),(story.cards||[]).filter(c=>!c.auto?.nodeId||nodes.has(c.auto.nodeId)&&path.some(n=>n.id===c.auto.nodeId)).map(c=>el('option',{value:c.name},c.name)));
      called.value=old?.called||'';
      const nickname=el('input',{maxlength:12,value:old?.nickname||'',placeholder:'例如人物的新昵称'});
      const kind=el('select',{},milestoneKinds.map(k=>el('option',{value:k},k)));
      kind.value=old?.kind||'关系转折';
      const note=el('textarea',{rows:4,maxlength:120,placeholder:'当时发生了什么，对他们有什么意义？'});
      note.value=old?.event||'';
      const nick=el('div',{},field('被称呼的人',called),field('新称呼',nickname));
      kind.onchange=()=>nick.hidden=kind.value!=='称呼';
      kind.onchange();
      modal.body.append(field('发生章号',no),field('相关人物',people),field('类型',kind),nick,field('记下这件事',note),field('关联词和别称',tags),
        hint('保存为手动确认的记忆，之后修改正文时需要自己核对。'));
      const submit=button('保存里程碑',async()=>{
        const source=chapters[Number(no.value)-1]?.id;
        const names=[...new Set(people.value.split(/[、，,]/).map(s=>s.trim()).filter(Boolean))];
        const event=note.value.trim();
        if(!source||!names.length||names.length>6||names.some(n=>n.length>32)||!event||event.length>120)
          return toast('请填写有效章号、1 至 6 位人物和 120 字以内的事件');
        if(rows.some(r=>r.id!==old?.id&&r.source===source&&r.event===event))return toast('本章已有这条记录');
        submit.disabled=true;
        try{
          const cues=[...new Set(tags.value.split(/[、，,]/).map(t=>t.trim()).filter(Boolean))];
          if(cues.length>5||cues.some(t=>t.length<2||t.length>16))throw Error('关联词最多 5 个，每个 2 至 16 字');
          const alias=kind.value==='称呼'&&called.value&&nickname.value.trim()?{called:called.value,nickname:nickname.value.trim()}:{};
          if(alias.called&&!names.includes(alias.called))throw Error('请在相关人物中写上被称呼的人');
          await save({...alias,tags:cues,id:old?.id||uid(),source,people:names,kind:kind.value,event,manual:true,
            ...(old?.source===source&&old.quote&&!old.stale?{quote:old.quote}:{})});
          search.value='';paint();modal.close();toast('已保存里程碑');
        }catch(e){toast(e.message);submit.disabled=false;}
      });
      modal.foot.append(submit);
    }
    function paint(){
      list.replaceChildren();
      const term=search.value.trim().toLowerCase();
      const matches=rows.filter(r=>[r.event,r.quote,r.kind,r.nickname,...(r.tags||[]),'第'+r.sourceTo+'章',...(r.people||[])].join(' ').toLowerCase().includes(term));
      if(!matches.length)list.append(hint(term?'没有匹配的记录':'暂无记录'));
      for(const r of matches.slice(0,limit)){
        const label='第'+r.sourceTo+'章'+(phone?'之后':' · '+r.kind+' · '+r.people.join('、')+
          (r.manual?' · 手动':'')+(r.hidden?' · 已停用':r.stale?' · 原句已变，暂停使用':''));
        const entry=el('div',{style:{margin:'14px 0',overflowWrap:'anywhere'}},hint(label),
          el('div',{text:r.event,style:{whiteSpace:'pre-wrap'}}));
        if(r.outcome)entry.append(hint(r.outcome));
        if(!phone){
          if(r.tags?.length)entry.append(hint('关联词 · '+r.tags.join('、')));
          if(r.quote)entry.append(el('details',{},el('summary',{text:'查看原句'}),hint(r.quote)));
          const toggle=button(r.hidden?'恢复':'停用',async()=>{
            toggle.disabled=true;
            try{
              const mark=nodes.get(r.owner)?.milestones?.find(m=>m.id===r.id)||
                {id:r.id,source:r.source,kind:r.kind,quote:r.quote,people:r.people,event:r.event};
              await save({...mark,override:true,hidden:!r.hidden});
            }catch(e){toggle.disabled=false;toast(e.message);}
          });
          entry.append(el('div',{class:'row'},button('编辑',()=>edit(r)),r.stale?null:toggle));
        }
        list.append(entry);
      }
      if(matches.length>limit)list.append(button('查看更多',()=>{limit+=15;paint();}));
    }
    function refresh(data){
      const records=path.findLast(n=>n.checkpoint)?.checkpoint.records||[];
      rows=applyResolutions(records,phone?data:milestonesOn(path,true),(story.cards||[]).map(c=>c.name))
        .map(r=>r.outcome?{...r,event:r.event.slice(0,-r.outcome.length).trimEnd()}:r).reverse().sort((a,b)=>b.sourceTo-a.sourceTo);
      heading.textContent=title+' · '+rows.filter(r=>!r.hidden&&!r.stale).length+' 条生效';
      if(section.open)paint();
    }
    section.ontoggle=()=>{if(section.open)paint();};
    search.oninput=()=>{limit=15;paint();};
    if(phone)phoneArchive(story.id,path).then(refresh).catch(()=>{heading.textContent=title+' · 读取失败，请重开记忆页';});
    else refresh();
    return section;
  }
  return [card(false),card(true)];
}
