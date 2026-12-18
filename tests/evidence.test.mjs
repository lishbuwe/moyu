import test from 'node:test';
import assert from 'node:assert/strict';
import { chapterPool, chooseEvidence, enrich } from '../js/evidence.js';
import { db } from '../js/db.js';

const row = (id, text, patch={}) => ({id, parentId:id > 1 ? id-1 : null, storyId:'s', role:'assistant', status:'done', text, ...patch});
const path = [
  row(1, '# 修理铺\n他去修理铺取回了银色怀表。\n【弹幕】\n秘密藏在这里。\n【选项】\nA. 离开。\nB. 打开。'),
  row(2, '老周替他保管了三年的账本。'),
  row(3, '不应出现的半章。', {status:'partial'}),
  row(4, '场外玩笑。', {kind:'ooc'}),
  row(5, '手选原文。'),
];
const pool = chapterPool(path,'s',new Set([4]));
const args = { pool, query:'当时修理铺发生了什么？', room:1700, signal:new AbortController().signal };

test('只选当前分支完成的正文，原章节号稳定，排除弹幕、选项、出戏、已选章与断链', () => {
  assert.deepEqual(pool,[{no:1,body:'他去修理铺取回了银色怀表。'},{no:2,body:'老周替他保管了三年的账本。'}]);
  assert.deepEqual(chapterPool(path.slice(1),'s',new Set()),[]);
  assert.deepEqual(chapterPool(path,'other',new Set()),[]);
});
test('正文只查一次，模型伪造的片段与重复编号都不能写入', async () => {
  const r = await chooseEvidence({...args, select:async()=>({ids:[1,1,99,'伪造'], quote:'伪造',gaps:['账本']})});
  assert.equal(r.report.calls,1); assert.deepEqual(r.report.chapters,[1]);
  assert.match(r.text,/第1章】他去修理铺/);assert.doesNotMatch(r.text,/伪造|账本/);
});
test('番外只补查一次，第二次失败仍保留第一次的原文',async()=>{
  for (const fail of [false,true]) {
    const r = await chooseEvidence({...args, extra:true, select:async(rows,gaps)=>{
      if (gaps.length && fail) throw Error('unavailable');
      return {ids:[1],gaps:['账本']};
    }});
    assert.equal(r.report.calls,2);assert.deepEqual(r.report.chapters,fail?[1]:[1,2]);
  }
});
test('预算过小、已有引文、无命中、已停止时不发请求',async()=>{
  for (const patch of [{room:8},{already:pool[0].body},{query:'无人机'},{signal:AbortSignal.abort()}]){
    const r = await chooseEvidence({...args,...patch,select:async()=>{throw Error()}});
    assert.equal(r.report.calls,0);assert.equal(r.text,'');
  }
});
test('分支变更、同连接和限知范围会阻止额外引文，正常筛选不改变前缀',async t=>{
  let head=5;
  const helper={id:'cheap', model:'helper', apiKey:'demo', baseUrl:'https://test.invalid',format:'openai',stream:false};
  const story={id:'s',headId:head};
  const prefs={story:true,extra:true,connection:'cheap'};
  t.mock.method(db,'kvGet',async()=>prefs);
  t.mock.method(db,'get',async table=>table==='stories'?{...story,headId:head}:helper);
  t.mock.method(db,'byStory',async()=>path);
  t.mock.method(db,'kvUpdate',async()=>{});
  let change=false;
  const fetch=t.mock.method(globalThis,'fetch',async()=>{
    if(change) head=3;
    return Response.json({ choices:[{message:{content:'{"ids":[1]}'},finish_reason:'stop'}] });
  });
  async function run(patch={},scope='all'){
    const ctx={system:'固定',cachePrefix:'固定',messages:[],info:{scope,totalChars:2,parts:[],chapters:[4]}};
    await enrich({story,ctx,path,query:args.query,writer:{id:'writer'},budget:1000,signal:args.signal,...patch});
    return ctx;
  }
  await run({extra:true},'public');await run({extra:true},'char');await run({writer:helper});
  assert.equal(fetch.mock.callCount(),0);
  const ok=await run();assert.match(ok.system,/银色怀表/);assert.equal(ok.cachePrefix,'固定');assert.equal(ok.info.totalChars,ok.system.length);
  change=true;assert.equal((await run()).system,'固定');
  assert.equal(fetch.mock.callCount(),2);
});
