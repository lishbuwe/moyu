// 只从本次请求可见的角色、章节和当前会话摘录。无额外模型调用，不另存跨分支摘要。
import { activeRecords } from './structured-memory.js';
import { parseReply } from './parse.js';
import { summary, cut } from './phone.js';

function clip(value,n,tail=false) {
  const str=String(value||'').trim();
  if(n<=1)return str.slice(0,Math.max(0,n));
  if(str.length<=n)return str;
  return tail?'…'+str.slice(1-n):str.slice(0,n-1)+'…';
}

// 给每个字段单独留空间，避免长篇初始设定挤掉人物当前的称呼与底线。
export function chatProfile(p,count,publicOnly) {
  const c=p.card||{};
  const budget=count===1?420:Math.max(100,Math.min(300,Math.floor(920/count)));
  if(publicOnly)return clip(c.publicProfile,budget)||'没有公开简介。只按当前可见发言延续语气，不推断身份或私交。';
  const fields=[
    ['底线',c.hardLimits,14],['现在',c.now,17,true],['关系',c.relation,16,true],
    ['口吻',c.voice,12],['性格',c.base,14],['边界',c.forbid,10],
    ['简介',p.bio||c.publicProfile,8],['背景',c.initial,9]
  ].filter(([,v])=>typeof v==='string'&&v.trim());
  // 短字段用不完的份额，分给仍有内容的字段。
  const lengths=fields.map(()=>0);
  let left=budget-3*fields.length;
  while(left>0){
    const open=fields.map(([,v],i)=>lengths[i]<v.trim().length?i:-1).filter(i=>i>=0);
    if(!open.length)break;
    const total=open.reduce((a,i)=>a+fields[i][2],0),pool=left;
    for(const i of open){
      const n=Math.min(left,fields[i][1].trim().length-lengths[i],Math.ceil(pool*fields[i][2]/total));
      lengths[i]+=n;left-=n;
    }
  }
  return fields.map(([key,v,,tail],i)=>key+' '+clip(v,lengths[i],tail)).join('\n');
}

const turning=/争吵|吵架|发火|冷战|生气|对不起|道歉|拒绝|和好|分手|表白|喜欢你|告白|亲吻|离开|受伤|失约|答应|约好|误会|别再|不许|改口|取消|改到|改成|不去|不见|不来了/;
const promise=/约定|约好|说好|答应|承诺|记得|别忘|记住|等你|等我|见面|碰头|改期|以后|再也|下次|明天|后天|周[一二三四五六日天末]|今晚|[零一二三四五六七八九十两\d]+[点时月号日]|生日|过敏|不吃|讨厌|爱吃|喜欢|叫我|秘密|保密|拉黑/;
const scenes=new WeakMap();
function chapterExcerpt(node,n,names) {
  const key=JSON.stringify([n,names]);
  let cache=scenes.get(node);
  if(!cache||cache.raw!==node.text){
    cache={raw:node.text,body:parseReply(node.text).body.trim(),clips:new Map()};
    scenes.set(node,cache);
  }
  if(cache.clips.has(key))return cache.clips.get(key);
  const {body}=cache;
  if(body.length<=n)return body;
  // 近况留出章末断点，优先补上与联系人相关的转折。
  const lines=body.match(/[^。！？\n]+[。！？]*[”」』]?/gu)||[];
  const chosen=new Map();
  let left=n;
  const take=(index,limit,tail)=>{
    const line=lines[index]?.trim();
    if(!line||chosen.has(index)||left<10)return;
    const part=clip(line,Math.min(left-1,limit),tail);
    chosen.set(index,part);left-=part.length+1;
  };
  if(lines.length<=1)return clip(body,n,true);
  take(lines.length-1,Math.floor(n*.42),true);
  const ranked=lines.map((line,i)=>({i,score:(turning.test(line)||promise.test(line)?3:0)+(names.some(name=>name&&line.includes(name))?2:0)}));
  for(const {i} of ranked.sort((a,b)=>b.score-a.score||b.i-a.i)){
    if(left<10)break;
    take(i,left-1,false);
  }
  const excerpt=[...chosen].sort(([a],[b])=>a-b).map(([,line])=>line).join('…')||clip(body,n,true);
  cache.clips.set(key,excerpt);
  return excerpt;
}
// 新增的正文事实只从当前断点的有效记录选取。没有明确知情人的记录不推给手机。
export function sharedHistory(s,actors){
  const names=actors.map(p=>p.name);
  const at=Math.min(s.chapter||0,s.checkpoint?.upTo||0);
  if(!at||!names.length||actors.some(p=>!p.card))return '';
  const lines=[];
  let left=135;
  const add=text=>{
    if(!text||text.length+1>left||lines.includes(text))return;
    lines.push(text);left-=text.length+1;
  };
  if(actors.length===1 && actors[0].card.brief)add(actors[0].card.brief);
  const rows=activeRecords(s.checkpoint,at).filter(r=>!r.dormant&&Array.isArray(r.knowers)&&
    (r.knowers.includes('公开')||names.every(n=>r.knowers.includes(n)))&&
    !['thread','plan','style'].includes(r.type)&&
    names.some(n=>r.people?.includes(n)||r.event?.includes(n)));
  for(const r of rows.sort((a,b)=>b.sourceTo-a.sourceTo||b.importance-a.importance)){
    if(r.event)add('第'+r.sourceTo+'章 '+r.event);
  }
  return lines.length?'已知前情（旧事按当时理解）\n'+lines.join('\n'):'';
}
export function chatScene(s,actors) {
  const names=actors.map(p=>p.name);
  return [cut(s.story.world,110),...s.rows.slice(-2).map(({node,no})=>
    '第'+no+'章 '+chapterExcerpt(node,node===s.rows.at(-1).node?220:110,names))].filter(Boolean).join('\n');
}

