import {resourceConfig} from '../workbench/resource-config.js';
import {pikpakLocation} from '../lib/pikpak-location.js';
import { createBatch, editResource, editGroup, summarize, hasSubmitted, resourceDelay, defaultMode, cleanName, mergeExtraction } from './model.js';
import { addResource, removeResource, removeGroup } from './resource-groups.js';
import { manualChoices } from './manual-group-save.js';
import { appendLog } from './activity-log.js';
import { fileReady, requiredFileKinds, retryFileKinds, normalizeFileWrites, recoverFileWrites, syncFileStatus, recordLine } from './file-records.js';
import { createWorkbenchOpener, isOwnTab, isWorkbenchAdmin } from '../workbench/navigation.js';
import { createPageReview } from './page-review.js';
import { probeOriginalPage } from './dialog-probe.js';
import { acquireManualSource, sameManualUrl } from './manual-source.js';
import { prepareLocalFiles, acknowledgeLocalFile, finishLocalFiles, localTabKey } from './local-files.js';

// 批量控制面：只信任明确的扩展管理页，内容页只能请求打开自身窗口的控制台。
export function createBatchRouter({ browser = globalThis.chrome, store, runner, scanner, openWorkbench = createWorkbenchOpener(browser), createTemporaryTab }) {
  let fileTail = Promise.resolve(); // 所有管理页/批次共用的文件写入租约串行入口。
  const probing = new Set(); // 同一批次一次只检测一个选定原帖，不能并发启动购买。
  const starting = new Map(); // 从首次读库到调度器完成启动之间也占位，不能让诊断插入这个空隙。
  function pageKind(sender) {
    if (sender?.id !== browser.runtime.id) return '';
    try {
      const url = new URL(sender.url);
      if (url.protocol !== 'chrome-extension:' || url.hostname !== browser.runtime.id) return '';
      return isWorkbenchAdmin(browser, sender, 'batch') ? 'manager' : isWorkbenchAdmin(browser, sender, 'settings') ? 'options' : '';
    } catch { return ''; }
  }
  async function update(id, mutate) { return runner.update ? runner.update(id, mutate) : store.updateBatch(id, mutate); }
  function editable(batch) {
    if (batch.fileLease?.bulkLocal) throw new Error('正在批量写入本地文件，请稍后再修改');
    if (runner.hasInflight(batch.id) || ['running', 'waiting', 'pausing', 'stopping'].includes(batch.status)) throw new Error('请先暂停并等待在途任务结束');
  }
  const review = createPageReview({ browser, store, update, editable }); // 原网页只获得当前组的校准权限。
  // 提示只在当前浏览器会话内有效，按批次和来源隔离；重扫仍须重新验证活标签的网址。
  const openedKey = (batchId, pageId) => 'manualScan.opened.' + batchId + '.' + pageId;
  async function openSource(source, batchId, panel, senderTab) {
    const incognito = !!senderTab?.incognito;
    const matches = (await browser.tabs.query({})).filter(item => !!item.incognito === incognito &&
      sameManualUrl(item.pendingUrl || item.url, source.url));
    const existing = matches.find((item) => item.id === source.tabId) || matches.find((item) => item.windowId === source.windowId) || matches[0];
    const tab = existing || await browser.tabs.create({ url: source.url, active: true,
      ...(Number.isInteger(senderTab?.windowId) && {windowId: senderTab.windowId}) });
    await review.pin(tab, batchId, source.url); // 先绑定；休眠页唤醒后可自行取回同一批次。
    if (existing && !tab.active) await browser.tabs.update(tab.id, { active: true });
    await browser.windows.update(tab.windowId, { focused: true });
    const pageId = source.id || source.pageId;
    if (pageId) await browser.storage?.session?.set({ [openedKey(batchId, pageId)]: tab.id });
    await browser.tabs.sendMessage?.(tab.id, { type: 'batch.openSinglePanel', batchId, reviewOnly: !panel }).catch(() => {});
  }
  async function fileCommand(message, sender) {
    const id = message.batchId;
    const batch = await store.getBatch(id);
    if (!batch) throw new Error('批次不存在');
    if (!sender.tab?.id || typeof message.owner !== 'string') throw new Error('文件写入缺少宿主身份');
    if (message.type === 'batch.fileLease') {
      for (const other of await store.listBatches()) {
        const lease = other.fileLease;
        if (!lease || (other.id === id && lease.owner === message.owner && lease.tabId === sender.tab.id)) continue;
        let alive = lease.tabId !== sender.tab.id; // 同一标签的新宿主表示页面已刷新，旧脚本不再持有租约。
        try { if (browser.tabs && alive) await browser.tabs.get(lease.tabId); } catch { alive = false; }
        if (alive) throw new Error('另一个控制台正在写入文件，请先关闭其文件写入');
        await update(other.id, (value) => {
          value.fileLease = null;
          for (const row of value.resources) if (row.fileStatus === 'writing') recoverFileWrites(row);
          return value;
        });
      }
      const value = await update(id, (current) => {
        if (message.bulkLocal === true) {
          if (probing.has(id) || starting.has(id)) throw new Error('正在启动其他操作，请稍后再处理本地链接');
          editable(current);
        }
        current.fileLease ||= { owner: message.owner, tabId: sender.tab.id, token: crypto.randomUUID(),
          ...(message.bulkLocal === true && {bulkLocal:true}) };
        return current;
      });
      return { ok: true, lease: value.fileLease };
    }
    const lease = batch.fileLease;
    if (!lease || lease.owner !== message.owner || lease.tabId !== sender.tab.id || lease.token !== message.token) throw new Error('文件租约已失效');
    if (message.type === 'batch.fileAck' && message.release) {
      const released = await update(id, (value) => {
        if (value.fileLease?.token !== lease.token) throw new Error('文件租约已失效');
        if (lease.bulkLocal) for (const row of value.resources) if (row.fileStatus === 'writing') recoverFileWrites(row);
        value.fileLease = null; return value;
      }); if (released.manualSaveQueue?.length) await runner.tick(); return { ok: true };
    }
    if (message.type === 'batch.fileBulk') {
      let result, learned;
      await update(id, value => {
        const active = value.fileLease; // 回执与清组都必须属于这一轮独占操作。
        if (!active?.bulkLocal || active.token !== lease.token) throw new Error('没有批量本地写入租约');
        if (message.phase === 'prepare' && !active.phase) {
          result = prepareLocalFiles(value); active.phase = 'writing';
        } else if (message.phase === 'result' && active.phase === 'writing') {
          acknowledgeLocalFile(value,message.kind,message.state,message.error);
        } else if (message.phase === 'finish' && active.phase === 'writing') {
          learned = value.resources.filter(row=>row.status==='local_saved' && requiredFileKinds(row).every(k=>row.fileWrites?.[k]?.status==='written')).map(row=>row.name);
          result = finishLocalFiles(value); active.phase = 'finished';
        } else throw new Error('批量文件写入阶段不匹配');
        return value;
      });
      if (learned?.length) await resourceConfig.remember(learned).catch(error=>console.warn('[资源名库]',error.message));
      return {ok:true,result};
    }
    if (lease.bulkLocal) throw new Error('批量文件写入期间不能单条追加');
    const saved = await update(id, (value) => {
      const row = value.resources.find((item) => item.id === message.resourceId);
      if (!row || !fileReady(row) && message.retry !== true) throw new Error('自动追加只处理本地已完成或云端已确认的记录');
      const kinds = fileReady(row) ? requiredFileKinds(row) : retryFileKinds(row); // 未完成资源不能借补写入口写入第三方文件。
      if (!kinds.includes(message.kind)) throw new Error('无效文件目标，请先批量处理本地链接');
      const writes = normalizeFileWrites(row), entry = writes[message.kind]; // 每个目标独立确认，不能用一次成功覆盖另一文件。
      if (message.state === 'writing') {
        if (!fileReady(row)) editable(value);
        if (!['pending', 'needs_permission'].includes(entry.status) && !(entry.status === 'unknown' && message.retry === true)) throw new Error('该记录已写入或需手动重试核对，不能重复追加');
        if (Object.values(writes).some(item => item.status === 'writing')) throw new Error('已有在途文件写入');
        if (fileReady(row)) row.recordedAt ||= NSParser.nowStr(); // 未转存项沿用已冻结的映射行，不设置业务完成时间。
        // 首次追加同时冻结所需文件的文本，后续改备注不能破坏重试去重依据。
        for (const kind of kinds) writes[kind].line ||= recordLine(row, kind);
      } else if (!['written', 'unknown', 'needs_permission'].includes(message.state) || entry.status !== 'writing') throw new Error('文件写入状态不匹配');
      entry.status = message.state; entry.error = String(message.error || '').slice(0, 500);
      entry.updatedAt = new Date().toISOString(); syncFileStatus(row); return value;
    });
    if (message.state !== 'writing' && saved.manualSaveQueue?.length) await runner.tick();
    const written = saved.resources.find(row=>row.id === message.resourceId);
    if (written.status === 'local_saved' && requiredFileKinds(written).every(k=>written.fileWrites?.[k]?.status==='written')) await resourceConfig.remember([written.name]).catch(error=>console.warn('[资源名库]',error.message));
    return { ok:true,file:written.fileWrites[message.kind] };
  }
  // 购买检查点仅允许后台正在处理的原标签主框架回报，不给普通内容页批量控制权。
  async function purchaseCommand(message, sender) {
    if (sender?.id !== browser.runtime.id || !sender.tab || (sender.frameId ?? 0) !== 0) throw new Error('购买来源身份无效');
    const batch = await store.getBatch(message.batchId);
    const page = batch?.pages.find((item) => item.id === message.pageId);
    if (!page?.purchase || page.purchase.token !== message.token || page.tabId !== sender.tab.id || page.windowId !== sender.tab.windowId) throw new Error('购买任务身份不匹配');
    const source = new URL(page.url), actual = new URL(sender.url); // 支付结果页只可报告失败，成功必须回到原帖。
    const samePage = sender.url === page.url;
    const payment = actual.origin === source.origin && actual.pathname.endsWith('/plugin.php') && actual.searchParams.get('id') === 'jnpar_pansell:pay';
    if (!samePage && !(payment && message.type === 'batch.purchaseResult' && ['failed', 'unknown'].includes(message.state))) throw new Error('购买来源页面已改变');
    const tab = await browser.tabs.get(page.tabId);
    if (tab.windowId !== page.windowId || (tab.pendingUrl || tab.url) !== sender.url) throw new Error('购买标签已移动或导航');
    const names = message.type === 'batch.purchaseResult' ? await resourceConfig.names() : [];
    await update(batch.id, (value) => {
      const current = value.pages.find((item) => item.id === page.id);
      if (current.purchase?.token !== message.token) throw new Error('购买任务身份已失效');
      if (message.type === 'batch.purchaseCheckpoint') {
        // 在同一次持久更新内检查截止时间：后台或原帖休眠后，过期授权不能重新生效。
        if (Date.now() >= current.purchase.deadlineAt) throw new Error('本组购买已超时，不再允许确认');
        if (value.mode !== 'purchase' || !['running', 'waiting'].includes(value.status) || current.purchase.state !== 'preparing') throw new Error('购买已提交或已暂停，禁止重复确认');
        current.purchase.state = 'submitted'; current.purchase.submittedAt = new Date().toISOString();
        if (message.requiresBox === true) current.purchase.requiresBox = true; // 解锁必须由原帖下载框证明，不能用其他位置的链接代替。
      } else {
        const validResult = ['done', 'failed'].includes(message.state) || (message.state === 'unknown' && !!current.purchase.submittedAt);
        const body = message.extraction; // 只合并本次已授权、原帖下载框证实解锁的正文，不信任网页自报成功。
        const lateBody = current.purchase.state === 'done' && message.state === 'done' && body; // 正文与只读补查可能同时到达。
        if (!validResult || (!lateBody && !['preparing', 'submitted', 'unknown'].includes(current.purchase.state))) throw new Error('购买结果状态不匹配');
        if (body !== undefined) {
          if (!body || !samePage || message.state !== 'done' || !current.purchase.submittedAt || !current.purchase.requiresBox ||
              body.url !== current.url || body.purchaseBox !== 'unlocked' || body.purchaseRequired !== false ||
              !Array.isArray(body.links) || !Array.isArray(body.magnets) || !(body.links.length || body.magnets.length)) {
            throw new Error('购买回报缺少本次原帖解锁后的正文证据');
          }
          if (current.purchase.extractedAt) return value; // 同一令牌的重复回报不能覆盖后续手工校准。
          mergeExtraction(value, current.id, body,names);
          current.purchase.extractedAt = new Date().toISOString(); delete current.scanIssue;
        }
        current.purchase.state = message.state; current.purchase.message = String(message.message || '').slice(0, 500);
        if (!body && current.status !== 'purchasing' && message.state === 'done') current.status = 'queued'; // 旧回报没有正文才需补扫。
      }
      return value;
    });
    return { ok: true };
  }
  return async function routeBatch(message, sender) {
    if (message.type.startsWith('pageReview.')) return review.route(message, sender);
    const kind = pageKind(sender);
    if (['batch.purchaseCheckpoint', 'batch.purchaseResult'].includes(message.type)) return purchaseCommand(message, sender);
    if (message.type === 'batch.open') {
      if (sender?.id !== browser.runtime.id || (!kind && !sender.tab)) throw new Error('无批量控制权限');
      const windowId = kind ? message.windowId : sender.tab.windowId; // 普通网页不能伪造其他窗口。
      if (!Number.isInteger(windowId)) throw new Error('请选择来源窗口');
      await openWorkbench({ windowId, incognito: !!sender.tab?.incognito, view: message.view === 'settings' ? 'settings' : 'batch', pikpakLocal: message.pikpakLocal, navigationIntent: true });
      return { ok: true };
    }
    if (message.type === 'batch.windows' && kind) {
      const windows = await browser.windows.getAll({ populate: true, windowTypes: ['normal'] });
      return { ok: true, windows: windows.filter((item) => !item.alwaysOnTop).map(item => { const sources = item.tabs.filter(tab => !isOwnTab(browser, tab)); return { id: item.id, count: sources.length, title: (sources.find(tab => tab.active) || sources[0])?.title || '浏览器窗口' }; }) };
    }
    if (kind !== 'manager') throw new Error('无批量控制权限');
    const id = message.batchId;
    if (['batch.fileLease', 'batch.fileAck', 'batch.fileBulk'].includes(message.type)) {
      const result = fileTail.then(() => fileCommand(message, sender)); fileTail = result.catch(() => {}); return result;
    }
    switch (message.type) {
      case 'batch.create': {
        const tabs = await scanner.snapshotWindow(message.windowId);
        const prefs = await browser.storage?.local?.get?.('settings');
        const batch = createBatch({ windowId: message.windowId, tabs, settings: {...message.settings,rootPath:prefs?.settings?.rootPath || message.settings?.rootPath}, names:await resourceConfig.names() });
        const saved = await store.putBatch(batch); return { ok: true, batch: saved, summary: summarize(saved) };
      }
      case 'batch.list': return { ok: true, batches: (await store.listBatches()).map((value) => ({ id: value.id, createdAt: value.createdAt, status: value.status, sourceWindowId: value.sourceWindowId })) };
      case 'batch.get': {
        const batch = await store.getBatch(id); if (!batch) throw new Error('批次不存在');
        return { ok: true, batch, summary: summarize(batch) };
      }
      case 'batch.log': {
        const batch = await update(id, (value) => appendLog(value, message));
        return { ok: true, batch };
      }
      case 'batch.groupSaveChoices': return {ok:true,choices:manualChoices(await store.getBatch(id),message.groupId,rowId => runner.rowInFlight(id,rowId))};
      case 'batch.manualGroupSave': return {ok:true,message:await runner.manualGroupSave(id,message)};
      case 'batch.command': {
        if (!['start', 'pause', 'stop', 'resume', 'retryFailed'].includes(message.command)) throw new Error('未知批量命令');
        const launches = ['start', 'resume', 'retryFailed'].includes(message.command); // 暂停/停止仍随时可用。
        if (launches && probing.has(id)) throw new Error('请等待单帖弹窗检测结束');
        if (launches) starting.set(id, (starting.get(id) || 0) + 1);
        try {
          const batch = await store.getBatch(id);
          const buying = launches && (message.command === 'start' ? message.mode === 'purchase' : batch?.mode === 'purchase');
          if (buying && message.confirmPurchase !== true) throw new Error('请先确认批量购买可能扣除积分');
          const options = { mode: message.mode || 'auto' };
          if (options.mode === 'groupSave') options.groupId = message.groupId; // 范围只能由后台按组解析，不接受前端资源清单。
          if (buying && message.selectedWindowId !== undefined) {
            // 后台自己读取已确认的普通窗口；不采信界面传来的标签列表，也不跨隐私模式。
            const windowId = message.selectedWindowId, privateMode = !!sender.tab?.incognito;
            if (!Number.isSafeInteger(windowId) || windowId < 0) throw new Error('请选择有效的购买窗口');
            const target = await browser.windows.get(windowId, {populate: true}).catch(() => null);
            if (target?.id !== windowId || target.type !== 'normal' || target.alwaysOnTop ||
                !!target.incognito !== privateMode || !Array.isArray(target.tabs)) throw new Error('购买窗口已关闭、类型不符或不可访问');
            options.purchaseWindow = {id: windowId, tabs: target.tabs.filter(tab =>
              tab.windowId === windowId && !!tab.incognito === privateMode && Number.isSafeInteger(tab.id) && tab.id >= 0)};
          }
          await runner[message.command](id, options); return { ok: true };
        } finally {
          if (launches && starting.get(id) > 1) starting.set(id, starting.get(id) - 1);
          else if (launches) starting.delete(id);
        }
      }
      case 'batch.edit': {
        const batch = await update(id, (value) => { editable(value); return editResource(value, message.resourceId, message.patch, message.version); });
        await runner.tick(); return { ok: true, batch };
      }
      case 'batch.groupEdit':
      case 'batch.resourceAdd':
      case 'batch.resourceRemove':
      case 'batch.groupRemove': {
        if (message.type === 'batch.groupRemove' && message.confirmDelete !== true) throw new Error('请先确认删除该网页组的本机记录');
        const batch = await update(id, (batch) => {
          editable(batch); // 在串行写入中重新检查，不能绕过并发扫描或转存。
          if (message.type === 'batch.groupEdit') return editGroup(batch, message.groupId, message.patch || {}, message.version);
          if (message.type === 'batch.resourceAdd') return addResource(batch, message.groupId, message.patch || {}, message.version);
          if (message.type === 'batch.groupRemove') {
            if (batch.fileLease) throw new Error('本地文件写入已启用，请先关闭并等待写入结束');
            return removeGroup(batch, message.groupId, message.version);
          }
          return removeResource(batch, message.resourceId, message.version, message.groupId);
        });
        return { ok: true, batch };
      }
      case 'batch.settings': {
        let affected = 0;
        const fields = ['rootPath', 'concurrency', 'delaySeconds', 'pikpakLocal', 'xunleiLocal', 'restoreDiscarded']; // 规则字段白名单。
        const patched = 'patch' in message;
        const changes = patched ? message.patch : Object.fromEntries(fields.filter((key) => key in message).map((key) => [key, message[key]])); // 兼容旧控制台显式应用规则。
        if (!changes || typeof changes !== 'object' || Array.isArray(changes) || Object.keys(changes).some((key) => !fields.includes(key))) throw new Error('规则字段无效');
        if (patched && (!message.base || Object.keys(changes).some((key) => !(key in message.base)))) throw new Error('自动保存缺少规则基线，请刷新后重试');
        const batch = await update(id, (batch) => {
          editable(batch);
          // 检查与写入在同一个串行变换中，前置 batch.get 之后的并发写入也不能被覆盖。
          if (patched && Object.keys(changes).some((key) => batch.settings[key] !== message.base[key] && batch.settings[key] !== changes[key])) throw new Error('批次规则已被其他控制台修改，发生冲突；输入已保留，请核对后重试');
          for (const key of ['pikpakLocal', 'xunleiLocal', 'restoreDiscarded']) if (key in changes) batch.settings[key] = !!changes[key];
          if ('rootPath' in changes) batch.settings.rootPath = '/' + String(changes.rootPath || '网盘快存').split('/').filter(Boolean).map(cleanName).join('/');
          if ('concurrency' in changes) batch.settings.concurrency = Math.min(4, Math.max(1, Math.floor(Number(changes.concurrency) || 2)));
          if ('delaySeconds' in changes) batch.settings.delaySeconds = resourceDelay(changes.delaySeconds);
          for (const row of batch.resources) if (['pikpak', 'xunlei'].includes(row.platform) && !row.modeExplicit && !hasSubmitted(row) && ['pending_validation', 'ready', 'skipped'].includes(row.status)) {
            const mode = defaultMode(row.platform, batch.settings);
            if (row.mode === mode) continue;
            row.mode = mode; row.status = mode === 'skip' ? 'skipped' : 'pending_validation'; row.version++; affected++;
          }
          return batch;
        }); return { ok: true, affected, batch };
      }
      case 'batch.appendTabs':
      case 'batch.rebind': {
        const batch = await store.getBatch(id); editable(batch);
        const windowId = message.type === 'batch.rebind' ? message.windowId : batch.sourceWindowId;
        const tabs = await scanner.snapshotWindow(windowId);
        await update(id, (value) => {
          editable(value);
          if (message.type === 'batch.rebind') {
            value.sourceWindowId = windowId;
            for (const page of value.pages.filter((item) => !['done', 'skipped'].includes(item.status))) {
              const tab = tabs.find((item) => item.url === page.url);
              if (tab) { page.tabId = tab.id; page.windowId = windowId; page.status = 'queued'; page.error = ''; }
              else { page.status = 'needs_attention'; page.error = '新窗口未找到此来源地址'; }
            }
          } else {
            const known = new Set([...(value.archivedLocalTabs || []),...value.pages.map(page => localTabKey(page.tabId,page.url))]);
            const extra = createBatch({ windowId, tabs: tabs.filter(tab => !known.has(localTabKey(tab.id,tab.pendingUrl || tab.url))) });
            value.pages.push(...extra.pages);
          }
          return value;
        }); return { ok: true };
      }
      case 'batch.probeDialog': {
        if (starting.has(id)) throw new Error('批次正在启动，请先暂停并等待在途任务结束');
        if (probing.has(id)) throw new Error('此批次已有弹窗检测在进行');
        probing.add(id); runner.holdManual?.(id,true);
        try {
          const batch = await store.getBatch(id);
          if (!batch) throw new Error('批次不存在');
          editable(batch);
          const page = batch.pages.find(item => item.id === message.pageId);
          if (!page) throw new Error('找不到选定的原帖');
          const report = await probeOriginalPage(browser, page, message.selectedWindowId, !!sender.tab?.incognito);
          // 只更新这篇原帖的诊断报告与日志；不调用购买调度，不覆盖旧错误或购买结果。
          const saved = await store.updateBatch(id, current => {
            const live = current.pages.find(item => item.id === page.id && item.url === page.url && item.windowId === page.windowId);
            if (!live) throw new Error('选定的原帖已经移除或重绑');
            live.dialogProbe = report;
            return appendLog(current, { stage: '弹窗检测', level: report.ready ? 'info' : 'warn', pageId: page.id, message: report.text });
          });
          browser.runtime.sendMessage?.({ type: 'batch.updated', batchId: id, revision: saved.revision }).catch(() => {});
          return { ok: true, report };
        } finally {
          probing.delete(id); runner.holdManual?.(id,false);
          if ((await store.getBatch(id))?.manualSaveQueue?.length) await runner.tick();
        }
      }
      case 'batch.scanPageNow': {
        // 不借用批次启动命令或旧的排队入口，避免补扫单页时执行其他待办。
        if (starting.has(id)) throw new Error('批次正在启动，请先暂停并等待在途任务结束');
        if (probing.has(id)) throw new Error('请等待单帖弹窗检测结束后重新扫描');
        const key = openedKey(id, message.pageId);
        const batch = await runner.scanPageNow(id, message.pageId, { resolveSource: async (page, excludedTabIds) => {
          const openedTabId = (await browser.storage?.session?.get(key))?.[key];
          return acquireManualSource(browser, page, { incognito: !!sender.tab?.incognito,
            managerWindowId: sender.tab?.windowId, openedTabId, excludedTabIds, createTemporaryTab });
        } });
        return { ok: true, batch, summary: summarize(batch) };
      }
      case 'batch.rescanPage': {
        await update(id, (batch) => {
          editable(batch); const page = batch.pages.find((item) => item.id === message.pageId);
          if (!page) throw new Error('来源页不存在'); page.status = 'queued'; page.error = ''; return batch;
        }); return { ok: true };
      }
      case 'batch.jump': {
        const batch = await store.getBatch(id);
        const row = batch.resources.find((item) => item.id === message.resourceId);
        const page = batch.pages.find((item) => item.id === message.pageId);
        if (message.target === 'source' || message.target === 'panel') {
          const source = page || row?.sources[0]; if (!source) throw new Error('来源不存在'); await openSource(source, id, message.target === 'panel', sender.tab);
        } else if (message.target === 'share' && row && /^https?:\/\//.test(row.url)) await browser.tabs.create({ url: row.url });
        else if (message.target === 'destination' && row) {
          const url = pikpakLocation(row)?.url || { baidu: 'https://pan.baidu.com/', quark: 'https://pan.quark.cn/', pikpak: 'https://mypikpak.com/drive/all', xunlei:'https://pan.xunlei.com/' }[row.platform];
          if (!url) throw new Error('此资源没有网盘保存位置'); await browser.tabs.create({ url });
        } else throw new Error('此跳转不可用，请复制链接');
        return { ok: true };
      }
      case 'batch.export': {
        const batch = await store.getBatch(id);
        // 仅导出用户所需结果，不导出内部参数快照、任务回执或认证信息。
        const pages = batch.pages.map(({ title, url, status, error, scanIssue, purchase, dialogProbe }) => ({
          title, url, status, error, ...(scanIssue && { scanIssue }), ...(dialogProbe && { dialogProbe }),
          purchase: purchase ? { state: purchase.state, message: purchase.message || '',
            ...(purchase.submittedAt && { submittedAt: purchase.submittedAt }), ...(purchase.extractedAt && { extractedAt: purchase.extractedAt }) } : null,
        })); // 两个时间分别是确认授权和链接入组，不代表站内扣费账单。
        return { ok: true, report: { createdAt: batch.createdAt, summary: summarize(batch), groups: batch.groups.map(({ id, url, name, archivePwd, dirPath }) => ({ id, url, name, archivePwd, dirPath })), pages,
          resources: batch.resources.map(row=>{
            const {name,resourceName,url,pwd,archivePwd,platform,mode,status,size,dirPath,sources,error,fileStatus,fileWrites,validation,recordedAt}=row;
            const actual=pikpakLocation(row);
            return {name,resourceName,url,pwd,archivePwd,platform,mode,status,size,dirPath:actual?actual.path:dirPath,sources,error,fileStatus,fileWrites,validation,recordedAt,
              ...(actual&&{actualLocation:actual.label,locationUrl:actual.url})};
          }) } };
      }
      case 'batch.delete': {
        if (message.confirmDelete !== true) throw new Error('请先确认删除该本机批次');
        await store.deleteBatch(id, (batch) => {
          editable(batch);
          if (batch.fileLease || batch.resources.some((row) => row.fileStatus === 'writing')) throw new Error('存在在途文件写入，请等待或关闭写入控制台后重开');
        });
        browser.runtime.sendMessage?.({ type: 'batch.deleted', batchId: id }).catch(() => {});
        return { ok: true };
      }
      default: throw new Error('未知批量消息');
    }
  };
}
