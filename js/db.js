import {indexOrigins} from './memory-links.js';
// 墨游 · 本机存储（IndexedDB）
// 和旧版不同：保存失败会直接提示，不会悄悄丢进度。

import { compactBackup, decodeBackup, remapRecords, poolKey, pooled, large, recordPool, unpack } from './record-pool.js';
import { toast } from './util.js';
import { DB_NAME } from './personal.js';

const DB_VER = 2;
const SCHEMA = 1; // 存档格式版本，以后升级格式时据此迁移

let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('connections')) db.createObjectStore('connections', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('stories')) db.createObjectStore('stories', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('nodes')) {
        const s = db.createObjectStore('nodes', { keyPath: 'id' });
        s.createIndex('storyId', 'storyId', { unique: false });
      }
      if (!db.objectStoreNames.contains('extras')) {
        const s = db.createObjectStore('extras', { keyPath: 'id' }); // 番外，不进正史
        s.createIndex('storyId', 'storyId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => toast('请关闭其他打开着墨游的页面后再试');
  });
  return dbPromise;
}

function run(store, mode, fn, also = []) {
  return open().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction([store, ...also], mode);
    const os = tx.objectStore(store);
    let result;
    const r = fn(os, tx);
    if (r && 'onsuccess' in r) r.onsuccess = () => { result = r.result; };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('事务被中止'));
  }));
}

let lastWarn = 0;
function notifyPut(store, obj) {
  try { window.dispatchEvent(new CustomEvent('moyu:put', { detail: { store, obj } })); } catch {}
}
function reportWriteError(e) {
  const now = Date.now();
  if (now - lastWarn < 4000) return;
  lastWarn = now;
  const quota = e && (e.name === 'QuotaExceededError' || /quota/i.test(e.message || ''));
  toast(quota ? '保存失败：设备存储空间不足。请先导出备份。' : '保存失败：' + (e?.message || e), 5000);
  console.error('[墨游] 保存失败', e);
}

const readStories = new WeakMap();
const pendingConflicts = new WeakMap();
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
function readStory(story) {
  if (story && [1, 10, 15].includes(Number(story.memEvery)) && !story.memEveryExplicit) story.memEvery = 5;
  if (story) readStories.set(story,structuredClone(story));
  return story;
}

// 快照和记录表必须在同一事务读写，避免切换分支或导入时混用两个版本。
async function readNodes(request,single=false,backup=false) {
  const database=await open();
  return new Promise((resolve,reject)=>{
    const tx=database.transaction(['nodes','kv'],'readonly'), pools=new Map();
    const read=request(tx.objectStore('nodes'));
    read.onsuccess=()=>{
      for(const n of single?[read.result]:read.result) if(pooled(n)&&!pools.has(n.storyId))
        pools.set(n.storyId,tx.objectStore('kv').get(poolKey(n.storyId)));
    };
    tx.onabort=()=>reject(tx.error);
    tx.oncomplete=()=>{
      const restore=n=>unpack(n,pools.get(n?.storyId)?.result);
      try {
        if(backup) {
          const useTable=backup===true||read.result.reduce((sum,n)=>sum+(pooled(n)?n.checkpoint.records.refs.length:0),0)>1500;
          const saved=useTable?compactBackup(read.result,id=>pools.get(id)?.result):{schema:1,nodes:read.result.map(restore)};
          resolve({...saved,nodes:backupNodes(saved.nodes)});
        }else resolve(single?restore(read.result):read.result.map(restore));
      } catch(e){reject(e);}
    };
  });
}

