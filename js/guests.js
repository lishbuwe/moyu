// 客串保留来源角色的静态资料。本局变化由本局角色卡、分支档案管理。
import { db } from './db.js';
import { uid } from './util.js';
import { parseReply } from './parse.js';
import { searchWords } from './search-terms.js';
import { splitNames, applyCardState, latestCheckpoint } from './prompt.js';
import { protagonistState } from './protagonist.js';
import { activeEdition, editionMemory } from './consolidation.js';
import { activeRecords, ensureStructured } from './structured-memory.js';

const fold = s => String(s || '').normalize('NFKC').trim().toLowerCase();
const known = (s, name) => fold(s).includes(fold(name));
const complete = n => n.role === 'assistant' && n.kind !== 'ooc' && n.text?.trim() &&
  (!n.status || n.status === 'done') && !n.error && !n.flagged;
export function entities(story) {
  const list = [];
  if (story.protagonist?.name?.trim()) list.push({ key:'player', ...person(story.protagonist) });
  for (const c of story.cards || []) if (c.name?.trim() && !c.guest)
    list.push({key:'npc:'+(c.id || fold(c.name)), ...person(c)});
  return list;
}
function person(c) { return { name:c.name.trim(), names:[...new Set(splitNames(c))] }; }

// 读取和预览始终限于来源当前分支。仅从完整的剧情节点提取原文。
export async function readBranch(id) {
  const story = await db.get('stories',id);
  if (!story) return null;
  const byId = new Map((await db.byStory(id)).map(n=>[n.id,n]));
  const path = [], seen = new Set();
  for (let cursor=story.headId; cursor;) {
    const n = byId.get(cursor);
    if (!n || seen.has(cursor) || n.storyId !== id) return null;
    path.push(n); seen.add(cursor); cursor=n.parentId;
  }
  path.reverse();
  return { story, path };
}
export function chapterRows(path) {
  let no=0;
  const rows=[];
  for (const n of path) {
    if (n.role !== 'assistant' || n.kind === 'ooc' || !n.text?.trim()) continue;
    no++;
    if (complete(n)) rows.push({no,node:n});
  }
  return rows;
}
// 同一节点也可能原地改写。指纹只用于识别正文变化，不保存未选择的原文。
function fingerprint(text) {
  let hash=2166136261;
  for(let i=0;i<text.length;i++) hash=Math.imul(hash^text.charCodeAt(i),16777619);
  return text.length+'.'+(hash>>>0);
}
const stamp=n=>[n.id,fingerprint(n.text)];
export function snapshot(source, key) {
  if (!source) throw Error('来源故事不可用，已保存的资料仍会保留');
  const {story,path}=source;
  const all=entities(story), who=all.find(x=>x.key===key);
  if (!who) throw Error('来源人物已移除');
  if (all.filter(x=>x.key===key || fold(x.name)===fold(who.name)).length!==1)
    throw Error('来源有同名人物，请先区分他们的名字');
  const rows=chapterRows(path), head=rows.at(-1);
  const upto=head ? path.slice(0,path.indexOf(head.node)+1) : [];
  const cp=latestCheckpoint(upto);
  let mem=cp && structuredClone(editionMemory(cp.mem,activeEdition(upto)));
  if (mem && mem.upTo> (head?.no || 0)) mem=null;
  if (mem) ensureStructured(mem,cp.node.id);
  const npc=(story.cards||[]).find(c=>'npc:'+(c.id || fold(c.name))===key);
  const p=story.protagonist;
  const current=key==='player' ? { publicProfile:p.publicProfile, initial:[p.gender,p.note].filter(Boolean).join('\n'),
    now:Object.values(protagonistState(p,upto)).map(s=>s.value).join('\n') } : applyCardState(npc,mem);
  const fields=Object.fromEntries(['initial','publicProfile','base','voice','forbid','hardLimits','arc','now','relation']
    .map(k=>[k,String(current[k]||'').trim()]));
  const relevant = text => who.names.some(n=>known(text,n));
  const events=[];
  const push = (no,text) => {
    if (!text || events.some(e=>e.text===text) || events.length>=8) return;
    events.push({no,text,tag:no+'-'+fingerprint(text)});
  };
  const records=activeRecords(mem,head?.no||0).filter(r=>r.type!=='plan' && r.type!=='style' &&
      (relevant(r.event) || r.people?.some(relevant)))
    .sort((a,b)=>(b.importance||0)-(a.importance||0) || b.sourceTo-a.sourceTo);
  for (const r of records.slice(0,5)) push(r.sourceFrom===r.sourceTo?r.sourceTo:r.sourceFrom+'–'+r.sourceTo,r.event);
  for (const {node,no} of [...rows].reverse()) {
    if (events.length>=8) break;
    const line=parseReply(node.text).body.split(/\n+/).find(t=>t.length<=350 && relevant(t));
    if (line) push(no,line);
  }
  return {key,fields,events,who,all,sourceId:story.id,title:story.title||'未命名故事',
    anchor:head?.node.id||null,cutoff:head?.no||0,ids:rows.map(r=>stamp(r.node))};
}

