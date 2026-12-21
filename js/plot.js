// 导演变更只在发生变更的节点及其后代生效。档案结案依据也只沿本分支读取。
import { uid } from './util.js';
import { forContext } from './parse.js';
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
  const dialogue = talk.map(n => (n.role === 'user' ? '玩家：' : '场外答复：') +
    abridge(stripReasoning(n.text || '').trim(), n.role === 'user' ? 1400 : 700)).join('\n');
  const note = '【出戏纠错 · 重写本章】\n保留原玩家输入和此前正史，从同一时刻重写本章。只修正指出的问题，保留相容细节。旧稿作废，仅供定位，不能接着它续写。\n〔旧稿〕\n' +
    abridge(forContext(chapter.text), 5000) + '\n〔本章场外讨论〕\n' + abridge(dialogue, 4200) +
    '\n以玩家最新纠正为准，场外答复仅供参考，不擅自采用未确认的提议。直接输出完整新版，不解释、不致歉。';
  return { chapter, talk, note };
}