function writeGroup(ns,kv,id,rows,entries=[]) {
  const oldSize=entries.length;
  const pool=recordPool(entries);
  for(const row of rows) ns.put(pool.pack(row));
  if(pool.entries.length!==oldSize) {
    if(pool.entries.length) kv.put(pool.entries,poolKey(id)); else kv.delete(poolKey(id));
  }
}
function groupNodes(rows) {
  const groups=new Map();
  for(const n of rows) {
    if(!groups.has(n.storyId))groups.set(n.storyId,[]);
    groups.get(n.storyId).push(n);
  }
  return groups;
}
async function writeNodes(rows) {
  const groups=groupNodes(structuredClone(rows));
  return run('nodes','readwrite',(ns,tx)=>{
    const kv=tx.objectStore('kv');
    for(const [id,batch] of groups){
      const read=kv.get(poolKey(id));
      read.onsuccess=()=>writeGroup(ns,kv,id,batch,read.result);
    }
  },['kv']);
}
// 间隔清理，避免为每一次保存遍历整本书。多页同时修改由同一个读写事务串行化。
const pendingCleanup=new Map();
function queueCleanup(id,force=false){
  if(!id)return;
  const count=(pendingCleanup.get(id)||0)+1;
  if(!force&&count<16){pendingCleanup.set(id,count);return;}
  pendingCleanup.delete(id);
  const clean=()=>compactStory(id).catch(()=>pendingCleanup.set(id,15));
  if(globalThis.requestIdleCallback)requestIdleCallback(clean,{timeout:2500});
  else setTimeout(clean,0);
}
async function compactStory(id) {
  return run('nodes','readwrite',(ns,tx)=>{
    const kv=tx.objectStore('kv'), old=kv.get(poolKey(id));
    const read=ns.index('storyId').getAll(id);
    read.onsuccess=()=>{
      const live=remapRecords(old.result);
      const rows=read.result.filter(n=>pooled(n)||large(n)).map(n=>live.remap(n));
      const pool=recordPool(live.table);
      for(const n of rows)ns.put(pool.pack(n));
      if(pool.entries.length)kv.put(pool.entries,poolKey(id));else kv.delete(poolKey(id));
    };
  },['kv']);
}

async function put(store,value,key,node,previous,turn) {
    const linked=node?structuredClone(node):null;
    let r;
    try {
      if (store === 'stories') {
        const snapshot = structuredClone(value);
        let baseline = readStories.get(value);
        const pending = pendingConflicts.get(value);
        if (pending) {
          if (!globalThis.confirm('此故事在另一页有修改。保留本页冲突字段并保存？取消将载入另一页版本。')) {
            const remote = await db.get('stories',snapshot.id);
            if (remote) {
              for (const k of Object.keys(value)) if (!(k in remote)) delete value[k];
              Object.assign(value,remote);
              readStories.set(value,structuredClone(remote));
            }
            pendingConflicts.delete(value);
            throw new Error('已载入另一页的数据，请重新打开当前页面查看');
          }
          baseline = pending;
          pendingConflicts.delete(value);
        }
        let conflict;
        await run(store,'readwrite',(os,tx)=>{
          const pool=linked && tx.objectStore('kv').get(poolKey(snapshot.id));
          const stored=linked && tx.objectStore('nodes').get(linked.id);
          const read = os.get(snapshot.id);
          read.onsuccess = ()=>{
            const remote = read.result;
            if(linked){
              const oldHead=turn?turn.head:snapshot.headId;
              const newNode=turn&&!previous;
              if(!remote||remote.headId!==oldHead||linked.storyId!==snapshot.id||
                  (turn&&linked.id!==snapshot.headId)||
                  (newNode?!!stored.result:stored.result?.storyId!==snapshot.id)||
                  (previous&&!same(unpack(stored.result,pool.result),previous))){
                conflict=remote || {};tx.abort();return;
              }
              writeGroup(tx.objectStore('nodes'),tx.objectStore('kv'),snapshot.id,[linked],pool.result);
            }
            if (remote && (snapshot.writeRevision != null || baseline) && remote.writeRevision !== snapshot.writeRevision) {
              if (!baseline) { conflict=remote; tx.abort(); return; }
              for (const k of new Set([...Object.keys(remote),...Object.keys(baseline),...Object.keys(snapshot)])) {
                if (k === 'writeRevision' || same(remote[k],baseline[k])) continue;
                if (k !== 'updatedAt' && !same(snapshot[k],baseline[k]) && !same(snapshot[k],remote[k])) {
                  conflict=remote; tx.abort(); return;
                }
                if (k in remote) snapshot[k]=remote[k]; else delete snapshot[k];
              }
            }
            snapshot.writeRevision = (remote?.writeRevision || 0)+1;
            os.put(snapshot);
          };
        },linked?['nodes','kv']:[]).catch(e=>{
          if (!conflict) throw e;
          if(turn)throw Error('正文已在别处更新，请重新打开故事');
          if(linked)throw Error('角色卡或档案已在别处更新，请重新打开角色卡');
          // Save the remote baseline with only the conflicting local edits rebased on it.
          for (const k of new Set([...Object.keys(baseline || {}),...Object.keys(conflict)])) {
            if (!baseline || !same(value[k],baseline[k])) continue;
            if (k in conflict) value[k]=structuredClone(conflict[k]); else delete value[k];
          }
          pendingConflicts.set(value,conflict);
          throw new Error('故事已在别处更新，本页草稿已保留。再次保存可选择版本');
        });
        for (const k of new Set([...Object.keys(snapshot),...Object.keys(baseline || {})])) {
          if (k !== 'writeRevision' && !(baseline && same(value[k],baseline[k]))) continue;
          if (k in snapshot) value[k]=snapshot[k]; else delete value[k];
        }
        readStories.set(value,structuredClone(snapshot));
        r = snapshot.id;
      } else if(store==='nodes'&&large(value)){
        await writeNodes([value]);
        r=value.id;
      } else r = await run(store, 'readwrite', (os) => (key === undefined ? os.put(value) : os.put(value, key)));
    } catch (e) { reportWriteError(e); throw e; }
    if(store==='nodes'&&value.checkpoint)queueCleanup(value.storyId);
    if(linked?.checkpoint)queueCleanup(linked.storyId);
    // 告诉其他还开着的页面（比如在后台继续生成的游玩页）：这条数据变了
    if(linked)notifyPut('nodes', node);
    if (store !== 'kv') notifyPut(store, value);
    return r;
  }