export function validateGuestName(host,c) {
  const used=[host.protagonist,...(host.cards||[]).filter(x=>x.id!==c.id)].filter(Boolean).flatMap(splitNames).map(fold);
  if (!fold(c.name)) throw Error('请填写本局姓名');
  const collision=splitNames(c).find(n=>used.includes(fold(n)));
  if (collision) throw Error('「'+collision+'」与本局姓名或别名冲突，请换个称呼');
}

// 单次替换，避免 A→B、B→C 时二次覆盖。
function translate(text, pairs) {
  if (!pairs.length || !text) return text;
  const names=new Map(pairs.map(([a,b])=>[fold(a),b]));
  const escape=s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const regex=new RegExp([...names.keys()].sort((a,b)=>b.length-a.length).map(escape).join('|'),'giu');
  return text.normalize('NFKC').replace(regex,match=>names.get(fold(match))||match);
}
export function guestCard(host,snap,options,old=null) {
  if (host.id===snap.sourceId) throw Error('请选择其他故事');
  if ((host.cards||[]).some(c=>c.id!==old?.id && c.guest?.sourceId===snap.sourceId && c.guest.key===snap.key))
    throw Error('这个人物已在本局客串');
  if(old && old.name!==options.name.trim()) throw Error('请在本局角色卡中改名，以同步前情档案');
  const name=options.name.trim(), aliases=options.aliases?.trim()||'';
  const id=old?.id||uid();
  validateGuestName(host,{id,name,aliases});
  const used=[host.protagonist,...(host.cards||[]).filter(c=>c.id!==id),{name,aliases}].filter(Boolean).flatMap(splitNames).map(fold);
  const mapping=[], roster=new Set();
  for (const p of snap.all) {
    const self=p.key===snap.key;
    const requested=options.names?.[p.key]?.trim();
    const next=self?name:requested || (p.names.some(n=>used.includes(fold(n)))?'原世界的'+p.name:p.name);
    if (!self && used.includes(fold(next))) throw Error('来源人物「'+p.name+'」需要一个与本局不同的称呼');
    if (roster.has(fold(next))) throw Error('来源人物的称呼不能重复');
    roster.add(fold(next));
    for (const n of p.names) {
      const repeated=snap.all.some(other=>other!==p && other.names.some(v=>fold(v)===fold(n)));
      if (repeated && n!==p.name) continue;
      if (n!==next && (self || next!==p.name || used.includes(fold(n)))) mapping.push([n,next]);
    }
  }
  const rename=text=>translate(text,mapping);
  const selected=snap.events.filter((_,i)=>options.events?.includes(i));
  const basis=['【客串背景 · '+snap.title+' · 第'+snap.cutoff+'章为止】',
    '下列经历属于原世界。原世界的主角'+(snap.key==='player'?'就是这名客串人物':'与本局玩家独立')+'。本局的称呼、关系和知情范围依本局实际互动推进。',
    snap.fields.initial, ...['arc','now','relation'].map((k,i)=>snap.fields[k] && ['原世界经历','离开时状态','原世界关系'][i]+' · '+snap.fields[k]),
    ...selected.map(x=>'〔原世界第'+x.no+'章〕'+x.text)];
  const card={id,name,aliases,core:!!old?.core,initial:basis.filter(Boolean).map((s,i)=>i<2?s:rename(s)).join('\n'),
    guest:{sourceId:snap.sourceId,key:snap.key,sourceName:snap.who.name,title:snap.title,cutoff:snap.cutoff,
      anchor:snap.anchor,selected:selected.map(x=>x.tag), names:options.names||{}, linked:!!options.linked, revision:uid()}};
  for (const k of ['base','voice','forbid','hardLimits','publicProfile']) card[k]=rename(snap.fields[k]);
  // 只在本局发展的状态不随刷新重置。
  for (const k of ['arc','now','relation']) card[k]=old?.[k]||'';
  return {card,permit:{sourceId:snap.sourceId,anchor:snap.anchor,ids:snap.ids,names:snap.who.names,mapping}};
}

