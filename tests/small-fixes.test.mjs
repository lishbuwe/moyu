import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { indexedDB, IDBKeyRange } from 'fake-indexeddb';

const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'https://qa.example/moyu/' });
for (const key of ['window','document','Node','Event','CustomEvent','localStorage','location','FileReader']) globalThis[key] = dom.window[key];
globalThis.CSS = { escape: (id) => id };
globalThis.indexedDB = indexedDB; globalThis.IDBKeyRange = IDBKeyRange;
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.requestAnimationFrame = fn => setTimeout(fn, 0); globalThis.cancelAnimationFrame = clearTimeout;
globalThis.confirm = () => true;
dom.window.HTMLElement.prototype.scrollIntoView = function() {};
const style = document.createElement('style'); style.textContent = await readFile(new URL('../css/app.css', import.meta.url), 'utf8'); document.head.append(style);
const { db } = await import('../js/db.js');
const { newDiscussion, saveDiscussion } = await import('../js/discuss.js');
const discussion = await import('../js/views/discuss.js');
const play = await import('../js/views/play.js');
const settings = await import('../js/views/settings.js');
const memoryView = await import('../js/views/memory.js');
const { getPrefs, setPrefs } = await import('../js/state.js');
let requests = [], responses = [], root;
const wait = async fn => { for (let i=0;i<300;i++) { if(await fn()) return; await new Promise(r=>setTimeout(r,10)); } throw new Error('等待状态超时'); };
const button = (text, container = document) => [...container.querySelectorAll('button')].find(b=>b.textContent===text);
const tick = (ms = 30) => new Promise(r => setTimeout(r, ms));

async function seedStory() {
  const story = { id:'story-qa',title:'测试故事',world:'主角是已经成年的青年。',rules:'保持设定',cards:[],headId:'a1',options:true,danmu:false,modules:{},localModules:[],packs:[],memEvery:0,protagonist:{name:'林舟',gender:'男',note:'初始是大学生。'} };
  const nodes = [{id:'u1',storyId:story.id,parentId:null,role:'user',kind:'start',text:'开始',createdAt:1},
    {id:'a1',storyId:story.id,parentId:'u1',role:'assistant',kind:'play',status:'done',text:'# 毕业之后\n\n林舟已经毕业，入职设计公司。',createdAt:2}];
  await db.put('stories',story); await db.putMany('nodes',nodes); return {story,nodes};
}

beforeEach(async () => {
  Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});
  localStorage.clear(); document.body.innerHTML='<div id="fixture"></div><div id="toast"></div>'; root=document.querySelector('#fixture');
  requests=[]; responses=[];
  await setPrefs({ followStream: false });
  for(const store of ['stories','nodes','extras','connections']) for(const item of await db.all(store)) await db.del(store,item.id);
  await db.put('connections',{id:'qa-conn',format:'openai',name:'测试连接',baseUrl:'https://model.qa.example/v1',apiKey:'virtual-key',model:'test',stream:false,maxTokens:2048});
  await db.kvSet('relay',{on:false});
  globalThis.fetch=async(url,init)=>{ requests.push({url,body:JSON.parse(init.body)}); const answer=responses.shift()??'默认回复';
    return new Response(JSON.stringify({choices:[{message:{content:answer},finish_reason:'stop'}],usage:{prompt_tokens:20,completion_tokens:20}}),{headers:{'Content-Type':'application/json'}}); };
});

test('讨论页切回时落到最后一条；用户翻上去后新回复不把人拽回底部', async () => {
  const { story } = await seedStory();
  const d = newDiscussion(story.id, '滚动测试');
  d.messages.push({ role:'user', content:'第一个问题' }, { role:'assistant', content:'第一个回答' }, { role:'user', content:'第二个问题' }, { role:'assistant', content:'第二个回答' });
  await saveDiscussion(d);
  const dispose = await discussion.render(root, { id: d.id });
  try {
    const scroller = root.querySelector('.scroll');
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 100 });
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 });
    scroller.scrollTop = 0;
    dispose.show();   // 切回讨论页
    await tick();
    assert.equal(scroller.scrollTop, 1000);
    scroller.scrollTop = 0;   // 用户翻上去看旧消息
    responses.push('新的回复内容');
    const ta = root.querySelector('textarea');
    ta.value = '再问一句';
    button('发送').click();
    await wait(() => !dispose.busy());
    await tick();
    assert.equal(scroller.scrollTop, 0);
  } finally { dispose(); }
});

