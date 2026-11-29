import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { indexedDB, IDBKeyRange } from 'fake-indexeddb';

const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'https://qa.example/moyu/' });
for (const key of ['window','document','Node','Event','CustomEvent','localStorage','location','FileReader']) globalThis[key] = dom.window[key];
globalThis.indexedDB = indexedDB; globalThis.IDBKeyRange = IDBKeyRange;
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.requestAnimationFrame = fn => setTimeout(fn, 0); globalThis.cancelAnimationFrame = clearTimeout;
let confirmAnswer = true;
globalThis.confirm = () => confirmAnswer;
dom.window.HTMLElement.prototype.scrollIntoView = function() {};
const style = document.createElement('style'); style.textContent = await readFile(new URL('../css/app.css', import.meta.url), 'utf8'); document.head.append(style);
const { db } = await import('../js/db.js');
const { newDiscussion, saveDiscussion, getDiscussion } = await import('../js/discuss.js');
const discussion = await import('../js/views/discuss.js');
const memView = await import('../js/views/memory.js');
const { ensureStructured } = await import('../js/structured-memory.js');
const { editionRunning } = await import('../js/views/memory-edition.js');
let requests = [], responses = [], root, gate = null;
const wait = async fn => { for (let i=0;i<300;i++) { if(await fn()) return; await new Promise(r=>setTimeout(r,10)); } throw new Error('等待状态超时'); };
const button = (text, container = document) => [...container.querySelectorAll('button')].find(b=>b.textContent===text);
const reply = (answer) => new Response(JSON.stringify({choices:[{message:{content:answer},finish_reason:'stop'}],usage:{prompt_tokens:20,completion_tokens:20}}),{headers:{'Content-Type':'application/json'}});

async function seedStory() {
  const story = { id:'story-qa',title:'测试故事',world:'主角是已经成年的青年。',rules:'保持设定',cards:[],headId:'a1',options:true,danmu:false,modules:{},localModules:[],packs:[],memEvery:0,protagonist:{name:'林舟',gender:'男',note:'初始是大学生。'} };
  const nodes = [{id:'u1',storyId:story.id,parentId:null,role:'user',kind:'start',text:'开始',createdAt:1},
    {id:'a1',storyId:story.id,parentId:'u1',role:'assistant',kind:'play',status:'done',text:'# 毕业之后\n\n林舟已经毕业，入职设计公司。',createdAt:2}];
  await db.put('stories',story); await db.putMany('nodes',nodes); return {story,nodes};
}

beforeEach(async () => {
  Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});
  localStorage.clear(); document.body.innerHTML='<div id="fixture"></div><div id="toast"></div>'; root=document.querySelector('#fixture');
  requests=[]; responses=[]; gate=null; confirmAnswer = true;
  for(const store of ['stories','nodes','extras','connections']) for(const item of await db.all(store)) await db.del(store,item.id);
  for(const item of await db.all('kv')) await db.del('kv',item.id ?? item.key).catch(()=>{});
  await db.put('connections',{id:'qa-conn',format:'openai',name:'测试连接',baseUrl:'https://model.qa.example/v1',apiKey:'virtual-key',model:'test',stream:false,maxTokens:2048});
  await db.kvSet('relay',{on:false});
  globalThis.fetch=async(url,init)=>{ requests.push({url,body:JSON.parse(init.body)});
    if (gate) await Promise.race([gate, new Promise((_, rej) => { const s = init?.signal; if (!s) return; if (s.aborted) rej(new DOMException('The operation was aborted', 'AbortError')); else s.addEventListener('abort', () => rej(new DOMException('The operation was aborted', 'AbortError')), { once: true }); })]);
    const answer=responses.shift()??'{}';
    return reply(answer); };
});

