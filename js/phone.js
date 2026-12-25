import {selectHistory,historyBlocks} from './structured-memory.js';
// 一部手机属于一个故事。事件在产生时绑定分支，回到旧章节时只看当时的记录。
import { db } from './db.js';
import { uid } from './util.js';
import { chapterRows,readBranch } from './guests.js';
import { parseReply } from './parse.js';
import { branchCards,applyCardState,latestCheckpoint } from './prompt.js';

export const APPS={wx:'微信',moments:'朋友圈',weibo:'微博',red:'小红书',forum:'论坛'};
// 未设置的老存档保留原先的手动入口。密钥始终独立于故事。
export const imageMode=s=>['off','local','manual'].includes(s.book.imageMode)?s.book.imageMode:'manual';
export const publicApp=app=>app==='weibo'||app==='red'||app==='forum';
export const cut=(s,n=1000)=>typeof s==='string'?s.trim().slice(0,n):'';
const empty=storyId=>({v:1,storyId,rev:0,contacts:[],groups:[],accounts:[],active:'me',events:[],links:[],counts:{},read:{}});
const seed=2166136261;
function advance(hash,node){
  const raw=node.id+'\n'+node.text;
  for(let i=0;i<raw.length;i++)hash=Math.imul(hash^raw.charCodeAt(i),16777619);
  return hash>>>0;
}
// 校订沿用原有分支锚点，不复制正文。真实文本指纹另算，阻止旧页面提交过时的回复。
function timeline(path) {
  const anchors=new Set(['origin']);
  anchors.inherited=new Set();
  anchors.unsynced=new Set();
  let hash=seed,revision=seed,anchor='origin';
  const rows=chapterRows(path);
  // 续写中的原章仍然拥有自己的手机记录。未写完的正文继续排除在模型近况之外。
  const done=new Set(rows.map(r=>r.node));
  let no=0,chapter=0;
  for(const node of path){
    if(node.role!=='assistant'||node.kind==='ooc'||!node.text?.trim())continue;
    no++;
    const carry=node.phoneContinuation;
    const pending=!done.has(node);
    if(pending&&!(carry?.before===hash&&Number.isInteger(carry.anchor)))continue;
    chapter=no;
    const hashBefore=hash,actual=advance(hash,node),edit=node.phoneEdit;
    hash=pending?carry.anchor:edit?.actual===actual && Number.isInteger(edit.anchor)?edit.anchor:actual;
    revision=revision===hashBefore?actual:advance(revision,node);
    anchor=node.id+':'+hash;anchors.add(anchor);
    const inherited=node.phoneHistory;
    if(inherited?.before===hashBefore && Array.isArray(inherited.ids) && Array.isArray(inherited.unsynced)){
      for(const id of inherited.ids)anchors.inherited.add(id);
      for(const id of inherited.unsynced)anchors.unsynced.add(id);
    }
  }
  return {anchors,anchor,rows,chapter,revision,hash};
}
export function editChapterText(path,node,text,keep=true){
  const i=path.findIndex(n=>n.id===node.id);
  const before=keep&&i>=0?timeline(path.slice(0,i)):null;
  const old=before&&timeline([...path.slice(0,i),node]);
  node.text=text;
  if(old?.rows.at(-1)?.node===node)node.phoneEdit={anchor:old.hash,actual:advance(before.hash,node)};
  else delete node.phoneEdit;
  delete node.phoneContinuation;
  if(!keep)delete node.phoneHistory;
}
// 带选项或已有后续章节的「续写」会生成兄弟版本。只继承点按时本章已有的记录编号，
// 不共享旧版以后新增的消息。真正的重写和回退不使用此快照。
export async function inheritPhoneHistory(path,node){
  const source=path.at(-1), current=timeline(path);
  if(current.rows.at(-1)?.node!==source)return;
  const book=await db.kvGet('phone.v1.'+node.storyId,null);
  if(!book)return;
  const before=timeline(path.slice(0,-1)).hash;
  const previous=source.phoneHistory?.before===before?source.phoneHistory:null;
  const ids=new Set(previous?.ids||[]),unsynced=new Set(previous?.unsynced||[]);
  for(const rows of [book.groups,book.events,book.chatNotes||[],book.links]){
    for(const e of rows)if(e.anchor===current.anchor)ids.add(e.id);
  }
  for(const l of book.links)if(l.removedAt?.includes(current.anchor))unsynced.add(l.id);
  if(ids.size||unsynced.size)node.phoneHistory={before,ids:[...ids],unsynced:[...unsynced]};
}
// 同一节点续写期间正文会多次变动。记住原锚点，等整章重新写完再核对新文本。
export function beginPhoneContinuation(path,node){
  const current=timeline(path);
  if(node.phoneContinuation||current.rows.at(-1)?.node!==node)return;
  node.phoneContinuation={anchor:current.hash,before:timeline(path.slice(0,-1)).hash};
}
export function finishPhoneContinuation(node){
  const carry=node.phoneContinuation;
  if(!carry||node.status!=='done'||node.error||node.flagged)return;
  node.phoneEdit={anchor:carry.anchor,actual:advance(carry.before,node),continued:true};
  delete node.phoneContinuation;
}
// 撤销与替换只发生在操作所在的分支。兼容旧版直接标注 removed 和 replacedBy 的存档。
export const inPhoneBranch=(anchors,row)=>anchors.has(row.anchor)||anchors.inherited?.has(row.id);
function liveLinks(links,anchors) {
  return links.filter(l=>inPhoneBranch(anchors,l)&&!anchors.unsynced?.has(l.id)&&!l.removed&&!l.removedAt?.some(a=>anchors.has(a)));
}
export function visibleEvents(events,anchors) {
  const rows=events.filter(e=>inPhoneBranch(anchors,e));
  const ids=new Set(rows.map(e=>e.id));
  const replaced=new Set(rows.map(e=>e.replacesBatch).filter(Boolean));
  const pictures=new Map();
  for(const e of rows) if(e.kind==='picture') {
    if(!pictures.has(e.post))pictures.set(e.post,new Map());
    pictures.get(e.post).set(e.index,e.picture);
  }
  return rows.filter(e=>e.kind!=='picture'&&!replaced.has(e.batch)&&!ids.has(e.replacedBy)).map(e=>{
    if(e.kind!=='post'||!pictures.has(e.id))return e;
    const result=[...(e.pictures||[])];
    for(const [i,picture] of pictures.get(e.id)) result[i]=picture;
    return {...e,pictures:result};
  });
}
function view({story,path},book) {
  const t=timeline(path);
  const events=visibleEvents(book.events,t.anchors),links=liveLinks(book.links,t.anchors);
  const cp=latestCheckpoint(t.rows.length?path.slice(0,path.indexOf(t.rows.at(-1).node)+1):[]);
  const contacts=branchCards(story,path).filter(c=>c.name?.trim()).map(c=>{
    const id='c:'+(c.id||c.name);
    const saved=book.contacts.find(p=>p.id===id);
    return {id,name:c.name,alias:saved?.alias,hidden:saved?.hidden,card:applyCardState(c,cp?.mem)};
  });
  for(const c of book.contacts) if(!c.id.startsWith('c:')) contacts.push(c);
  const accounts=[{id:'me',name:story.protagonist?.name||'我'},...book.accounts];
  const active=accounts.find(p=>p.id===book.active)||accounts[0];
  return {story,path,book,events,links,contacts,accounts,active,checkpoint:cp?.mem,...t};
}
export async function openPhone(storyId) {
  const src=await readBranch(storyId);
  if (!src) throw Error('故事或当前分支不可用');
  return view(src,await db.kvGet('phone.v1.'+storyId,empty(storyId)));
}
// 聊天允许在同一条线上向前推进。只在当前会话、身份和已读到的正文均未被替换时追加。
function checkChat(state,live,{app,room,regenerate}){
  const stale=()=>{throw Error('剧情或手机已更新，请重新打开原会话');};
  if(state.path.some((n,i)=>live.path[i]?.id!==n.id))stale();
  const chapters=new Map(live.path.map(n=>[n.id,n]));
  if(state.rows.some(({node})=>{
    const next=chapters.get(node.id);
    return next.text!==node.text && !((next.phoneContinuation||next.phoneEdit?.continued)&&next.text?.startsWith(node.text));
  }) || !live.anchors.has(state.anchor))throw Error('正文已改写，请刷新手机');
  if(owner(state,app).id!==owner(live,app).id ||
    (app==='wx'&&relationship(state,room).lane!==relationship(live,room).lane) ||
    observer(state,room)!==observer(live,room))stale();
  const members=s=>people(s,room).map(c=>[c.id,c.name]);
  if(JSON.stringify(members(state))!==JSON.stringify(members(live)))stale();
  const before=thread(state,room,app),now=thread(live,room,app);
  if(before.length!==now.length||before.some((e,i)=>e.id!==now[i].id||e.text!==now[i].text||e.by!==now[i].by))stale();
  if(regenerate){
    const batch=now.at(-1)?.batch;
    if(!batch||live.links.some(l=>now.some(e=>e.batch===batch&&l.ids.includes(e.id))))stale();
  }
}
export async function updatePhone(state,edit,signal,chat=null,deliveryId) {
  const id=state.story.id;
  let advanced=false;
  const data=await db.phoneUpdate(id,(story,nodes,stored)=>{
    signal?.throwIfAborted();
    const book=stored||empty(id);
    advanced=book.rev!==state.book.rev || story.headId!==state.story.headId || story.writeRevision!==state.story.writeRevision;
    if(advanced&&!chat)throw Error('剧情或手机已更新，请刷新后再试');
    const byId=new Map(nodes.map(n=>[n.id,n])),path=[];
    for(let key=story.headId;key;){
      const n=byId.get(key);
      if(!n) throw Error('故事分支已变动');
      path.push(n);byId.delete(key);key=n.parentId;
    }
    const current=timeline(path.reverse());
    if(current.anchor!==state.anchor||current.revision!==state.revision){
      if(!chat)throw Error('正文已改写，请刷新手机');
      advanced=true;
    }
    if(advanced)checkChat(state,view({story,path},book),chat);
    edit(book,current);
    book.rev++;return book;
  },deliveryId);
  return advanced?openPhone(id):view(state,data);
}
export const who=(s,id)=>s.accounts.find(p=>p.id===id)||s.contacts.find(p=>p.id===id);
export const label=p=>p?.alias||p?.name||'未知联系人';
export const owner=(s,app)=>app==='forum'&&s.active.id==='me'?{id:'me',name:'匿名旅人'}:publicApp(app)?s.active:s.accounts[0];
export const availableGroups=s=>s.book.groups.filter(g=>!g.anchor||inPhoneBranch(s.anchors,g));
export const observer=(s,room)=>!!s.book.groups.find(g=>g.id===room)?.readerOnly;
export const relationship=(s,room)=>s.events.findLast(e=>e.kind==='mode'&&e.room===room)||{mode:'story',lane:''};
export const canSync=(s,e)=>['msg','post','comment'].includes(e.kind)&&!e.readerOnly&&!e.lane&&!observer(s,e.room);
export function setRelationship(s,room,mode,note=''){
  if(!s.contacts.some(c=>c.id===room&&!c.hidden)||!['story','stranger','custom'].includes(mode))throw Error('请选择微信联系人和关系');
  note=mode==='custom'?cut(note,500):'';
  if(mode==='custom'&&!note)throw Error('请写下你们的关系');
  const prev=s.events.findLast(e=>e.kind==='mode'&&e.room===room&&e.mode===mode&&e.note===note);
  const lane=mode==='story'?'':prev?.lane||uid();
  return updatePhone(s,b=>b.events.push({id:uid(),app:'wx',kind:'mode',anchor:s.anchor,room,mode,note,lane}));
}
export function createGroup(s,name,members,readerOnly=false){
  name=cut(name,36);
  if(!name||members.length<2||new Set(members).size!==members.length||
    members.some(id=>!s.contacts.some(p=>p.id===id&&!p.hidden)))throw Error('请输入群聊名称，选择至少两位不同的联系人');
  return updatePhone(s,b=>b.groups.push({id:'group:'+uid(),name,members,readerOnly,anchor:s.anchor}));
}
export function forumName(id){
  let n=7;
  for(const c of id)n=(n*31+c.codePointAt(0))>>>0;
  return ['雾灯','迟夏','半糖','不晚','晚风','青瓷','余温','晴窗'][n%8]+String(100+Math.floor(n/8)%900);
}
export const forumBrief=s=>s.events.findLast(e=>e.kind==='brief')?.text||'';
export function setForumBrief(s,text){
  return updatePhone(s,b=>b.events.push({kind:'brief',id:uid(),app:'forum',anchor:s.anchor,text:cut(text,800)}));
}
export function startTopic(s,title,text){
  title=cut(title,72);
  if(!title)throw Error('请填写标题');
  return updatePhone(s,b=>b.events.push(event(s,'forum',owner(s,'forum'),{kind:'post',title,text})));
}
export function thread(s,room,app='wx'){
  const lane=app==='wx'?relationship(s,room).lane:'';
  return s.events.filter(e=>e.kind==='msg'&&e.room===room&&e.app===app&&e.owner===owner(s,app).id&&(e.lane||'')===lane);
}
export const feed=(s,app)=>s.events.filter(e=>e.kind==='post'&&e.app===app).reverse();
export function people(s,room) {
  const group=availableGroups(s).find(g=>g.id===room);
  const ids=group?group.members:[room];
  const list=s.contacts.filter(c=>ids.includes(c.id)&&!c.hidden);
  if(list.length!==ids.length) throw Error('联系人缺失或已隐藏，请先恢复联系人');
  return list;
}
export function roomName(s,room) {
  return s.book.groups.find(g=>g.id===room)?.name || label(who(s,room));
}
export const summary=e=>e.name+'：'+(e.title?'《'+e.title+'》':'')+e.text;
export function event(s,app,author,fields) {
  if(!Object.hasOwn(APPS,app)||!author?.id||!author?.name) throw Error('缺少账号');
  const text=cut(fields.text,4000);
  if(!text) throw Error('请填写内容');
  if(fields.kind==='msg'&&app==='wx'){
    if(observer(s,fields.room)){
      if(!people(s,fields.room).some(p=>p.id===author.id))throw Error('旁观群仅限群成员发言');
      fields={...fields,readerOnly:true};
    }
    const lane=relationship(s,fields.room).lane;
    if(lane)fields={...fields,lane};
  }
  return {...fields,app,id:uid(),at:Date.now(),anchor:s.anchor,chapter:s.chapter,owner:owner(s,app).id,
    by:author.id,name:author.name,text};
}
export function sendMessage(s,app,room,text,quote,deferred=false) {
  if(observer(s,room))throw Error('旁观群不能发送消息');
  people(s,room);
  const prev=thread(s,room,app).find(e=>e.id===quote);
  return updatePhone(s,(b,t)=>b.events.push({...event(s,app,owner(s,app),{kind:'msg',room,text,quote:prev?.id,...(deferred?{deferred:true}:{})}),
    anchor:t.anchor,chapter:t.chapter}),undefined,{app,room});
}
export function setPicture(s,post,index,picture) {
  if(imageMode(s)==='off') throw Error('本局已关闭图片');
  if(!feed(s,post.app).includes(post)||!Number.isInteger(index)||index<0||index>3||index>(post.pictures?.length||0))
    throw Error('配图位置已变动，请重新打开');
  return updatePhone(s,b=>{
    const current=b.events.find(e=>e.kind==='picture'&&e.post===post.id&&e.index===index&&e.anchor===s.anchor);
    if(current) current.picture=picture;
    else b.events.push({kind:'picture',id:uid(),anchor:s.anchor,post:post.id,index,picture});
  });
}
export function createPost(s,app,text,{audience,pictures=[],repost}={}) {
  if(imageMode(s)==='off' && pictures.length) throw Error('本局已关闭图片');
  if(app==='wx') throw Error('请选择发布平台');
  if(app==='moments' && audience?.some(id=>!s.contacts.some(c=>c.id===id&&!c.hidden))) throw Error('请重新选择可见对象');
  const ref=feed(s,app).find(e=>e.id===repost);
  return updatePhone(s,b=>b.events.push(event(s,app,owner(s,app),{kind:'post',text,
    audience:app==='moments'?audience:undefined,pictures,repost:ref?.id})));
}
export const comments=(s,post)=>s.events.filter(e=>e.kind==='comment'&&e.post===post.id);
export function respond(s,post,text,target) {
  if(!feed(s,post.app).includes(post)) throw Error('原帖不在当前分支');
  const parent=comments(s,post).find(e=>e.id===target);
  return updatePhone(s,b=>b.events.push(event(s,post.app,owner(s,post.app),{kind:'comment',post:post.id,text,reply:parent?.id})));
}
// 取消互动同样记作事件，回退分支不会抹掉早先的喜欢。
export function reactions(s,post,kind='like') {
  const set=new Set();
  for(const e of s.events) if(e.post===post.id && e.kind===kind) e.off?set.delete(e.by):set.add(e.by);
  return set;
}
export function toggle(s,post,kind='like') {
  if(!feed(s,post.app).includes(post)||!['like','star'].includes(kind)) throw Error('原帖不可用');
  const by=owner(s,post.app);
  return updatePhone(s,b=>b.events.push(event(s,post.app,by,{kind,post:post.id,text:kind==='like'?'赞':'收藏',off:reactions(s,post,kind).has(by.id)})));
}
export function topics(s,app) {
  const counts=new Map();
  for(const post of feed(s,app)) for (const tag of new Set(post.text.match(/#[^\s#，。！？、]{1,32}/gu)||[]))
    counts.set(tag,(counts.get(tag)||0)+1+reactions(s,post).size+comments(s,post).length);
  return [...counts].sort((a,b)=>b[1]-a[1]).map(([tag])=>tag);
}
export function visibility(s,post) {
  if(post.app!=='moments') return '公开';
  if(!post.audience) return '好友可见';
  return post.audience.length?'仅 '+post.audience.map(id=>who(s,id)?.name||'原好友').join('、')+' 和本人可见':'仅自己可见';
}
export function subject(s,e) {
  if(e.app==='forum')return '世界论坛 · 网名发言，猜测和传闻未经证实，勿推断真实身份';
  if(e.kind==='msg') {
    const g=s.book.groups.find(g=>g.id===e.room);
    return APPS[e.app]+' · '+(g?'群聊「'+g.name+'」成员 '+g.members.map(id=>who(s,id)?.name||'原成员').join('、'):'私聊 '+(who(s,e.room)?.name||'原联系人'))+' 与 '+(who(s,e.owner)?.name||'我');
  }
  const post=e.kind==='post'?e:s.events.find(x=>x.id===e.post);
  const alt=e.by!=='me'&&s.accounts.some(a=>a.id===e.by);
  return APPS[e.app]+' · '+visibility(s,post||e)+(alt?' · 玩家马甲，旁人不知其本名':'');
}
export function syncPreview(s,ids) {
  const rows=s.events.filter(e=>ids.includes(e.id)&&canSync(s,e));
  if(!rows.length||rows.length!==ids.length||rows.length>20) throw Error('请选择当前分支的 1 至 20 条记录');
  return rows.map(e=>'〔'+subject(s,e)+'〕'+summary(e)).join('\n');
}
export function syncPhone(s,ids,text) {
  if(!s.chapter) throw Error('先完成第一章再同步到正文');
  syncPreview(s,ids);
  if(!text.trim()||text.trim().length>1400) throw Error('请把同步内容整理在 1400 字以内');
  if(s.links.some(l=>!l.removed&&l.ids.some(id=>ids.includes(id)))) throw Error('所选内容中有已同步的记录');
  return updatePhone(s,b=>b.links.push({id:uid(),ids,text:text.trim(),chapter:s.chapter,anchor:s.anchor}));
}
export function unsyncPhone(s,id) {
  if(!s.links.some(l=>l.id===id)) throw Error('当前分支找不到这条同步记录');
  return updatePhone(s,b=>{
    const link=b.links.find(l=>l.id===id);
    (link.removedAt??=[]).push(s.anchor);
  });
}
// 唯一正史来源为确认后的文字。与手机事务一起更新的索引即长期档案，不在累计摘要里另抄一遍。
export async function phoneArchive(storyId,path) {
  const links=await db.kvGet('phone.links.'+storyId,null)??(await db.kvGet('phone.v1.'+storyId,null))?.links;
  if(!links?.length)return [];
  const {anchors}=timeline(path);
  return liveLinks(links,anchors).filter(l=>typeof l.text==='string'&&l.text.trim()&&Number.isInteger(l.chapter)&&l.chapter>0)
    .map(l=>({id:l.id,column:'phone',sourceFrom:l.chapter,sourceTo:l.chapter,event:l.text,anchor:l.anchor}));
}
export async function phoneMaterial(storyId,path) {
  const user=path.findLast(n=>n.role==='user');
  const rows=await phoneArchive(storyId,path);
  return historyBlocks(selectHistory(rows,{chapter:chapterRows(path).length,query:[user?.text,user?.director].filter(Boolean).join(' ')})).phone;
}
export function recentScene(s) {
  return s.rows.slice(-2).map(({node,no})=>'第'+no+'章 '+parseReply(node.text).body.slice(-1000)).join('\n');
}

// 按实际读过的消息 ID 记已读。当前分支的操作不会把其他分支的新消息一起标记。
export function unreadMessages(s,room,app='wx') {
  const rows=thread(s,room,app),me=owner(s,app).id;
  const old=s.book.read[JSON.stringify([app,me,room])];
  return rows.slice(rows.findIndex(e=>e.id===old)+1).filter(e=>e.by!==me&&!s.book.seen?.[e.id]);
}
export async function markSeen(s,rows) {
  if(!rows.length)return;
  const key='phone.v1.'+s.story.id;
  const ids=new Set(rows.map(e=>e.id));
  // 读状态不改变剧情版本，不应让正在生成的新消息因版本冲突而丢失。
  await db.kvUpdate([key],values=>{
    const book=values[key];
    if(!book)return {values:{}};
    for(const e of book.events) if(ids.has(e.id))(book.seen??={})[e.id]=true;
    return {values:{[key]:book}};
  });
}
