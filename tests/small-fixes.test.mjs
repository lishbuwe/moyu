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
