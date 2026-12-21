// 墨游 · 故事列表

import { db, exportStory } from '../db.js';
import { importBackup } from './backup-import.js';
import { APP_VERSION, el, ago, menu, promptText, saveFile, toast, uid } from '../util.js';
import { getConnections, go, getCurrentStory, setCurrentStory } from '../state.js';
import { openExportDialog } from '../exporter.js';
import { openStoryEditor } from './story-edit.js';

const COPY_SETTINGS = [
  'world', 'opening', 'rules', 'protagonist', 'cards', 'localModules', 'packs',
  'modules', 'manualOn', 'stylePreset', 'styleSelections', 'options', 'danmu',
  'connectionId', 'memConnId', 'memEvery', 'memEveryExplicit', 'memoryMode', 'recentChapters', 'schema',
];

function restartCopy(source, title) {
  const settings = structuredClone(Object.fromEntries(
    COPY_SETTINGS.filter(key => Object.hasOwn(source, key)).map(key => [key, source[key]]),
  ));
  if (settings.protagonist) {
    delete settings.protagonist.stateEntries;
    delete settings.protagonist.updateUndo;
  }
  for (const card of settings.cards || []) {
    if (card.auto) {
      // Retain the character's description while clearing state from the old run.
      delete card.auto;
      delete card.now;
      delete card.relation;
      delete card.arc;
      delete card.brief;
    }
  }
  const now = Date.now();
  return { ...settings, id: uid(), title, headId: null, chapters: 0, createdAt: now, updatedAt: now };
}

