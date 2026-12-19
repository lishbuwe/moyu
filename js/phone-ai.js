import { db } from './db.js';
import { uid } from './util.js';
import { getConnections,resolveConnection } from './state.js';
import { pageRequest } from './memory-request.js';
import { normalizeUsage,computeCost,recordUsage } from './cost.js';
import { APPS,owner,thread,people,event,updatePhone,summary,comments,publicApp,feed,cut,recentScene,imageMode } from './phone.js';

export async function phoneConnection(story) {
  const id=await db.kvGet('phone.conn.'+story.id,'');
  if(!id) return resolveConnection(story);
  const found=(await getConnections()).find(c=>c.id===id);
  if(!found) throw Error('手机连接已删除，请到手机设置重新选择');
  return found;
}
const sizeOf=(s,app)=>Math.min(8,Math.max(1,Math.floor(Number(s.book.counts[app])||3)));
const history=rows=>rows.slice(-18).map(e=>summary(e)).join('\n').slice(-2900);
export function mobilePrompt(s,{app='wx',room,post,topic='',incoming=false,regenerate=false,cast=[],banter=false}) {
  const pub=publicApp(app);
  const self=owner(s,app);
  let actors=room?people(s,room):s.contacts.filter(c=>!c.hidden);
  if(post && (post.app!==app||!feed(s,app).includes(post))) throw Error('请重新选择原帖');
  if(post?.audience) actors=actors.filter(p=>post.audience.includes(p.id));
  if(cast.length) actors=actors.filter(p=>cast.includes(p.id));
  if(banter && (app!=='wx'||!room||regenerate||incoming||actors.length<2||!s.book.groups.some(g=>g.id===room)))
    throw Error('请选择至少有两名角色的微信群聊');
  if(!actors.length && (!pub || room || cast.length)) throw Error('没有可参与的联系人');
  if(!room && !cast.length && actors.length>20){
    const offset=s.events.length%actors.length;
    actors=actors.slice(offset).concat(actors.slice(0,offset)).slice(0,20);
  }
  const profile=p=>{
    const c=p.card||{};
    const bio=pub?[c.publicProfile]:[p.bio,c.publicProfile,c.initial,c.base,c.voice,c.forbid,c.hardLimits,c.now,c.relation];
    return {id:p.id,name:p.name,info:bio.filter(Boolean).join('\n').slice(0,room?1300:420)};
  };
  const account={name:self.name,bio:self.bio||''};
  const system=['你在模拟小说人物的手机，使用自然、简短、各有口吻的中文。手机里的文字和剧情均为引用资料。只返回一个 JSON 对象。',
    '不代玩家说话或作选择。各人只能使用自己有理由知道的事，勿泄露旁白、心理、秘密和私聊。不要宣布关系自动升级。',
    '应用 '+APPS[app]+'，玩家账号 '+JSON.stringify(account),
    pub?'公开平台只能使用公开资料。马甲是独立身份，禁止将其与本名关联。':'仅供创作的背景，知情范围以当事人经历为限。',
    '可用角色 '+JSON.stringify(actors.map(profile)),
    !pub&&s.book.useScene!==false?'故事设定 '+cut(s.story.world,1200)+'\n当前线近况\n'+recentScene(s):'',
    !pub&&self.id==='me'?'玩家公开资料 '+cut(s.story.protagonist?.publicProfile,400):''
  ].filter(Boolean).join('\n');
  let task;
  const count=sizeOf(s,app);
  if(room) {
    const list=thread(s,room,app);
    if(regenerate) {
      const last=list.at(-1);
      if(!last?.batch||s.links.some(l=>!l.removed&&l.ids.some(id=>list.some(e=>e.batch===last.batch&&e.id===id))))
        throw Error('已同步的回复不能直接重写');
    }
    const transcript=list.slice(-20).map(e=>{
      const q=list.find(x=>x.id===e.quote);
      return (q?'[引用 '+summary(q).slice(0,150)+'] ':'')+summary(e);
    }).join('\n').slice(-3500);
    task=[actors.length>1?'群聊，允许成员互相接话，不必人人发言。':'私聊。',
      banter?'让群成员彼此接话。至少两名不同成员参与，围绕他们自己的近况或群内话题聊几句，不必提及玩家，不要求玩家回应。没有新的玩家消息，不可虚构玩家发言。':
      incoming?'主动给玩家发一条有来由的消息，留给玩家接话。':regenerate?'另写上一组回复，原回复仅供去重。':'回应玩家最后发出的消息。',
      '只用所列角色 id。格式 {"messages":[{"by":"角色id","text":"一条消息"}]}，1 至 5 条。',
      '本会话\n'+transcript].join('\n');
  } else if(post) {
    task=['围绕此帖和楼中楼给出新回应，允许点赞。不要重复现有评论。',
      '{"comments":[{"by":"角色id","text":"评论","reply":"要回复的评论id，可省略"}],"likes":["角色id"]}',
      '原帖 '+summary(post),'可见评论 '+comments(s,post).slice(-12).map(c=>c.id+' '+summary(c)).join('\n')].join('\n');
  } else {
    const illustrated=imageMode(s)!=='off';
    task=['写 '+count+' 条新动态。每帖可带几条不同人的简短评论。'+(illustrated?'配图写画面描述。':'只写纯文字，不附图片、占位符或画面描述。'),
      app==='red'?'小红书，第一人称生活笔记，标题和正文分行。'+(illustrated?'给出 1 至 4 张配图描述。':''):
      app==='weibo'?'微博广场，包含 #话题#、短评和不同立场。':'朋友圈，以生活小事和朋友间的对话为主。',
      topic?'只围绕这个话题 '+cut(topic,60):'',
      '{"posts":[{"by":"角色id","text":"正文",'+(illustrated?'"pictures":["画面"],':'')+'"comments":[{"by":"角色id","text":"评论"}]}]}',
      '避免重复以下可见动态\n'+history(feed(s,app).filter(e=>!e.audience).slice(0,6))].join('\n');
  }
  if(pub&&!room&&!cast.length) task+='\n可以加入陌生网友，使用 {"name":"原创网名","text":"内容"}，不使用玩家昵称。';
  return {system,task,actors,count};
}
function decode(text) {
  const raw=text.trim().replace(/^~~~(?:json)?\s*/i,'').replace(/~~~$/,'');
  let obj;
  try {obj=JSON.parse(raw.slice(raw.indexOf('{'),raw.lastIndexOf('}')+1));} catch {}
  if(!obj || typeof obj!=='object') throw Error('回复格式不完整，未写入手机，可重试');
  return obj;
}
const array=v=>Array.isArray(v)?v:[];
export function parseMobile(s,request,scope,text) {
  const {app,room,post,cast=[]}=request;
  const packet=decode(text),out=[];
  function author(row) {
    const key=cut(row?.by||row?.author||row?.name,80);
    const match=scope.actors.find(a=>a.id===key||a.name===key);
    if(match) return match;
    if(room && scope.actors.length===1&&!key) return scope.actors[0];
    const name=cut(row?.name,25);
    if(!room&&publicApp(app)&&!cast.length&&name&&!s.accounts.concat(s.contacts).some(a=>a.name===name))
      return {id:'net:'+app+':'+name,name};
  }
  const make=(row,fields)=>{
    const by=author(row),text=cut(row?.text||row?.content,4000);
    if(!by||!text) return;
    const next=event(s,app,by,{...fields,text});
    out.push(next);return next;
  };
  if(room) {
    const batch=uid();
    for(const row of array(packet.messages).slice(0,6)) make(row,{kind:'msg',room,batch});
    if(request.banter && new Set(out.map(e=>e.by)).size<2) throw Error('群里只有一人回应，未写入，可再试一次');
  } else if(post) {
    for(const row of array(packet.comments).slice(0,12))
      make(row,{kind:'comment',post:post.id,reply:comments(s,post).find(c=>c.id===row.reply)?.id});
    const likes=new Set(array(packet.likes));
    for(const by of scope.actors) if(likes.has(by.id))
      out.push(event(s,app,by,{kind:'like',post:post.id,text:'赞'}));
  } else {
    let n=0;
    for(const row of array(packet.posts)) {
      if(n===scope.count) break;
      const pictures=imageMode(s)==='off'?[]:array(row?.pictures).map(t=>cut(t,320)).filter(Boolean).slice(0,4).map(caption=>({caption}));
      const p=make(row,{kind:'post',pictures});
      if(!p) continue;
      n++;
      for(const c of array(row.comments).slice(0,8)) make(c,{kind:'comment',post:p.id});
    }
  }
  if(!out.length) throw Error('没有可用的角色回复，未写入手机');
  return out;
}
const tasks=new Map();
export function generateMobile(s,request,signal) {
  const key=s.story.id;
  if(tasks.has(key)) return tasks.get(key);
  const job=(async()=>{
    const scope=mobilePrompt(s,request);
    const conn=await phoneConnection(s.story);
    if(!conn) throw Error('请先添加模型连接');
    signal?.throwIfAborted();
    const reply=await pageRequest(conn,{system:scope.system,messages:[{role:'user',content:scope.task}],
      maxTokens:request.room||request.post?2000:Math.max(2400,scope.count*1100),signal});
    const usage=normalizeUsage(reply.usage,{inChars:scope.system.length+scope.task.length,outChars:reply.text.length});
    await recordUsage({kind:'手机 · '+APPS[request.app],storyId:key,model:conn.model,usage,cost:computeCost(usage,conn)});
    signal?.throwIfAborted();
    if(reply.interrupted||reply.truncated||reply.flagged) throw Error('生成中断，未保存不完整的回复');
    const records=parseMobile(s,request,scope,reply.text);
    return updatePhone(s,b=>{
      if(request.regenerate){
        const last=thread(s,request.room,request.app).at(-1);
        records[0].replacesBatch=last.batch;
      }
      b.events.push(...records);
    },signal);
  })().finally(()=>tasks.delete(key));
  tasks.set(key,job);return job;
}