const permitKey=(storyId,cardId)=>'guest.read.'+JSON.stringify([storyId,cardId]);
export async function saveGuest(hostId, snap, options, old) {
  const latest=snapshot(await readBranch(snap.sourceId),snap.key);
  if (JSON.stringify(latest)!==JSON.stringify(snap)) throw Error('来源已变化，请重新预览');
  const host=await db.get('stories',hostId);
  if (!host) throw Error('找不到当前故事');
  const current=old && host.cards.find(c=>c.id===old.id);
  if (old && JSON.stringify(current)!==JSON.stringify(old)) throw Error('本局角色已修改，请重新打开');
  const {card,permit}=guestCard(host,latest,options,current);
  host.cards=old?host.cards.map(c=>c.id===old.id?card:c):[...(host.cards||[]),card];
  host.updatedAt=Date.now();
  const k=permitKey(hostId,card.id);
  await db.put('stories',host);
  if (card.guest.linked) await db.kvSet(k,{...permit,revision:card.guest.revision,name:card.name});
  if (!card.guest.linked) await db.del('kv',k);
  return host.cards;
}
export const forgetPermit=(hostId,id)=>db.del('kv',permitKey(hostId,id));

// 只有这台设备上明确开启的客串，才可补查原世界。来源缺失、回滚后继续使用固定卡。
export async function guestQuotes(host,card,query) {
  const g=card.guest;
  if (!g?.linked || !g.anchor || host.id===g.sourceId) return [];
  const permission=await db.kvGet(permitKey(host.id,card.id),null);
  if (!permission || permission.name!==card.name || permission.revision!==g.revision || permission.sourceId!==g.sourceId || permission.anchor!==g.anchor) return [];
  const source=await readBranch(g.sourceId);
  if (!source) return [];
  const end=source.path.findIndex(n=>n.id===g.anchor);
  if (end<0) return [];
  const rows=chapterRows(source.path.slice(0,end+1));
  if (rows.at(-1)?.node.id!==g.anchor || JSON.stringify(permission.ids)!==JSON.stringify(rows.map(r=>stamp(r.node)))) return [];
  const words=[...new Set(searchWords(query).filter(t=>t.length>=2 && !['什么','那个','以前','怎么','知道','继续','记得'].includes(t) &&
    !splitNames(card).includes(t)))].slice(0,24);
  if (!words.length) return [];
  const hits=[];
  for (const {no,node} of rows) {
    for (const line of parseReply(node.text).body.split(/\n+/)) {
      if (line.length>380 || !permission.names.some(n=>known(line,n))) continue;
      const text=translate(line,permission.mapping);
      const score=words.filter(w=>known(text,w)).length;
      if (score && !card.initial?.includes(text)) hits.push({no,text,score});
    }
  }
  return hits.sort((a,b)=>b.score-a.score||b.no-a.no).slice(0,2);
}
export async function appendGuestQuotes(story,ctx,query,budget,signal) {
  const guests=(story.cards||[]).filter(c=>c.guest?.linked && ctx.info.present?.includes(c.name));
  let room=Math.min(1250,budget-ctx.info.totalChars);
  for (const c of guests) {
    if (signal.aborted || room<100) break;
    const quotes=await guestQuotes(story,c,query);
    if (signal.aborted || !quotes.length) continue;
    const label='客串旧事 · '+c.name;
    let text='【'+label+'】只作原世界背景，区分亲历、猜测和旁人所知。';
    const note=text;
    for (const q of quotes) {
      const line='\n〔原世界第'+q.no+'章〕'+q.text;
      if (text.length+line.length+2<=room) text+=line;
    }
    if (text===note) continue;
    ctx.system+='\n\n'+text;
    ctx.info.parts.push({label,text,kind:'guest',chars:text.length});
    ctx.info.totalChars+=text.length+2;ctx.info.systemChars+=text.length+2;room-=text.length+2;
  }
}