test('正文生成默认不跟随滚动；设置里打开“生成时自动跟随到底部”后恢复跟随', async () => {
  const { story } = await seedStory();
  const dispose = await play.render(root, { id: story.id });
  try {
    await tick(50);   // 等进页面时那次“落到最新章”的滚动先落完
    const scroller = root.querySelector('.play-scroll');
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 100 });
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 });
    const ta = root.querySelector('textarea');
    // 默认关：发送后停在原地，不被拽到底部
    scroller.scrollTop = 500;
    responses.push('# 新章\n\n新的正文内容。');
    ta.value = '继续走';
    button('发送').click();
    await wait(() => requests.length === 1 && !dispose.busy());
    await tick();
    assert.equal(scroller.scrollTop, 500);
    // 打开开关：恢复边生成边跟随
    await setPrefs({ followStream: true });
    scroller.scrollTop = 500;
    responses.push('# 又一章\n\n更多正文内容。');
    ta.value = '再继续';
    button('发送').click();
    await wait(() => requests.length === 2 && !dispose.busy());
    await tick();
    assert.equal(scroller.scrollTop, 1000);
  } finally { dispose(); }
});

test('设置页阅读区有“生成时自动跟随到底部”开关，默认关', async () => {
  const dispose = await settings.render(root, { section: '' });
  try {
    assert.ok(root.textContent.includes('生成时自动跟随到底部'));
    assert.ok(!getPrefs().followStream);
  } finally { dispose(); }
});

test('深色模式原生控件兜底：声明 color-scheme，裸控件用全站变量上色', async () => {
  const css = await readFile(new URL('../css/app.css', import.meta.url), 'utf8');
  assert.ok(css.includes('color-scheme: light dark'));
  const fallback = css.slice(css.indexOf('原生控件兜底'), css.indexOf('原生控件兜底') + 500);
  assert.ok(fallback.includes('select, textarea'));
  assert.ok(fallback.includes('background: var(--bg); border: 1px solid var(--line)'));
});

test('未决事项一览：最久没动的排前面并标来源章节，不改记忆数据', async () => {
  const { story, nodes } = await seedStory();
  const mem = { schema: 1, upTo: 10, early: '', earlyUpTo: 0, summaries: [], irreversible: [], corrections: [], items: [], threads: ['新线程', '老线程'], knowledge: [], offscreen: [], repeats: [], conflicts: [], unsure: [], cards: {}, runs: 1,
    records: [
      { id: 'r2', column: 'threads', event: '新线程', sourceFrom: 8, sourceTo: 9, sourceChapter: null, order: 0, invalidatedAt: null },
      { id: 'r1', column: 'threads', event: '老线程', sourceFrom: 2, sourceTo: 2, sourceChapter: 2, order: 1, invalidatedAt: null },
    ] };
  nodes[1].checkpoint = mem;
  await db.put('nodes', nodes[1]);
  const dispose = await memoryView.render(root, { id: story.id });
  try {
    assert.ok(root.textContent.includes('未决事项一览（最久没动的排前面）'));
    const iOld = root.textContent.indexOf('老线程');
    const iNew = root.textContent.indexOf('新线程');
    assert.ok(iOld > -1 && iNew > -1 && iOld < iNew);
    assert.ok(root.textContent.includes('来自第 2 章'));
    assert.ok(root.textContent.includes('来自第 8–9 章'));
    const stored = (await db.get('nodes', 'a1')).checkpoint;
    assert.deepEqual(stored.threads, ['新线程', '老线程']);
    assert.equal(stored.records.length, 2);
  } finally { dispose(); }
});

test('记忆页独立开关保存到本机，手动关闭后不会改变现有记忆间隔', async () => {
  const {story}=await seedStory();
  await db.put('connections',{id:'recall',name:'旧事筛选',model:'lookup',createdAt:30});
  story.connectionId='qa-conn';await db.put('stories',story);
  const dispose=await memoryView.render(root,{id:story.id});
  try {
    const picker=root.querySelector('[aria-label="回忆助手连接"]');
    const toggle=root.querySelector('[aria-label="正文查旧事"]');
    assert.ok(toggle.disabled);assert.equal(toggle.checked,false);
    picker.value='recall';picker.dispatchEvent(new Event('change',{bubbles:true}));
    await wait(()=>!toggle.disabled);
    toggle.click();await wait(()=>!toggle.disabled);
    assert.deepEqual(await db.kvGet('evidence.v1.'+story.id),{story:true,extra:false,connection:'recall'});
    toggle.click();await wait(()=>!toggle.disabled);
    assert.equal((await db.get('stories',story.id)).memEvery,0);
  } finally { dispose(); }
});