// 未收到回复的连续消息按原顺序完整保留，即使超出普通短聊的软预算。
export function unanswered(rows,me) {
  let i=rows.length;
  // 直发后失败、停止或断线也算尚未回复，保留整组消息。防止连续失败无限累积。
  let size=0;
  while(i && rows[i-1].by===me && rows.length-i<20){
    const n=rows[i-1].text.length;
    if(size+n>8000)break;
    size+=n;i--;
  }
  return rows.slice(i);
}
function pairs(text){
  const words=new Set();
  for(const word of text.toLowerCase().match(/[\p{L}\d]+/gu)||[]){
    for(let i=0;i<word.length-1;i++)words.add(word.slice(i,i+2));
  }
  return words;
}
function recall(older,query,limit) {
  const keys=pairs(query.slice(-300));
  const best=[];
  for(let i=older.length-1;i>=0;i--){
    const e=older[i],t=e.text;
    let hits=0;
    if(keys.size)for(let j=0;j<t.length-1&&hits<4;j++)if(keys.has(t.slice(j,j+2).toLowerCase()))hits++;
    const score=hits*2+(promise.test(t)?4:0)+(turning.test(t)?5:0);
    if(!score)continue;
    best.push({i,score,e});
    best.sort((a,b)=>b.score-a.score||b.i-a.i);
    if(best.length>4)best.pop();
  }
  let left=limit;
  const chosen=[];
  for(const {i,e} of best){
    if(left<14)break;
    const line=clip(summary(e),Math.min(92,left));
    if(chosen.some(x=>x.line===line))continue;
    chosen.push({i,line});left-=line.length+1;
  }
  return chosen.sort((a,b)=>a.i-b.i).map(x=>x.line).join('\n');
}
export function chatHistory(rows,me,lean,hasNotes=false,retired) {
  const refs=new Map(rows.map(e=>[e.id,e]));
  const pending=unanswered(rows,me).length;
  let first=rows.length,remaining=lean?(hasNotes?420:490):3500;
  const lines=[];
  for(let i=rows.length-1;i>=0;i--){
    const e=rows[i],q=e.quote&&refs.get(e.quote);
    const line=(q?'[引用 '+clip(summary(q),lean?75:150)+'] ':'')+summary(e);
    if(i<rows.length-Math.max(1,pending)){
      if(lines.length>=(lean?14:20))break;
      if(line.length>remaining){
        if(remaining>65){
          lines.unshift(e.name+'：'+clip(e.text,remaining-e.name.length-1,true));
          first=i;
        }
        break;
      }
    }
    lines.unshift(line);remaining-=line.length+1;first=i;
  }
  const older=lean&&first?recall(rows.slice(0,first).filter(e=>!retired?.has(e.id)),rows.slice(-3).map(e=>e.text).join('\n'),hasNotes?95:185):'';
  return (older?'早前摘句（以较新消息为准，旧约定可能已变）\n'+older+'\n':'')+
    (pending>1?'玩家连发 '+pending+' 条，合在一起回复。\n':'')+'本会话\n'+lines.join('\n');
}
