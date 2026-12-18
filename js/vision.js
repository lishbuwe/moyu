// 本机重编码后只携带内嵌 JPEG，不读取远程链接。
import { uid } from './util.js';
export const MAX_IMAGES=4;
export function validPhoto(photo) {
  return typeof photo?.data==='string' && photo.data.length<=350000 &&
    /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(photo.data);
}
export async function compressPhoto(file) {
  if (!file?.size || file.size>25000000 || !/^image\/(jpeg|jpg|png|webp|heic|heif|gif|avif)$/i.test(file.type))
    throw Error('请选择 25 MB 以内的照片或截图');
  const url=URL.createObjectURL(file), canvas=document.createElement('canvas');
  try {
    const img=new Image();
    await new Promise((ok,fail)=>{
      img.onload=ok;
      img.onerror=()=>fail(Error('浏览器读不了这张图，请改用 JPEG 或 PNG'));
      img.src=url;
    });
    const w=img.naturalWidth,h=img.naturalHeight;
    if (!w || !h || w*h>64000000) throw Error('图片尺寸异常，请先裁剪');
    for (const edge of [1600,1280,960,720]) {
      const ratio=Math.min(1,edge/Math.max(w,h));
      canvas.width=Math.max(1,Math.round(w*ratio));canvas.height=Math.max(1,Math.round(h*ratio));
      const ctx=canvas.getContext('2d');
      if(!ctx) throw Error('暂时无法压缩图片');
      ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.drawImage(img,0,0,canvas.width,canvas.height);
      for(const quality of [.85,.68]) {
        const data=canvas.toDataURL('image/jpeg',quality);
        if(validPhoto({data})) return {id:uid(),data};
      }
    }
    throw Error('图片仍然过大，请裁剪后再试');
  } finally { canvas.width=canvas.height=0;URL.revokeObjectURL(url); }
}
export function multimodal(text,images) {
  if (!images?.length) return text;
  if (!Array.isArray(images) || images.length>MAX_IMAGES || !images.every(validPhoto))
    throw Error('图片格式不正确或超过 4 张，请移除后重新选择');
  return [{type:'text',text},...images.map(p=>({type:'image',data:p.data}))];
}
export const blocks=content=>Array.isArray(content)?content:[{type:'text',text:content}];
export function encodeBlocks(content,format) {
  if(format!=='gemini' && !Array.isArray(content)) return content;
  return blocks(content).map(p=>{
    if(p.type==='text') return format==='gemini'?{text:p.text}:p;
    const data=p.data.split(',')[1];
    if (format==='gemini') return {inlineData:{mimeType:'image/jpeg',data}};
    if (format==='anthropic') return {type:'image',source:{type:'base64',media_type:'image/jpeg',data}};
    return {type:'image_url',image_url:{url:p.data}};
  });
}
