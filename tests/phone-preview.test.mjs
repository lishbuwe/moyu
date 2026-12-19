import {test,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {indexedDB,IDBKeyRange} from 'fake-indexeddb';
const dom=new JSDOM('<!doctype html><body></body>',{url:'https://test.example/moyu/'});
for(const k of ['window','document','location','CustomEvent','Node','Event','localStorage','DOMParser','FileReader'])
  globalThis[k]=dom.window[k];
Object.assign(globalThis,{indexedDB,IDBKeyRange,requestAnimationFrame:fn=>setTimeout(fn,0),cancelAnimationFrame:clearTimeout,
  confirm:()=>true,getComputedStyle:window.getComputedStyle.bind(window),CSS:{escape:s=>s}});
window.HTMLElement.prototype.scrollIntoView=()=>{};
const {db,exportStory,exportAll,importData}=await import('../js/db.js');
const P=await import('../js/phone.js');
const {mobilePrompt,parseMobile,generateMobile}=await import('../js/phone-ai.js');
const phone=await import('../js/views/phone.js');
const play=await import('../js/views/play.js');
const cloud=await import('../js/cloud.js');
const {requestPicture}=await import('../js/views/phone-images.js');
const wait=async fn=>{for(let i=0;i<250;i++){if(await fn())return;await new Promise(r=>setTimeout(r,10));}throw Error('超时 '+document.body.textContent.slice(-160));};
const button=(text,root=document)=>[...root.querySelectorAll('button')].find(b=>b.textContent===text);
const account='c:a',other='c:b',room='group:qa',cfg={app:'wx',room:account};
const reply={messages:[{by:account,text:'月台上见。'}]};
let root,s,requests,response;
async function setHead(key){
  const story=await db.get('stories','book');
  story.headId=key;
  await db.put('stories',story);
  return P.openPhone('book');
}
beforeEach(async()=>{
  document.body.innerHTML='<div id="fixture"></div><div id="toast"></div>';root=document.getElementById('fixture');
  await db.delStory('book');
  await db.put('stories',{id:'book',title:'南站',protagonist:{name:'阿桐'},world:'站长的隐秘计划',headId:'chapter',cards:[
    {id:'a',name:'陆遥',publicProfile:'摄影师',initial:'个人病历',voice:'再见'},
    {id:'b',name:'方言',initial:'私下的秘密',guest:{title:'北站'}}
  ],memEvery:0,modules:{},localModules:[],packs:[]});
  const base={storyId:'book',role:'assistant',kind:'play',status:'done',parentId:null};
  await db.putMany('nodes',[{...base,id:'chapter',text:'# 站台\n\n车窗上起了水雾。'},
    {...base,id:'else',text:'另一条线的雷雨。'},{...base,id:'later',parentId:'chapter',text:'后文的春天。'}]);
  await db.put('connections',{id:'test',name:'模拟',format:'openai',model:'test',apiKey:'mock-test-secret',stream:false,baseUrl:'https://test.example/v1'});
  await db.kvSet('relay',{on:false});
  s=await P.openPhone('book');
  requests=[];response=JSON.stringify(reply);
  globalThis.fetch=async(url,init)=>{
    requests.push(JSON.parse(init.body));
    return Response.json({choices:[{message:{content:response},finish_reason:'stop'}],usage:{prompt_tokens:5,completion_tokens:6}});
  };
});

test('正文与手机双向联动，仅确认后带入，跳到兄弟分支或同章改写后隔离',async()=>{
  s=await P.sendMessage(s,'wx',account,'黑色车票');
  assert.equal(await P.phoneMaterial('book',s.path),'');
  const ids=s.events.map(e=>e.id);
  s=await P.syncPhone(s,ids,P.syncPreview(s,ids));
  assert.match(await P.phoneMaterial('book',s.path),/私聊 陆遥.*黑色车票/);
  assert.throws(()=>P.syncPhone(s,ids,'重复'),/已同步/);
  const stored=await db.get('nodes','chapter');
  assert.doesNotMatch(JSON.stringify(stored),/黑色车票/);
  s=await setHead('later');assert.equal(s.events.length,1);
  s=await P.sendMessage(s,'wx',account,'后来的消息');
  s=await setHead('chapter');assert.equal(s.events.length,1);
  s=await setHead('else');assert.equal(s.events.length,0);assert.equal(await P.phoneMaterial('book',s.path),'');
  await db.put('nodes',{...stored,text:'改写的章节'});s=await setHead('chapter');
  assert.equal(s.events.length,0);assert.equal(await P.phoneMaterial('book',s.path),'');
});

test('正文发出的实际请求带手机摘录，不发送未选私信；保留手机入口',async()=>{
  s=await P.sendMessage(s,'wx',account,'蓝色车票');
  s=await P.sendMessage(s,'wx',other,'禁止跨会话带入');
  s=await P.syncPhone(s,[s.events[0].id],'蓝色车票已交给陆遥');
  const dispose=await play.render(root,{id:'book'});
  try{
    assert.ok(button('手机'));
    response='# 来信\n\n汽笛响了。';root.querySelector('textarea').value='检票';
    button('发送').click();await wait(()=>requests.length&&!dispose.busy());
    assert.match(requests[0].messages[0].content,/蓝色车票已交给陆遥/);
    assert.doesNotMatch(JSON.stringify(requests[0]),/禁止跨会话带入/);
  }finally{dispose();}
});

test('私聊、群聊、公开平台、私密动态使用各自可见资料，引用仅限本会话',async()=>{
  s=await P.updatePhone(s,b=>b.groups.push({id:room,name:'站台',members:[account,other]}));
  s=await P.sendMessage(s,'wx',room,'群密码');
  s=await P.sendMessage(s,'wx',account,'车票',s.events[0].id);
  assert.equal(s.events[1].quote,undefined);
  s=await P.sendMessage(s,'wx',account,'明天用',s.events[1].id);
  const direct=mobilePrompt(s,cfg);
  assert.match(direct.task,/引用 阿桐：车票/);assert.match(direct.system,/车窗上起了水雾/);
  assert.doesNotMatch(direct.task+direct.system,/群密码|另一条线|后文的春天|私下的秘密/);
  const group=mobilePrompt(s,{app:'wx',room});
  assert.match(group.task,/群密码/);assert.doesNotMatch(group.task,/明天用/);
  s=await P.createPost(s,'moments','限定好友',{audience:[other]});
  const limited=mobilePrompt(s,{app:'moments',post:s.events.at(-1)});
  assert.deepEqual(limited.actors.map(c=>c.id),[other]);
  assert.doesNotMatch(mobilePrompt(s,{app:'moments'}).task,/限定好友/);
  s=await P.createPost(s,'moments','日记',{audience:[]});
  assert.throws(()=>mobilePrompt(s,{app:'moments',post:s.events.at(-1)}),/没有可参与/);
  for(const app of ['weibo','red']){
    const q=mobilePrompt(s,{app});assert.match(q.system,/摄影师/);
    assert.doesNotMatch(q.system+q.task,/车窗|隐秘计划|个人病历|日记|群密码|限定好友/);
  }
});

test('群聊按成员过滤说话人；隐藏联系人后无法请求该对话',async()=>{
  s=await P.updatePhone(s,b=>b.groups.push({id:room,name:'同车',members:[account,other]}));
  const req={app:'wx',room};
  response=JSON.stringify({messages:[{by:account,text:'等一等'},{by:other,text:'收到'},{by:'me',text:'替我发言'}]});
  s=await generateMobile(s,req);
  assert.deepEqual(P.thread(s,room).map(e=>e.by),[account,other]);
  s=await P.updatePhone(s,b=>b.contacts.push({id:account,hidden:true}));
  await assert.rejects(generateMobile(s,req),/隐藏/);assert.equal(requests.length,1);
});

test('双触发只请求一次，失败不留空会话，重写保留原记录',async()=>{
  response='坏 JSON';
  await assert.rejects(generateMobile(s,cfg),/格式/);assert.equal((await P.openPhone('book')).events.length,0);
  response=JSON.stringify(reply);
  const one=generateMobile(s,cfg);assert.equal(one,generateMobile(s,cfg));s=await one;
  assert.equal(requests.length,2);assert.equal(s.events.length,1);
  response='说明\n'+JSON.stringify({messages:[{by:account,text:'桥上见'}]});
  s=await generateMobile(s,{...cfg,regenerate:true});
  assert.equal(s.events.length,1);assert.equal(s.book.events.length,2);
  assert.equal(s.events[0].text,'桥上见');
});

test('请求取消、过程中切线、并行修改均不能覆盖现有手机',async()=>{
  const initial=s;
  s=await P.sendMessage(s,'wx',account,'早');
  await assert.rejects(P.sendMessage(initial,'wx',account,'冲突'),/已更新/);
  const ctrl=new AbortController();ctrl.abort();
  await assert.rejects(generateMobile(s,cfg,ctrl.signal));assert.equal(requests.length,0);
  const fetchOk=globalThis.fetch;
  globalThis.fetch=async(...args)=>{await setHead('else');return fetchOk(...args);};
  await assert.rejects(generateMobile(s,cfg),/更新/);
  s=await setHead('chapter');assert.deepEqual(s.events.map(x=>x.text),['早']);
});

test('广场与笔记支持话题、图槽、楼中楼、转发和各身份独立点赞收藏及私信',async()=>{
  const req={app:'weibo'};
  const scope=mobilePrompt(s,req);
  const events=parseMobile(s,req,scope,JSON.stringify({posts:[{name:'路人甲',text:'#南站# 下雨',pictures:['站台'],comments:[{by:account,text:'收到'}]}]}));
  s=await P.updatePhone(s,b=>b.events.push(...events));
  const pid=events[0].id,p=()=>s.events.find(x=>x.id===pid);
  assert.equal(p().pictures[0].caption,'站台');assert.deepEqual(P.topics(s,'weibo'),['#南站']);
  s=await P.respond(s,p(),'带伞',events[1].id);assert.equal(P.comments(s,p())[1].reply,events[1].id);
  s=await P.toggle(s,p());s=await P.toggle(s,p(),'star');
  s=await P.createPost(s,'weibo','出门',{repost:pid});
  s=await P.sendMessage(s,'weibo',account,'本名消息');
  s=await P.updatePhone(s,b=>{b.accounts.push({id:'mask',name:'云朵'});b.active='mask';});
  assert.equal(P.thread(s,account,'weibo').length,0);
  s=await P.sendMessage(s,'weibo',account,'马甲消息');
  assert.doesNotMatch(mobilePrompt(s,{app:'weibo',room:account}).task,/本名消息/);
  assert.equal(P.reactions(s,p(),'star').has('mask'),false);
  s=await P.toggle(s,p());assert.equal(P.reactions(s,p()).size,2);
  s=await P.toggle(s,p());assert.deepEqual([...P.reactions(s,p())],['me']);
  assert.equal(P.feed(s,'red').length,0);assert.equal(P.feed(s,'weibo')[0].repost,pid);
  assert.equal(s.contacts.length,2);
});

test('手机和单故事、全量备份往返，排除凭证，拒绝损坏存档',async()=>{
  s=await P.sendMessage(s,'wx',account,'模拟消息');
  await db.kvSet('phone.image.local',{token:'LOCAL-SECRET'});
  for(const data of [await exportStory('book'),await exportAll()]){
    assert.doesNotMatch(JSON.stringify(data),/LOCAL-SECRET|mock-test-secret/);
    await db.delStory('book');assert.equal(await db.kvGet('phone.v1.book',null),null);
    await importData(data);assert.equal((await P.openPhone('book')).events[0].text,'模拟消息');
    await assert.rejects(importData({...data,phones:[{}]}),/不完整/);
    assert.equal((await P.openPhone('book')).events.length,1);
  }
});

test('端到端页面操作，进入聊天、发消息、接收回复、勾选同步并发布朋友圈',async()=>{
  const dispose=await phone.render(root,{id:'book'});
  try{
    root.querySelector('.ph-line').click();
    const ta=root.querySelector('textarea');ta.value='明天见';ta.dispatchEvent(new Event('input'));
    button('发送').click();await wait(()=>root.textContent.includes('月台上见。'));
    assert.equal(requests.length,1);button('同步').click();
    document.querySelector('.mx-choice input').click();button('预览并整理').click();
    await wait(()=>button('确认同步'));button('确认同步').click();
    await wait(()=>!button('确认同步'));
    assert.match(await P.phoneMaterial('book',s.path),/月台上见/);
    button('‹').click();await wait(()=>button('朋友圈'));button('朋友圈').click();
    button('＋ 发布').click();document.querySelector('.sheet textarea').value='站台有雨';
    button('发布').click();await wait(()=>root.textContent.includes('站台有雨'));
    button('微博').click();assert.doesNotMatch(root.textContent,/站台有雨/);
  }finally{dispose();}
});

test('加密备份端到端提取手机数据，每次随机化，不含连接配置，篡改或错口令均不导入',async()=>{
  s=await P.sendMessage(s,'wx',account,'encrypted test note');
  const pass='仅测试使用的备份口令';
  const raw=await cloud.snapshot(pass);
  assert.equal(new TextDecoder().decode(raw).includes('encrypted test note'),false);
  const opened=await cloud.unseal(raw,pass);
  assert.equal(opened.phones[0].events[0].text,'encrypted test note');
  assert.equal('connections' in opened,false);
  assert.notDeepEqual(raw,await cloud.seal(opened,pass));
  await assert.rejects(cloud.unseal(raw,'incorrect password'),/未执行恢复/);
  raw[57]^=1;
  await assert.rejects(cloud.unseal(raw,pass),/未执行恢复/);
  await assert.rejects(cloud.seal(opened,'short'),/至少/);
  assert.equal((await P.openPhone('book')).events.length,1);
});

test('WebDAV 仅允许指定目录下新增加密文件，列表过滤外部链接并可下载',async()=>{
  const cfg={url:'https://test.example/folder',user:'QA',password:'示范',secret:'试用独立备份口令'};
  const file='moyu-20261219100000-012345abcdef.moyu';
  const bytes=await cloud.snapshot(cfg.secret);
  const seen=[];
  globalThis.fetch=async(url,init)=>{
    seen.push({url,...init});
    if(init.method==='PROPFIND')return new Response('<d:multistatus xmlns:d="DAV:"><d:href>/folder/'+file+'</d:href><d:href>https://evil.example/other.txt</d:href></d:multistatus>',{status:207});
    if(init.method==='GET')return new Response(bytes);
    return new Response('',{status:201});
  };
  assert.equal(await cloud.dav(cfg,'PUT',file,bytes),file);
  assert.equal(seen[0].headers['If-None-Match'],'*');assert.equal(seen[0].redirect,'error');
  assert.deepEqual(await cloud.dav(cfg,'PROPFIND'),[file]);
  assert.deepEqual(new Uint8Array(await cloud.dav(cfg,'GET',file)),bytes);
  assert.equal(seen[2].url,cfg.url+'/'+file);
  await assert.rejects(cloud.dav({...cfg,url:'http://test.example'},'GET',file));
  await assert.rejects(cloud.dav(cfg,'GET','../'+file));
  await assert.rejects(cloud.dav(cfg,'PUT',file,new Uint8Array(30)));
  assert.equal(seen.length,3);
});

test('配图两种格式分别使用对应尺寸字段，下载图片不转发模型凭证',async()=>{
  const proto=window.HTMLCanvasElement.prototype;
  const old=[globalThis.Image,proto.getContext,proto.toDataURL];
  const seen=[];
  try{
    globalThis.Image=class {set src(v){this.naturalWidth=400;this.naturalHeight=300;this.onload();}};
    proto.getContext=()=>({fillRect(){},drawImage(){}});
    proto.toDataURL=()=> 'data:image/jpeg;base64,/9j/AA==';
    globalThis.fetch=async(url,init)=>{
      seen.push({url,...init});
      if(url.startsWith('https://img.example/'))return new Response(new Blob(['sample'],{type:'image/png'}));
      return Response.json(JSON.parse(init.body).image_size?{images:[{url:'https://img.example/photo'}]}:{data:[{b64_json:'AQID'}]});
    };
    const cfg={url:'https://test.example/v1/images/generations',token:'test-secret',model:'test'};
    assert.match((await requestPicture(cfg,'画面描述')).data,/jpeg/);
    assert.deepEqual(JSON.parse(seen[0].body),{model:'test',prompt:'画面描述',size:'1024x1024'});
    await requestPicture({...cfg,provider:'silicon'},'画面描述');
    assert.equal(JSON.parse(seen[1].body).image_size,'1024x1024');
    assert.equal(seen[2].headers,undefined);assert.equal(seen[2].credentials,'omit');
    await assert.rejects(requestPicture({...cfg,url:'http://bad.example/'},'test'));
    assert.equal(seen.length,3);
  }finally{[globalThis.Image,proto.getContext,proto.toDataURL]=old;}
});

test('公开社区界面切换马甲，生成笔记，打开画廊和评论，关闭后不重复扣费',async()=>{
  const dispose=await phone.render(root,{id:'book'});
  try{
    button('小红书').click();button('切换马甲').click();
    await wait(()=>button('＋ 新建马甲'));button('＋ 新建马甲').click();
    await wait(()=>document.querySelector('.sheet input'));
    document.querySelector('.sheet input').value='小小云';
    button('保存').click();await wait(()=>root.textContent.includes('小小云'));
    response=JSON.stringify({posts:[{by:account,text:'列车上的一天',pictures:['车窗','站台'],comments:[{name:'山雀',text:'看见我了吗'}]}]});
    button('生成动态').click();await wait(()=>root.querySelector('.ph-tile'));
    assert.equal(requests.length,1);
    root.querySelector('.ph-tile').click();
    assert.equal(document.querySelectorAll('.sheet .ph-photo').length,2);
    assert.match(document.querySelector('.sheet').textContent,/看见我了吗/);
    button('收藏').click();await wait(()=>button('已收藏'));
    button('✕').click();button('我的收藏').click();
    assert.ok(root.querySelector('.ph-tile'));assert.equal(requests.length,1);
  }finally{dispose();}
});

test('没有联网操作时打开手机设置、配图与云备份不产生请求',async()=>{
  const dispose=await phone.render(root,{id:'book'});
  try{
    button('设置').click();await wait(()=>button('配图连接'));button('配图连接').click();
    await wait(()=>document.querySelector('.sheet input[type=url]'));
    document.querySelectorAll('.sheet-backdrop').forEach(e=>e.remove());
    cloud.cloudPanel();assert.ok(button('上传一份'));assert.equal(requests.length,0);
  }finally{dispose();}
});

test('旧版存档保留本机手机，导入无效章节时正文、手机、故事一起回滚',async()=>{
  s=await P.sendMessage(s,'wx',account,'保留它');
  const backup=await exportStory('book');
  const legacy={...backup};delete legacy.phones;
  await importData(legacy);
  assert.equal((await P.openPhone('book')).events.length,1);
  const broken={...backup,stories:[{...s.story,title:'错误版本'}],phones:[],nodes:[{storyId:'book'}]};
  await assert.rejects(importData(broken));
  const restored=await P.openPhone('book');
  assert.equal(restored.events.length,1);assert.equal(restored.story.title,'南站');assert.equal(restored.chapter,1);
});

test('已同步回复禁止重写，检查发生在请求前，公开平台隔离手填联系人私密资料',async()=>{
  s=await generateMobile(s,cfg);
  s=await P.syncPhone(s,[s.events[0].id],'约定站台见面');
  await assert.rejects(generateMobile(s,{...cfg,regenerate:true}),/已同步/);
  assert.equal(requests.length,1);
  s=await P.updatePhone(s,b=>b.contacts.push({id:'local:new',name:'灯笼',bio:'这是人物的私密关系'}));
  assert.doesNotMatch(mobilePrompt(s,{app:'red'}).system,/私密关系/);
  assert.match(mobilePrompt(s,{app:'wx',room:'local:new'}).system,/私密关系/);
});

test('切到手机再回正文保留同分支未发送草稿',async()=>{
  const dispose=await play.render(root,{id:'book'});
  root.querySelector('textarea').value='还在构思的台词';button('手机').click();dispose();
  root.replaceChildren();
  const again=await play.render(root,{id:'book'});
  assert.equal(root.querySelector('textarea').value,'还在构思的台词');again();
  assert.equal(requests.length,0);
});

test('后台生成能离开页面，任务取消不写迟到的 AI 消息，保留自己发出的内容',async()=>{
  const dispose=await phone.render(root,{id:'book'});
  try{
    let release,started=false,idle=0;
    const gate=new Promise(r=>{release=r;});
    const ok=globalThis.fetch;
    globalThis.fetch=async(...args)=>{started=true;await gate;return ok(...args);};
    root.querySelector('.ph-line').click();
    const ta=root.querySelector('textarea');ta.value='我已经到了';button('发送').click();
    assert.equal(dispose.busy(),true);
    dispose.onIdle(()=>idle++);
    await wait(()=>started);button('停止').click();release();
    await wait(()=>!dispose.busy());
    assert.equal(idle,1);
    assert.deepEqual((await P.openPhone('book')).events.map(e=>e.text),['我已经到了']);
  }finally{dispose();}
});

test('同一批消息在两个后续分支重写，各看本线版本，回到分叉前仍看原话',async()=>{
  s=await generateMobile(s,cfg);
  const old=s.events[0];
  await db.put('nodes',{...s.path[0],id:'other-future',parentId:'chapter',text:'另一场雨'});
  for(const [head,text] of [['later','往前走'],['other-future','在原地等']]){
    s=await setHead(head);
    assert.deepEqual(s.events.map(e=>e.id),[old.id]);
    response=JSON.stringify({messages:[{by:account,text}]});
    s=await generateMobile(s,{...cfg,regenerate:true});
    assert.deepEqual(s.events.map(e=>e.text),[text]);
  }
  assert.deepEqual((await setHead('later')).events.map(e=>e.text),['往前走']);
  assert.deepEqual((await setHead('chapter')).events.map(e=>e.text),[old.text]);
});

test('取消同步和改配图按断点生效，旧分支、兄弟分支和恢复后的正文读取一致',async()=>{
  s=await P.createPost(s,'red','河边',{pictures:[{caption:'原图'}]});
  const post=s.events[0];
  s=await P.syncPhone(s,[post.id],'共同记录');
  await db.put('nodes',{...s.path[0],id:'sibling',parentId:'chapter',text:'晚一点'});
  s=await setHead('later');
  s=await P.setPicture(s,s.events[0],0,{caption:'新图'});
  s=await P.unsyncPhone(s,s.links[0].id);
  assert.equal(s.links.length,0);assert.equal(await P.phoneMaterial('book',s.path),'');
  assert.equal(P.feed(s,'red')[0].pictures[0].caption,'新图');
  s=await P.syncPhone(s,[post.id],'新分支记录');
  const data=await exportStory('book');
  await db.delStory('book');
  assert.equal(await P.phoneMaterial('book',s.path),'');
  await importData(data);
  for(const head of ['chapter','sibling','later']){
    s=await setHead(head);
    assert.equal(s.links.length,1);
    assert.equal(P.feed(s,'red')[0].pictures[0].caption,head==='later'?'新图':'原图');
    const prompt=await P.phoneMaterial('book',s.path);
    assert.equal(prompt.includes('共同记录'),head!=='later');
    assert.equal(prompt.includes('新分支记录'),head==='later');
  }
});

test('正文正常读取只访问摘录索引，旧版无索引时仍可接档',async()=>{
  s=await P.sendMessage(s,'wx',account,'旧记录');
  s=await P.syncPhone(s,[s.events[0].id],'收到车票');
  const read=db.kvGet,keys=[];
  try{
    db.kvGet=async(k,f)=>{keys.push(k);return read(k,f);};
    assert.match(await P.phoneMaterial('book',s.path),/收到车票/);
    assert.deepEqual(keys,['phone.links.book']);
    await db.del('kv','phone.links.book');
    assert.match(await P.phoneMaterial('book',s.path),/收到车票/);
  }finally{db.kvGet=read;}
});

test('前台阅读不影响待生成任务或其他分支，后台到达的消息保持未读',async()=>{
  s=await generateMobile(s,cfg);
  const first=P.unreadMessages(s,account);
  assert.equal(first.length,1);
  await P.markSeen(s,first);
  s=await P.sendMessage(s,'wx',account,'我到了');
  assert.equal(P.unreadMessages(s,account).length,0);
  s=await setHead('later');
  s=await generateMobile(s,cfg);
  assert.equal(P.unreadMessages(s,account).length,1);
  s=await setHead('chapter');
  assert.equal(P.unreadMessages(s,account).length,0);
  s=await generateMobile(s,cfg);
  await P.markSeen(s,P.unreadMessages(s,account));
  s=await setHead('later');
  assert.equal(P.unreadMessages(s,account).length,1);
});

test('关闭图片后既不要求也不保存新图，旧图可恢复，关闭时禁止修改',async()=>{
  s=await P.createPost(s,'red','月台',{pictures:[{caption:'雨棚'}]});
  s=await P.updatePhone(s,b=>b.imageMode='off');
  for(const app of ['red','moments','weibo']){
    const req={app},scope=mobilePrompt(s,req);
    assert.match(scope.task,/纯文字/);
    assert.doesNotMatch(scope.task,/pictures|配图描述/);
    const rows=parseMobile(s,req,scope,JSON.stringify({posts:[{by:account,text:'站台',pictures:['画面']}] }));
    assert.deepEqual(rows[0].pictures,[]);
  }
  assert.throws(()=>P.setPicture(s,P.feed(s,'red')[0],0,{caption:'错误'}),/关闭/);
  assert.throws(()=>P.createPost(s,'moments','旧站',{pictures:[{caption:'雨'}]}),/关闭/);
  const dispose=await phone.render(root,{id:'book'});
  try{
    button('小红书').click();assert.ok(!root.querySelector('.ph-art'));
    button('＋ 发布').click();assert.ok(!button('添加照片'));button('✕').click();
    button('设置').click();await wait(()=>document.querySelector('[aria-label="本局图片"]'));
    const mode=document.querySelector('[aria-label="本局图片"]');
    assert.equal(mode.value,'off');mode.value='local';mode.onchange();assert.equal(button('配图连接').hidden,true);
    button('保存').click();await wait(()=>root.querySelector('.ph-art'));
    assert.equal(root.querySelector('.ph-art').textContent,'雨棚');
    root.querySelector('.ph-tile').click();document.querySelector('.ph-photo').click();
    assert.ok(button('本机照片'));assert.ok(!button('生成一张'));assert.ok(!button('配图连接'));
    assert.equal(requests.length,0);
    assert.equal(P.imageMode(await P.openPhone('book')),'local');
  }finally{dispose();}
});

test('独立配图连接不替换正文密钥，不进备份；切换模式不删除配置',async()=>{
  await db.del('kv','phone.image.local');
  const dispose=await phone.render(root,{id:'book'});
  try{
    button('设置').click();await wait(()=>button('配图连接'));button('配图连接').click();
    await wait(()=>document.querySelector('.sheet input[type=url]'));
    const panel=[...document.querySelectorAll('.sheet')].at(-1);
    panel.querySelector('[type=url]').value='https://pic.example/v1/images/generations';
    panel.querySelector('[type=password]').value='picture-test-only';
    panel.querySelector('input:not([type])').value='art-model';
    button('保存',panel).click();await wait(()=>!panel.isConnected);
    const mode=document.querySelector('[aria-label="本局图片"]');mode.value='off';mode.onchange();
    button('保存').click();await wait(()=>!mode.isConnected);
    assert.equal((await db.kvGet('phone.image.local')).token,'picture-test-only');
    assert.equal((await db.get('connections','test')).apiKey,'mock-test-secret');
    assert.doesNotMatch(JSON.stringify(await exportAll()),/picture-test-only|pic\.example/);
    assert.equal(requests.length,0);
  } finally{dispose();await db.del('kv','phone.image.local');}
});

test('让他们聊只追加群成员消息，不代玩家发言，不混入私聊，不自动同步',async()=>{
  s=await P.updatePhone(s,b=>b.groups.push({id:room,name:'同车',members:[account,other]}));
  s=await P.sendMessage(s,'wx',account,'私下商量');
  s=await P.updatePhone(s,b=>b.events.push(P.event(s,'wx',s.contacts[0],{kind:'msg',room,text:'车来了',batch:'first'})));
  assert.throws(()=>mobilePrompt(s,{...cfg,banter:true}),/群聊/);
  const req={app:'wx',room,banter:true};
  assert.throws(()=>parseMobile(s,req,mobilePrompt(s,req),JSON.stringify(reply)),/一人/);
  const dispose=await phone.render(root,{id:'book'});
  try{
    [...root.querySelectorAll('.ph-line')].find(e=>e.textContent.includes('同车')).click();
    response=JSON.stringify({messages:[{by:other,text:'还差两分钟'},{by:'me',text:'代替玩家'},{by:account,text:'等得及'}]});
    root.querySelector('textarea').value='草稿';
    root.querySelector('textarea').dispatchEvent(new Event('input'));
    button('让他们聊').click();await wait(()=>requests.length&&!dispose.busy());
    const sent=JSON.stringify(requests[0]);
    assert.match(sent,/让群成员彼此接话/);assert.doesNotMatch(sent,/私下商量|草稿/);
    s=await P.openPhone('book');
    assert.deepEqual(P.thread(s,room).map(e=>e.text),['车来了','还差两分钟','等得及']);
    assert.equal(root.querySelector('textarea').value,'草稿');
    assert.equal(await P.phoneMaterial('book',s.path),'');
  }finally{dispose();}
});

const J=await import('../js/views/journal.js');
test('旁观群拒绝玩家加入、引用与同步；没有真实会话和局外人串入',async()=>{
  s=await P.sendMessage(s,'wx',account,'我的私聊');
  s=await P.createGroup(s,'夜班',[account,other],true);
  const id=s.book.groups.at(-1).id;
  assert.throws(()=>P.sendMessage(s,'wx',id,'乱入'),/旁观群/);
  assert.throws(()=>P.createGroup(s,'外人',['me',other],true),/不同/);
  assert.throws(()=>mobilePrompt(s,{app:'wx',room:id}),/旁观/);
  response=JSON.stringify({messages:[{by:account,text:'私下计划'},{by:other,text:'晚一点'},{by:'me',text:'乱入'}]});
  s=await generateMobile(s,{app:'wx',room:id,banter:true});
  assert.doesNotMatch(JSON.stringify(requests[0]),/我的私聊|玩家账号/);
  const rows=P.thread(s,id);assert.equal(rows.length,2);
  assert.throws(()=>P.syncPhone(s,[rows[0].id],'私下计划'),/请选择/);
  assert.doesNotMatch(mobilePrompt(s,cfg).task,/私下计划/);
  const dispose=await phone.render(root,{id:'book'});
  try{
    assert.doesNotMatch(root.textContent,/夜班|晚一点/);
    button('旁观群').click();root.querySelector('.ph-line').click();
    assert.ok(button('继续旁观'));assert.ok(!button('同步'));assert.ok(!root.querySelector('textarea'));
    button('‹').click();button('同步').click();await wait(()=>document.querySelector('.sheet'));
    assert.doesNotMatch(document.querySelector('.sheet').textContent,/私下计划|晚一点/);
  }finally{dispose();}
  s=await setHead('else');assert.equal(P.availableGroups(s).length,0);
  assert.throws(()=>P.people(s,id),/缺失/);
});

test('初见模式不发送私密角色档、世界和私聊，切换自定义及原关系时分别恢复记录',async()=>{
  s=await P.sendMessage(s,'wx',account,'已经订婚');
  s=await P.setRelationship(s,account,'stranger');
  assert.equal(P.thread(s,account).length,0);
  const stranger=mobilePrompt(s,cfg);
  assert.match(stranger.system,/陌生人模式/);assert.match(stranger.system,/摄影师/);
  assert.doesNotMatch(stranger.system+stranger.task,/病历|已经订婚|隐秘计划|车窗/);
  s=await P.sendMessage(s,'wx',account,'初见',s.events[0].id);
  assert.equal(s.events.at(-1).quote,undefined);
  assert.throws(()=>P.syncPreview(s,[s.events.at(-1).id]),/请选择/);
  s=await P.setRelationship(s,account,'custom','合租室友');
  assert.match(mobilePrompt(s,cfg).system,/合租室友/);assert.equal(P.thread(s,account).length,0);
  s=await P.sendMessage(s,'wx',account,'交房租');
  s=await P.setRelationship(s,account,'story');
  assert.deepEqual(P.thread(s,account).map(e=>e.text),['已经订婚']);
  s=await P.setRelationship(s,account,'stranger');
  assert.deepEqual(P.thread(s,account).map(e=>e.text),['初见']);
  s=await setHead('else');assert.equal(P.relationship(s,account).mode,'story');
});

test('论坛只用公开设定，发帖回帖、楼层引用和马甲独立，匿名同步不泄露角色身份',async()=>{
  s=await P.sendMessage(s,'wx',account,'私下商量');
  s=await P.setForumBrief(s,'北门即将改建');
  response=JSON.stringify({posts:[{by:'u0',title:'北门还开吗',text:'几点关门？',comments:[{name:'游客',text:'九点'},{by:'u1',reply:1,text:'多谢'},{name:'匿名旅人',text:'冒名'}]}]});
  s=await generateMobile(s,{app:'forum'});
  assert.doesNotMatch(JSON.stringify(requests),/方言|陆遥|阿桐|病历|私下商量|隐秘计划|车窗/);
  assert.match(JSON.stringify(requests),/北门即将改建/);
  const current=()=>P.feed(s,'forum')[0];
  const list=()=>P.comments(s,current());
  assert.equal(list().length,2);assert.equal(list()[1].reply,list()[0].id);
  assert.equal(current().name,P.forumName(account));
  s=await P.respond(s,current(),'问一下',list()[0].id);assert.equal(list().at(-1).name,'匿名旅人');
  s=await P.updatePhone(s,b=>{b.accounts.push({id:'mask:m',name:'小云'});b.active='mask:m';});
  s=await P.respond(s,current(),'谢谢');assert.equal(list().at(-1).name,'小云');
  response=JSON.stringify({comments:[{by:'u0',reply:4,text:'已解决'}]});
  s=await generateMobile(s,{app:'forum',post:current()});
  assert.equal(list().at(-1).reply,list()[3].id);
  const ids=[current().id,list().at(-1).id],preview=P.syncPreview(s,ids);
  assert.doesNotMatch(preview,/陆遥|阿桐|方言/);assert.match(preview,/未经证实/);
  assert.equal(await P.phoneMaterial('book',s.path),'');
  s=await P.startTopic(s,'问路','车站怎么走');assert.equal(current().name,'小云');
  s=await setHead('else');assert.equal(P.feed(s,'forum').length,0);assert.equal(P.forumBrief(s),'');
});

test('手账按角色与断点分页，恢复备份后仍在，不进入其他人的提示词或剧情同步',async()=>{
  s=await P.sendMessage(s,'wx',account,'私聊秘密');
  response=JSON.stringify({moment:'北门',thought:'内心独白',care:'忘带伞',careLevel:72,sincerityLevel:200});
  s=await J.writeJournal(s,account);
  const first=J.journalPages(s,account)[0];
  assert.equal(first.page.careLevel,72);assert.equal(first.page.sincerityLevel,undefined);
  assert.doesNotMatch(JSON.stringify(requests[0]),/私聊秘密|私下的秘密/);
  assert.throws(()=>P.syncPreview(s,[first.id]),/请选择/);
  assert.doesNotMatch(JSON.stringify(J.journalPrompt(s,other)),/内心独白/);
  assert.doesNotMatch(JSON.stringify(mobilePrompt(s,cfg)),/内心独白/);
  s=await setHead('later');
  response=JSON.stringify({moment:'东门',thought:'第二页'});
  s=await J.writeJournal(s,account);
  const saved=await exportStory('book');
  s=await setHead('chapter');assert.equal(J.journalPages(s,account).length,1);
  s=await setHead('else');assert.equal(J.journalPages(s,account).length,0);
  await importData(saved);s=await P.openPhone('book');
  assert.equal(J.journalPages(s,account).length,2);
  assert.equal(await P.phoneMaterial('book',s.path),'');
  await J.showJournal('book',s.story.cards[0]);assert.match(document.body.textContent,/第二页/);
  button('前一页').click();assert.match(document.body.textContent,/内心独白/);
  response='{}';await assert.rejects(J.writeJournal(s,account),/不完整/);
});

test('论坛界面可发帖、生成回复、回到列表后搜索楼层',async()=>{
  const dispose=await phone.render(root,{id:'book'});
  try{
    button('论坛').click();button('＋ 发帖').click();
    document.querySelector('.sheet input').value='求助';
    document.querySelector('.sheet textarea').value='有人吗';
    button('发表').click();await wait(()=>button('继续盖楼'));
    response=JSON.stringify({comments:[{name:'游客',text:'在北门等你'}]});
    button('继续盖楼').click();await wait(()=>root.querySelector('.forum-floor'));
    button('全部话题').click();root.querySelector('input').value='北门';button('搜索').click();
    assert.equal(root.querySelectorAll('.forum-topic').length,1);
    root.querySelector('.forum-topic').click();button('回复').click();
    document.querySelector('.sheet textarea').value='好';button('确定').click();
    await wait(()=>root.querySelector('.ph-quote'));assert.match(root.textContent,/回复 1 楼/);
  }finally{dispose();}
});