test('角色手机使用选择的机主，聊天和未发草稿可独立打开，旧格式回退文本', async () => {
  const {story}=await seedStory();
  story.cards=[{name:'陆晨',id:'c01',initial:'成年人，喜欢摄影。'}];
  await db.put('stories',story);
  const extras=await import('../js/views/extras.js');
  const dispose=await extras.render(root,{id:story.id});
  try {
    button('✦ 写一篇番外').click();
    await wait(()=>document.querySelector('option[value="pocket-v1"]'));
    const form=document.querySelector('option[value="pocket-v1"]').parentElement;
    form.value='pocket-v1';form.dispatchEvent(new Event('change',{bubbles:true}));
    const owner=document.querySelector('[aria-label="手机主人"]');
    owner.value='card-0';owner.dispatchEvent(new Event('change',{bubbles:true}));
    button('开始写').click();
    await wait(async()=>(await db.extrasOf(story.id)).length);
    const [x]=await db.extrasOf(story.id);
    assert.ok(x.pocket);assert.equal(x.pov,'陆晨');assert.equal(x.scopeUsed,'char');
  } finally { if (typeof dispose==='function')dispose(); }
  const {renderPocket}=await import('../js/pocket.js');
  const ui=renderPocket('【聊天】店主 | 昨天\n店主｜寄出去了。\n我｜多谢。\n【草稿】A | 今天\n<img src=x>','陆晨');
  root.replaceChildren(ui);
  ui.querySelector('.pk-row').click();assert.equal(ui.querySelector('.pk-me').textContent,'多谢。');
  ui.querySelector('.pk-back').click();ui.querySelectorAll('.pk-row')[1].click();
  assert.match(ui.textContent,/未发送/);assert.equal(ui.querySelector('img'),null);
  assert.equal(renderPocket('普通原文','陆晨').textContent,'普通原文');
  assert.equal((await db.byStory(story.id)).length,2);
});

test('角色手机生成、切换记录、返回与原文查看使用同一份番外，不额外调用模型', async () => {
  const {story}=await seedStory();
  const {pocketTemplate}=await import('../js/pocket.js');
  const {render}=await import('../js/views/extras.js');
  const extra={id:'private-phone',storyId:story.id,pocket:true,scope:'follow',tplName:pocketTemplate.name,
    tplText:pocketTemplate.text,tplScope:'char',pov:'陆晨',request:'下雨的晚上',anchorId:'a1',anchorNo:1,recentN:1,
    connectionId:'qa-conn',pending:true,cur:0,versions:[],length:'mid'};
  await db.put('extras',extra);
  responses.push('# 一场雨\n【聊天】阿明 | 21:20\n我｜带伞了吗？\n【草稿】阿明 | 21:22\n我到楼下了。');
  const dispose=await render(root,{id:story.id,extraId:extra.id});
  try {
    await wait(()=>!dispose.busy());
    assert.equal(root.querySelectorAll('.pk-row').length,2);
    root.querySelector('.pk-row').click();assert.match(root.textContent,/带伞/);
    root.querySelector('.pk-back').click();button('原文').click();
    assert.match(root.textContent,/【草稿】/);
    assert.equal(requests.length,1);assert.match(JSON.stringify(requests[0].body),/陆晨/);
    assert.equal((await db.get('stories',story.id)).headId,'a1');
  } finally {dispose();}
});