export async function render(root) {
  let copying = false;
  const [stories, conns] = await Promise.all([db.all('stories'), getConnections()]);
  stories.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  const list = el('div');
  const wrap = el('div', { class: 'wrap' });

  async function duplicate(s) {
    if (copying) return;
    copying = true;
    try {
      const defaultTitle = (s.title || '未命名故事') + '（重开）';
      const title = await promptText({
        title: '复制故事并重新开局', value: defaultTitle, multiline: false, okText: '复制并重开',
        hint: '保留设定、角色卡和开场。章节、前情、番外与讨论留在原故事。',
      });
      if (title === null) return;
      const source = await db.get('stories', s.id);
      if (!source) { toast('原故事已不存在'); return; }
      const copy = restartCopy(source, title.trim() || defaultTitle);
      await db.put('stories', copy);
      toast('已复制设定，可以开始新故事');
      go('play/' + encodeURIComponent(copy.id));
    } finally {
      copying = false;
    }
  }

  const beta = document.documentElement.dataset.channel === 'beta';
  const missing = conns.filter(c=>!c.apiKey?.trim());
  if (beta && (!stories.length || !conns.length || missing.length)) {
    const initial = !stories.length;
    const subtitle = !conns.length ? '连接自己的模型' : missing.length ? '补填连接密钥' : '接着原来的故事玩';
    const note = !conns.length ? '使用你设置的 API，生成会产生实际用量。' :
      missing.length ? '有 '+missing.length+' 个连接尚未填密钥。请在「编辑 / 测试」里核对地址并补填。' :
      '已设置连接。你可以导入旧故事，也可以从新故事开始。';
    const card = el('div',{class:'card beta-intro'},
      el('strong',{text:subtitle}), el('div',{class:'hint',text:note}),
      el('div',{class:'row',style:{marginTop:'12px'}},
        initial ? el('button',{class:'btn small primary',onclick:async()=>{
          const r = await importBackup();
          if (r && root.isConnected) go(r.connections ? 'settings/connections' : '');
        }},'导入正式版备份') : null,
        el('button',{class:'btn small'+(initial ? '' : ' primary'),onclick:()=>go(conns.length?'settings/connections':'settings/new')},
          conns.length ? '管理连接' : '添加 API 连接')),
      initial ? el('div',{class:'hint',text:'正式版「设置 → 备份 → 导出全部」可取得 JSON 文件。导入的是副本，测试进度单独保存在当前浏览器。'}) : null);
    wrap.append(card);
  } else if (!conns.length) {
    wrap.append(el('div', { class: 'card notice' },
      el('div', { style: { fontWeight: '600', marginBottom: '6px' } }, '第一步：添加一个 API 连接'),
      el('div', { class: 'hint', style: { marginTop: 0 } }, '填好接口地址、密钥和模型名，测试通过就能开始玩。'),
      el('div', { class: 'row', style: { marginTop: '10px' } },
        el('button', { class: 'btn primary small', onclick: () => go('settings/new') }, '去添加'))
    ));
  }

  wrap.append(
    el('button', {
      class: 'btn primary block', style: { margin: '4px 0 16px' },
      onclick: async () => {
        const s = await openStoryEditor(null);
        if (s) go('play/' + encodeURIComponent(s.id));
      },
    }, '＋ 新故事'),
    list
  );

  if (!stories.length && !beta) {
    list.append(el('div', { class: 'empty' }, '还没有故事。', el('br'), '点上面的按钮，写下世界和角色就能开始。'));
  }

  for (const s of stories) {
    const more = el('button', {
      class: 'icon-btn', 'aria-label': '更多',
      onclick: async (e) => {
        e.stopPropagation();
        const k = await menu(s.title, [
          { key: 'chars', label: '角色' },
          { key: 'edit', label: '世界设定与规则' },
          { key: 'duplicate', label: '复制故事并重新开局' },
          { key: 'transcript', label: '导出游玩记录', hint: 'JSON 或纯文本；可选带弹幕、选项、番外' },
          { key: 'export', label: '备份这个故事', hint: '含所有分支、手机私信和图片，不含密钥。分享前请检查私人内容' },
          { key: 'del', label: '删除', danger: true },
        ]);
        if (k === 'edit') go(`story/${encodeURIComponent(s.id)}`);
        else if (k === 'duplicate') await duplicate(s).catch(() => toast('复制故事失败，请重试'));
        else if (k === 'chars') go(`chars/${encodeURIComponent(s.id)}`);
        else if (k === 'transcript') openExportDialog(s.id, s.title);
        else if (k === 'export') {
          const data = await exportStory(s.id);
          const d = new Date();
          await saveFile(`墨游_${s.title}_备份_${d.getMonth() + 1}月${d.getDate()}日.json`, JSON.stringify(data));
        } else if (k === 'del') {
          if (confirm(`删除「${s.title}」？删除后无法恢复，建议先导出。`)) {
            try { window.dispatchEvent(new CustomEvent('moyu:story-deleted', { detail: { id: s.id } })); } catch {}
            await db.delStory(s.id);
            if (getCurrentStory() === s.id) setCurrentStory(null);
            toast('已删除');
            go('');
          }
        }
      },
    }, '⋯');
    const meta = s.chapters ? `第 ${s.chapters} 章${s.lastTitle ? ' · ' + s.lastTitle : ''}` : '还没开始';
    list.append(el('div', {
      class: 'card story-card',
      onclick: () => go('play/' + encodeURIComponent(s.id)),
    },
      el('div', { class: 't' }, el('span', { text: s.title || '未命名故事' }), more),
      el('div', { class: 'm', text: meta }),
      el('div', { class: 'd', text: ago(s.updatedAt) })
    ));
  }

  wrap.append(el('div', { class: 'hint', style: { textAlign: 'center', marginTop: '20px' } },
    beta ? '测试版与正式版存档独立。请固定用同一个浏览器或主屏图标打开，定期备份。' : '故事只存在这台设备的这个浏览器里。记得不时在设置里导出备份。'));

  root.append(el('div', { class: 'view' },
    el('div', { class: 'topbar' },
      el('div', { class: 'title', style: { paddingLeft: '6px', minHeight: '36px', display: 'flex', alignItems: 'center' } }, '墨游',
        beta ? el('span',{class:'badge',text:'测试版 · '+APP_VERSION}) : null),
      beta ? el('button',{class:'chip',onclick:()=>window.dispatchEvent(new Event('moyu:refresh'))},'检查更新') : null
    ),
    el('div', { class: 'scroll' }, wrap)
  ));
}
