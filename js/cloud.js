// 用户自选的 WebDAV 目录。远端只追加独立的加密文件，不上传连接配置或客户端密钥。
import { exportAll,importData } from './db.js';
import { el,sheet,toast,saveFile,pickRawFile } from './util.js';

const encode=text=>new TextEncoder().encode(text);
const decode=bytes=>new TextDecoder().decode(bytes);
const magic=encode('MOYU0001');
const maxSize=128*1024*1024;
async function derive(password,salt) {
  if(password.length<8) throw Error('备份口令至少 8 个字符');
  const material=await crypto.subtle.importKey('raw',encode(password),'PBKDF2',false,['deriveKey']);
  return crypto.subtle.deriveKey({name:'PBKDF2',salt,iterations:600000,hash:'SHA-256'},material,
    {name:'AES-GCM',length:256},false,['encrypt','decrypt']);
}
export async function seal(data,password) {
  const salt=crypto.getRandomValues(new Uint8Array(16)),iv=crypto.getRandomValues(new Uint8Array(12));
  const bytes=encode(JSON.stringify(data));
  if(bytes.length+52>maxSize)throw Error('加密备份限 128 MB，请先导出本地备份');
  const key=await derive(password,salt);
  const buf=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:magic},key,bytes);
  const blob=new Uint8Array(36+buf.byteLength);
  blob.set(magic);blob.set(salt,8);blob.set(iv,24);blob.set(new Uint8Array(buf),36);
  return blob;
}
export async function unseal(input,password) {
  const bytes=new Uint8Array(input);
  if(bytes.length>maxSize||bytes.length<52||magic.some((b,i)=>bytes[i]!==b)) throw Error('备份格式或大小有误');
  const key=await derive(password,bytes.slice(8,24));
  let data;
  try{
    const clear=await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes.slice(24,36),additionalData:magic},key,bytes.slice(36));
    data=JSON.parse(decode(clear));
  }catch{throw Error('口令不符或备份已损坏，未执行恢复');}
  if(data?.app!=='moyu'||![1,2].includes(data.schema)||!Array.isArray(data.stories)||!Array.isArray(data.nodes))throw Error('不支持的备份版本');
  return data;
}
export async function snapshot(password) {
  const data=await exportAll();
  delete data.connections;
  return seal(data,password);
}
const validName=/^moyu-\d{14}-[a-f0-9]{12}\.moyu$/;
function filename(){
  const tag=Array.from(crypto.getRandomValues(new Uint8Array(6)),b=>b.toString(16).padStart(2,'0')).join('');
  return 'moyu-'+new Date().toISOString().slice(0,19).replace(/\D/g,'')+'-'+tag+'.moyu';
}
export async function dav(cfg,method,file='',bytes) {
  const url=new URL(cfg.url);
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash)throw Error('请填写 HTTPS 目录，账号和密码单独填');
  if(!['PUT','GET','PROPFIND'].includes(method)||(method==='PROPFIND'?file:!validName.test(file)))throw Error('备份文件名无效');
  if(!url.pathname.endsWith('/'))url.pathname+='/';
  const headers={};
  if(cfg.user)headers.Authorization='Basic '+btoa(String.fromCharCode(...encode(cfg.user+':'+cfg.password)));
  if(method==='PUT'){
    if(!(bytes instanceof Uint8Array)||!magic.every((b,i)=>bytes[i]===b))throw Error('只接受已加密备份');
    headers['If-None-Match']='*';headers['Content-Type']='application/octet-stream';
  }
  if(method==='PROPFIND')headers.Depth='1';
  const res=await fetch(url.href+file,{method,headers,body:method==='PUT'?bytes:undefined,redirect:'error',credentials:'omit',
    referrerPolicy:'no-referrer',cache:'no-store',signal:AbortSignal.timeout(120000)});
  if(!res.ok)throw Error('WebDAV 请求失败（HTTP '+res.status+'）');
  if(method==='PUT')return file;
  if(Number(res.headers.get('content-length'))>maxSize)throw Error('备份过大');
  if(method==='GET')return res.arrayBuffer();
  const xml=new DOMParser().parseFromString(await res.text(),'application/xml');
  if(xml.querySelector('parsererror'))throw Error('目录读取失败，可直接填写文件名');
  const names=[...xml.getElementsByTagNameNS('*','href')].map(n=>n.textContent.split('/').pop()).filter(n=>validName.test(n));
  return [...new Set(names)].sort().reverse();
}
let session=null,timer=null,running=false;
function stop(){clearInterval(timer);session=null;timer=null;}
async function upload(cfg){
  if(running)throw Error('正在上传，请稍候');
  running=true;
  try{
    const file=await dav(cfg,'PUT',filename(),await snapshot(cfg.secret));
    return file;
  }finally{running=false;}
}
function start(cfg){
  stop();session=cfg;
  timer=setInterval(async()=>{
    if(document.visibilityState!=='visible'||running)return;
    try{await upload(cfg);toast('已完成加密云备份');}
    catch{stop();toast('云备份失败，自动上传已暂停',5000);}
  },3600000);
}
export function cloudPanel(){
  const s=sheet({title:'加密备份'});
  const field=(name,input)=>el('div',{class:'field'},el('label',{},name),input);
  const input=(type,placeholder)=>el('input',{type,placeholder,autocomplete:'off'});
  const url=input('url','https://…/moyu/'),user=input('text','WebDAV 用户名'),password=input('password','WebDAV 应用密码');
  const secret=input('password','独立口令，至少 8 个字符'),name=input('text','列出后选择，或填入 .moyu 文件名');
  const cfg=()=>({url:url.value.trim(),user:user.value.trim(),password:password.value,secret:secret.value});
  const status=el('div',{class:'hint',role:'status',text:session?'每小时备份已开启，限当前页面在前台时运行。':'未开启自动备份。'});
  const list=el('div');
  let busy=false;
  function action(title,fn) {
    return el('button',{class:'btn small',onclick:async()=>{
      if(busy)return;
      busy=true;status.textContent='处理中…';
      try{status.textContent=await fn()||'已取消';}
      catch(e){status.textContent=e instanceof TypeError?'请检查 HTTPS 地址、网络和跨域配置。':e.message;}
      finally{busy=false;}
    }},title);
  }
  async function restore(bytes) {
    const data=await unseal(bytes,secret.value);
    const note=new Date(data.exportedAt).toLocaleString()+' · '+data.stories.length+' 个故事，'+(data.discussions||[]).length+' 个讨论，'+(data.phones||[]).length+' 部手机';
    if(!confirm(note+'\n同 ID 故事和手机会被覆盖，番外按编号合并，已有讨论与笔记保留。请先停止所有生成并保存当前备份。确认恢复？'))return;
    stop();delete data.connections;
    const r=await importData(data);
    if(data.prefs)await (await import('./state.js')).loadPrefs();
    return '已恢复 '+r.stories+' 个故事，请重新进入故事。'+(r.discussionsError||'');
  }
  const save=async automatic=>{
    const settings=cfg();
    const host=new URL(settings.url).host;
    if(!confirm('将不含连接配置的完整加密备份上传至 '+host+(automatic?'，并在本页处于前台时每小时新增一份。刷新或关闭页面后停止。':'。')))return;
    const file=await upload(settings);
    if(automatic)start(settings);
    name.value=file;
    return (automatic?'已开启每小时备份。':'')+'上传成功 · '+file;
  };
  s.body.append(el('div',{class:'hint'},'口令不写入备份，遗忘后无法恢复。备份含剧情、手机、图片、讨论和笔记，不含连接配置。'),
    field('备份口令',secret),
    el('div',{class:'ph-tools'},action('保存加密文件',async()=>{
      const bytes=await snapshot(secret.value);
      return await saveFile(filename(),bytes,'application/octet-stream')?'已交给系统保存':'';
    }),action('打开加密文件',async()=>{
      const file=await pickRawFile('.moyu');if(!file)return;
      if(file.size>maxSize)throw Error('备份过大');
      return restore(await file.arrayBuffer());
    })),
    field('已有的 WebDAV 目录',url),field('账号',user),field('应用密码',password),
    el('div',{class:'hint'},'目录须支持浏览器跨域读写。每次新增文件，不自动清理。自动备份期间凭证只在本页内存中使用。'),
    el('div',{class:'ph-tools'},action('上传一份',()=>save(false)),action('开启每小时备份',()=>save(true)),action('停止自动备份',()=>{stop();return '已停止自动备份';})),
    field('恢复文件名',name),el('div',{class:'ph-tools'},action('列出备份',async()=>{
      const files=await dav(cfg(),'PROPFIND');
      list.replaceChildren(...files.map(file=>el('button',{class:'btn block small',onclick:()=>{name.value=file;}},file)));
      return files.length+' 份备份';
    }),action('下载并预览恢复',async()=>restore(await dav(cfg(),'GET',name.value.trim())))),list);
  s.foot.append(status);
}