const guests=await import('../js/guests.js');
const refs=await import('../js/references.js');
const { getDiscussion,deleteDiscussion,chatMessages,buildDiscussContext }=await import('../js/discuss.js');
const { buildContext }=await import('../js/prompt.js');
const { exportAll,importData }=await import('../js/db.js');
const { streamChat,tidyMessages }=await import('../js/api.js');
const { compressPhoto,validPhoto }=await import('../js/vision.js');
const picture={id:'img1',data:'data:image/jpeg;base64,/9j/AA=='};
async function visitorFixture(){
  const {story:host}=await seedStory();
  const source={...host,id:'other',title:'旧港',headId:'dock',world:'银色风车',cards:[
    {id:'visitor',name:'周原',aliases:'舟哥',initial:'周原是林舟的邻居。',voice:'舟哥去拿伞。',hardLimits:'不划船',now:'旧状态'}]};
  const n={storyId:'other',id:'dock',parentId:null,role:'assistant',status:'done',kind:'play',
    text:'# 离港\n\n周原送给林舟一把铜钥匙。\n\n舟哥登上了渡船。',
    checkpoint:{upTo:1,irreversible:['周原曾救起林舟。'],cards:{周原:{relation:'林舟的挚友',now:'准备离港'}}}};
  await db.put('stories',source);
  await db.putMany('nodes',[n,{...n,id:'alt',text:'周原的铜钥匙在另一条线。'},{...n,id:'bad',status:'partial',text:'周原的铜钥匙在未完的章节。'}]);
  const snap=guests.snapshot(await guests.readBranch(source.id),'npc:visitor');
  return {host,source,n,snap,opts:{name:'小周',aliases:'老周',events:[0],linked:true}};
}

test('跨世界客串只引入当前线，区分同名主角、拒绝别名冲突，刷新保留本地进展',async()=>{
  const {host,source,snap,opts}=await visitorFixture();
  assert.equal(snap.fields.now,'准备离港');
  assert.doesNotMatch(JSON.stringify(snap),/另一条线|未完的章节/);
  assert.throws(()=>guests.guestCard(host,snap,{...opts,aliases:'林舟'}),/冲突/);
  host.cards=await guests.saveGuest(host.id,snap,opts);
  const c=host.cards[0];
  assert.match(c.initial,/原世界的林舟的挚友/);
  assert.match(c.initial,/小周曾救起原世界的林舟/);
  assert.doesNotMatch(c.initial,/铜钥匙|旧状态/);
  assert.equal(c.voice,'小周去拿伞。');assert.equal(c.hardLimits,'不划船');
  assert.equal(c.relation,'');assert.equal(guests.entities(host).length,1);
  assert.throws(()=>guests.guestCard(host,snap,opts),/已在本局/);
  c.now='已经抵达';c.relation='一起打工';c.arc='换了工作';
  const current=await db.get('stories',host.id);
  current.cards=host.cards;await db.put('stories',current);
  source.cards[0].initial='周原住在港口';await db.put('stories',source);
  await assert.rejects(guests.saveGuest(host.id,snap,opts,c),/重新预览/);
  const fresh=guests.snapshot(await guests.readBranch(source.id),snap.key);
  const [updated]=await guests.saveGuest(host.id,fresh,opts,c);
  assert.deepEqual([updated.id,updated.arc,updated.relation,updated.now],[c.id,c.arc,c.relation,c.now]);
  assert.match(updated.initial,/小周住在港口/);
  assert.equal((await guests.readBranch(source.id)).story.cards[0].name,'周原');
});

test('选开的客串补查绑定截止章、分支与本机，正文尊重预算和登场限制',async()=>{
  const {host,source,n,snap,opts}=await visitorFixture();
  host.cards=await guests.saveGuest(host.id,snap,opts);
  const [card]=host.cards,lookup=()=>guests.guestQuotes(host,card,'铜钥匙');
  assert.match((await lookup())[0].text,/小周送给原世界的林舟/);
  const ctx=buildContext(host,[{id:'ask',role:'user',text:'小周，铜钥匙呢？'}]);
  const signal=new AbortController().signal;
  await guests.appendGuestQuotes(host,ctx,'铜钥匙',ctx.info.totalChars+20,signal);
  assert.doesNotMatch(ctx.system,/客串旧事/);
  await guests.appendGuestQuotes(host,ctx,'铜钥匙',60000,signal);
  assert.match(ctx.system,/客串旧事 · 小周/);
  const other=buildContext(host,[{id:'ask',role:'user',text:'铜钥匙呢？'}]);
  await guests.appendGuestQuotes(host,other,'铜钥匙',60000,signal);
  assert.doesNotMatch(other.system,/客串旧事/);
  await db.put('nodes',{...n,id:'future',parentId:n.id,text:'周原把铜钥匙卖掉了。'});
  source.headId='future';await db.put('stories',source);
  assert.doesNotMatch(JSON.stringify(await lookup()),/卖掉/);
  source.headId='alt';await db.put('stories',source);assert.deepEqual(await lookup(),[]);
  source.headId=n.id;await db.put('stories',source);
  await db.put('nodes',{...n,text:'周原把铜钥匙扔了。'});assert.deepEqual(await lookup(),[]);
  await db.put('nodes',n);assert.equal((await lookup()).length,1);
  await guests.forgetPermit(host.id,card.id);
  assert.deepEqual(await lookup(),[]);
  await db.delStory(source.id);assert.match((await db.get('stories',host.id)).cards[0].initial,/准备离港/);
});

