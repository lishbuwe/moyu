import {searchWords} from './search-terms.js';

// 只对有内容的词加权。人名不能单独决定两件事是同一件。
const common=new Set('我们 他们 他的 她的 我们 你们 什么 那个 这个 一下 一起 这里 那里 继续 约定 约好 已经 取消 时候 明天 今天 以前 之后 看见 听到 提起 说道 现在 知道 告诉 没有 还没 还是 不会 不能 不知 约了 一直 放在 那片 这片 那枚 那个 东西 发现 自己 走到 手里 手上 桌上 事情'.split(' '));
export function topics(text,names=[]){
  return [...new Set(searchWords(text))].filter(t=>t.length>=2&&!common.has(t)&&!names.includes(t)&&!/^\d+$/.test(t));
}
export function cuesFor(scene,names=[]){
  const keys=new Set(topics(scene,names));
  return row=>{
    const people=[...names,...(row.people||[]),...(row.knowers||[])];
    const explicit=[...(row.tags||[]),...(row.items||[])].some(t=>t?.length>1&&scene.includes(t)&&!people.includes(t));
    const hits=topics(row.event,people).filter(w=>keys.has(w)||scene.includes(w));
    return (explicit?8:0)+hits.reduce((n,w)=>n+Math.min(w.length,6),0);
  };
}
export function archiveCandidates(rows,scene,names){
  const score=cuesFor(scene,names);
  return rows.map((r,i)=>({r,i,weight:score(r)*10+([...(r.people||[]),...(r.knowers||[])].some(n=>n&&scene.includes(n))?1:0)}))
    .filter(x=>x.weight).sort((a,b)=>b.weight-a.weight||b.i-a.i).map(x=>x.r);
}

// 休眠是展示策略，只有明确关闭才失效。旧格式缺少出处时不凭同名重启。
export function contextualRecords(records,scene,names=[]){
  const dormant=records.filter(r=>r.dormant&&r.column==='knowledge');
  if(!dormant.length)return records.filter(r=>r.type!=='knowledge'||!r.dormant);
  const score=cuesFor(scene,names);
  const known=new Set(records.filter(r=>r.column==='knowledge').map(r=>r.event));
  const relevant=dormant.filter(r=>r.id)
    .map(r=>({r,score:score(r),person:r.people?.some(n=>names.includes(n))}))
    .filter(x=>x.score||x.person).sort((a,b)=>b.score-a.score||b.r.sourceTo-a.r.sourceTo)
    .slice(0,4).map(x=>x.r);
  return records.flatMap(r=>{
    if(r.column==='event'&&known.has(r.event))return [];
    if(r.type!=='knowledge'||!r.dormant)return [r];
    return relevant.includes(r)?[{...r,dormant:false,reviewedHistory:true}]:[];
  });
}

// 只标注有证据的结局，不用话题相似度永久删除事实。不同人物、日期的约定不得合并。
const dates=/周[一二三四五六日天]|星期[一二三四五六日天]|\d+月\d+日/g;
export function applyResolutions(records,rows,names=[]){
  const closed=records.filter(r=>r.column==='threads'&&r.resolution?.quote&&r.invalidatedAt!=null);
  if(!closed.length)return rows;
  return rows.map(row=>{
    if(!['phone','milestone','event'].includes(row.column))return row;
    if(row.kind!=='承诺'&&!/约|一起|说好|答应|见面|承诺|提议|打算|计划|等你|相见|相认|邀请|[点時时]见/.test(row.event))return row;
    const match=closed.filter(r=>{
      const end=r.resolution;
      if(row.sourceTo>end.chapter||row.sourceFrom<r.sourceFrom-10||row.sourceFrom>r.sourceTo+10)return false;
      const otherNames=names.filter(n=>r.event.includes(n)||r.people?.includes(n));
      const here=names.filter(n=>row.event.includes(n)||row.people?.includes(n));
      if(otherNames.length&&here.length&&!otherNames.some(n=>here.includes(n)))return false;
      if(otherNames.length&&here.some(n=>!otherNames.includes(n)))return false;
      const day=r.event.match(dates);
      if(day&&row.event.match(dates)&&!day.some(t=>row.event.includes(t)))return false;
      const terms=topics(r.event,[...names,...(row.people||[]),...(r.people||[])]).filter(t=>!t.match(dates));
      const shared=terms.filter(t=>row.event.includes(t));
      return r.event===row.event||shared.some(w=>end.quote.includes(w)||w.length>=3)||shared.length>=2||
        (row.sourceTo>=r.sourceFrom&&row.sourceTo<=r.sourceTo&&shared.length&&otherNames.some(n=>here.includes(n)));
    });
    if(match.length!==1)return row;
    const {chapter,quote,next}=match[0].resolution;
    const result='〔第'+chapter+'章后续，旧约不再待办〕'+quote.slice(0,100)+(next?'；现在仅余'+next.slice(0,60):'');
    return {...row,event:row.event+' '+result,brief:'',outcome:result};
  });
}

