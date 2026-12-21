import {contextualRecords,tagsOf,applyResolutions,inheritedMarks} from './memory-links.js';
import {parseReply} from './parse.js';
import {searchWords} from './search-terms.js';
// 每份章节档案仍挂在原节点；records 保留各条的来源、版本与失效历史。
// legacy 是迁移前的原文副本，供核对和备份，任何编辑都不覆盖它。
const LISTS = ['irreversible', 'corrections', 'items', 'threads', 'knowledge', 'offscreen', 'repeats'];
const types = { irreversible: 'fact', corrections: 'correction', items: 'item', threads: 'thread', knowledge: 'knowledge', offscreen: 'plan', repeats: 'style', summaries: 'event', early: 'event' };
const importance = { irreversible: 10, corrections: 10, knowledge: 9, threads: 8, items: 7, summaries: 5, early: 4, offscreen: 5, repeats: 3 };
const clean = (s) => String(s ?? '').trim();
const id = () => 'm-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
const deep = (v) => structuredClone(v);

function fields(mem) {
  return { early: mem.early || '', earlyUpTo: mem.earlyUpTo || 0,
    summaries: deep(mem.summaries || []), ...Object.fromEntries(LISTS.map((k) => [k, deep(mem[k] || [])])), cards: deep(mem.cards || {}) };
}

function atom(column, text, from, to, branchId, meta = {}) {
  return { id: id(), event: clean(text), sourceFrom: Number(from) || 1, sourceTo: Number(to) || Number(from) || 1,
    sourceChapter: Number(from) === Number(to) ? Number(from) : null,
    branchId: branchId || '', people: [], location: '', items: [], type: types[column] || 'fact',
    importance: importance[column] || 5, irreversible: column === 'irreversible', knowers: [], tags: [],
    invalidatedAt: null, invalidatedBy: null, column, order: 0, ...meta };
}

/** 幂等迁移：保留旧栏目、每个章段的原始范围和一份不可变的旧档案副本。 */
export function ensureStructured(mem, branchId = '') {
  if (!mem || (mem.schema >= 1 && Array.isArray(mem.records))) return false;
  mem.legacy = deep(fields(mem));
  const records = [];
  if (clean(mem.early)) records.push(atom('early', mem.early, 1, mem.earlyUpTo || mem.upTo, branchId));
  for (const [order, s] of (mem.summaries || []).entries()) if (clean(s.text)) records.push(atom('summaries', s.text, s.from, s.to, branchId, { order }));
  for (const column of LISTS) for (const [order, text] of (mem[column] || []).entries()) if (clean(text)) records.push(atom(column, text, 1, mem.upTo, branchId, { order }));
  mem.records = records;
  mem.schema = 1;
  return true;
}

// 手改章节时勘误必须同时进入精简模式的检索记录，不能等下次整理才生效。
export function withCorrection(mem,text,branchId) {
  const next={...mem};
  ensureStructured(next,branchId);
  const event=clean(text);
  if(event&&!activeRecords(next).some(r=>r.column==='corrections'&&r.event===event)){
    next.corrections=[...new Set([...(next.corrections||[]),event])];
    next.records=[...next.records,atom('corrections',event,next.upTo,next.upTo,branchId,{order:next.corrections.length-1})];
  }
  return next;
}

export function activeRecords(mem, at = mem?.upTo || 0) {
  return (mem?.records || []).filter((r) => r.sourceTo <= at && (r.invalidatedAt == null || r.invalidatedAt > at));
}

/** 保留旧栏目供界面使用，但其文本由当前有效记录重新投影。 */
export function projectColumns(mem) {
  if (!Array.isArray(mem?.records)) return fields(mem || {});
  const out = { early: '', earlyUpTo: mem.earlyUpTo || 0, summaries: [], ...Object.fromEntries(LISTS.map((k) => [k, []])) };
  for (const r of activeRecords(mem).sort((a, b) => (a.order || 0) - (b.order || 0))) {
    if (r.dormant) continue;
    if (r.column === 'early') { out.early = r.event; out.earlyUpTo = r.sourceTo; }
    else if (r.column === 'summaries') out.summaries.push({ from: r.sourceFrom, to: r.sourceTo, text: r.event });
    else if (LISTS.includes(r.column)) out[r.column].push(r.event);
  }
  return out;
}