test('角色页实际添加客串、切换来源人物、断开关联',async()=>{
  const {host}=await visitorFixture();
  const view=await import('../js/views/chars.js');
  const dispose=await view.render(root,{id:host.id});
  try {
    button('＋ 跨世界客串').click();
    const src=document.querySelector('[aria-label="来源故事"]');
    await wait(()=>src.options.length===2);
    src.value='other';src.dispatchEvent(new Event('change'));
    const role=document.querySelector('[aria-label="来源人物"]');
    await wait(()=>role.options.length===2);
    assert.ok(button('加入本局').disabled);
    role.value='npc:visitor';role.dispatchEvent(new Event('change'));
    assert.equal(button('加入本局').disabled,false);button('加入本局').click();
    await wait(()=>button('更新客串'));button('更新客串').click();
    await wait(()=>button('转为本局角色'));button('转为本局角色').click();
    await wait(()=>!button('更新客串'));
    assert.equal((await db.get('stories',host.id)).cards[0].guest,undefined);
  } finally {dispose();}
});

test('讨论检索按本地授权，过滤废线，番外与旧讨论需单独选择，旧引用变化后中止',async()=>{
  const {source,n}=await visitorFixture();
  const d=newDiscussion('','资料测试'),chat=newDiscussion('','旧讨论');
  chat.messages=[{role:'user',content:'铜钥匙的来历',images:[picture]},{role:'assistant',content:'铜钥匙的猜想',streaming:true}];
  await saveDiscussion(chat);await saveDiscussion(d);
  await db.put('extras',{id:'x',storyId:'other',anchorId:n.id,anchorNo:1,cur:1,versions:[
    {status:'done',text:'铜钥匙旧稿'},{status:'done',text:'铜钥匙新稿'}]});
  const cfg=await refs.getScope(d.id);
  assert.deepEqual(await refs.searchRefs(cfg,d.id,'铜钥匙'),[]);
  assert.doesNotMatch((await buildDiscussContext(d)).system,/银色风车/);
  cfg.stories=[source.id];
  const hits=await refs.searchRefs(cfg,d.id,'铜钥匙');
  assert.equal(hits.length,1);assert.match(hits[0].label,/旧港.*第 1 章/);
  assert.deepEqual(await refs.resolveRefs(cfg,d.id,'铜钥匙'),[]);
  cfg.extras=true;cfg.chats=[chat.id];cfg.auto=true;
  const all=await refs.resolveRefs(cfg,d.id,'铜钥匙');
  assert.equal(all.length,3);assert.match(refs.referenceBlock(all),/铜钥匙新稿/);
  assert.doesNotMatch(JSON.stringify(all),/旧稿|另一条线|猜想|base64/);
  assert.deepEqual(await refs.resolveRefs(cfg,d.id,'其他问题',hits),hits);
  await db.put('stories',{...source,headId:'alt'});
  await assert.rejects(refs.resolveRefs(cfg,d.id,'',hits),/重新选择/);
  assert.doesNotMatch(JSON.stringify(await refs.searchRefs(cfg,d.id,'铜钥匙')),/新稿/);
  await refs.saveScope(d.id,cfg);await deleteDiscussion(d.id);
  assert.deepEqual((await refs.getScope(d.id)).stories,[]);
});

test('笔记保留历史，完整备份能恢复，恢复不覆盖本机修改或导入自动检索授权',async()=>{
  let [a]=await refs.editTopic(null,{title:'地志',text:'铜钥匙与港口'});
  const cfg={...await refs.getScope('local-test'),topics:[a.id],auto:true};
  const hits=await refs.resolveRefs(cfg,'local-test','铜钥匙');
  const [b]=await refs.editTopic(a,{title:'地志',text:'风车与街道'});
  assert.equal(b.history[0].text,a.text);
  await assert.rejects(refs.resolveRefs(cfg,'local-test','',hits),/重新选择/);
  const backup=await exportAll();
  await refs.editTopic(b,null);
  await importData(backup);
  const restored=(await refs.topicList()).find(x=>x.id===a.id);
  assert.equal(restored.text,b.text);
  await refs.editTopic(restored,{title:'地志',text:'改后'});
  await importData(backup);
  assert.equal((await refs.topicList()).find(x=>x.id===a.id).text,'改后');
  assert.doesNotMatch(JSON.stringify(backup),/research.v1\./);
});

