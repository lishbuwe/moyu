// 导演变更只在发生变更的节点及其后代生效。档案结案依据也只沿本分支读取。
import { uid } from './util.js';
import { forContext, parseReply } from './parse.js';
import { stripReasoning } from './reasoning.js';

export function plotState(story, path) {
  const byNode = new Map(), current = new Map();
  for (const row of story.plotEvents || []) {
    if (!byNode.has(row.anchor)) byNode.set(row.anchor, []);
    byNode.get(row.anchor).push(row);
  }
  for (const n of [{ id: null }, ...path]) {
    for (const end of n.checkpoint?.directionClosures || []) {
      const row = current.get(end.id);
      if (row && row.version === end.version)
        current.set(row.id, { ...row, status: 'done', evidence: end });
    }
    for (const row of byNode.get(n.id) || []) current.set(row.id, row);
  }
  return [...current.values()];
}

export function setPlot(story, changes, anchor = story.headId || null) {
  const rows = changes.map(({ id, text, thread, status, onlyThread }) => ({
    id: id || uid(), anchor, version: uid(), text: text.trim(), status: status || 'active',
    ...(thread ? { thread } : {}), ...(onlyThread ? { onlyThread: true } : {})
  }));
  story.plotEvents = [...(story.plotEvents || []), ...rows];
  return rows;
}

export function liveDirections(rows) {
  return rows.filter(x => !x.onlyThread && x.status === 'active');
}

export function directionBlock(rows) {
  const active = liveDirections(rows);
  return active.length ? '\n\n【持续引导 · 玩家确认的后续走向】\n' +
    active.map(x => '· ' + x.text).join('\n') +
    '\n优先于普通暗线。沿当前场景、人物动机和既有进展逐步创造契机，时机未到可以暂缓。不要一次兑现、重复铺垫或替玩家作选择。走向尚未发生，角色不能据此知情。正史、玩家当前行动与本轮纠错优先。不要在正文提及指令。' : '';
}

// 手动收起的旧暗线保留原档，切分支、恢复时无需改写共享的历史档案。
export function plotMemory(mem, rows) {
  const hidden = new Set(rows.filter(x => x.thread && x.status !== 'restored').map(x => x.thread));
  if (!mem || !hidden.size) return mem;
  return { ...mem, threads: (mem.threads || []).filter(t => !hidden.has(t)),
    ...(mem.records ? { records: mem.records.filter(r => !['threads','event'].includes(r.column) || !hidden.has(r.event)) } : {}) };
}

function abridge(text, limit) {
  return text.length <= limit ? text : text.slice(0, limit/2) + '\n…中略…\n' + text.slice(-limit/2);
}
export function correction(path) {
  const index = path.findLastIndex(n => n.kind !== 'ooc');
  const chapter = path[index], talk = path.slice(index + 1);
  if (chapter?.role !== 'assistant' || !chapter.text?.trim() || !talk.length || talk.at(-1).role !== 'assistant') return null;
  const turns = [...correctionTurns(chapter), ...talk.map(n => ({
    role:n.role, text:stripReasoning(n.text || '').trim()
  }))];
  return { chapter, talk, turns:limitTurns(turns) };
}

// 只沿本章的重写链继承纠错。旧版存档从场外讨论段恢复，不再转发旧稿。
export function correctionTurns(node) {
  if (Array.isArray(node?.oocFix)) return node.oocFix;
  const legacy = typeof node?.correctionNote === 'string' ? node.correctionNote : '';
  const discussion = legacy.split('\n〔本章场外讨论〕\n').at(1)?.split('\n以玩家最新纠正为准')[0];
  if (!discussion) return [];
  return limitTurns(discussion.split(/\n(?=玩家：|场外答复：)/).map(line => ({
    role:line.startsWith('玩家：') ? 'user' : 'assistant', text:line.replace(/^(玩家|场外答复)：/,'')
  })));
}

function limitTurns(turns) {
  // 先给最近的玩家原话留足空间，再补场外答复，避免长篇致歉挤掉纠正。
  const kept = new Map();
  let left = 4200;
  for (const role of ['user','assistant']) {
    for (let i=turns.length-1; i>=0 && left>40; i--) {
      const t=turns[i];
      if (t?.role!==role || typeof t.text!=='string' || !t.text.trim()) continue;
      const budget=role==='user'?Math.min(left-680,2200):Math.min(left-12,600);
      if (budget<30) break;
      const text=abridge(t.text.trim(),budget);
      kept.set(i,{role,text});
      left-=text.length+6;
      if (role==='user' && left<700) break;
    }
  }
  return [...kept.keys()].sort((a,b)=>a-b).map(i=>kept.get(i));
}

export function rewriteInstructions(node, previous) {
  const turns=correctionTurns(node);
  const players=turns.filter(t=>t?.role==='user' && typeof t.text==='string');
  if (!players.length) return {note:'',query:''};
  const latest=players.at(-1).text;
  const query=players.map(t=>t.text).reverse().join('\n').slice(0,1200);
  const local=previous?.text && /(?:其余|其他|其它|别的|剩下的)(?:地方|部分|内容|文字)?(?:都|一律|全部)?(?:不动|不变|别动|照旧|保留|保持原样|不要改)|只改(?:错字|错别字|标点)/.test(latest);
  const dialogue=turns.map(t=>(t.role==='user'?'玩家：':'场外答复：')+t.text).join('\n');
  const alternatives=[
    '从原行动引起的直接反应切入，让纠正改变接下来的互动。',
    '换一个符合现场的切入点，重新安排谁先行动、谁先开口以及对方如何回应。',
    '从当事人此刻真正知道的事和想做的事出发，另写一条合理的行动与后果。'
  ];
  const note=[
    '【出戏纠错 · 重写本章】本章尚未发生。从上一章断点或开场设定重新落笔，承接原玩家输入。以下交流只用于纠错，角色不知情。',
    local?'玩家要求局部修改。保留未涉及的原文，修正指定处及必要的连带后果。参考稿如下：\n'+abridge(forContext(previous.text),5000):'',
    '〔本章场外讨论，按时间先后〕',dialogue,
    '以玩家最新纠正为准。此前未冲突的纠正仍有效。场外答复用来理解问题，落实已确认的修正，不擅自采用备选提议。冲突的原导演要求和持续引导让位于本次纠错。',
    local?'':alternatives[(node.oocAttempt||0)%alternatives.length],
    local?'':'旧稿及其后果作废。依据纠正重写人物的动作、台词和因果，不能沿原情节只换措辞，不能先重演错误再让角色解释或补救。保留此前正史和玩家明确要求保留的部分。',
    '直接按正文格式输出完整新版，不复述场外讨论，不解释、不致歉，不替玩家作决定。'
  ].filter(Boolean).join('\n');
  return {note,query,local:!!local};
}

// 只比对正文的连续五字片段，忽略标题、选项和弹幕。仅用于提示，不自动重发。
export function repeatedBody(before, after, local=false) {
  const clean=text=>parseReply(text).body.replace(/[^\p{L}\p{N}]/gu,'');
  const a=clean(before), b=clean(after);
  if (!a || !b) return false;
  if (a===b) return true;
  if (local || Math.min(a.length,b.length)<30) return false;
  const counts=new Map();
  for(let i=0;i<=a.length-5;i++){
    const key=a.slice(i,i+5);
    counts.set(key,(counts.get(key)||0)+1);
  }
  let common=0;
  for(let i=0;i<=b.length-5;i++){
    const key=b.slice(i,i+5), count=counts.get(key);
    if(count){common++;counts.set(key,count-1);}
  }
  return 2*common/(a.length+b.length-8)>=0.8;
}