/** 整理或手改后，对比每一栏：失效旧版本，写入新版本，未改动的 ID 和来源不变。 */
export function syncStructured(mem, next, { from = mem.upTo, to = mem.upTo, branchId = '', metadata = [] } = {}) {
  ensureStructured(mem, branchId);
  const desired = [];
  if (clean(next.early)) desired.push({ column: 'early', text: clean(next.early), from: 1, to: next.earlyUpTo || to });
  for (const s of next.summaries || []) if (clean(s.text)) desired.push({ column: 'summaries', text: clean(s.text), from: s.from, to: s.to });
  for (const column of LISTS) for (const text of next[column] || []) if (clean(text)) desired.push({ column, text: clean(text), from, to });
  // 栏目编辑只掌管自己的记录。独立事件由 replaces 或正文核验的 changes 结束。
  const key=(column,text,from,to)=>JSON.stringify([column,text,...(['early','summaries'].includes(column)?[from,to]:[])]);
  const pending = new Map();
  for (const r of activeRecords(mem)) {
    if (r.dormant || !Object.hasOwn(types,r.column)) continue;
    const k=key(r.column,r.event,r.sourceFrom,r.sourceTo);
    if (!pending.has(k)) pending.set(k,[]);
    pending.get(k).push(r);
  }
  const orders=new Map();
  for (const d of desired) {
    const order=orders.get(d.column)||0;
    orders.set(d.column,order+1);
    const old=pending.get(key(d.column,d.text,d.from,d.to))?.shift();
    if(old){old.order=order;continue;}
    const hint = metadata.find((x) => clean(x.event || x.text) === d.text) || {};
    mem.records.push(atom(d.column, d.text, d.from, d.to, branchId, {
      brief: typeof hint.brief === 'string' && hint.brief.length <= 40 ? hint.brief.trim() : '', people: Array.isArray(hint.people) ? hint.people.map(clean) : [], location: clean(hint.location),
      items: Array.isArray(hint.items) ? hint.items.map(clean) : [], type: types[d.column],
      importance: Math.max(1, Math.min(10, Number(hint.importance) || importance[d.column] || 5)),
      irreversible: d.column === 'irreversible' || hint.irreversible === true,
      knowers: Array.isArray(hint.knowers) ? hint.knowers.map(clean) : [],
      tags: Array.isArray(hint.tags) ? hint.tags.map(clean) : [], order,
    }));
  }
  for(const rows of pending.values())for(const r of rows){r.invalidatedAt=to;r.invalidatedBy='revision';}
  Object.assign(mem, fields({ ...mem, ...next }));
  return mem;
}

/** 新模型额外提取的单条事件，保存来源与覆盖关系，不改变旧栏目显示。 */
export function addEvents(mem, events, from, to, branchId) {
  ensureStructured(mem, branchId);
  const identities=new Set(activeRecords(mem).map(r=>r.event));
  for (const x of Array.isArray(events) ? events : []) {
    if (!clean(x?.event)) continue;
    const chapter = Number(x.sourceChapter);
    const at = Number.isInteger(chapter) && chapter >= from && chapter <= to ? chapter : null;
    for (const r of mem.records) if (r.column === 'event' && !r.irreversible && Array.isArray(x.replaces) && x.replaces.includes(r.id) && r.invalidatedAt == null) { r.invalidatedAt = at || to; r.invalidatedBy = 'replacement'; }
    // 已归栏的同文事实已有知情范围和检索标签，避免再生成一个影子版本。
    const text=clean(x.event);
    if(identities.has(text) && mem.records.some(r=>r.event===text && r.invalidatedAt==null && !r.dormant))continue;
    identities.add(text);
    mem.records.push(atom('event', x.event, at || from, at || to, branchId, {
      brief: typeof x.brief === 'string' && x.brief.length <= 40 ? x.brief.trim() : '', people: Array.isArray(x.people) ? x.people.map(clean) : [], location: clean(x.location),
      items: Array.isArray(x.items) ? x.items.map(clean) : [], type: clean(x.type) || 'event',
      importance: Math.max(1, Math.min(10, Number(x.importance) || 5)), irreversible: x.irreversible === true,
      knowers: Array.isArray(x.knowers) ? x.knowers.map(clean) : [], tags: Array.isArray(x.tags) ? x.tags.map(clean) : [],
    }));
  }
}

/** IndexedDB 结构无需升级：首次打开故事时原位迁移，旧字段和原文继续留存。 */
export async function migrateCheckpoints(nodes, db) {
  const all = nodes instanceof Map ? [...nodes.values()] : nodes;
  let migrated = 0, failed = 0;
  const plain=all.filter(n=>n.checkpoint&&!Object.getOwnPropertyDescriptor(n.checkpoint,'records')?.get);
  for (const n of plain) if (!Array.isArray(n.checkpoint.records)) {
    const before = deep(n.checkpoint);
    ensureStructured(n.checkpoint, n.id);
    try { await db.put('nodes', n); migrated++; }
    catch { n.checkpoint = before; failed++; }
  }
  const big=plain.filter(n=>n.storyId&&n.checkpoint.records?.length>=24);
  if(big.length>1&&db.compactStory)for(const id of new Set(big.map(n=>n.storyId))){
    try { await db.compactStory(id); } catch { failed++; }
  }
  return { migrated, failed };
}