test('讨论资料库手选引用只发本轮，可查看来源，历史图片不随追问或写回重复发送',async()=>{
  await visitorFixture();
  const d=newDiscussion('story-qa','资料库联调');
  d.pendingImages=[picture];await saveDiscussion(d);
  const dispose=await discussion.render(root,{id:d.id});
  try {
    const ta=root.querySelector('textarea');
    ta.value='铜钥匙';
    button('资料库').click();await wait(()=>button('查找片段'));
    const row=[...document.querySelectorAll('.mx-choice')].find(x=>x.textContent==='旧港');
    row.querySelector('input').click();button('查找片段').click();
    await wait(()=>button('加入本轮'));button('加入本轮').click();
    button('保存范围与选择').click();
    await wait(()=>button('资料库 · 本轮 1'));
    assert.equal(requests.length,0);button('发送').click();await wait(()=>!dispose.busy());
    const messages=requests[0].body.messages;
    assert.match(messages[0].content,/周原送给林舟一把铜钥匙/);
    assert.equal(messages.at(-1).content[1].image_url.url,picture.data);
    assert.match(root.querySelector('.mx-receipt').textContent,/旧港.*第 1 章/);
    assert.ok(button('资料库'));
    ta.value='还有什么？';button('发送').click();await wait(()=>!dispose.busy());
    assert.doesNotMatch(JSON.stringify(requests[1].body),/周原送给|base64/);
    const saved=await getDiscussion(d.id);
    assert.equal(saved.messages[0].images[0].data,picture.data);
    assert.equal(saved.messages[1].references.length,1);
    assert.doesNotMatch(JSON.stringify(chatMessages(saved)),/周原送给|base64/);
    assert.equal((await db.get('stories','story-qa')).cards.length,0);
    root.querySelector('.mx-thumb button').click();button('再次附上').click();
    await wait(()=>root.querySelector('.mx-remove'));root.querySelector('.mx-remove').click();
    await wait(()=>!root.querySelector('.mx-remove'));
  } finally {dispose();}
});

test('发图请求被拒时保留问题、图和已拆附件，重试成功后清空待发区',async()=>{
  await seedStory();
  const d=newDiscussion('story-qa','发图');
  d.pendingImages=[picture];d.pendingAttachments=[{id:'a',kind:'text',size:10,name:'ref.md',sections:[{name:'正文',text:'这是参考',selected:true}]}];await saveDiscussion(d);
  const dispose=await discussion.render(root,{id:d.id}),normal=globalThis.fetch;
  try {
    globalThis.fetch=async()=>new Response('bad image',{status:400});
    const ta=root.querySelector('textarea');ta.value='图里有什么？';
    button('发送').click();await wait(()=>!dispose.busy());
    const saved=await getDiscussion(d.id);
    assert.equal(saved.messages.length,0);assert.equal(ta.value,'图里有什么？');
    assert.equal(saved.pendingAttachments[0].name,'ref.md');assert.equal(saved.pendingImages[0].data,picture.data);assert.ok(root.querySelector('.mx-remove'));
    globalThis.fetch=normal;button('发送').click();await wait(()=>!dispose.busy());
    assert.equal((await getDiscussion(d.id)).pendingImages.length,0);
    assert.equal(requests[0].body.messages.at(-1).content[1].image_url.url,picture.data);
  } finally {globalThis.fetch=normal;dispose();}
});

