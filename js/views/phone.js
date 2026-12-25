import { el,toast,uid,sheet,menu,promptText,ago,autoGrow,pickRawFile } from '../util.js';
import { go,getConnections,connLabel } from '../state.js';
import { db } from '../db.js';
import { compressPhoto,validPhoto } from '../vision.js';
import { APPS,imageMode,publicApp,availableGroups,observer,relationship,canSync,setRelationship,createGroup,forumName,forumBrief,setForumBrief,startTopic,openPhone,updatePhone,who,label,owner,thread,feed,roomName,summary,
  sendMessage,createPost,comments,respond,reactions,toggle,topics,visibility,syncPreview,syncPhone,unsyncPhone,setPicture,unreadMessages,markSeen } from '../phone.js';
import { unanswered } from '../phone-memory.js';
import {chatKey,noteState,reviewChat,interval} from '../chat-notes.js';
import { generateMobile,phoneConnection,chatJobs,findChatJob,forgetChatJob } from '../phone-ai.js';
import { pictureEditor, imageSettings } from './phone-images.js';

const div=(cls,...children)=>el('div',{class:cls},...children);
const hint=text=>div('hint',text);
const btn=(title,action,cls='chip')=>el('button',{class:cls,onclick:async e=>{
  const b=e.currentTarget;
  if(b.disabled)return;
  b.disabled=true;
  try{await action();}catch(err){toast(err.message||'操作失败',4200);}finally{b.disabled=false;}
}},title);
const avatar=name=>el('span',{class:'ph-avatar',text:[...(name||'？')].slice(0,1).join('')});
const line=(name,detail,action,count)=>btn([avatar(name),div('ph-grow',el('strong',{text:name}),div('ph-ellipsis',detail)),count?el('b',{class:'ph-badge',text:String(count)}):null],action,'ph-line');
const check=(name,on=false)=>{
  const input=el('input',{type:'checkbox',checked:on});
  return {input,box:el('label',{class:'mx-choice'},input,name)};
};
function choosePeople(title,people,done,minimum=1) {
  if(people.length<minimum) return toast('联系人不足，请先添加');
  const s=sheet({title}),boxes=people.map(c=>check(label(c)));
  s.body.append(...boxes.map(x=>x.box));
  s.foot.append(btn('确定',async()=>{
    const ids=people.filter((_,i)=>boxes[i].input.checked).map(c=>c.id);
    if(ids.length<minimum) return toast('至少选择 '+minimum+' 人');
    s.close();await done(ids);
  },'btn primary'));
}