const alias = { 本子: ['本', '笔记本', '速写本', '日记本', '手账'], 停电: ['断电', '没电', '电闸'], 戒指: ['指环'], 信: ['信件', '书信'] };
const words = (s) => [...new Set((clean(s).toLowerCase().match(/[\p{Script=Han}]{2,}|[a-z0-9]{2,}/gu) || []).flatMap((w) => {
  const bits = [w,...searchWords(w).filter(t=>t.length>=2)];
  if (w.length > 3 && /[\p{Script=Han}]/u.test(w)) for (let i = 0; i < w.length - 1; i++) bits.push(w.slice(i, i + 2));
  for (const [name, variants] of Object.entries(alias)) if (w.includes(name)) bits.push(name, ...variants);
  return bits;
}))];

const factKey = text => clean(text).normalize('NFKC').replace(/\s+/gu, '').replace(/[。.!！]+$/u, '');

function retrieveRecords(records, query, { at = Infinity, scope = 'all', pov = '', limitChars = 4000, omit = [], requireMatch = false } = {}) {
  const terms = words(query);
  const excluded = new Set(omit.map((x) => x.id));
  const eligible = records.filter((r) => r.sourceTo <= at && (r.invalidatedAt == null || r.invalidatedAt > at) && !excluded.has(r.id) && (
    scope === 'all' || (scope === 'public' ? r.knowers?.includes('公开') : r.knowers?.includes(pov) || r.knowers?.includes('公开'))));
  const score = (r) => {
    const labels = [r.event, ...(r.people || []), r.location, ...(r.items || []), ...(r.tags || [])].join(' ').toLowerCase();
    const hits = terms.reduce((sum, term) => sum + (labels.includes(term) ? (term.length >= 3 ? 5 : 3) : 0), 0);
    if (requireMatch && !hits) return -1;
    return hits * 10 + (Number(r.importance) || 5) * 2 + Math.min(5, (r.sourceTo || 0) / Math.max(1, at === Infinity ? r.sourceTo || 1 : at) * 5);
  };
  const ranked = eligible.map(r => ({r, score: score(r)})).filter(x => x.score >= 0)
    .sort((a, b) => b.score - a.score || b.r.sourceTo - a.r.sourceTo);
  const seen = new Set(omit.map(r => factKey(r.event)));
  const result = []; let used = 0;
  for (const {r} of ranked) {
    const key = factKey(r.event);
    if (seen.has(key)) continue;
    const size = r.event.length + 14;
    if (used + size > limitChars) continue;
    seen.add(key); result.push(r); used += size;
  }
  return result;
}

export const coreFact = r => r.irreversible || ['correction', 'knowledge'].includes(r.type);

export function layeredMemory(mem, query, { at = mem?.upTo || 0, coreChars = 2300, stateChars = 900, retrieveChars = 4000, scope = 'all', pov = '', requireMatch = false, prioritizeCore = false } = {}) {
  const all = applyResolutions((mem.records||[]).filter(r=>r.invalidatedAt<=at),contextualRecords(activeRecords(mem, at),query,pov?[pov]:[]));
  const seen = new Set();
  const fit = (list, cap) => {
    const out = [];
    let size = 0;
    for (const r of list) {
      const key = factKey(r.event);
      if (seen.has(key) || size + r.event.length + 18 > cap) continue;
      seen.add(key);
      out.push(r);
      size += r.event.length + 18;
    }
    return out;
  };
  const coreWanted = all.filter(coreFact)
    .sort((a, b) => (b.importance || 0) - (a.importance || 0) || b.sourceTo - a.sourceTo);
  const core = fit(coreWanted, coreChars);
  const coreKeys = new Set(seen);
  const omittedCore = coreWanted.filter(r => {
    const key = factKey(r.event);
    if (coreKeys.has(key)) return false;
    coreKeys.add(key);
    return true;
  });
  const state = fit(all.filter((r) => ['thread', 'item'].includes(r.type))
    .sort((a, b) => b.sourceTo - a.sourceTo), stateChars);
  const options = { at, scope, pov, limitChars: retrieveChars, requireMatch, omit: [...core, ...state] };
  const priority = prioritizeCore ? retrieveRecords(coreWanted, query, options) : [];
  const recalled = [...priority, ...retrieveRecords(all, query, { ...options, omit: [...options.omit, ...priority],
    limitChars: retrieveChars - priority.reduce((n,r) => n + r.event.length + 14, 0) })];
  const line = (r) => `- [第${r.sourceFrom}${r.sourceTo === r.sourceFrom ? '' : '–' + r.sourceTo}章] ${r.event}`;
  return { core: core.map(line).join('\n'), state: state.map(line).join('\n'), recalled: recalled.map(line).join('\n'),
    hits: recalled.map((r) => ({ id: r.id, from: r.sourceFrom, to: r.sourceTo })),
    omittedCore, coreOmitted: omittedCore.length, records: { core, state, recalled } };
}