test('视觉输入在三种接口中编码正确，连续用户消息保序，拒绝外链和超限图片',async()=>{
  const messages=[{role:'user',content:'先看'},{role:'user',content:'这两张',images:[picture,picture]}];
  assert.throws(()=>tidyMessages([{role:'user',content:'x',images:[{data:'https://fake.example/'}]}]),/图片/);
  assert.throws(()=>tidyMessages([{role:'user',content:'x',images:Array(5).fill(picture)}]),/图片/);
  for (const format of ['openai','anthropic','gemini']) {
    const c={...await db.get('connections','qa-conn'),format};
    let body;
    globalThis.fetch=async(url,init)=>{
      body=JSON.parse(init.body);
      return Response.json({choices:[{message:{content:'收到'}}],content:[{type:'text',text:'收到'}],candidates:[{content:{parts:[{text:'收到'}]}}]});
    };
    assert.equal((await streamChat(c,{messages,system:'测试'})).text,'收到');
    const parts=format==='gemini'?body.contents[0].parts:body.messages.at(-1).content;
    assert.deepEqual(parts.slice(0,3).map(p=>p.text),['先看','\n\n','这两张']);
    assert.equal(parts.length,5);
    if(format==='gemini') assert.deepEqual(parts[3],{inlineData:{mimeType:'image/jpeg',data:'/9j/AA=='}});
    else if(format==='anthropic') assert.deepEqual(parts[3].source,{type:'base64',media_type:'image/jpeg',data:'/9j/AA=='});
    else assert.equal(parts[3].image_url.url,picture.data);
  }
});

test('图片压缩限制长边并丢弃原图，尺寸异常也释放临时地址',async()=>{
  const proto=window.HTMLCanvasElement.prototype;
  const old=[globalThis.Image,proto.getContext,proto.toDataURL,URL.createObjectURL,URL.revokeObjectURL];
  let released=0,drawn=[],size=3200;
  try{
    URL.createObjectURL=()=>'blob:test';URL.revokeObjectURL=()=>released++;
    globalThis.Image=class {set src(v){this.naturalWidth=size;this.naturalHeight=1600;this.onload();}};
    proto.getContext=()=>({fillRect(){},drawImage(img,x,y,w,h){drawn.push([w,h]);}});
    proto.toDataURL=()=>picture.data;
    assert.ok(validPhoto(await compressPhoto({type:'image/png',size:2000})));
    assert.deepEqual(drawn,[[1600,800]]);
    size=0;await assert.rejects(compressPhoto({type:'image/png',size:1}),/尺寸/);
    assert.equal(released,2);
    await assert.rejects(compressPhoto({type:'image/svg+xml',size:1}),/照片/);
  } finally {[globalThis.Image,proto.getContext,proto.toDataURL,URL.createObjectURL,URL.revokeObjectURL]=old;}
});

test('资料库自动查询从当前档案找依据，未勾选故事与失效记录不会被带入',async()=>{
  const {n,source}=await visitorFixture();
  n.checkpoint.schema=1;
  n.checkpoint.records=['船票属于旧主人','船票已转赠'].map((event,i)=>({
    event,order:i,type:'item',column:'items',sourceFrom:1,sourceTo:1,invalidatedAt:i?null:1
  }));
  await db.put('nodes',n);
  const d=newDiscussion('story-qa','核对船票');await saveDiscussion(d);
  await refs.saveScope(d.id,{...await refs.getScope(d.id),stories:[source.id],auto:true});
  const dispose=await discussion.render(root,{id:d.id});
  try {
    assert.ok(button('资料库 · 自动'));
    root.querySelector('textarea').value='船票';button('发送').click();await wait(()=>!dispose.busy());
    const material=requests[0].body.messages[0].content;
    assert.match(material,/前情档案 · 第 1 章\n船票已转赠/);
    assert.doesNotMatch(material,/船票属于旧主人|银色风车/);
    assert.deepEqual((await refs.getScope('another-discussion')).stories,[]);
  } finally {dispose();}
});

test('客串更新后可从同一角色页删除本局卡，来源不受影响',async()=>{
  const {host,snap,opts}=await visitorFixture();
  await guests.saveGuest(host.id,snap,opts);
  const view=await import('../js/views/chars.js');
  const dispose=await view.render(root,{id:host.id});
  try {
    button('更新客串').click();await wait(()=>button('确认更新')?.disabled===false);
    button('确认更新').click();await wait(()=>!button('确认更新'));
    button('编辑',root.querySelector('.npc-card[data-name=小周]')).click();
    button('删除').click();
    await wait(()=>!root.querySelector('.npc-card[data-name=小周]'));
    assert.equal((await db.get('stories',host.id)).cards.length,0);
    assert.equal((await db.get('stories','other')).cards[0].name,'周原');
  } finally {dispose();}
});
