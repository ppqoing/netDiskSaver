import '../lib/panel-domains.js';
import { RECORD_FILE_LOCK } from './record-files.js';

const kinds = ['mapping', 'other']; // 只允许两种显式配置的文本文件，不接收路径或句柄。

// 只接收当前生效域名的顶层内容脚本；不把本机文件名或写权限泄露给其他域、子框架或隐私窗口。
async function sourceUrl(browser, sender) {
  const url = new URL(sender?.url || 'about:blank');
  if (sender?.id !== browser.runtime.id || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id) ||
      sender.tab.incognito || !['http:', 'https:'].includes(url.protocol) ||
      !NSPanelDomains.matches(url.hostname, (await browser.storage.local.get('settings')).settings?.panelDomains)) {
    throw new Error('当前页面不能使用工作台的记录文件');
  }
  return url.href;
}

// 每条都必须是本页产生的单行记录；不接受任意文本写入、伪造来源或无限大的消息。
function validateRecord({ id, kind, lines }, url) {
  if (!kinds.includes(kind) || typeof id !== 'string' || !/^[a-f\d-]{32,36}$/i.test(id) ||
      !Array.isArray(lines) || !lines.length || lines.length > 5000) throw new Error('无效的文件记录');
  let total = 0; // 约束一次操作的累计长度，避免占用过多存储或内存。
  const suffix = ' | 页面:' + url + '\n';
  for (const line of lines) {
    if (typeof line !== 'string' || line.length > 65536 || (total += line.length) > 2097152 ||
        !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d \| /.test(line) || /[\r\n]/.test(line.slice(0,-1)) ||
        !line.endsWith(suffix) || !line.includes(' | 密码:') || (kind === 'mapping' && !line.includes(' | 提取码:'))) {
      throw new Error('记录格式或来源无效，请核对当前页面');
    }
  }
}

// 文件句柄、原始偏移均留在扩展源，不传到网页。写前持久化凭据；后台重启或回报丢失也不会重复追加。
export function createPanelFileService({ browser, store, locks = globalThis.navigator?.locks }) {
  async function append(message, url, key) {
    const { kind, lines } = message, text = lines.join('');
    let proof = await store.getPanelWrite(key);
    if (proof && (proof.text !== text || proof.url !== url)) throw new Error('待补写记录与原操作不一致');
    if (proof?.done) return { ok: true }; // 已确认的目标不因之后换文件而重新追加。
    const handle = await store.getHandle(kind);
    if (!handle && !proof) return { ok: false, unconfigured: true };
    if (!handle || (proof && !await handle.isSameEntry(proof.handle))) throw new Error('请在设置中重新选择原文件再核对');
    if (await handle.queryPermission({mode:'readwrite'}) !== 'granted') throw new Error('请在工作台「账号与设置」为此文件申请读写权限，再补写');
    const file = await handle.getFile();
    if (!proof) {
      const last = file.size ? await file.slice(-1).text() : '';
      proof = { text, url, handle, offset: file.size, separator: file.size > 0 && !/[\r\n]/.test(last) ? '\n' : '' };
      await store.setPanelWrite(key, proof);
    }
    const addition = proof.separator + text;
    if (file.size === proof.offset) {
      const writer = await handle.createWritable({keepExistingData:true});
      try { await writer.seek(proof.offset); await writer.write(addition); await writer.close(); }
      catch (error) { await writer.abort().catch(() => {}); throw error; }
    } else {
      const bytes = new TextEncoder().encode(addition).length; // 按真实字节核对，不能把原文件中的相似行误当成本次记录。
      if (file.size < proof.offset || await file.slice(proof.offset, proof.offset + bytes).text() !== addition) {
        throw new Error('原文件内容已变化，无法确认追加结果，请先手动核对');
      }
    }
    await store.setPanelWrite(key, { ...proof, done: true });
    return { ok: true };
  }
  return async function route(message, sender) {
    const url = await sourceUrl(browser, sender);
    if (message.type === 'panelFiles.status') {
      const files = Object.fromEntries(await Promise.all(kinds.map(async kind => {
        const handle = await store.getHandle(kind);
        return [kind, handle ? { name: handle.name, permission: await handle.queryPermission({mode:'readwrite'}).catch(() => 'unavailable') } : null];
      })));
      return { ok: true, files }; // 只返回显示所需信息，绝不返回文件文本、实际路径或句柄。
    }
    const key = [sender.tab.id, message.id, message.kind]; // 补写凭据只属于发起操作的标签和目标文件。
    if (message.type === 'panelFiles.received' && kinds.includes(message.kind) && typeof message.id === 'string' && message.id.length <= 36) {
      // 页面已收到成功回报才释放临时凭据，不长期保留密码或另建第三份链接记录。
      const proof = await store.getPanelWrite(key);
      if (proof?.done && proof.url === url) await store.clearPanelWrite(key);
      return { ok: true };
    }
    if (message.type !== 'panelFiles.append') throw new Error('无效的文件操作');
    validateRecord(message, url);
    return locks ? locks.request(RECORD_FILE_LOCK, () => append(message, url, key)) : append(message, url, key);
  };
}
