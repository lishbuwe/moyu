// 只在 IndexedDB 内共享完全相同的记录。每份快照保留顺序，任何字段变化都会生成独立版本。
export const poolKey = storyId => 'memory.pool.v1.' + storyId;
export const pooled = n => n?.checkpoint?.records?.poolV === 1;
export const large = n => !!n.storyId && Array.isArray(n.checkpoint?.records) && n.checkpoint.records.length >= 24;

export function recordPool(entries = []) {
  if (!Array.isArray(entries)) throw Error('记忆索引损坏');
  const ids = new Map(entries.map((text,i) => [text,i]));
  function pack(node) {
    if (!large(node)) return node;
    const refs = new Uint32Array(node.checkpoint.records.length);
    for (const [i,row] of node.checkpoint.records.entries()) {
      const text = JSON.stringify(row);
      if (typeof text !== 'string') throw Error('记忆记录格式错误');
      if (!ids.has(text)) { ids.set(text,entries.length); entries.push(text); }
      refs[i] = ids.get(text);
    }
    return {...node,checkpoint:{...node.checkpoint,records:{poolV:1,refs}}};
  }
  return {pack,entries};
}

// 按需还原。不同章节即使引用同一条，编辑时也不会改变过去的内容。导出仍是普通数组。
export function unpack(node, entries) {
  if (!pooled(node)) return node;
  const cp=node.checkpoint, refs=cp.records.refs;
  if (!Array.isArray(entries) || !(refs instanceof Uint32Array) || refs.some(i=>typeof entries[i]!=='string'))
    throw Error('长期记忆索引不完整，已停止读取以保护原档');
  const set=value=>Object.defineProperty(cp,'records',{enumerable:true,configurable:true,writable:true,value});
  Object.defineProperty(cp,'records',{enumerable:true,configurable:true,set,get(){
    const rows=Array.from(refs,i=>JSON.parse(entries[i]));
    set(rows);
    return rows;
  }});
  return node;
}

// 根据实际引用重编号，既不展开所有快照，也不把已删除分支的孤立内容写进备份。
export function remapRecords(entries=[]) {
  const table=[],map=new Map();
  function remap(node,json=false) {
    if(!pooled(node))return node;
    const ids=node.checkpoint.records.refs;
    if(!(ids instanceof Uint32Array))throw Error('记忆索引格式不正确');
    const refs=Array.from(ids,i=>{
      if(typeof entries[i]!=='string')throw Error('长期记忆不完整，无法备份');
      if(!map.has(i)){map.set(i,table.length);table.push(entries[i]);}
      return map.get(i);
    });
    const cp={...node.checkpoint};
    if(json){delete cp.records;cp.recordRefs=refs;}
    else cp.records={poolV:1,refs:Uint32Array.from(refs)};
    return {...node,checkpoint:cp};
  }
  return {table,remap};
}

export function compactBackup(nodes,getTable){
  const pools=new Map();
  const rows=nodes.map(n=>{
    if(!pooled(n))return n;
    if(!pools.has(n.storyId))pools.set(n.storyId,remapRecords(getTable(n.storyId)));
    return pools.get(n.storyId).remap(n,true);
  });
  if(!pools.size)return {schema:1,nodes:rows};
  return {schema:2,nodes:rows,recordTables:[...pools].map(([storyId,p])=>({storyId,rows:p.table.map(t=>JSON.parse(t))}))};
}

// 在启动覆盖事务前检查每个故事的独立表与每个引用。旧备份继续使用普通数组。
export function decodeBackup(data,nodes,stories){
  const tables=new Map(),bad=()=>{throw Error('备份的记忆索引不完整，未导入');};
  if(data.schema===2){
    if(!Array.isArray(data.recordTables)||!data.recordTables.length)bad();
    for(const t of data.recordTables){
      if(!t||!stories.some(s=>s.id===t.storyId)||tables.has(t.storyId)||!Array.isArray(t.rows))bad();
      tables.set(t.storyId,t.rows.map(row=>{
        if(!row||typeof row.event!=='string'||Array.isArray(row))bad();
        return JSON.stringify(row);
      }));
    }
  }
  const used=new Set();
  const restored=nodes.map(n=>{
    const cp=n.checkpoint,refs=cp?.recordRefs;
    if(refs===undefined)return n;
    const table=tables.get(n.storyId);
    if(!table||!Array.isArray(refs)||!refs.length||cp.records!==undefined||
      refs.some(i=>!Number.isSafeInteger(i)||i<0||i>=table.length))bad();
    used.add(n.storyId);
    const {recordRefs,...rest}=cp;
    return {...n,checkpoint:{...rest,records:{poolV:1,refs:Uint32Array.from(refs)}}};
  });
  if(used.size!==tables.size)bad();
  return {restored,tables};
}
