import { el } from './util.js';

export const pocketTemplate = {
  id:'pocket-v1', name:'角色的手机', scope:'char', layout:'',
  text:[
    '给视角角色写一部可以翻阅的私人手机。记录之间埋一个只有对照时间和细节才发现的故事。只展示机主可能接触到的内容，独立生活也占一部分。读者翻阅不等于主角看过。草稿始终未发送。非现代题材使用平行世界。',
    '标题单独一行，以 # 开头。其余全部按下列格式分组，标题须独占一行。可多次出现同一分类。时间和内容自行创作，不要照抄字段名。',
    '【聊天】联系人或群名 | 时间', '每条消息单独一行，用 我｜消息 或 姓名｜消息。写两段不同的会话，至少一段与主角无关。',
    '【搜索】搜索记录 | 时间','一行一条完整搜索词。',
    '【备忘录】标题 | 时间','写机主真正会记下的琐事，保留用词习惯。',
    '【相册】照片名 | 时间','用几句文字写镜头里看得到的细节，禁止图片链接。',
    '【草稿】收件人 | 时间','只写没有发出的原话。避免旁白、心理分析与结语。'
  ].join('\n')
};

const sections = ['聊天','搜索','备忘录','相册','草稿'];
export function pocketEntries(raw) {
  const entries = [];
  let item;
  for (const line of raw.split(/\r?\n/)) {
    const m = line.trim().replace(/^#+\s+/, '').replace(/\*\*/g,'').match(/^【(聊天|搜索|备忘录|相册|草稿)】\s*(.*)$/);
    if (m) {
      const [title,time] = m[2].split(/[｜|]/).map(s=>s.trim());
      item = { type:m[1], title:title || m[1], time:time || '', lines:[] };
      entries.push(item);
    } else if (item && line.trim() && line.trim() !== '【/】') item.lines.push(line.trim());
  }
  return entries.filter(x=>x.lines.length);
}

const symbols = ['M','S','N','P','D'];
export function renderPocket(raw, owner) {
  const records = pocketEntries(raw);
  const root = el('section',{class:'pocket','aria-label':owner+'的手机'});
  if (!records.length) return el('div',{class:'extra-raw',text:raw});
  const header = el('header',{},el('span',{},'私人记录'),el('span',{},owner+' 的手机'));
  const body = el('div',{class:'pk-body'});
  root.append(header, body);
  function index() {
    body.replaceChildren();
    for (const type of sections) {
      const items = records.filter(r=>r.type===type);
      if (!items.length) continue;
      const group=el('div',{class:'pk-group'},el('div',{class:'pk-label'},type));
      for (const item of items) {
        const row = el('button',{type:'button',class:'pk-row',onclick:()=>open(item,row)},
          el('span',{class:'pk-letter'},symbols[sections.indexOf(type)]),
          el('span',{class:'pk-name'},item.title),el('time',{},item.time),el('span',{'aria-hidden':true},'›'));
        group.append(row);
      }
      body.append(group);
    }
  }
  function open(item, row) {
    const position = [...body.querySelectorAll('button')].indexOf(row);
    const back = el('button',{type:'button',class:'pk-back',onclick:()=>{
      index();
      body.querySelectorAll('button')[position]?.focus({preventScroll:true});
    }},'‹  所有记录');
    const detail = el('div',{class:'pk-detail'});
    body.replaceChildren(back,el('div',{class:'pk-title'},item.title),
      el('div',{class:'pk-label'},item.type==='草稿'?'未发送 · '+item.time:item.type+' · '+item.time),detail);
    for (const line of item.lines) {
      const message = item.type==='聊天' && line.match(/^([^｜|]{1,25})[｜|](.+)$/);
      if (message) {
        const me = ['我',owner].includes(message[1].trim());
        detail.append(el('div',{class:me?'pk-msg pk-me':'pk-msg'},
          me?null:el('small',{},message[1]),message[2].trim()));
      } else detail.append(el('div',{class:item.type==='搜索'?'pk-query':'pk-line'},line));
    }
    back.focus({preventScroll:true});
    root.scrollIntoView?.({block:'nearest'});
  }
  index();
  return root;
}