export const db = {
  compactStory,
  async get(store, key) { if(store==='nodes')return readNodes(os=>os.get(key),true); const value = await run(store, 'readonly', (os) => os.get(key)); return store === 'stories' ? readStory(value) : value; },
  async all(store,{backup=false}={}) { if(store==='nodes')return readNodes(os=>os.getAll(),false,backup); const values = await run(store, 'readonly', (os) => os.getAll()); return store === 'stories' ? values.map(readStory) : values; },
  async byStory(storyId,{backup=false}={}) {
    const rows=await readNodes(os=>os.index('storyId').getAll(storyId),false,backup);
    return backup?rows:indexOrigins(rows);
  },
  extrasOf: (storyId) => run('extras', 'readonly', (os) => os.index('storyId').getAll(storyId)),
  put: (store,value,key)=>put(store,value,key),
  async setMemoryEdition(nodeId, storyId, headId, cpId, expected, edition) {
    const updated = await open().then(database => new Promise((resolve,reject) => {
      const tx = database.transaction(['nodes','stories','kv'],'readwrite');
      const pool=tx.objectStore('kv').get(poolKey(storyId));
      const ns = tx.objectStore('nodes');
      const head = ns.get(nodeId), cp = ns.get(cpId), story = tx.objectStore('stories').get(storyId);
      let value;
      story.onsuccess = () => {
        value = head.result;
        if (!value || story.result?.headId !== headId || JSON.stringify(unpack(cp.result,pool.result)?.checkpoint) !== expected) {
          tx.abort(); return;
        }
        value.memoryEdition = edition;
        ns.put(value);
        unpack(value,pool.result);
      };
      tx.oncomplete = () => resolve(value);
      tx.onabort = () => reject(tx.error || Error('分支或档案已更新，请重新打开记忆页'));
      tx.onerror = () => reject(tx.error);
    }));
    notifyPut('nodes', updated);
    return updated;
  },
  // 后台整理期间玩家可能在记忆页补记或停用。以写入这一刻的版本合并。
  async saveArchive(node,checkpoint,additions,{redo=false,expected,headId}={}) {
    let output,conflict;
    try {
      await run('nodes','readwrite',(ns,tx)=>{
        const kv=tx.objectStore('kv'),pool=large({...node,checkpoint})||expected!==undefined?kv.get(poolKey(node.storyId)):null;
        const story=headId!==undefined?tx.objectStore('stories').get(node.storyId):null;
        const read=ns.get(node.id);
        read.onsuccess=()=>{
          const fresh=read.result||node;
          if(fresh.storyId!==node.storyId){tx.abort();return;}
          if((story&&story.result?.headId!==headId)||(expected!==undefined&&(!read.result||
              JSON.stringify(unpack(fresh,pool.result).checkpoint)!==expected))){
            conflict=true;tx.abort();return;
          }
          const prior=fresh.milestones||[];
          const marks=prior.filter(m=>!redo||m.manual||m.override||m.hidden);
          for(const mark of additions){
            const same=x=>x.source===mark.source&&(x.quote===mark.quote||x.event===mark.event);
            if(marks.some(same))continue;
            const old=prior.find(same);
            marks.push(old?{...mark,id:old.id}:mark);
          }
          output={...fresh,checkpoint};
          if(marks.length||redo)output.milestones=marks;
          writeGroup(ns,kv,node.storyId,[output],pool?.result);
        };
      },headId!==undefined?['kv','stories']:['kv']);
    } catch(e){
      if(conflict)throw Error('档案或分支已在别处更新，请重新打开记忆页');
      reportWriteError(e);throw e;
    }
    queueCleanup(output.storyId);
    notifyPut('nodes',output);
    return output.milestones;
  },
  async updateMilestones(storyId,headId,node,marks) {
    let changed;
    const expected=JSON.stringify(node.milestones||[]);
    await run('nodes','readwrite',(ns,tx)=>{
      const story=tx.objectStore('stories').get(storyId), read=ns.get(node.id);
      read.onsuccess=()=>{
        const fresh=read.result;
        if(story.result?.headId!==headId||fresh?.storyId!==storyId||JSON.stringify(fresh.milestones||[])!==expected)return;
        fresh.milestones=marks;
        ns.put(fresh);
        changed=true;
      };
    },['stories']);
    if(!changed)throw Error('分支或里程碑已有更新，请重新打开记忆页');
    node.milestones=marks;
    globalThis.window?.dispatchEvent(new CustomEvent('moyu:milestones',{detail:{storyId,nodeId:node.id,marks}}));
  },
  putStoryWithNode(story,node,previous) {
    return put('stories',story,undefined,node,previous);
  },
  // 同时提交本轮节点和故事断点。旧页面不能把另一页刚写完的章节替换掉。
  putTurn(story,node,head,previous) {
    return put('stories',story,undefined,node,previous,{head});
  },
  async putMany(store, values) {
    try {
      if(store==='nodes'&&values.some(large))return await writeNodes(values);
      return await run(store, 'readwrite', (os) => { for (const v of values) os.put(v); });
    } catch (e) { reportWriteError(e); throw e; }
  },
  async del(store, key) {
    try {
      if(store==='nodes'){
        const old=await db.get('nodes',key);
        await run(store,'readwrite',os=>os.delete(key));
        if(old?.checkpoint)queueCleanup(old.storyId,true);
        return;
      }
      return await run(store, 'readwrite', (os) => os.delete(key));
    }
    catch (e) { reportWriteError(e); throw e; }
  },
  // 剧情、分支和手机在同一事务中复核。生成期间不持有写锁。
  async phoneUpdate(storyId, edit, deliveryId) {
    const database=await open();
    return new Promise((resolve,reject)=>{
      const tx=database.transaction(['stories','nodes','kv'],'readwrite');
      const key='phone.v1.'+storyId;
      const st=tx.objectStore('stories').get(storyId);
      const ns=tx.objectStore('nodes').index('storyId').getAll(storyId);
      const kv=tx.objectStore('kv'),jobsKey='phone.jobs.'+storyId;
      const jobs=deliveryId&&kv.get(jobsKey), read=kv.get(key);
      let result,failure;
      read.onsuccess=()=>{
        try {
          if(!st.result) throw Error('故事已删除');
          if(deliveryId){
            const list=jobs.result||[];
            if(!list.some(j=>j.id===deliveryId))throw Error('这条回复已经处理，请重新打开手机');
            kv.put(list.filter(j=>j.id!==deliveryId),jobsKey);
          }
          result=edit(st.result,ns.result,read.result);
          kv.put(result,key);
          kv.put(result.links,'phone.links.'+storyId);
        } catch(e){failure=e;tx.abort();}
      };
      tx.oncomplete=()=>resolve(result);
      tx.onabort=()=>reject(failure || tx.error || Error('手机保存失败'));
    });
  },
  async delStory(storyId) {
    const nodes = await db.byStory(storyId);
    await run('nodes', 'readwrite', (os,tx) => {
      const keys=os.index('storyId').getAllKeys(storyId);
      keys.onsuccess=()=>{ for (const key of keys.result) os.delete(key); };
      tx.objectStore('kv').delete(poolKey(storyId));
    },['kv']);
    await run('kv','readwrite',os=>{
      for(const n of nodes){
        const key=JSON.stringify(['archiveTask',storyId,n.id]);
        os.delete(key);os.delete(key+'.compress');
        os.delete(JSON.stringify(['archivePause',storyId,n.id]));
      }
    });
    const extras = await db.extrasOf(storyId);
    if (extras.length) await run('extras', 'readwrite', (os) => { for (const x of extras) os.delete(x.id); });
    const story=await db.get('stories',storyId);
    for(const c of story?.cards||[]) if(c.guest) await db.del('kv','guest.read.'+JSON.stringify([storyId,c.id]));
    await db.del('kv','phone.v1.'+storyId);
    await db.del('kv','phone.conn.'+storyId);
    await db.del('kv','phone.links.'+storyId);
    await db.del('kv','phone.jobs.'+storyId);
    await db.del('kv','evidence.v1.'+storyId);
    await db.del('kv', 'extraEvidence.' + storyId);
    await db.del('stories', storyId);
  },
  async kvGet(key, fallback) {
    const v = await run('kv', 'readonly', (os) => os.get(key));
    return v === undefined ? fallback : v;
  },
  kvSet: (key, value) => db.put('kv', value, key),
  // 同一个事务内读改写多个键（记账去重），避免重放或多页并发重复累加。
  async kvUpdate(keys, update) {
    try {
      return await open().then((database) => new Promise((resolve, reject) => {
        const tx = database.transaction('kv', 'readwrite');
        const os = tx.objectStore('kv');
        const values = {}; let pending = keys.length; let result; let failure;
        for (const key of keys) {
          const req = os.get(key);
          req.onsuccess = () => {
            values[key] = req.result;
            if (--pending) return;
            try {
              const change = update(values);
              result = change.result;
              for (const [k, v] of Object.entries(change.values)) os.put(v, k);
            } catch (e) { failure = e; tx.abort(); }
          };
        }
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(failure || tx.error || new Error('事务被中止'));
      }));
    } catch (e) { reportWriteError(e); throw e; }
  },
};