test('讨论整理成修改：关掉窗口不中止，结果存成待确认草稿，重开可写回', async () => {
  const { story } = await seedStory();
  const d = newDiscussion(story.id, '规则讨论');
  d.messages.push({ role:'user', content:'把规则改一下' }, { role:'assistant', content:'结论：每章结尾留钩子。' });
  await saveDiscussion(d);
  responses.push(JSON.stringify({ changes:[{ target:'rules', text:'每章结尾留钩子', why:'讨论结论' }] }));
  let release; gate = new Promise(r => release = r);
  const dispose = await discussion.render(root, { id: d.id });
  try {
    button('✍️ 整理成修改').click();
    await wait(() => requests.length === 1);
    assert.equal(dispose.busy(), true);   // 计入忙碌：切走只停放不销毁
    root.querySelector('.sheet [aria-label="关闭"]').click();   // 关窗不中止
    release(); gate = null;
    await wait(async () => (await getDiscussion(d.id)).pendingChanges?.changes.length === 1);
    assert.ok(button('📝 1 条修改待确认', root));
    button('📝 1 条修改待确认', root).click();
    await wait(() => button('写回 1 条'));
    button('写回 1 条').click();
    await wait(async () => ((await db.get('stories', story.id)).rules || '').includes('每章结尾留钩子'));
    assert.equal((await getDiscussion(d.id)).pendingChanges, null);
  } finally { dispose(); }
});

test('讨论整理成修改：点取消才中止，且不留草稿', async () => {
  const { story } = await seedStory();
  const d = newDiscussion(story.id, '取消测试');
  d.messages.push({ role:'user', content:'聊聊规则' }, { role:'assistant', content:'好。' });
  await saveDiscussion(d);
  responses.push(JSON.stringify({ changes:[{ target:'rules', text:'不该出现', why:'' }] }));
  let release; gate = new Promise(r => release = r);
  const dispose = await discussion.render(root, { id: d.id });
  try {
    button('✍️ 整理成修改').click();
    await wait(() => requests.length === 1);
    button('取消', root).click();
    release(); gate = null;
    await wait(() => !dispose.busy());
    await new Promise(r => setTimeout(r, 50));
    assert.equal((await getDiscussion(d.id)).pendingChanges, undefined);
  } finally { dispose(); }
});

test('讨论生成新故事：不在前台时存成草稿，回来点开才是编辑器', async () => {
  const { story } = await seedStory();
  const d = newDiscussion(story.id, '新故事讨论');
  d.messages.push({ role:'user', content:'想开个新故事' }, { role:'assistant', content:'设定聊得差不多了。' });
  await saveDiscussion(d);
  responses.push(JSON.stringify({ title:'海边小镇', world:'架空海边小镇', opening:'清晨的码头。', rulesExtra:'' }));
  let release; gate = new Promise(r => release = r);
  const dispose = await discussion.render(root, { id: d.id });
  try {
    button('＋ 生成新故事').click();
    await wait(() => requests.length === 1);
    assert.equal(dispose.busy(), true);
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});   // 模拟切走
    release(); gate = null;
    await wait(async () => !!(await getDiscussion(d.id)).pendingNewStory);
    assert.equal((await getDiscussion(d.id)).pendingNewStory.title, '海边小镇');
    assert.ok(button('📖 新故事草稿待确认', root));
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});
    button('📖 新故事草稿待确认', root).click();
    await wait(() => button('打开编辑器'));
    button('打开编辑器').click();
    await wait(() => root.querySelector('.sheet') && [...root.querySelectorAll('input')].some(i => i.value === '海边小镇'));
    root.querySelector('.sheet [aria-label="关闭"]').click();   // 关掉编辑器不清草稿
    assert.ok((await getDiscussion(d.id)).pendingNewStory);
  } finally { dispose(); }
});

