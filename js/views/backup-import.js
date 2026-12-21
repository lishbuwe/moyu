import { importData } from '../db.js';
import { pickFile, toast } from '../util.js';

export async function importBackup() {
  const file = await pickFile();
  if (!file) return;
  let data;
  try { data = JSON.parse(file.text); }
  catch { toast('文件格式不对'); return; }
  if (!['moyu','yl2c'].includes(data?.app)) { toast('请选择墨游的 JSON 备份文件'); return; }
  const scope = document.documentElement.dataset.channel === 'beta' ? '仅导入测试版，不影响正式版。' : '';
  const count = Array.isArray(data.stories) ? data.stories.length : 0;
  if (!confirm(scope+'将导入 '+count+' 个故事。同编号的故事和手机会被覆盖，番外按编号合并，旧版备份没有手机字段时保留本机手机。继续？')) return;
  try {
    const r = await importData(data);
    if(data.prefs)await (await import('../state.js')).loadPrefs();
    toast('已导入 '+r.stories+' 个故事'+(r.connections ? '、'+r.connections+' 个连接（需要重新填密钥）' : '') +
      (r.discussionsError ? '。讨论记录未能导入：'+r.discussionsError : ''), r.discussionsError ? 6000 : 3000);
    return r;
  } catch (e) { toast('导入失败：' + e.message, 4000); }
}
