import { db } from '../db.js';
import { el,sheet,toast,pickRawFile } from '../util.js';
import { compressPhoto,validPhoto } from '../vision.js';
import { recordUsage } from '../cost.js';

const key='phone.image.local';
const field=(label,input)=>el('div',{class:'field'},el('label',{},label),input);
function https(value) {
  const url=new URL(value);
  if(url.protocol!=='https:'||url.username||url.password||url.hash) throw Error('请输入没有内嵌凭证的 HTTPS 地址');
  return url;
}
export async function imageSettings(){
  const cfg=await db.kvGet(key,{});
  const s=sheet({title:'配图连接 · 独立生图 API'});
  const provider=el('select',{},el('option',{value:'openai'},'OpenAI 兼容'),el('option',{value:'silicon'},'硅基流动兼容'));
  provider.value=cfg.provider||'openai';
  const url=el('input',{type:'url',value:cfg.url,placeholder:'https://…/v1/images/generations'});
  const token=el('input',{type:'password',autocomplete:'off',value:cfg.token});
  const model=el('input',{value:cfg.model,placeholder:'使用服务商提供的模型名'});
  const status=el('div',{class:'hint'},'本机各故事共用这套生图连接，密钥不随备份导出。生成一张方图可能产生费用。');
  s.body.append(field('接口格式',provider),field('完整生图地址',url),field('模型',model),field('API 密钥',token),status);
  s.foot.append(el('button',{class:'btn',onclick:async()=>{await db.del('kv',key);s.close();}},'清除'),
    el('button',{class:'btn primary',onclick:async()=>{
      try{
        const endpoint=https(url.value.trim());
        if(endpoint.search||!token.value.trim()||!model.value.trim())throw Error('请填写地址、模型和密钥，地址不要带查询参数');
        await db.kvSet(key,{provider:provider.value,url:endpoint.href,model:model.value.trim(),token:token.value.trim()});s.close();
      }catch(e){status.textContent=e.message;}
    }},'保存'));
}
export async function requestPicture(cfg,prompt,signal){
  const url=https(cfg.url);
  if(url.search||!cfg.model||!cfg.token||!prompt.trim()) throw Error('请检查配图设置与描述');
  const body={model:cfg.model,prompt:prompt.trim(),[cfg.provider==='silicon'?'image_size':'size']:'1024x1024'};
  const options={redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',signal};
  const res=await fetch(url.href,{...options,method:'POST',headers:{Authorization:'Bearer '+cfg.token,'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(!res.ok)throw Error('配图请求失败（HTTP '+res.status+'）');
  const data=await res.json();
  const pic=data.data?.[0]||data.images?.[0];
  let blob;
  if(typeof pic?.b64_json==='string'){
    if(pic.b64_json.length>30000000||!/^[A-Za-z0-9+/]+={0,2}$/.test(pic.b64_json))throw Error('返回图片无效');
    const raw=atob(pic.b64_json);
    blob=new Blob([Uint8Array.from(raw,x=>x.charCodeAt(0))],{type:'image/png'});
  } else if(pic?.url){
    const file=await fetch(https(pic.url).href,options);
    if(!file.ok||Number(file.headers.get('content-length'))>25000000)throw Error('图片下载失败或过大');
    blob=await file.blob();
  } else throw Error('接口未返回图片');
  signal?.throwIfAborted();
  return compressPhoto(blob);
}
export function pictureEditor(pic,save,storyId,mode) {
  if(mode==='off')return;
  const manual=mode==='manual';
  let ctrl=null,closed=false;
  const s=sheet({title:'查看与编辑配图',onClose:()=>{closed=true;ctrl?.abort();}});
  const ta=el('textarea',{rows:4,maxlength:1000});ta.value=pic.caption||'';
  const preview=el('div'),status=el('div',{class:'hint'},(manual?'生图只发送描述文字。':'本局仅使用本机照片。')+'确认采用后，压缩图随故事备份。');
  let result=pic;
  function show(){preview.replaceChildren(...(validPhoto(result)?[el('img',{src:result.data,class:'mx-preview',alt:'配图预览'})]:[]));}
  show();
  const generate=el('button',{class:'btn small',onclick:async()=>{
    if(!manual||closed)return;
    if(ctrl){ctrl.abort();return;}
    const cfg=await db.kvGet(key,null);
    if(closed||ctrl)return;
    if(!cfg)return imageSettings();
    if(!ta.value.trim())return toast('请填写画面描述');
    if(!confirm('向 '+https(cfg.url).host+' 发送描述并生成一张图？可能产生费用。'))return;
    ctrl=new AbortController();generate.textContent='停止';accept.disabled=local.disabled=true;
    const timer=setTimeout(()=>ctrl?.abort(),180000);
    try{
      const image=await requestPicture(cfg,ta.value,ctrl.signal);
      await recordUsage({kind:'手机配图',storyId,model:cfg.model});
      if(closed||ctrl.signal.aborted)return;
      result=image;show();status.textContent='点采用保存图片。';
    }catch(e){status.textContent=ctrl.signal.aborted?'生成已停止':'配图失败，请检查模型、额度和跨域访问。';}
    finally{clearTimeout(timer);ctrl=null;accept.disabled=local.disabled=false;generate.textContent='生成一张';}
  }},'生成一张');
  const local=el('button',{class:'btn small',onclick:async()=>{
    const f=await pickRawFile('image/*');if(!f)return;
    try {result=await compressPhoto(f);show();}catch(e){status.textContent=e.message;}
  }},'本机照片');
  const accept=el('button',{class:'btn primary',onclick:async()=>{
    try{await save({...result,caption:ta.value.trim()});s.close();}catch(e){status.textContent=e.message;}
  }},'采用');
  s.body.append(preview,field('画面描述',ta),status,el('div',{class:'ph-tools'},local,manual?generate:null,manual?el('button',{class:'chip',onclick:()=>imageSettings()},'配图连接'):null));
  s.foot.append(accept);
}