test('待确认草稿可以丢弃；再次整理覆盖旧草稿前要先确认', async () => {
  const { story } = await seedStory();
  const d = newDiscussion(story.id, '草稿管理');
  d.messages.push({ role:'user', content:'聊聊规则' }, { role:'assistant', content:'结论先放着。' });
  d.pendingChanges = { at: 1, cost: 0, changes: [{ id:'c1', target:'rules', op:'append', name:'', field:'', old:'', text:'旧草稿的一条', title:'', opening:'', why:'', dest:'story', on:true }] };
  d.pendingNewStory = { title:'旧新故事', world:'旧世界', opening:'旧开场', rulesExtra:'' };
  await saveDiscussion(d);
  const dispose = await discussion.render(root, { id: d.id });
  try {
    // 丢弃新故事草稿
    assert.ok(button('📖 新故事草稿待确认', root));
    button('📖 新故事草稿待确认', root).click();
    await wait(() => button('丢弃草稿'));
    button('丢弃草稿').click();
    await wait(async () => (await getDiscussion(d.id)).pendingNewStory === null);
    await wait(() => !button('📖 新故事草稿待确认', root));
    // 覆盖确认选“否”：不发请求，旧修改草稿原样保留
    confirmAnswer = false;
    button('✍️ 整理成修改').click();
    await new Promise(r => setTimeout(r, 60));
    assert.equal(requests.length, 0);
    assert.equal((await getDiscussion(d.id)).pendingChanges.changes[0].text, '旧草稿的一条');
    // 覆盖确认选“是”：正常整理，新草稿替换旧的
    confirmAnswer = true;
    responses.push(JSON.stringify({ changes:[{ target:'rules', text:'新草稿的一条', why:'' }] }));
    button('✍️ 整理成修改').click();
    await wait(async () => (await getDiscussion(d.id)).pendingChanges?.changes[0]?.text === '新草稿的一条');
    root.querySelector('.sheet [aria-label="关闭"]')?.click();   // 整理完自动打开的确认窗先关掉
    // 丢弃修改草稿
    button('📝 1 条修改待确认', root).click();
    await wait(() => button('丢弃草稿'));
    button('丢弃草稿').click();
    await wait(async () => (await getDiscussion(d.id)).pendingChanges === null);
    await wait(() => !button('📝 1 条修改待确认', root));
  } finally { dispose(); }
});

test('整合已有记忆：关掉窗口后继续跑完，进度落盘，记忆页显示待应用', async () => {
  const { story, nodes } = await seedStory();
  const checkpoint = { upTo:1, summaries:[{ from:1, to:1, text:'嘉树每天站柜台。贺嘉衡想让他学会接待顾客。' }] };
  ensureStructured(checkpoint, 'a1');
  nodes[1].checkpoint = checkpoint;
  await db.put('nodes', nodes[1]);
  responses.push(JSON.stringify({ groups:[{ rows:[0], kind:'转折', text:'贺嘉衡让嘉树站柜台练接待。' }], doubts:[] }));
  let release; gate = new Promise(r => release = r);
  const end = await memView.render(root, { id: story.id });
  try {
    button('整合已有记忆').click();
    await wait(() => button('生成草稿'));
    button('生成草稿').click();
    await wait(() => requests.length === 1);
    assert.equal(editionRunning(story.id), 1);
    assert.equal(end.busy(), true);   // 记忆页忙碌：底部标签应有忙点、切走只停放
    button('关掉窗口，后台继续').click();
    assert.ok(!root.querySelector('.sheet'));
    release(); gate = null;
    await wait(async () => (await db.kvGet('memoryDraft.' + story.id + '.a1', null))?.done === 1);
    await wait(() => editionRunning(story.id) === 0);
    assert.equal(end.busy(), false);
    await wait(() => root.textContent.includes('整合草稿已完成，待应用'));
    button('整合已有记忆').click();
    await wait(() => button('应用整合版'));   // 重开弹窗能看到做完的草稿
    assert.equal((await db.get('nodes','a1')).memoryEdition, undefined);   // 没点应用就不落字
  } finally { end(); }
});

test('整合已有记忆：进行中点弹窗外空白不关窗，暂停才停', async () => {
  const { story, nodes } = await seedStory();
  const checkpoint = { upTo:1, summaries:[{ from:1, to:1, text:'嘉树每天站柜台。贺嘉衡想让他学会接待顾客。' }] };
  ensureStructured(checkpoint, 'a1');
  nodes[1].checkpoint = checkpoint;
  await db.put('nodes', nodes[1]);
  responses.push(JSON.stringify({ groups:[], doubts:[] }));
  let release; gate = new Promise(r => release = r);
  const end = await memView.render(root, { id: story.id });
  try {
    button('整合已有记忆').click();
    await wait(() => button('生成草稿'));
    button('生成草稿').click();
    await wait(() => requests.length === 1);
    const backdrop = root.querySelector('.sheet-backdrop');
    backdrop.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    assert.ok(root.querySelector('.sheet'));   // 还开着
    button('暂停').click();
    release(); gate = null;
    await wait(() => editionRunning(story.id) === 0);
    assert.equal((await db.kvGet('memoryDraft.' + story.id + '.a1', null))?.done ?? 0, 0);
  } finally { end(); }
});
