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
let confirmAnswer = true;
globalThis.confirm = () => confirmAnswer;
dom.window.HTMLElement.prototype.scrollIntoView = function() {};
const style = document.createElement('style'); style.textContent = await readFile(new URL('../css/app.css', import.meta.url), 'utf8'); document.head.append(style);
const { db } = await import('../js/db.js');
const chars = await import('../js/views/chars.js');
let requests = [], responses = [], gate = null, root;
const wait = async fn => { for (let i=0;i<300;i++) { if(await fn()) return; await new Promise(r=>setTimeout(r,10)); } throw new Error('等待状态超时'); };
const button = (text, container = document) => [...container.querySelectorAll('button')].find(b=>b.textContent===text);
const getStory = () => db.get('stories', 'story-qa');

async function seedStory() {
  const story = { id:'story-qa',title:'测试故事',world:'主角是已经成年的青年。学姐沈青在设计公司带他。',rules:'保持设定',cards:[],headId:'a1',options:true,danmu:false,modules:{},localModules:[],packs:[],memEvery:0,protagonist:{name:'林舟',gender:'男',note:'初始是大学生。'} };
  const nodes = [{id:'u1',storyId:story.id,parentId:null,role:'user',kind:'start',text:'开始',createdAt:1},
    {id:'a1',storyId:story.id,parentId:'u1',role:'assistant',kind:'play',status:'done',text:'# 毕业之后\n\n林舟已经毕业，入职设计公司。沈青把工位安排在他旁边。',createdAt:2}];
  await db.put('stories',story); await db.putMany('nodes',nodes); return {story,nodes};
}
const okResponse = (answer) => new Response(JSON.stringify({choices:[{message:{content:answer},finish_reason:'stop'}],usage:{prompt_tokens:20,completion_tokens:20}}),{headers:{'Content-Type':'application/json'}});

beforeEach(async () => {
  Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});
  localStorage.clear(); document.body.innerHTML='<div id="fixture"></div><div id="toast"></div>'; root=document.querySelector('#fixture');
  requests=[]; responses=[]; gate=null; confirmAnswer = true;
  for(const store of ['stories','nodes','extras','connections']) for(const item of await db.all(store)) await db.del(store,item.id);
  for(const item of await db.all('kv')) { const k = item.id ?? item.key; if (typeof k === 'string') await db.del('kv', k); }
  await db.put('connections',{id:'qa-conn',format:'openai',name:'测试连接',baseUrl:'https://model.qa.example/v1',apiKey:'virtual-key',model:'test',stream:false,maxTokens:2048});
  await db.kvSet('relay',{on:false});
  globalThis.fetch=async(url,init)=>{ requests.push({url,body:JSON.parse(init.body)}); if(gate) return gate.then(()=>okResponse(responses.shift()??'默认回复')); return okResponse(responses.shift()??'默认回复'); };
});

test('拆角色卡：关掉窗口不中止，跑完存成草稿，确认后才加卡', async () => {
  await seedStory();
  responses.push('[{"name":"沈青","aliases":"","core":true,"initial":"设计公司学姐","base":"冷静","voice":"","forbid":"","now":"","relation":""}]');
  let release; gate = new Promise(r => { release = r; });
  const dispose = await chars.render(root, { id: 'story-qa' });
  try {
    button('让 AI 从设定和剧情里拆角色卡').click();
    await wait(() => requests.length === 1);
    assert.equal(dispose.busy(), true);
    root.querySelector('.sheet [aria-label="关闭"]').click();   // 关窗不中止
    release();
    await wait(async () => (await getStory()).pendingCardDrafts?.drafts?.length === 1);
    await wait(() => button('📇 1 张角色卡草稿待确认', root));
    assert.equal((await getStory()).cards.length, 0);   // 没确认前不加卡
    button('📇 1 张角色卡草稿待确认', root).click();
    await wait(() => button('添加选中的'));
    button('添加选中的').click();
    await wait(async () => (await getStory()).cards.some(c => c.name === '沈青'));
    assert.equal((await getStory()).pendingCardDrafts, null);
  } finally { dispose(); }
});

test('补主角：编辑器关掉后跑完存成草稿，重开编辑器自动填回', async () => {
  const { story } = await seedStory();
  story.protagonist = { name: '', gender: '', note: '' };
  await db.put('stories', story);
  responses.push('{"name":"林舟","gender":"男","genderWhy":"他入职设计公司","note":"设计公司新人，学姐沈青带他。"}');
  let release; gate = new Promise(r => { release = r; });
  const dispose = await chars.render(root, { id: 'story-qa' });
  try {
    button('编辑').click();
    await wait(() => button('从设定补充初始资料'));
    button('从设定补充初始资料').click();
    await wait(() => requests.length === 1);
    assert.equal(dispose.busy(), true);
    root.querySelector('.sheet [aria-label="关闭"]').click();   // 关掉编辑器不中止
    release();
    await wait(async () => (await getStory()).pendingProtagonistFill?.name === '林舟');
    await wait(() => button('主角资料草稿待确认', root));
    button('主角资料草稿待确认', root).click();
    await wait(() => {
      const input = [...root.querySelectorAll('.sheet input')].find(i => i.placeholder === '填写主角名字');
      return input && input.value === '林舟';
    });
  } finally { dispose(); }
});

test('更新主角卡：关掉窗口跑完存成建议草稿，确认后才写进主角卡', async () => {
  await seedStory();
  responses.push('{"changes":[{"field":"identity","value":"设计公司新人，入职后由学姐沈青带","conflict":false,"evidence":[{"source":"chapter:1","quote":"入职设计公司"}]}]}');
  let release; gate = new Promise(r => { release = r; });
  const dispose = await chars.render(root, { id: 'story-qa' });
  try {
    button('根据当前剧情更新').click();
    await wait(() => button('读取剧情并生成建议'));
    button('读取剧情并生成建议').click();
    await wait(() => requests.length === 1);
    assert.equal(dispose.busy(), true);
    root.querySelector('.sheet [aria-label="关闭"]').click();   // 关窗不中止
    release();
    await wait(async () => (await getStory()).pendingProtagonistUpdate?.changes?.length === 1);
    await wait(() => button('主角卡更新建议待确认（1 条）', root));
    assert.ok(!(await getStory()).protagonist.stateEntries?.length);   // 没确认前不写
    button('主角卡更新建议待确认（1 条）', root).click();
    await wait(() => button('保存勾选项'));
    button('保存勾选项').click();
    await wait(async () => (await getStory()).protagonist.stateEntries?.some(e => e.field === 'identity'));
    assert.equal((await getStory()).pendingProtagonistUpdate, null);
  } finally { dispose(); }
});
