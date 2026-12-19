import { el,toast,uid,sheet,menu,promptText,ago,autoGrow,pickRawFile } from '../util.js';
import { go,getConnections,connLabel } from '../state.js';
import { db } from '../db.js';
import { compressPhoto,validPhoto } from '../vision.js';
import { APPS,imageMode,publicApp,openPhone,updatePhone,who,label,owner,thread,feed,roomName,summary,
  sendMessage,createPost,comments,respond,reactions,toggle,topics,visibility,syncPreview,syncPhone,unsyncPhone,setPicture,unreadMessages,markSeen } from '../phone.js';
import { generateMobile } from '../phone-ai.js';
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
if(typeof window!=='undefined')window.addEventListener('moyu:story-deleted',e=>{
  for(const key of drafts.keys()) if(JSON.parse(key)[0]===e.detail?.id) drafts.delete(key);
});
export async function render(root,{id}) {
  let state;
  try {state=await openPhone(id);} catch(e){toast(e.message);go('');return;}
  let app='wx',room='',quote='',filter='',stars=false,tab='chats',limit=30;
  let loading=null,disposed=false,refreshing=false;
  const idle=new Set();
  const shell=div('view ph');
  root.append(shell);
  const back=()=>go('play/'+encodeURIComponent(id));
  const contacts=()=>state.contacts.filter(c=>!c.hidden);
  const guard=()=>{if(loading)throw Error('正在生成，可以先切到别的页面');};
  async function save(promise,scroll=false) {
    state=await promise;
    draw(scroll);
  }
  async function reload() {
    if(disposed||loading||refreshing)return;
    refreshing=true;
    try {state=await openPhone(id);draw();} catch(e){toast(e.message);}finally{refreshing=false;}
  }
  async function generate(req) {
    guard();
    const ctrl=new AbortController();
    loading=ctrl;draw(true);
    try {state=await generateMobile(state,req,ctrl.signal);}
    catch(e){
      if(!disposed){
        toast(ctrl.signal.aborted?'已停止，发出的消息仍保留':e.message,4500);
        state=await openPhone(id);
      }
    } finally {
      loading=null;draw(true);idle.forEach(fn=>fn());
    }
  }
  const roomKey=(key)=>JSON.stringify([app,owner(state,app).id,key]);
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
    const previous=shell.querySelector('.ph-scroll')?.scrollTop||0;
    const input=shell.querySelector('textarea');
    const selection=input && document.activeElement===input?[input.selectionStart,input.selectionEnd]:null;
    const title=room?roomName(state,room):APPS[app];
    const person=owner(state,app);
    const top=div('topbar',btn('‹',room?leaveRoom:back,'icon-btn'),div('title',title,
      div('sub',state.story.title+' · '+(state.chapter?'第 '+state.chapter+' 章':'开场前')+' · '+person.name)),
      btn('同步',syncPanel),btn('设置',settings));
    const scroll=div('scroll ph-scroll'),body=div('ph-body');
    scroll.append(body);
    const dock=div('ph-dock',...Object.entries(APPS).map(([key,name])=>btn(name,()=>{
      app=key;room='';filter='';stars=false;tab='chats';limit=30;draw(true);
    },key===app?'is-on':'')));
    shell.dataset.app=app;
    shell.replaceChildren(top);
    if(!room)shell.append(dock);
    if(loading)shell.append(div('ph-tools',hint('正在生成，切页后会继续'),btn('停止',()=>loading?.abort())));
    shell.append(scroll);
    if(room) chat(body);
    else if(app==='wx') directory(body);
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
    const groups=state.book.groups;
    const all=[...contacts().map(c=>c.id),...groups.map(g=>g.id)];
    const chats=all.map(k=>({k,last:thread(state,k).at(-1)})).filter(x=>x.last).sort((a,b)=>b.last.at-a.last.at);
    body.append(div('ph-tools',
      btn('消息',()=>{tab='chats';draw(true);},tab==='chats'?'chip on':'chip'),
      btn('通讯录',()=>{tab='people';draw(true);},tab==='people'?'chip on':'chip'),
      btn('主动来信',async()=>{
        guard();
        const key=await menu('想收到谁的消息？',[{key:'any',label:'随机一位'},...contacts().map(c=>({key:c.id,label:label(c)}))]);
        if(!key)return;
        const target=key==='any'?contacts()[Math.floor(Math.random()*contacts().length)]?.id:key;
        if(!target)return toast('请先添加联系人');
        tab='chats';await generate({app:'wx',room:target,incoming:true});
      }),btn('＋ 群聊',()=>choosePeople('新群聊',contacts(),async members=>{
        guard();
        const name=await promptText({title:'群聊名称',multiline:false});
        if(!name?.trim())return;
        const key='group:'+uid();
        state=await updatePhone(state,b=>b.groups.push({id:key,name:name.trim().slice(0,36),members}));
        enter(key);
      },2))));
    if(tab==='chats' && chats.length){
      body.append(...chats.map(({k,last})=>line(roomName(state,k),summary(last),()=>enter(k),unread(k))));return;
    }
    if(tab==='chats')body.append(div('ph-lead',el('strong',{},'写第一条消息'),hint('选择联系人开始聊天，或让对方先发来消息。')));
    body.append(div('ph-tools',btn('＋ 联系人',()=>addIdentity(false)),btn('管理备注和隐藏',editContacts)));
    for(const g of groups)body.append(line(g.name,'群聊 · '+(g.members.length+1)+' 人',()=>enter(g.id)));
    for(const c of contacts())body.append(line(label(c),c.alias?c.name:c.card?.guest?'客串 · '+c.card.guest.title:c.card?'来自本局角色卡':'手机联系人',()=>enter(c.id)));
    if(!contacts().length)body.append(hint('可以添加手机联系人，也可以在角色页建立角色卡。'));
  }
  async function addIdentity(account) {
    guard();
    const s=sheet({title:account?'新建马甲':'添加联系人'});
    const name=el('input',{placeholder:'昵称',maxlength:25});
    const bio=el('textarea',{rows:4,placeholder:account?'公开简介，留空也可以':'性格、身份和你们的关系'});
    s.body.append(div('field',name),div('field',bio),hint(account?'只用于微博和小红书，切换马甲后私信分开。':'手机联系人不会自动加入正文角色卡。'));
    s.foot.append(btn('保存',async()=>{
      const text=name.value.trim();if(!text)return toast('先填昵称');
      if(state.accounts.concat(state.contacts).some(c=>c.name===text))return toast('昵称重复，请换一个');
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
    const q=rows.find(x=>x.id===quote);
    if(rows.length>limit)body.append(btn('看更早的消息',()=>{limit+=60;draw();}));
    if(!rows.length)body.append(div('empty','从这里开始聊天'));
    for(const e of rows.slice(-limit)){
      const saved=rows.find(x=>x.id===e.quote);
      body.append(div('ph-msg'+(e.by===me.id?' own':''),avatar(e.name),
        div('ph-stack',hint(e.name+' · '+ago(e.at)),btn([saved?div('ph-quote',summary(saved)):null,e.text],()=>{
          quote=e.id;draw();shell.querySelector('textarea')?.focus();
        },'ph-bubble'))));
    }
    const ta=el('textarea',{rows:1,placeholder:'写消息…',maxlength:4000});
    ta.value=drafts.get(key)||'';
    ta.oninput=()=>ta.value?drafts.set(key,ta.value):drafts.delete(key);
    const send=async()=>{
      guard();
      const text=ta.value.trim();if(!text)return;
      const req={app,room};
      ta.readOnly=true;
      loading=new AbortController();
      try {
        state=await sendMessage(state,app,room,text,quote);
        quote='';drafts.delete(key);
      } catch(e) {
        ta.readOnly=false;loading=null;idle.forEach(fn=>fn());throw e;
      }
      loading=null;
      if(disposed)return;
      await generate(req);
    };
    ta.onkeydown=e=>{if(e.key==='Enter'&&(e.metaKey||e.ctrlKey)){e.preventDefault();sendBtn.click();}};
    const sendBtn=btn('发送',send,'btn primary');
    sendBtn.disabled=!!loading;
    const last=rows.at(-1);
    const action=last?.batch?'重新生成':last?'让对方回复':'让对方先说';
    const group=app==='wx' && state.book.groups.some(g=>g.id===room&&g.members.length>=2);
    const banter=group?btn('让他们聊',()=>generate({app,room,banter:true})):null;
    if(banter)banter.disabled=!!loading;
    shell.append(div('composer',q?btn('取消引用 · '+summary(q).slice(0,26),()=>{quote='';draw();}):
      div('ph-row',banter,(!group||last)?btn(action,async()=>{
        guard();
        if(last?.batch&&!confirm('重写最后一组回复？原回复仍保留在备份中。'))return;
        await generate({app,room,incoming:!last,regenerate:!!last?.batch});
      }):null),div('ph-compose',ta,sendBtn)));
    autoGrow(ta,.22);
  }
  async function switchAccount(){
    guard();
    const id=await menu('社区账号',[...state.accounts.map(p=>({key:p.id,label:p.name+(p.id===state.active.id?' ✓':'')})),{key:'new',label:'＋ 新建马甲'}]);
    if(id==='new')return addIdentity(true);
    if(id)await save(updatePhone(state,b=>{b.active=id;}),true);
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
    const selectable=state.events.filter(e=>['msg','post','comment'].includes(e.kind)&&!taken.has(e.id)&&
      (room?e.room===room&&e.app===app&&e.owner===owner(state,app).id:e.app===app&&(e.kind!=='msg'||e.owner===owner(state,app).id))).reverse();
    s.body.append(hint('仅发送你确认的文字，原章节不变。下轮正文优先携带最近约 1800 字同步内容。取消同步只影响后续请求。'));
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
      await save(syncPhone(state,selection,value));s.close();toast('已同步，下轮正文生效');
    },'btn primary'));
  }
  async function settings(){
    guard();
    const list=await getConnections(),current=await db.kvGet('phone.conn.'+id,'');
    if(disposed)return;
    const s=sheet({title:'手机设置'});
    const select=el('select',{},el('option',{value:''},'跟随正文连接'),...list.map(c=>el('option',{value:c.id},connLabel(c))));
    if(current && !list.some(c=>c.id===current))select.append(el('option',{value:current},'原连接已删除'));
    select.value=current;
    const scene=check('微信和朋友圈参考世界设定与最近两章',state.book.useScene!==false);
    const count=el('input',{type:'number',min:1,max:8,value:String(state.book.counts[app]||3)});
    s.body.append(div('field',el('label',{},'对话与动态模型'),select),
      hint('只有发送、要求回复或生成动态时才调用模型。私聊按会话读取消息和相关角色卡，公开社区仅用公开资料。'),
      scene.box,hint('关闭后仍会使用本局角色卡。微博和小红书的马甲独立于微信。'));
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
      await save(updatePhone(state,b=>{b.imageMode=mode.value;b.useScene=scene.input.checked;b.counts[app]=+count.value;}));
      await db.kvSet('phone.conn.'+id,select.value);s.close();
    },'btn primary'));
  }
  draw(true);
  const dispose=()=>{
    document.removeEventListener('visibilitychange',rememberVisible);
    disposed=true;loading?.abort();
  };
  dispose.busy=()=>!!loading;
  dispose.onIdle=fn=>{idle.add(fn);return ()=>idle.delete(fn);};
  dispose.show=()=>{if(!loading)reload();else draw(true);};
  return dispose;
}