/** 按分支节点的历史版本合并，允许从未来那份档案里找回确知发生在时间点之前的事件。 */
export function recordsAt(path, at, includeClosed=false) {
  const checkpoints = path.map((n) => n.checkpoint).filter(cp=>cp&&(Object.getOwnPropertyDescriptor(cp,'records')?.get||Array.isArray(cp.records)));
  const snapshot = [...checkpoints].reverse().find((cp) => cp.upTo <= at);
  // 旧档案是整份快照。只取时间点最近的一份，避免把已删除的旧栏目从更早快照带回来。
  // 若还没有时间点内的档案，取第一份未来档案中来源范围确定的早期记录。
  const base = snapshot || checkpoints.find((cp) => cp.upTo > at);
  if (!base) return [];
  const selected = new Map((base.records || []).filter((r) => r.sourceTo <= at).map((r) => [r.id, r]));
  for (const cp of checkpoints) if (cp.upTo > at) for (const r of cp.records) {
    // 后整理的事件只有确切来源章节才能回填；跨越时间点的旧摘要不能猜测。
    if (r.sourceChapter != null && r.sourceChapter <= at) selected.set(r.id, r);
  }
  return [...selected.values()].filter((r) => r.invalidatedAt == null || r.invalidatedAt > at || (includeClosed&&r.resolution?.chapter<=at));
}

// 里程碑只在整理节点保存一份。引用始终指向实际来源章，不参与滚动摘要或关系栏覆写。
export const milestoneKinds=['称呼','承诺','信物','默契','争执','和解','关系转折'];
export function checkedMilestones(input,batch,nodes){
  const result=[],bodies=new Map();
  for(const m of Array.isArray(input)?input.slice(0,8):[]){
    const c=batch.find(c=>c.no===m?.chapter),node=c&&nodes.get(c.id);
    if(!node||node.kind==='ooc'||node.role!=='assistant')continue;
    const fact=typeof m.event==='string'?m.event.trim():'';
    const quote=typeof m.quote==='string'?m.quote.trim():'';
    const names=Array.isArray(m.people)?[...new Set(m.people.filter(x=>typeof x==='string'&&x.trim()&&x.length<=32).map(clean))].slice(0,6):[];
    if(!fact||fact.length>120||quote.length<6||quote.length>160||!names.length)continue;
    if(!bodies.has(c.id))bodies.set(c.id,parseReply(node.text).body);
    if(!bodies.get(c.id).includes(quote))continue;
    const nickname=typeof m.nickname==='string'?m.nickname.trim():'';
    const call=names.includes(m.called)&&nickname.length>=2&&nickname.length<=12&&quote.includes(nickname)?{called:m.called,nickname}:{};
    result.push({id:id(),source:c.id,quote,people:names,tags:tagsOf(m.tags),...call,event:fact,kind:milestoneKinds.includes(m.kind)?m.kind:'关系转折'});
  }
  return result;
}