export function tagsOf(tags){
  return Array.isArray(tags)?[...new Set(tags.filter(t=>typeof t==='string').map(t=>t.trim()).filter(t=>t.length>=2&&t.length<=16))].slice(0,5):[];
}

// 只认明确说明的称呼。多人同名时不猜，别称只在当前路径有效。
export function namedCards(cards,marks,states={}){
  const aliases=new Map();
  for(const c of cards){
    const terms=new Set([c.name,...(c.aliases||'').split(/[，、,;；\s]+/)]);
    const notes=[states[c.name]?.now||c.now||''];
    for(const m of marks)if(m.kind==='称呼'&&m.people.includes(c.name)){
      if(m.called===c.name&&m.nickname&&(m.manual||m.quote?.includes(m.nickname)))terms.add(m.nickname);
      if(m.event.includes(c.name))notes.push(m.event.slice(m.event.indexOf(c.name)));
    }
    for(const note of notes){
      for(const hit of note.matchAll(/(?:昵称|别名|小名|又名|被称为|被叫作|被叫做|改叫他|改称他|改口叫他|称呼他为|改口叫她|改叫她|称呼她为)\s*[为是：:]?\s*[“「『‘"]?([\p{Script=Han}]{2,6})(?=[”」』’" ，。；、]|$)/gu))terms.add(hit[1]);
    }
    aliases.set(c.name,terms);
  }
  return cards.map(c=>{
    const extra=[...aliases.get(c.name)].filter(t=>t&&t!==c.name&&!(c.aliases||'').includes(t)&&
      !cards.some(other=>other!==c&&aliases.get(other.name).has(t)));
    return extra.length?{...c,aliases:[c.aliases,...extra].filter(Boolean).join('、')}:c;
  });
}

// 查询时在来源章上建立只读索引，兼容旧档。分岔只沿用共同正文中的原句，
// 不把后续整理时才知道的解释、别称和身份带回早期。手改只沿所在分支传播。
const origins=new WeakMap();
export function indexOrigins(rows){
  const nodes=rows instanceof Map?rows:new Map(rows.map(n=>[n.id,n]));
  for(const n of nodes.values())origins.delete(n);
  for(const owner of nodes.values())for(const m of owner.milestones||[]){
    const src=nodes.get(m.source);
    if(!src||src.storyId!==owner.storyId||src===owner||m.manual||m.override||m.hidden||typeof m.quote!=='string'||!m.quote)continue;
    const group=origins.get(src)||[];
    group.push({owner:owner.id,mark:m});
    origins.set(src,group);
  }
  return rows;
}
export function inheritedMarks(node,ids){
  return (origins.get(node)||[]).filter(x=>!ids.has(x.owner)).map(({mark:m})=>({
    id:m.id,source:m.source,kind:m.kind,quote:m.quote,event:m.quote,
    people:m.people.filter(n=>m.quote.includes(n)),inherited:true
  }));
}
export function carryMarks(previous,next,continuation=false){
  const result=[];
  for(const m of previous?.milestones||[]){
    if(m.source===previous.id){
      if(continuation)result.push({...m,source:next.id});
    }else if(m.manual||m.override||m.hidden)result.push({...m});
  }
  if(result.length)next.milestones=result;
}