// 未发送草稿只留在本页内存，按故事、章节、应用、马甲和会话区分。
const drafts=new Map();
export function hasPhoneDrafts(){
  return [...drafts.values()].some(d=>typeof d==='string'?d.trim():d.guide?.trim()||d.title?.trim());
}
if(typeof window!=='undefined')window.addEventListener('moyu:story-deleted',e=>{
  for(const key of drafts.keys()) if(JSON.parse(key)[0]===e.detail?.id) drafts.delete(key);
});
export async function render(root,{id,entry}) {
  let state,deliveries;
  try {[state,deliveries]=await Promise.all([openPhone(id),chatJobs(id)]);} catch(e){toast(e.message);go('');return;}
  let app='wx',room='',quote='',filter='',stars=false,tab='chats',limit=30;
  let topicId='',forumLimit=40;
  let loading=null,disposed=false,refreshing=false;
  const idle=new Set(),reviews=new Map(),failed=new Map();
  const notifyIdle=()=>{if(!loading&&!reviews.size)idle.forEach(fn=>fn());};
  const shell=div('view ph');
  root.append(shell);
  const back=()=>go('extra/'+encodeURIComponent(id));
  function openEntry(target) {
    app=target==='forum'?'forum':'wx';
    tab=target==='watch'?'watch':'chats';
    room='';quote='';topicId='';filter='';stars=false;limit=30;forumLimit=40;
    draw(true);
  }
  const contacts=()=>state.contacts.filter(c=>!c.hidden);
  const guard=()=>{if(loading)throw Error('正在生成，可以先切到别的页面');};
  function accept(next){
    // 等回复时可以继续打字。仅在同一条线前进时带走当前会话的草稿。
    if(room && state.anchor!==next.anchor && next.anchors.has(state.anchor) &&
       state.path.every((n,i)=>next.path[i]?.id===n.id) && chatKey(state,{app,room})===chatKey(next,{app,room})){
      const from=JSON.stringify([id,state.anchor,roomKey(room)]);
      const to=JSON.stringify([id,next.anchor,roomKey(room)]);
      if(drafts.has(from)&&!drafts.has(to)){drafts.set(to,drafts.get(from));drafts.delete(from);}
    }
    state=next;
  }
  async function save(promise,scroll=false) {
    state=await promise;
    draw(scroll);
  }
  async function reload() {
    if(disposed||loading||refreshing)return;
    refreshing=true;
    const before=state;
    try {
      const [fresh,jobs]=await Promise.all([openPhone(id),chatJobs(id)]);
      if(before===state&&!loading&&!disposed){accept(fresh);deliveries=jobs;draw();}
    } catch(e){toast(e.message);}finally{refreshing=false;}
  }
  function beginReview(req,manual=false){
    if(!req.room||disposed)return;
    const key=chatKey(state,req);
    if(reviews.has(key))return;
    // 失败后隔五轮再试，避免每条消息都产生一次额外请求。
    const count=noteState(state,req).count;
    if(!manual&&failed.has(key)&&count>=failed.get(key)&&count-failed.get(key)<5)return;
    const ctrl=new AbortController();
    const task=reviewChat(state,req,phoneConnection,{manual,signal:ctrl.signal});
    if(!task)return;
    reviews.set(key,ctrl);failed.delete(key);
    if(manual)draw();
    task.then(notes=>{
      if(!notes||disposed)return;
      state.book.chatNotes=notes;
      if(manual)toast('已整理聊天记忆');
    }).catch(()=>{
      if(!ctrl.signal.aborted&&!disposed){
        failed.set(key,count);
        toast('聊天记忆未更新，原消息已保留。可点「聊天记忆」重试',4200);
      }
    }).finally(()=>{
      reviews.delete(key);
      if(!disposed&&room&&key===chatKey(state,{app,room}))draw();
      notifyIdle();
    });
  }
  function viewNotes(){
    const req={app,room},plan=noteState(state,req),last=plan.last;
    const panel=sheet({title:'聊天记忆 · '+roomName(state,room)});
    panel.body.append(hint('只用于当前会话。每次模型回复算一轮，连发和多个气泡合计一轮。整理时会额外调用一次手机模型，费用记在「手机 · 聊天记忆」。'));
    if(last){
      panel.body.append(div('section-title','整理至第 '+last.round+' 轮'));
      if(last.usage)panel.body.append(hint('上次整理'+(last.usage.est?'（估算）':'')+' · 输入 '+last.usage.input+' · 输出 '+last.usage.output+' token'));
      for(const item of last.items)panel.body.append(div('card',div('ph-note',item.fact),hint(item.name+'「'+item.quote+'」')));
      if(!last.items.length)panel.body.append(hint('还没有值得长期保留的变化。'));
    }else panel.body.append(div('section-title','尚未整理'));
    panel.body.append(hint('已聊 '+plan.count+' 轮 · 每 '+interval+' 轮自动整理，整理成功后重新计数。积压时可以点下方按钮继续，按顺序补齐未整理消息，每次最多读取 '+interval+' 轮，长消息会节选。手机设置里可以关闭。'));
    const controller=reviews.get(plan.key);
    if(controller)panel.foot.append(btn('停止整理',()=>{controller.abort();panel.close();},'btn'));
    else if(plan.delta>0)panel.foot.append(btn(failed.has(plan.key)?'重试整理（调用一次模型）':'现在整理（调用一次模型）',()=>{
      guard();panel.close();
      if(room===req.room&&app===req.app&&chatKey(state,req)===plan.key)beginReview(req,true);
    },'btn primary'));
  }
  function unsavedReply(req,error){
    const {text,commit}=error.received;
    const panel=sheet({host:root,title:roomName(state,req.room)+' · 回复还没保存'});
    const area=el('textarea',{rows:6,readonly:true,'aria-label':'尚未保存的回复'});
    area.value=text;
    const status=hint(error.message);
    panel.body.append(status,hint('回复已收到，暂存在本页。请检查原会话和本机空间，再点「重试保存」。不会重新请求模型。关闭前可展开并复制原文。'),
      el('details',{},el('summary',{},'查看收到的原文'),div('field',area)));
    panel.foot.append(btn('重试保存',async()=>{
      guard();
      try{
        accept(await commit());
        panel.close();
        deliveries=await chatJobs(id).catch(()=>deliveries);
        draw(true);
        toast('已保存回复');
      }catch(e){status.textContent=e.message||'仍然无法保存，请先复制原文';}
    },'btn primary'));
  }
  async function generate(req) {
    guard();
    const ctrl=new AbortController();
    loading=ctrl;draw(true);
    try {accept(await generateMobile(state,req,ctrl.signal));beginReview(req);return true;}
    catch(e){
      if(!disposed){
        if(e.received&&!ctrl.signal.aborted)unsavedReply(req,e);
        else toast(ctrl.signal.aborted?'已停止，发出的消息仍保留':e.message,4500);
        accept(await openPhone(id));
      }
    } finally {
      if(req.room)deliveries=await chatJobs(id).catch(()=>deliveries);
      loading=null;draw(true);notifyIdle();
    }
  }
  const roomKey=(key)=>JSON.stringify([app,owner(state,app).id,key,app==='wx'?relationship(state,key).lane:'']);
  const acknowledged=new Set();
  function unread(key) {
    return unreadMessages(state,key,app).filter(e=>!acknowledged.has(e.id)).length;
  }
  function rememberVisible() {
    if(disposed || !room || !shell.isConnected || document.hidden || shell.closest('.parked'))return;
    const rows=unreadMessages(state,room,app).filter(e=>!acknowledged.has(e.id));
    if(!rows.length)return;
    for(const e of rows)acknowledged.add(e.id);
    markSeen(state,rows).catch(()=>{
      for(const e of rows)acknowledged.delete(e.id);
      toast('未能保存已读状态');
    });
  }
  document.addEventListener('visibilitychange',rememberVisible);
  function leaveRoom(){
    rememberVisible();
    room='';quote='';limit=30;draw(true);
  }
  function enter(key){room=key;quote='';limit=60;draw(true);}
  function draw(reset=false){
    if(disposed)return;
    if(room&&app==='wx'&&!availableGroups(state).some(g=>g.id===room)&&!state.contacts.some(c=>c.id===room)){room='';quote='';}
    const previous=shell.querySelector('.ph-scroll')?.scrollTop||0;
    const input=shell.querySelector('textarea');
    const selection=input && document.activeElement===input?[input.selectionStart,input.selectionEnd]:null;
    const title=room?roomName(state,room):APPS[app];
    const person=owner(state,app);
    const watching=room&&observer(state,room);
    const alternate=room&&app==='wx'&&relationship(state,room).lane;
    if(topicId&&!feed(state,'forum').some(p=>p.id===topicId))topicId='';
    const exit=()=>{topicId='';draw(true);};
    const top=div('topbar',btn('‹',room?leaveRoom:topicId?exit:back,'icon-btn'),div('title',title,
      div('sub',watching?'读者旁观 · 主角不在群内':state.story.title+' · '+(state.chapter?'第 '+state.chapter+' 章':'开场前')+' · '+person.name)),
      watching||alternate?null:btn('同步',syncPanel),btn('设置',settings));
    const scroll=div('scroll ph-scroll'),body=div('ph-body');
    scroll.append(body);
    const dock=div('ph-dock',...Object.entries(APPS).map(([key,name])=>btn(name,()=>{
      app=key;room='';topicId='';filter='';stars=false;tab='chats';limit=30;draw(true);
    },key===app?'is-on':'')));
    shell.dataset.app=app;
    shell.replaceChildren(top);
    if(!room)shell.append(dock);
    if(loading)shell.append(div('ph-tools',hint('正在生成，切页后会继续'),btn('停止',()=>loading?.abort())));
    shell.append(scroll);
    if(room) chat(body);
    else if(app==='wx') directory(body);
    else if(app==='forum')forum(body);
    else community(body);
    scroll.scrollTop=reset?(room?scroll.scrollHeight:0):previous;
    const next=shell.querySelector('textarea');
    if(next&&selection){
      next.focus({preventScroll:true});
      next.setSelectionRange(...selection);
    }
    if(room)requestAnimationFrame(()=>{if(reset)scroll.scrollTop=scroll.scrollHeight;rememberVisible();});
  }
  function directory(body){
    const groups=availableGroups(state).filter(g=>!!g.readerOnly===(tab==='watch'));
    const all=[...contacts().map(c=>c.id),...groups.map(g=>g.id)];
    const chats=all.map(k=>({k,last:thread(state,k).at(-1),rel:relationship(state,k)})).filter(x=>x.last||x.rel.lane).sort((a,b)=>(b.last?.at||0)-(a.last?.at||0));
    body.append(div('ph-tools',
      btn('消息',()=>{tab='chats';draw(true);},tab==='chats'?'chip on':'chip'),
      btn('通讯录',()=>{tab='people';draw(true);},tab==='people'?'chip on':'chip'),
      btn('旁观群',()=>{tab='watch';draw(true);},tab==='watch'?'chip on':'chip'),
      btn(tab==='watch'?'＋ 旁观群':'＋ 群聊',()=>newGroup(tab==='watch'))));
    if(tab==='watch'){
      body.append(hint('你以读者身份旁观。主角不在群内，不能发言，消息不会同步到正文。'));
      if(!groups.length)body.append(div('empty','选择至少两名角色，看看他们私下聊些什么。'));
      for(const g of groups){
        const last=thread(state,g.id).at(-1);
        body.append(line(g.name,last?summary(last):g.members.map(k=>label(who(state,k))).join('、'),()=>enter(g.id),unread(g.id)));
      }
      return;
    }
    if(tab==='chats')body.append(div('ph-tools',
      btn('主动来信',async()=>{
        guard();
        const key=await menu('想收到谁的消息？',[{key:'any',label:'随机一位'},...contacts().map(c=>({key:c.id,label:label(c)}))]);
        if(!key)return;
        const target=key==='any'?contacts()[Math.floor(Math.random()*contacts().length)]?.id:key;
        if(!target)return toast('请先添加联系人');
        tab='chats';await generate({app:'wx',room:target,incoming:true});
      })));
    if(tab==='chats')for(const j of deliveries){
      const r=j.request;
      if(r.app==='wx'&&!observer(state,r.room)&&findChatJob(state,deliveries,r)===j)
        body.append(btn(roomName(state,r.room)+' · 有回复待接回',()=>enter(r.room)));
    }
    if(tab==='chats' && chats.length){
      body.append(...chats.map(({k,last,rel})=>line(roomName(state,k)+(rel.lane?(rel.mode==='custom'?' · 自定义':' · 陌生人'):''),last?summary(last):'开始新的对话',()=>enter(k),unread(k))));return;
    }
    if(tab==='chats')body.append(div('ph-lead',el('strong',{},'写第一条消息'),hint('选择联系人开始聊天，或让对方先发来消息。')));
    body.append(div('ph-tools',btn('＋ 联系人',()=>addIdentity(false)),btn('管理备注和隐藏',editContacts)));
    if(contacts().length)body.append(hint('打开私聊，点「关系」可切换到陌生人或自定义关系。'));
    for(const g of groups)body.append(line(g.name,'群聊 · '+(g.members.length+1)+' 人',()=>enter(g.id)));
    for(const c of contacts())body.append(line(label(c),c.alias?c.name:c.card?.guest?'客串 · '+c.card.guest.title:c.card?'来自本局角色卡':'手机联系人',()=>enter(c.id)));
    if(!contacts().length)body.append(hint('可以添加手机联系人，也可以在角色页建立角色卡。'));
  }
  function newGroup(watch){
    guard();
    choosePeople(watch?'旁观群 · 选择成员':'新群聊',contacts(),async members=>{
      guard();
      const name=await promptText({title:watch?'旁观群名称':'群聊名称',multiline:false});
      if(!name?.trim())return;
      state=await createGroup(state,name,members,watch);
      tab=watch?'watch':'chats';
      enter(state.book.groups.at(-1).id);
    },2);
  }
  async function changeRelation(){
    guard();
    const old=relationship(state,room);
    const mode=await menu('私聊关系',[
      {key:'story',label:'沿用剧情',hint:'恢复原对话，可手动同步到正文'},
      {key:'stranger',label:'陌生人',hint:'只用角色公开资料和这段初识记录'},
      {key:'custom',label:'自定义关系',hint:'每种设定单独保留，陌生人和自定义私聊不进正文'}]);
    if(!mode)return;
    const note=mode==='custom'?await promptText({title:'你们是什么关系？',value:state.events.findLast(e=>e.kind==='mode'&&e.room===room&&e.mode==='custom')?.note||'',hint:'写下双方知道的事、称呼与距离，最多 500 字。'}):'';
    if(note===null||mode===old.mode&&note===old.note)return;
    state=await setRelationship(state,room,mode,note);quote='';draw(true);
  }
  async function addIdentity(account) {
    guard();
    const s=sheet({title:account?'新建马甲':'添加联系人'});
    const name=el('input',{placeholder:'昵称',maxlength:25});
    const bio=el('textarea',{rows:4,placeholder:account?'公开简介，留空也可以':'性格、身份和你们的关系'});
    s.body.append(div('field',name),div('field',bio),hint(account?'用于论坛、微博和小红书，切换马甲后私信分开。':'手机联系人不会自动加入正文角色卡。'));
    s.foot.append(btn('保存',async()=>{
      const text=name.value.trim();if(!text)return toast('先填昵称');
      if(state.accounts.concat(state.contacts).some(c=>c.name===text)||text==='匿名旅人'||state.contacts.some(c=>forumName(c.id)===text))return toast('昵称重复，请换一个');
      const p={id:(account?'mask:':'local:')+uid(),name:text,bio:bio.value.trim().slice(0,800)};
      await save(updatePhone(state,b=>{
        if(account){b.accounts.push(p);b.active=p.id;}else b.contacts.push(p);
      }));
      s.close();
    },'btn primary'));
  }
  async function editContacts(){
    guard();
    const id=await menu('管理联系人',state.contacts.map(c=>({key:c.id,label:label(c),hint:c.hidden?'已隐藏':c.name})));
    if(!id)return;
    const c=who(state,id);
    const key=await menu(c.name,[{key:'alias',label:'修改备注'},{key:'hide',label:c.hidden?'恢复显示':'隐藏此人'}]);
    if(!key)return;
    const alias=key==='alias'?await promptText({title:'本机备注',value:c.alias||'',multiline:false}):'';
    if(alias===null)return;
    await save(updatePhone(state,b=>{
      let row=b.contacts.find(x=>x.id===id);
      if(!row){row={id};b.contacts.push(row);}
      if(key==='hide')row.hidden=!row.hidden;else row.alias=alias.trim().slice(0,32);
    }));
  }
  function chat(body){
    const rows=thread(state,room,app),key=JSON.stringify([id,state.anchor,roomKey(room)]),me=owner(state,app);
    const watching=observer(state,room);
    const q=rows.find(x=>x.id===quote);
    if(watching)body.append(hint(peopleNames()+' · 仅供读者查看'));
    function peopleNames(){return state.book.groups.find(g=>g.id===room).members.map(k=>label(who(state,k))).join('、');}
    if(rows.length>limit)body.append(btn('看更早的消息',()=>{limit+=60;draw();}));
    if(!rows.length)body.append(div('empty',watching?'让他们先开个头。':'从这里开始聊天'));
    for(const e of rows.slice(-limit)){
      const saved=rows.find(x=>x.id===e.quote);
      body.append(div('ph-msg'+(e.by===me.id?' own':''),avatar(e.name),
        div('ph-stack',hint(e.name+' · '+ago(e.at)),watching?div('ph-bubble',e.text):btn([saved?div('ph-quote',summary(saved)):null,e.text],()=>{
          quote=e.id;draw();shell.querySelector('textarea')?.focus();
        },'ph-bubble'))));
    }
    const last=rows.at(-1);
    const pending=findChatJob(state,deliveries,{app,room});
    if(!loading&&pending){
      body.append(div('ph-usage','可接回上次的服务器回复，不重新请求模型。'));
      shell.append(div('composer',div('ph-tools',
        btn('接回回复',()=>generate({app,room,resumeId:pending.id}),'btn primary'),
        btn('放弃接回',async()=>{
          guard();
          if(!confirm('放弃接回这次回复？已发消息仍保留，模型可能已产生费用。'))return;
          await forgetChatJob(id,pending.id);await reload();
        }))));
      return;
    }
    if(!loading && last?.by===me.id&&!last.deferred)body.append(div('ph-usage','消息已保存，尚未收到回复。可点「让对方回复」，无需重发。'));
    if(last?.skipped)body.append(div('ph-usage','本轮有 '+last.skipped+' 条内容缺少有效发言人或正文，已跳过。'));
    const usage=last?.chatUsage;
    if(usage)body.append(div('ph-usage', (usage.est?'估算 · ':'')+'本轮输入 '+usage.input.toLocaleString()+
      (usage.cached?'（含缓存 '+usage.cached.toLocaleString()+'）':'')+' · 输出 '+usage.output.toLocaleString()+' token'));
    if(state.book.chatMemory!==false){
      const plan=noteState(state,{app,room},rows);
      const status=reviews.has(plan.key)?'整理中…':failed.has(plan.key)?'未更新 · 重试':
        plan.delta>=interval?'可整理':plan.delta+'/'+interval+' 轮';
      body.append(btn('聊天记忆 · '+status,viewNotes,'ph-notes'));
      if(!plan.last&&plan.count===0)body.append(div('ph-usage','每 20 轮额外调用一次模型，可在手机设置关闭'));
    }
    if(watching){
      const next=btn(rows.length?'继续旁观':'让他们聊',()=>generate({app,room,banter:true}),'btn primary block');
      next.disabled=!!loading;
      shell.append(div('composer',next));return;
    }
    const ta=el('textarea',{rows:1,placeholder:'写消息…',maxlength:4000});
    ta.value=drafts.get(key)||'';
    ta.oninput=()=>ta.value?drafts.set(key,ta.value):drafts.delete(key);
    const waiting=last?.deferred?unanswered(rows,me.id):[];
    const send=async(defer=false)=>{
      guard();
      const text=ta.value.trim();
      const req={app,room};
      if(!text){
        if(!defer&&waiting.length)return generate(req);
        return toast(defer?'输入后点连发，最后点一起回复':'请先写消息');
      }
      if((defer||waiting.length) && (waiting.length>=20 || waiting.reduce((n,e)=>n+e.text.length,0)+text.length>3500)){
        if(!waiting.length)return toast('连发最多 3500 字，长消息可直接发送');
        drafts.set(key,ta.value);
        const panel=sheet({title:'已达到连发上限'});
        panel.body.append(hint('每组最多 20 条、3500 字。可以先回复已存的 '+waiting.length+' 条，最后一句会留在输入框。'));
        panel.foot.append(btn('继续编辑',panel.close,'btn'),btn('只回复已存消息',async()=>{
          panel.close();
          if(!disposed&&req.app===app&&req.room===room)await generate(req);
        },'btn primary'));
        return;
      }
      ta.readOnly=true;
      loading=new AbortController();
      try {
        const updated=await sendMessage(state,app,room,text,quote,defer);
        drafts.delete(key);accept(updated);
        if(req.room===room&&req.app===app)quote='';
      } catch(e) {
        ta.readOnly=false;loading=null;notifyIdle();throw e;
      }
      loading=null;
      if(disposed)return;
      if(defer){
        draw(true);notifyIdle();
        if(req.app===app&&req.room===room)shell.querySelector('textarea')?.focus({preventScroll:true});
        return;
      }
      await generate(req);
    };
    ta.onkeydown=e=>{if(e.key==='Enter'&&(e.metaKey||e.ctrlKey)){e.preventDefault();sendBtn.click();}};
    const more=btn('连发',()=>send(true),'chip');
    more.title='只存这一条，最后一起回复';
    const sendBtn=btn(waiting.length?'一起回复':'发送',()=>send(),'btn primary');
    more.disabled=sendBtn.disabled=!!loading;
    if(waiting.length)ta.placeholder='继续写，或直接回复';
    const action=last?.batch?'重新生成':last?'让对方回复':'让对方先说';
    const group=app==='wx' && state.book.groups.some(g=>g.id===room&&g.members.length>=2);
    const rel=relationship(state,room);
    const modeBtn=app==='wx'&&!group?btn('关系 · '+({stranger:'陌生人',custom:'自定义',story:'沿用剧情'}[rel.mode]),changeRelation):null;
    const banter=group&&!waiting.length?btn('让他们聊',()=>generate({app,room,banter:true})):null;
    if(banter)banter.disabled=!!loading;
    shell.append(div('composer',q?btn('取消引用 · '+summary(q).slice(0,26),()=>{quote='';draw();}):
      div('ph-tools',modeBtn,banter,waiting.length?hint('已存 '+waiting.length+' 条 · 尚未调用模型'):(!group||last)?btn(action,async()=>{
        guard();
        if(last?.batch&&!confirm('重写最后一组回复？原回复仍保留在备份中。'))return;
        await generate({app,room,incoming:!last,regenerate:!!last?.batch});
      }):null),div('ph-compose',ta,more,sendBtn)));
    autoGrow(ta,.22);
  }
  async function switchAccount(){
    guard();
    const id=await menu('社区账号',[...state.accounts.map(p=>({key:p.id,label:p.name+(p.id===state.active.id?' ✓':'')})),{key:'new',label:'＋ 新建马甲'}]);
    if(id==='new')return addIdentity(true);
    if(id)await save(updatePhone(state,b=>{b.active=id;}),true);
  }
  function forum(body){
    const me=owner(state,'forum'),posts=feed(state,'forum');
    const open=p=>{topicId=p.id;forumLimit=40;draw(true);};
    const star=p=>reactions(state,p,'star').has(me.id);
    const follow=async(p,ref)=>{
      guard();
      const text=await promptText({title:ref?'回复 '+ref.name:'跟帖',hint:'以「'+me.name+'」的网名发言'});
      if(!text?.trim())return;
      forumLimit=comments(state,p).length+1;
      await save(respond(state,p,text,ref?.id));bottom();
    };
    function bottom(){if(topicId&&app==='forum'){const sc=shell.querySelector('.ph-scroll');sc.scrollTop=sc.scrollHeight;}}
    function direct(post=null){
      guard();
      const key=JSON.stringify([id,state.anchor,'forum-guide',me.id,post?.id||'']);
      const previous=drafts.get(key)||{};
      const panel=sheet({title:post?'指定走向':'指定话题'});
      const field=(name,control)=>div('field',el('label',{},name),control);
      const guide=el('textarea',{rows:4,maxlength:800,'aria-label':post?'回帖走向':'话题内容',
        placeholder:post?'比如，让两位目击者给出矛盾的说法，楼主出来补充细节。':'比如，有人在车站等了两个小时，发帖问这样算不算约会。想看网友各执一词。'});
      guide.value=previous.guide||'';
      const title=el('input',{value:previous.title||'',maxlength:72,placeholder:'留空由楼主拟题','aria-label':'指定标题'});
      const host=el('select',{'aria-label':'选择楼主'},el('option',{value:''},'自由选择'),
        el('option',{value:'guest'},'路人'),...contacts().map(c=>el('option',{value:c.id},label(c))));
      host.value=previous.host||'';
      if(host.selectedIndex<0)host.selectedIndex=0;
      const remember=()=>drafts.set(key,{guide:guide.value,title:title.value,host:host.value});
      guide.oninput=title.oninput=host.onchange=remember;
      if(post)panel.body.append(div('ph-quote',post.title));
      panel.body.append(field(post?'希望接下来怎么聊？':'想看大家聊什么？',guide));
      if(!post)panel.body.append(field('楼主',host),field('帖子标题（可选）',title));
      panel.body.append(hint(post?'只影响接下来这一轮回复，不改已有楼层。':'只生成一个新帖。楼主用网名发言，你填的标题会原样公开。'));
      panel.foot.append(btn('取消',panel.close,'btn'),btn(post?'按要求盖楼':'生成一帖',async()=>{
        guard();
        if(!guide.value.trim()){guide.focus();return toast(post?'请填写回帖走向':'请填写话题内容');}
        const plan={guide:guide.value.trim(),title:title.value.trim(),guest:host.value==='guest'};
        const cast=host.value&&!plan.guest?[host.value]:[];
        remember();panel.close();
        if(!await generate({app:'forum',post,cast,plan}))return;
        drafts.delete(key);
        if(disposed||app!=='forum')return;
        if(post){if(topicId===post.id)bottom();return;}
        if(!topicId){filter='';stars=false;open(feed(state,'forum')[0]);}
      },'btn primary'));
    }
    if(topicId){
      const p=posts.find(x=>x.id===topicId),list=comments(state,p);
      body.append(btn('全部话题',()=>{topicId='';draw(true);},'ph-tag'),
        div('ph-post',el('h3',{class:'forum-title'},p.title),hint('楼主 · '+p.name+' · 第 '+p.chapter+' 章'),
          div('ph-copy',p.text),
          div('ph-tools',btn(star(p)?'取消收藏':'收藏',()=>save(toggle(state,p,'star'))),
            btn('换马甲',switchAccount),btn('指定走向',()=>direct(p),'chip on'),hint('当前 · '+me.name))));
      const floors=new Map(list.map((c,i)=>[c.id,i+1]));
      if(list.length>forumLimit)body.append(btn('查看更早楼层',()=>{forumLimit+=40;draw();}));
      for(const c of list.slice(-forumLimit)){
        const n=floors.get(c.id),parent=floors.get(c.reply);
        body.append(div('forum-floor',
          div('ph-row',el('strong',{class:'ph-grow'},c.name+(c.by===p.by?' · 楼主':'')),hint(n+' 楼'),btn('回复',()=>follow(p,c),'ph-tag')),
          parent?div('ph-quote','回复 '+parent+' 楼 · '+summary(list[parent-1]).slice(0,140)):null,
          div('ph-copy',c.text)));
      }
      shell.append(div('composer',div('ph-compose',btn('我来跟帖',()=>follow(p),'btn'),
        btn('继续盖楼',async()=>{await generate({app:'forum',post:p});if(topicId===p.id)bottom();},'btn primary'))));
      return;
    }
    const write=()=>{
      guard();
      const s=sheet({title:'发表新帖'}),title=el('input',{placeholder:'标题',maxlength:72}),
        text=el('textarea',{placeholder:'说说发生了什么…',rows:6,maxlength:4000});
      s.body.append(hint('发帖网名 · '+me.name),div('field',title),div('field',text));
      s.foot.append(btn('发表',async()=>{
        state=await startTopic(state,title.value,text.value);s.close();filter='';stars=false;open(feed(state,'forum')[0]);
      },'btn primary'));
    };
    async function randomTopics(cast=[]){
      if(await generate({app:'forum',cast})&&app==='forum'&&!topicId){
        filter='';stars=false;draw(true);
      }
    }
    const intro=async()=>{
      guard();
      const text=await promptText({title:'论坛公开介绍',value:forumBrief(state),hint:'写下本世界的公开背景、场所或近期大事，最多 800 字。生成话题时不会读取正文或私聊。'});
      if(text!==null)await save(setForumBrief(state,text));
    };
    body.append(div('ph-lead',el('strong',{},'世界论坛'),hint(forumBrief(state)||'添加公开介绍，让话题贴合本局世界。')),
      div('ph-tools',btn('指定话题',()=>direct(),'chip on'),btn('生成话题',()=>randomTopics()),btn('＋ 发帖',write),btn('指定楼主',()=>choosePeople('选择匿名发帖的角色',contacts(),randomTopics))),
      div('ph-tools',btn('公开介绍',intro),btn('马甲 · '+me.name,switchAccount),btn(stars?'所有帖子':'我的收藏',()=>{stars=!stars;draw(true);})));
    const q=el('input',{type:'search',value:filter,placeholder:'搜标题、网名、楼内回复'});
    const search=()=>{filter=q.value.trim();limit=30;draw(true);};
    q.onkeydown=e=>{if(e.key==='Enter')search();};
    body.append(div('ph-compose',q,btn('搜索',search),filter?btn('清空',()=>{filter='';draw(true);}):null));
    const threads=new Map(posts.map(p=>[p.id,[]]));
    for(const c of state.events)if(c.kind==='comment')threads.get(c.post)?.push(c);
    const shown=posts.filter(p=>(!stars||star(p))&&(!filter||[p,...threads.get(p.id)].some(e=>summary(e).toLowerCase().includes(filter.toLowerCase()))));
    const latest=p=>threads.get(p.id).at(-1)||p;
    shown.sort((a,b)=>latest(b).at-latest(a).at);
    for(const p of shown.slice(0,limit)){
      const list=threads.get(p.id);
      body.append(btn([el('strong',{class:'forum-title'},p.title),div('ph-excerpt',p.text),
        hint(p.name+' · '+list.length+' 条回复 · '+ago(latest(p).at))],()=>open(p),'forum-topic'));
    }
    if(!shown.length)body.append(div('empty',stars||filter?'没有找到话题':'还没有帖子，发一帖或让大家开个话题。'));
    if(shown.length>limit)body.append(btn('更多话题',()=>{limit+=30;draw();}));
  }
  function community(body){
    const pub=publicApp(app);
    const me=owner(state,app);
    const tools=div('ph-tools',btn('＋ 发布',()=>postEditor(), 'chip on'),
      btn('生成动态',()=>generate({app,topic:filter})),
      btn('指定角色',()=>choosePeople('选择发帖人',contacts(),cast=>generate({app,cast,topic:filter}))));
    body.append(tools);
    if(pub){
      body.append(div('ph-tools',btn('切换马甲',switchAccount),btn('私信',async()=>{
        const k=await menu('与 '+me.name+' 的私信',contacts().map(c=>({key:c.id,label:label(c),hint:thread(state,c.id,app).at(-1)?.text.slice(0,40)||'开始私信'})));
        if(k)enter(k);
      }),btn(stars?'全部帖子':'我的收藏',()=>{stars=!stars;draw(true);})));
      const hot=topics(state,app).slice(0,8);
      if(hot.length)body.append(div('ph-tools',hint(app==='weibo'?'热搜':'话题'),...hot.map(t=>btn(t,()=>{filter=t;draw(true);},'ph-tag'))));
    }
    const q=el('input',{type:'search',value:filter,placeholder:pub?'搜索作者、正文或话题':'搜索朋友圈'});
    const search=()=>{filter=q.value.trim();limit=30;draw(true);};
    q.onkeydown=e=>{if(e.key==='Enter')search();};
    body.append(div('ph-compose',q,btn('搜索',search),filter?btn('清除',()=>{filter='';draw(true);}):null));
    const posts=feed(state,app).filter(p=>(!stars||reactions(state,p,'star').has(me.id))&&
      (!filter||summary(p).toLowerCase().includes(filter.toLowerCase())));
    const grid=div(app==='red'?'ph-grid':'ph-list');
    if(!posts.length)body.append(div('empty',filter||stars?'没有符合条件的动态':'还没有动态。写一条，或让角色们更新近况。'));
    for(const p of posts.slice(0,limit)){
      if(app==='red'){
        const cover=imageMode(state)!=='off'&&p.pictures?.[0];
        grid.append(btn([cover?art(cover):null,div('ph-excerpt',p.text),hint(p.name+' · ♡ '+reactions(state,p).size)],()=>detail(p.id),'ph-tile'));
      } else grid.append(postCard(p));
    }
    body.append(grid);
    if(posts.length>limit)body.append(btn('更多动态',()=>{limit+=30;draw();},'btn block'));
  }
  function art(pic) {
    return validPhoto(pic)?el('img',{src:pic.data,loading:'lazy',alt:pic.caption||'帖子图片'}):
      div('ph-art',pic.caption||'配图');
  }
  function detail(key){
    const p=feed(state,app).find(x=>x.id===key);
    if(!p)return;
    const s=sheet({title:APPS[app]+' · '+p.name});
    s.body.append(postCard(p,()=>s.close()));s.foot.remove();
  }
  function postCard(p,close){
    const me=owner(state,p.app);
    const liked=reactions(state,p),starred=reactions(state,p,'star').has(me.id);
    const ref=feed(state,p.app).find(x=>x.id===p.repost);
    const list=comments(state,p);
    const reply=async target=>{
      guard();
      const text=await promptText({title:target?'回复 '+target.name:'写评论',hint:'使用 '+me.name+' 的身份'});
      if(!text?.trim())return;
      await save(respond(state,p,text,target?.id));close?.();
      if(close)detail(p.id);
    };
    const react=async kind=>{
      guard();await save(toggle(state,p,kind));close?.();if(close)detail(p.id);
    };
    const card=div('ph-post',div('ph-row',avatar(p.name),div('ph-grow',el('strong',{text:p.name}),
      hint('第 '+p.chapter+' 章 · '+visibility(state,p)+' · '+ago(p.at)))),
      div('ph-copy',p.text),ref?div('ph-quote',summary(ref)):null);
    if(imageMode(state)!=='off'&&p.pictures?.length)card.append(div('ph-gallery',...p.pictures.map((pic,i)=>btn(art(pic),()=>{
      guard();close?.();
      pictureEditor(pic,async result=>{
        await save(setPicture(state,p,i,result));
        if(close)detail(p.id);
      },id,imageMode(state));
    },'ph-photo'))));
    const toolbar=div('ph-tools',btn((liked.has(me.id)?'♥ ':'♡ ')+liked.size,()=>react('like')),
      btn('评论 '+list.length,()=>reply()),btn('角色回应',()=>{close?.();return generate({app,post:p});}));
    if(publicApp(p.app))toolbar.append(btn(starred?'已收藏':'收藏',()=>react('star')),
      btn('转发 '+feed(state,p.app).filter(e=>e.repost===p.id).length,()=>{close?.();postEditor(p);}));
    if(imageMode(state)!=='off'&&!p.pictures?.length && p.by===me.id)toolbar.append(btn('配图',()=>{
      guard();close?.();pictureEditor({caption:p.text.slice(0,320)},async result=>{
        await save(setPicture(state,p,0,result));
        if(close)detail(p.id);
      },id,imageMode(state));
    }));
    card.append(toolbar);
    if(liked.size)card.append(hint('喜欢 · '+[...liked].map(id=>who(state,id)?.name||'网友').join('、')));
    for(const c of list) {
      const parent=list.find(x=>x.id===c.reply);
      card.append(btn([el('strong',{},c.name+(parent?' 回复 '+parent.name:'')+'　'),c.text],()=>reply(c),'ph-comment'));
    }
    return card;
  }
  function postEditor(ref) {
    guard();
    const s=sheet({title:(ref?'转发到':'发布到')+APPS[app]});
    const ta=el('textarea',{placeholder:'分享这一刻…',maxlength:4000,rows:5});
    const images=[],tray=div('ph-gallery');
    const redraw=()=>tray.replaceChildren(...images.map((pic,i)=>btn([art(pic),hint('移除')],()=>{images.splice(i,1);redraw();},'ph-photo')));
    const people=contacts(),choices=people.map(c=>check(label(c),true));
    const selected=check('指定可见好友，全部取消则仅自己可见');
    const options=div('card',...choices.map(c=>c.box));options.hidden=true;
    selected.input.onchange=()=>{options.hidden=!selected.input.checked;};
    if(ref)s.body.append(div('ph-quote',summary(ref)));
    s.body.append(hint('当前身份 · '+owner(state,app).name),div('field',ta));
    if(imageMode(state)!=='off')s.body.append(tray,
      btn('添加照片',async()=>{
        if(images.length>=4)return toast('最多 4 张照片');
        const file=await pickRawFile('image/*');
        if(file){images.push(await compressPhoto(file));redraw();}
      }),hint('照片只在手机中展示，模型仅收到帖子文字。'+(imageMode(state)==='manual'?'点发布后的配图可手动生图。':'')));
    if(app==='moments')s.body.append(selected.box,options);
    s.foot.append(btn('发布',async()=>{
      const audience=selected.input.checked?people.filter((_,i)=>choices[i].input.checked).map(c=>c.id):undefined;
      const text=ta.value.trim()||(ref?'转发动态':images.length?'分享照片':'');
      await save(createPost(state,app,text,{audience,pictures:images,repost:ref?.id}),true);
      filter='';stars=false;draw(true);s.close();
    },'btn primary'));
  }
  function syncPanel(){
    guard();
    const s=sheet({title:'同步到正文'});
    const links=state.links.filter(l=>!l.removed);
    const taken=new Set(links.flatMap(l=>l.ids));
    const selectable=state.events.filter(e=>canSync(state,e)&&(!topicId||e.id===topicId||e.post===topicId)&&!taken.has(e.id)&&
      (room?e.room===room&&e.app===app&&e.owner===owner(state,app).id:e.app===app&&(e.kind!=='msg'||e.owner===owner(state,app).id))).reverse();
    s.body.append(hint('只有你确认的文字会进入本分支的「记忆 → 手机事件」。每轮按话题和时间选取约 1800 字以内，旧事仍可找回。取消同步后不再引用该摘录，已写出的剧情不变。'));
    if(links.length)s.body.append(el('details',{class:'card'},el('summary',{},'本线已同步 · '+links.length),
      ...[...links].reverse().map(l=>div('ph-copy',l.text,btn('取消同步',async()=>{
        await save(unsyncPhone(state,l.id));s.close();
      })))));
    const ids=new Set(),list=div('ph-list');
    let page=0;
    const more=btn('更早的内容',next);
    function next(){
      for(const e of selectable.slice(page,page+40)){
        const c=check('第 '+e.chapter+' 章 · '+summary(e));
        c.input.onchange=()=>c.input.checked?ids.add(e.id):ids.delete(e.id);
        list.append(c.box);
      }
      page+=40;more.hidden=page>=selectable.length;
    }
    next();s.body.append(list,more);
    if(!selectable.length)s.body.append(hint('当前没有新的可同步内容。'));
    else s.foot.append(btn('预览并整理',async()=>{
      const selection=[...ids],original=syncPreview(state,selection);
      const value=await promptText({title:'确认同步到第 '+state.chapter+' 章后',value:original,hint:'可编辑和精简。保留知情人和账号区别，最多 1400 字。',okText:'确认同步'});
      if(value===null)return;
      await save(syncPhone(state,selection,value));s.close();toast('已记入本分支的手机事件');
    },'btn primary'));
  }
  async function messageArchive(){
    const saved=await openPhone(id);
    if(disposed)return;
    const panel=sheet({title:'查找旧消息'});
    const search=el('input',{type:'search',placeholder:'搜联系人、群名或消息内容','aria-label':'搜索旧消息'});
    const scope=el('select',{'aria-label':'消息范围'},
      el('option',{value:'current'},'当前可见消息'),
      el('option',{value:'older'},'其他分支、旧稿及隐藏消息'),
      el('option',{value:'all'},'全部聊天记录'));
    const visible=new Set(saved.events.map(e=>e.id));
    const groups=new Set(availableGroups(saved).map(g=>g.id));
    const lanes=new Map(saved.events.filter(e=>e.kind==='mode').map(e=>[e.room,e.lane]));
    const records=saved.book.events.filter(e=>e.kind==='msg').reverse().map(e=>{
      const peer=who(saved,e.room);
      const reason=!visible.has(e.id)?'其他分支或旧稿':
        owner(saved,e.app).id!==e.owner?'其他账号':
        e.app==='wx'&&(e.lane||'')!==(lanes.get(e.room)||'')?'其他关系':
        !groups.has(e.room)&&(!peer||peer.hidden)?'联系人已隐藏或不在本分支':'';
      const title=[APPS[e.app],roomName(saved,e.room),e.chapter?'第 '+e.chapter+' 章':'开场前',reason].filter(Boolean).join(' · ');
      return {e,reason,title,peer};
    });
    const list=div(''),total=hint(''),more=btn('更早的消息',()=>page());
    let matches=[],offset=0;
    function page(){
      for(const {e,title} of matches.slice(offset,offset+30)){
        list.append(div('field',hint(title),el('strong',{text:e.name+' · '+ago(e.at)}),div('ph-copy',e.text)));
      }
      offset+=30;
      more.style.display=offset<matches.length?'':'none';
    }
    function refresh(){
      const query=search.value.trim().toLowerCase();
      matches=records.filter(({e,reason,title,peer})=>
        (scope.value==='all'||!!reason===(scope.value==='older'))&&
        (!query||[title,peer?.name,e.name,e.text].some(t=>t?.toLowerCase().includes(query))));
      total.textContent=matches.length?'共 '+matches.length+' 条，最近的在前':'这个范围里没有匹配的消息';
      offset=0;list.replaceChildren();page();
    }
    search.oninput=scope.onchange=refresh;
    panel.body.append(hint('只查本机保存的本故事聊天。切换范围可查其他分支、重写前的回复、隐藏联系人及其他身份。查看不会改变已读状态、同步正文或调用模型。'),
      div('field',scope),div('field',search),total,list,more);
    refresh();
  }
  async function settings(){
    guard();
    const list=await getConnections(),current=await db.kvGet('phone.conn.'+id,'');
    if(disposed)return;
    const s=sheet({title:'手机设置'});
    const select=el('select',{},el('option',{value:''},'跟随正文连接'),...list.map(c=>el('option',{value:c.id},connLabel(c))));
    if(current && !list.some(c=>c.id===current))select.append(el('option',{value:current},'原连接已删除'));
    select.value=current;
    const lean=check('精简聊天上下文',state.book.leanChat!==false);
    const memory=check('聊天长期记忆 · 每 20 轮自动整理',state.book.chatMemory!==false);
    const scene=check('微信和朋友圈参考世界设定与最近两章',state.book.useScene!==false);
    const count=el('input',{type:'number',min:1,max:8,value:String(state.book.counts[app]||3)});
    s.body.append(btn('查找旧消息',messageArchive,'btn block'),
      div('field',el('label',{},'对话与动态模型'),select),
      hint('私聊按会话读取消息和相关角色卡。公开社区和陌生人模式只用公开资料，可在「角色 → 编辑」里补充说话习惯。'),
      memory.box,hint('每个会话单独计数，满 20 轮额外调用一次上方模型。点聊天底部的「聊天记忆」看原话与用量。关闭后停止整理和引用，保留旧记录。'),
      lean.box,hint('私聊和群聊优先保留角色口吻、当前关系、近期消息和相关旧约定。剧情摘句在本机整理，不额外调用模型。关闭可恢复原来的输入长度。'),
      hint('点「连发」只保存消息，最后点「一起回复」才调用模型。每组最多 20 条、3500 字。'),
      scene.box,hint('开启时也会参考角色已知的正文档案。关闭后仍会使用本局角色卡。'));
    if(app!=='wx')s.body.append(div('field',el('label',{},APPS[app]+'每次生成条数（1–8）'),count));
    const mode=el('select',{'aria-label':'本局图片'},
      el('option',{value:'off'},'关闭图片'),
      el('option',{value:'local'},'仅本机照片'),
      el('option',{value:'manual'},'本机照片＋手动生图'));
    mode.value=imageMode(state);
    const note=hint(''),configure=btn('配图连接',()=>imageSettings());
    mode.onchange=()=>{
      configure.hidden=mode.value!=='manual';
      configure.style.display=configure.hidden?'none':'';
      note.textContent=mode.value==='off'?'只显示文字，不生成配图描述。旧图和连接会保留。':
        mode.value==='local'?'可选本机照片、查看已有配图和描述，不会调用生图接口。':
        '生图使用本机独立 API。点开配图并逐张确认后才会调用，不使用正文或手机对话密钥。';
    };
    mode.onchange();
    s.body.append(div('field',el('label',{},'本局图片'),mode),note,
      div('ph-tools',configure,btn('重新读取本局',()=>{s.close();return reload();})));
    s.foot.append(btn('保存',async()=>{
      if(!Number.isInteger(+count.value)||+count.value<1||+count.value>8)return toast('请填 1 至 8 的整数');
      await save(updatePhone(state,b=>{b.imageMode=mode.value;b.useScene=scene.input.checked;b.leanChat=lean.input.checked;b.chatMemory=memory.input.checked;b.counts[app]=+count.value;}));
      if(!memory.input.checked)for(const ctrl of reviews.values())ctrl.abort();
      await db.kvSet('phone.conn.'+id,select.value);s.close();
    },'btn primary'));
  }
  openEntry(entry);
  const dispose=()=>{
    document.removeEventListener('visibilitychange',rememberVisible);
    disposed=true;loading?.abort('leave');for(const ctrl of reviews.values())ctrl.abort();
  };
  dispose.busy=()=>!!loading||reviews.size>0;
  dispose.onIdle=fn=>{idle.add(fn);return ()=>idle.delete(fn);};
  dispose.show=({entry:target}={})=>{
    if(target==='forum'||target==='watch')openEntry(target);
    else if(!loading)reload();
    else draw(true);
  };
  return dispose;
}