export function milestonesOn(path,includeInactive=false){
  const index=new Map(),out=[],seen=new Set(),latest=new Map();
  const pathIds=new Set(path.map(n=>n.id));
  const owned=new Set(path.flatMap(n=>(n.milestones||[]).map(m=>JSON.stringify([m.source,m.quote||m.event]))));
  // 编辑、停用在当前分支末端保存新版本，未分岔的旧版本仍可回看。
  for(const n of path)if(Array.isArray(n.milestones))for(const m of n.milestones)if(m?.id)latest.set(m.id,n.id);
  for(const n of path){
    if(n.role==='assistant'&&n.kind!=='ooc'&&n.text?.trim())index.set(n.id,{n,no:index.size+1});
    const inherited=inheritedMarks(n,pathIds).filter(m=>!latest.has(m.id)&&!owned.has(JSON.stringify([m.source,m.quote])));
    for(const m of [...(n.milestones||[]),...inherited]){
      if(!m?.id||(!m.inherited&&latest.get(m.id)!==n.id))continue;
      const ref=index.get(m.source);
      if(!ref||typeof m.event!=='string'||!m.event.trim()||!Array.isArray(m.people)||!m.people.every(x=>typeof x==='string'))continue;
      const key=JSON.stringify([ref.n.id,m.quote||m.event]);
      if(seen.has(key))continue;
      seen.add(key);
      const stale=!m.manual&&(!m.quote||!(ref.body??=parseReply(ref.n.text).body).includes(m.quote));
      if((m.inherited&&stale)||(!includeInactive&&(stale||m.hidden)))continue;
      out.push({...m,stale,owner:n.id,column:'milestone',sourceTo:ref.no,sourceFrom:ref.no});
    }
  }
  return out;
}

// 只索引玩家确认过的手机摘录和当前分支的里程碑。用相同的检索、去重和预算规则。
const trivial=new Set('这个 那个 你们 他们 他的 我的 以前 过去 我们 时候 怎么 今天 现在 什么 记得 还有 就是 自己 想起 这次 那次 上次 之前 一下 过来 起来 已经 继续'.split(' '));
export function selectHistory(rows,{query='',scene='',present=[],limit=2400,known=[],chapter=0}={}){
  if(!rows.length||limit<30)return [];
  const terms=text=>words(text).filter(w=>w.length>=2&&!trivial.has(w)&&!present.includes(w)).slice(0,100);
  const cues=terms(query.slice(0,500)),context=terms(scene.slice(-220));
  const ranked=rows.map((row,i)=>{
    const text=(row.event+' '+(row.quote||'')+' '+(row.kind||'')+' '+tagsOf(row.tags).join(' ')).toLowerCase();
    const score=list=>list.reduce((s,w)=>s+(text.includes(w)?Math.min(w.length,6):0),0);
    const direct=score(cues),near=score(context);
    const phone=row.column==='phone';
    const person=phone?present.some(n=>n.length>1?row.event.includes(n)&&query.includes(n):searchWords(query).includes(n)&&searchWords(row.event).includes(n)):
      (row.people||[]).some(n=>present.includes(n)||query.includes(n));
    const weight=direct*10+Math.min(near,8)+(person?4:0);
    return {row,i,phone,weight,reason:direct?'本轮提及':near?'近期场景':person?'相关人物':'近期同步'};
  }).filter(x=>x.weight>0||(x.phone&&chapter-x.row.sourceTo<3)).sort((a,b)=>b.weight-a.weight||b.row.sourceTo-a.row.sourceTo||b.i-a.i);
  const used=new Set(),picked=[];
  let phoneLeft=1800,bondLeft=560,bonds=0;
  for(const item of ranked){
    const {row,phone}=item,key=factKey(row.event);
    // 单纯同场不反复塞进多条旧事。明确提及话题时可一次找回多条。
    if(!phone&&item.reason==='相关人物'&&bonds)continue;
    if(!key||used.has(key)||known.some(t=>t.includes(row.event)))continue;
    const cited=!phone&&row.quote&&cues.some(w=>row.quote.toLowerCase().includes(w)&&!row.event.toLowerCase().includes(w));
    const line=phone?'〔第'+row.sourceTo+'章之后〕'+row.event:
      '〔第'+row.sourceTo+'章 · '+row.kind+' · '+(row.people.join('、')||'原文')+'〕'+row.event+
      (cited&&!known.some(t=>t.includes(row.quote))?'（原句「'+row.quote+'」）':'');
    const chars=line.length+1;
    if(chars>limit||chars>(phone?phoneLeft:bondLeft)||(!phone&&bonds>=4))continue;
    if(phone)phoneLeft-=chars;else {bondLeft-=chars;bonds++;}
    used.add(key);limit-=chars;picked.push({...item,line});
  }
  return picked.sort((a,b)=>a.row.sourceTo-b.row.sourceTo||a.i-b.i);
}

export function historyBlocks(picked){
  const lines=phone=>picked.filter(x=>x.phone===phone).map(x=>x.line).join('\n');
  const milestones=lines(false),phone=lines(true);
  return {
    milestones:milestones?'【情感里程碑】保留当时的意义。与当前状态冲突时以后续进展和勘误为准，不复演旧情节。\n'+milestones:'',
    phone:phone?'【玩家确认的手机事件】按发生时间承接，区分私聊、可见范围和账号身份。引文只作已发生的事实，角色不可凭空知情。\n'+phone:''
  };
}