/** 向系统申请“持久存储”，降低被系统清理的可能 */
export async function ensurePersist() {
  try {
    if (!navigator.storage || !navigator.storage.persist) return null;
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch { return null; }
}

export async function storageInfo() {
  const info = { persisted: null, usage: null, quota: null };
  try {
    if (navigator.storage?.persisted) info.persisted = await navigator.storage.persisted();
    if (navigator.storage?.estimate) {
      const e = await navigator.storage.estimate();
      info.usage = e.usage; info.quota = e.quota;
    }
  } catch {}
  return info;
}

/** 导出：默认不含 API 密钥 */
function backupNodes(nodes) {
  return nodes.map(({ relayJob, relayContext, ...node }) => node);
}

function backupExtras(extras) {
  return extras.map((x) => ({ ...x, versions: backupNodes(x.versions || []) }));
}

async function phoneSaves(stories) {
  const rows=await Promise.all(stories.map(s=>db.kvGet('phone.v1.'+s.id,null)));
  return rows.filter(Boolean);
}
function publicConnection(c) {
    const fields = ['id','name','createdAt','format','model','region','maxTokens','inputBudgetChars','mt8000',
      'temperature','stream','viaRelay','promptCache','priceIn','priceOut','priceCache','currency','priceMode','pricePerCall'];
    const config = Object.fromEntries(fields.filter(k => k in c).map(k => [k,c[k]]));
    let baseUrl = '';
    if (c.baseUrl) {
      try {
        const url = new URL(c.baseUrl);
        if (['https:', 'http:'].includes(url.protocol) && !(c.apiKey && decodeURIComponent(url.pathname).includes(c.apiKey))) baseUrl = url.origin + url.pathname;
      } catch {}
    }
    return { ...config, baseUrl, apiKey: '' };
}

export async function exportAll({ includeKeys = false,compact='auto' } = {}) {
  const [stories, nodes, extras, connections, defaultRules, prefs, modules, fwTemplates, fwBase, globalMemo, packs] = await Promise.all([
    db.all('stories'), db.all('nodes',{backup:compact}), db.all('extras'), db.all('connections'),
    db.kvGet('defaultRules', null), db.kvGet('prefs', null),
    db.kvGet('modules', null), db.kvGet('fwTemplates', null), db.kvGet('fwBase', null), db.kvGet('globalMemo', null),
    db.kvGet('packs', null),
  ]);
  const discussions = await (await import('./discuss.js')).exportDiscussions();
  return {
    app: 'moyu', schema: SCHEMA, exportedAt: Date.now(),
    stories, ...(Array.isArray(nodes)?{nodes:backupNodes(nodes)}:nodes), extras: backupExtras(extras), modules, packs, fwTemplates, fwBase, globalMemo, discussions,
    phones: await phoneSaves(stories),
    researchTopics: await db.kvGet("research.topics.v1", []),
    connections: connections.map((c) => (includeKeys ? c : publicConnection(c))),
    defaultRules, prefs,
  };
}

export async function exportStory(storyId,{compact='auto'}={}) {
  const story = await db.get('stories', storyId);
  const nodes = await db.byStory(storyId,{backup:compact});
  const extras = await db.extrasOf(storyId);
  const ids = [...new Set([story?.connectionId, story?.memConnId].filter(Boolean))];
  const linked = await Promise.all(ids.map(id => db.get('connections', id)));
  const connections = linked.filter(Boolean).map(publicConnection);
  return { app: 'moyu', schema: SCHEMA, exportedAt: Date.now(), stories: [story], phones: await phoneSaves([story]), ...(Array.isArray(nodes)?{nodes:backupNodes(nodes)}:nodes), extras: backupExtras(extras), connections };
}

// 在覆盖事务开始前核对断点、章节归属和父子关系，避免不完整备份替换可用存档。
function validateStoryTrees(stories,nodes) {
  const ids=new Set(stories.map(s=>s.id));
  const index=new Map(nodes.map(n=>[n.id,n]));
  if(ids.size!==stories.length||index.size!==nodes.length)throw Error('备份中有重复的故事或章节编号，未导入');
  for(const story of stories){
    if(story.headId&&index.get(story.headId)?.storyId!==story.id)
      throw Error('备份缺少当前章节，未导入');
  }
  const checked=new Set();
  for(const n of nodes){
    if(n.phoneHistory!=null&&(!Number.isInteger(n.phoneHistory.before)||!idList(n.phoneHistory.ids)||!idList(n.phoneHistory.unsynced)))
      throw Error('章节中的手机记录不完整，未导入');
    if(n.checkpoint?.records!=null&&!Array.isArray(n.checkpoint.records))throw Error('备份未包含完整记忆记录，未导入');
    if(n.milestones!=null&&(!Array.isArray(n.milestones)||n.milestones.some(m=>!m?.id||!m.source||(m.tags!=null&&(!Array.isArray(m.tags)||m.tags.some(t=>typeof t!=='string')))||(m.nickname!=null&&typeof m.nickname!=='string')||typeof m.event!=='string'||!Array.isArray(m.people)||!m.people.every(x=>typeof x==='string')||(m.quote!=null&&typeof m.quote!=='string')||typeof m.kind!=='string')))throw Error('里程碑格式不正确，未导入');
    if(!n.id||!ids.has(n.storyId))throw Error('章节编号或所属故事缺失，未导入');
    const seen=new Set();
    let node=n;
    while(node&&!checked.has(node.id)){
      if(seen.has(node.id))throw Error('备份中存在循环章节，未导入');
      seen.add(node.id);
      if(!node.parentId)break;
      node=index.get(node.parentId);
      if(!node||node.storyId!==n.storyId)throw Error('备份中的章节衔接不完整，未导入');
    }
    for(const key of seen)checked.add(key);
  }
}
const idList=items=>Array.isArray(items)&&items.every(id=>typeof id==='string'&&id.length>0);
function identified(list){
  if(!Array.isArray(list))return false;
  const ids=list.map(row=>row?.id);
  return idList(ids)&&new Set(ids).size===ids.length;
}
function validPhone(p){
  if(!p||p.v!==1||!Number.isSafeInteger(p.rev)||p.rev<0||
      ![p.read,p.counts].every(v=>v&&typeof v==='object'&&!Array.isArray(v))||
      !['contacts','groups','accounts','events','links'].every(k=>identified(p[k]))||
      !validNotes(p.chatNotes)||(p.chatNotes!==undefined&&!identified(p.chatNotes)))return false;
  // 消息可能属于已回退的分支或已删除的联系人，不能只按当前可见名单验证。
  return p.groups.every(g=>idList(g.members))&&
    p.links.every(l=>idList(l.ids)&&typeof l.text==='string'&&(l.removedAt===undefined||idList(l.removedAt)))&&
    p.events.every(e=>e.kind!=='msg'||[e.room,e.app,e.owner,e.by,e.name,e.anchor,e.text].every(s=>typeof s==='string'&&s.length>0));
}
function validNotes(notes){
  if(notes===undefined)return true;
  return Array.isArray(notes)&&notes.every(n=>n&&typeof n.id==='string'&&typeof n.key==='string'&&
    typeof n.anchor==='string'&&Number.isSafeInteger(n.start)&&n.start>=0&&Number.isSafeInteger(n.round)&&n.round>0&&
    Array.isArray(n.ids)&&n.ids.length&&n.ids.every(x=>typeof x==='string')&&
    (n.retired===undefined||Array.isArray(n.retired))&&Array.isArray(n.items)&&
    n.items.every(i=>i&&['fact','quote','source','name'].every(k=>typeof i[k]==='string')));
}

/** 导入：同 id 的故事会被覆盖；连接只补充不存在的（不覆盖本机已有密钥） */
export async function importData(data) {
  if (!data || (data.app !== 'moyu' && data.app !== 'yl2c')) throw new Error('这不是墨游的备份文件');
  if (![1,2].includes(data.schema || 1)) throw new Error('这个备份来自更新版本的墨游，请先更新');
  const stories = Array.isArray(data.stories) ? data.stories.filter(Boolean) : [];
  const phones=Array.isArray(data.phones)?data.phones:[];
  if((data.phones!==undefined&&!Array.isArray(data.phones))||new Set(phones.map(p=>p?.storyId)).size!==phones.length)
    throw Error('手机备份不完整或同一故事有多份记录，未导入');
  for (const phone of phones) {
    if(!validPhone(phone)||!stories.some(s=>s.id===phone.storyId))
      throw Error('手机备份不完整，未导入');
  }
  const nodes = Array.isArray(data.nodes) ? data.nodes.filter(Boolean) : [];
  const extras = Array.isArray(data.extras) ? data.extras.filter(Boolean) : [];
  validateStoryTrees(stories,nodes);
  const {restored,tables}=decodeBackup(data,nodes,stories);
  // 正文树、故事、手机和番外同事务写入，空间不足时不会只删掉旧章节。
  // 旧存档没有 phones 字段时保留本机手机，仍按正文分支过滤。
  if(stories.length||nodes.length||extras.length) {
    const database=await open();
    await new Promise((resolve,reject)=>{
      const tx=database.transaction(['stories','nodes','kv','extras'],'readwrite');
      const ns=tx.objectStore('nodes'),kv=tx.objectStore('kv');
      let pending=stories.length,failure;
      const abort=e=>{failure=e;tx.abort();};
      function restore(){
        try{
          for (const s of stories) {
            tx.objectStore('stories').put(s);
            kv.delete('phone.jobs.'+s.id);
            kv.delete(poolKey(s.id));
            const phone=phones.find(p=>p.storyId===s.id);
            if (phone) {
              kv.put(phone,'phone.v1.'+s.id);
              kv.put(phone.links,'phone.links.'+s.id);
            } else if(Array.isArray(data.phones)) {
              kv.delete('phone.v1.'+s.id);
              kv.delete('phone.links.'+s.id);
            }
          }
          for(const [id,rows] of groupNodes(restored)){
            const table=tables.get(id);
            if(table)kv.put(table,poolKey(id));
            writeGroup(ns,kv,id,rows,table);
          }
          for(const x of extras) tx.objectStore('extras').put(x);
        }catch(e){abort(e);}
      }
      tx.oncomplete=()=>resolve();
      tx.onabort=()=>reject(failure||tx.error||Error('恢复失败'));
      if(!pending)restore();
      try{
        for(const story of stories){
          if(!story.id)throw Error('备份缺少故事编号');
          const old=ns.index('storyId').getAllKeys(story.id);
          old.onsuccess=()=>{
            for(const key of old.result)ns.delete(key);
            if(--pending===0)restore();
          };
        }
      }catch(e){abort(e);}
    });
  }
  if(data.prefs && typeof data.prefs==='object' && !Array.isArray(data.prefs) && !(await db.kvGet('prefs',null))){
    const reading=['followStream','fontSize','font','indent','danmuOpen','bodyColor','dialogueColor','dialogueTint','dialogueColorPreset','bodyColorPreset','readingBackground','danmuNameColors','showThought'];
    await db.kvSet('prefs',Object.fromEntries(reading.filter(k=>Object.hasOwn(data.prefs,k)).map(k=>[k,data.prefs[k]])));
  }
  // 模块和番外模板：本机还没有的时候才用备份里的（不覆盖本机已经改过的）
  if (Array.isArray(data.modules) && !(await db.kvGet('modules', null))) {
    await db.kvSet('modules', data.modules);
    if (Array.isArray(data.packs)) await db.kvSet('packs', data.packs);
  }
  if (Array.isArray(data.fwTemplates) && !(await db.kvGet('fwTemplates', null))) await db.kvSet('fwTemplates', data.fwTemplates);
  if (data.fwBase && !(await db.kvGet('fwBase', null))) await db.kvSet('fwBase', data.fwBase);
  if (data.globalMemo && !(await db.kvGet('globalMemo', null))) await db.kvSet('globalMemo', data.globalMemo);
  let discussionsError = '';
  if (data.researchTopics?.length) await (await import('./references.js')).restoreTopics(data.researchTopics);
  if (Array.isArray(data.discussions)) {
    try { await (await import('./discuss.js')).importDiscussions(data.discussions); }
    catch (error) { discussionsError = error?.message || String(error); }
  }
  let addedConn = 0;
  if (Array.isArray(data.connections)) {
    const existing = new Set((await db.all('connections')).map((c) => c.id));
    const fresh = data.connections.filter((c) => c && !existing.has(c.id));
    if (fresh.length) { await db.putMany('connections', fresh); addedConn = fresh.length; }
  }
  if (data.defaultRules && !(await db.kvGet('defaultRules', null))) await db.kvSet('defaultRules', data.defaultRules);
  return { stories: stories.length, nodes: nodes.length, extras: extras.length, connections: addedConn, ...(discussionsError && {discussionsError}) };
}
