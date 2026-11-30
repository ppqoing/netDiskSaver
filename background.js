// 后台服务：消息路由 + 网盘 API 调用（在扩展上下文中发请求，不受页面 CORS 限制，自动携带已登录 Cookie / 已同步 token）
import './lib/md5.js';
import './lib/parser.js';
import './lib/auth-session.js';
import {resourceConfig,matchResourceName} from './workbench/resource-config.js';
import {readSharePage} from './workbench/share-validation.js';
import {availabilityIssue} from './api/public-share.js';
import * as baidu from './api/baidu.js';
import * as quark from './api/quark.js';
import * as pikpak from './api/pikpak.js';
import {createPikpakSessionReader} from './api/pikpak-session.js';
import {createPikpakDefaultProvider} from './api/pikpak-default.js';
import {createPikpakBridge} from './api/pikpak-web.js';
import {createXunleiProvider} from './api/xunlei.js';
import {createXunleiPageBridge} from './api/xunlei-page.js';
import { withPlatformLock } from './lib/platform-queue.js';
import { createBatchStore } from './batch/store.js';
import { createTabScanner } from './batch/tab-scanner.js';
import { createBatchRunner } from './batch/runner.js';
import { pendingSaveVerification } from './batch/saved-evidence.js';
import { groupSaveRows } from './batch/resource-groups.js';
import { createBatchRouter } from './batch/router.js';
import { forgetPageReview } from './batch/page-review.js';
import { createWorkbenchOpener, isWorkbenchAdmin } from './workbench/navigation.js';
import { createWorkbenchTabGuard } from './workbench/tab-guard.js';
import { createPanelFileService } from './workbench/panel-file-service.js';
import { createDedupService, DEDUP_ALARM_PREFIX } from './dedup/service.js';

// 无法从公开接口得到证据时，给正常官方分享界面一次有界只读检查；同一平台由原有队列串行。
function withSharePage(inspect) { return async (parsed,options)=>{
  const result=await inspect(parsed,options);
  if(result.status!=='unconfirmed' || !chrome.tabs?.sendMessage || parsed.platform==='pikpak'&&parsed.folderPath) return result; // 通用 DOM 名称不证明指定目录存在。
  try { const shown=await readSharePage(parsed,chrome,tabGuard.createTemporaryTab); return shown.status==='unconfirmed' ? {...shown,message:[result.message,shown.message].filter(Boolean).join('；')} : shown; }
  catch { return result; }
}; }
// 用临时后台页让迅雷官网处理自己的会话。创建页签时复用重复标签保护的临时页登记。
const xunlei=createXunleiProvider(createXunleiPageBridge(chrome,options=>tabGuard.createTemporaryTab(options)));
const readPikpakSession=createPikpakSessionReader(chrome,options=>tabGuard.createTemporaryTab(options)); // 登录状态取当前官网，不从去重快照推断。
const pikpakWeb=createPikpakDefaultProvider(createPikpakBridge(chrome,options=>tabGuard.createTemporaryTab(options)));
const APIS = {baidu,quark,pikpak:{...pikpakWeb,clearAuth:pikpak.clearAuth,saveAuthSnapshot:pikpak.saveAuthSnapshot,
  saveAuthIssue:pikpak.saveAuthIssue,inspectAvailability:withSharePage(pikpak.inspectAvailability)},xunlei:{...xunlei,inspectAvailability:withSharePage(xunlei.inspectAvailability)}};
const batchStore = createBatchStore(); // 后台独占业务状态；打开数据库延迟至批量事件。
const batchScanner = createTabScanner();
const BATCH_ALARM = 'netdisk-saver-batch'; // 最低版本兼容的一分钟持久唤醒。
const activeAlarmBatches = new Set(); // 只保存各批次的唤醒需求；恢复会逐批通知，进度无需重读历史或保留大快照。
let batchAlarmWork, batchAlarmDirty = false; // 合并进度触发；同一时刻只维护一次告警，新请求仅标记需再读最新状态。
function updateBatchAlarm() {
  batchAlarmDirty = true;
  if (!batchAlarmWork) batchAlarmWork = (async () => {
    try {
      while (batchAlarmDirty) {
        batchAlarmDirty = false;
        try { await reconcileBatchAlarm(); }
        catch (error) { console.error('[批量唤醒]', error); } // 维护故障可见，不反向中断已经提交的购买。
      }
    } finally { batchAlarmWork = null; }
  })();
  return batchAlarmWork;
}
// 根据已提交状态维护持久唤醒；已有告警保留原触发时间，不随购买进度后移。
async function reconcileBatchAlarm() {
  const active = activeAlarmBatches.size > 0;
  if (active) {
    if (!await chrome.alarms.get(BATCH_ALARM)) await chrome.alarms.create(BATCH_ALARM, { periodInMinutes: 1 });
  }
  else await chrome.alarms.clear(BATCH_ALARM);
}
// 从刚提交的批次判断唤醒需求，沿用原有扫描、确认、校验和购买条件。
function needsBatchAlarm(batch) {
  if (batch.manualSaveQueue?.length) return true; // 当前操作或文件租约结束后仍应唤醒已确认的手动转存。
  if (batch.mode === 'groupSave') return ['running','waiting'].includes(batch.status) && groupSaveRows(batch).some(row =>
    ['pending_validation','validating','ready','saving','pending_confirmation'].includes(row.status)); // 不因别组待扫页保持唤醒。
  if (batch.mode === 'verifySaved') return ['running','waiting'].includes(batch.status) &&
    batch.resources.some(row => pendingSaveVerification(row, batch.verificationRun)); // 待扫描网页与只读核验无关。
  return ['running', 'waiting'].includes(batch.status) &&
    (batch.pages.some((page) => page.status === 'queued' || page.status === 'loading') ||
      (batch.mode === 'auto' && batch.resources.some((row) => ['pending_validation', 'validating', 'ready', 'saving'].includes(row.status) ||
        (row.status === 'pending_confirmation' && (row.confirmAttempts || 0) < 5))) ||
      (batch.mode === 'validate' && batch.resources.some((row) => row.mode !== 'skip' &&
        (row.validation?.runId !== batch.validationRun || ['checking', 'queued'].includes(row.validation?.status)))) ||
      (batch.mode === 'purchase' && batch.pages.some((page) => page.status === 'purchasing' || (page.purchaseRequired && !page.purchase))));
}
const batchRunner = createBatchRunner({ store: batchStore, scanner: batchScanner, providers: APIS,
  notify(batchId, revision, batch) {
    // 界面通知不参与业务提交；收件页不回复时也必须继续购买及维护持久唤醒。
    chrome.runtime.sendMessage({ type: 'batch.updated', batchId, revision }).catch(() => {});
    const wasActive = activeAlarmBatches.size > 0; // 多批次共享一个告警，只有总需求切换时才维护。
    if (needsBatchAlarm(batch)) activeAlarmBatches.add(batchId);
    else activeAlarmBatches.delete(batchId);
    if (wasActive !== (activeAlarmBatches.size > 0)) updateBatchAlarm(); // 不等待告警应答；迟到维护仍由 dirty 循环收敛。
  } });
const openWorkbench = createWorkbenchOpener(chrome); // 所有入口共用同一条打开队列，避免重复标签。
const panelFiles = createPanelFileService({ browser: chrome, store: batchStore }); // 代替网页向用户已授权的两个扩展文件追加。
const dedup = createDedupService(chrome); // 延迟打开去重索引，不在每个网页创建扫描任务。
// 换号、清除或失去必要身份时让所有已挂载工作区丢弃旧视图；不发送任何账号标识或凭据。
function usableOwner(state) {
  const auth = state?.auth;
  return auth?.deviceId && auth.accessToken && Number.isFinite(Number(auth.accessExpiresAt)) ? pikpak.dedupOwner(state) : '';
}
chrome.storage.onChanged?.addListener((changes, area) => {
  if (area === 'local' && changes.resourceNames) resourceConfig.invalidate();
  if (area !== 'local' || !changes.pikpak || usableOwner(changes.pikpak.oldValue) === usableOwner(changes.pikpak.newValue)) return;
  return chrome.runtime.sendMessage({ type: 'workbench.accountChanged' }).catch(() => {});
});
const tabGuard = createWorkbenchTabGuard(chrome); // 共用后台，不注册第二个工具栏入口或消息路由。
const routeBatch = createBatchRouter({ store: batchStore, scanner: batchScanner, runner: batchRunner, openWorkbench, createTemporaryTab: tabGuard.createTemporaryTab });
let batchReady; // 所有批量事件等待同一次恢复，避免抢先派发旧的 saving 状态。
function initializeBatch(browserRestart = false) {
  if (!batchReady) batchReady = batchRunner.recover({ browserRestart }).then(() => {
    updateBatchAlarm(); // worker 重建集合后校准遗留告警；全部非活动或空历史时也必须清理，不等待浏览器应答。
  }).catch((error) => { batchReady = null; throw error; });
  else if (browserRestart) batchReady = batchReady.then(() => batchRunner.recover({ browserRestart: true }));
  return batchReady;
}
chrome.runtime.onStartup.addListener(() => { initializeBatch(true).then(updateBatchAlarm).catch(console.error); });
const recoverDedup = () => dedup.recover().catch(error => console.warn('[去重恢复]', error.message));
chrome.runtime.onStartup.addListener(recoverDedup);
chrome.runtime.onInstalled?.addListener(recoverDedup);
chrome.tabs.onRemoved?.addListener(id => openWorkbench.forget(id).catch(() => {}));
chrome.tabs.onRemoved?.addListener(id => forgetPageReview(chrome, id).catch(() => {}));
chrome.tabs.onUpdated?.addListener((id, change, tab) => {
  if (change.url && tab.active && /^https?:\/\//i.test(change.url)) chrome.tabs.sendMessage(id, {type:'pageReview.addressChanged'}).catch(() => {});
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name.startsWith(DEDUP_ALARM_PREFIX)) dedup.handleAlarm(alarm).catch(error => console.warn('[去重任务]', error.message));
  if (alarm.name === BATCH_ALARM) initializeBatch().then(() => batchRunner.tick()).then(updateBatchAlarm).catch(console.error);
});
const LOCAL_ONLY_PLATFORM_MESSAGE = '此类链接仅支持本地记录'; // 没有云端适配器时给出明确的能力边界。
const LOGIN_URLS = {
  baidu: 'https://pan.baidu.com/',
  quark: 'https://pan.quark.cn/',
  pikpak: 'https://mypikpak.com/drive/all',
  xunlei: 'https://pan.xunlei.com/',
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  route(msg, sender)
    .then((r) => sendResponse(r))
    .catch((err) => sendResponse({ ok: false, message: String((err && err.message) || err) }));
  return true; // 异步响应
});

// 工具栏只聚焦或打开工作台，不执行批次或改变正在审核的工作区。
chrome.action.onClicked.addListener(tab => openWorkbench({ windowId: tab?.windowId, incognito: tab?.incognito }).catch(error => console.warn('[工作台]', error.message)));

// 网盘接口校验请求头：百度要求 Referer（缺失时 verify 返回 errno=2），
// 夸克拒绝 chrome-extension:// 的 Origin（返回 Invalid CORS request）。
// fetch 无法自定义这两个头，用 declarativeNetRequest 会话规则改写，仅作用于本扩展发起的请求。
async function setupHeaderRules() {
  const mk = (id, domains, headers) => ({
    id,
    priority: 1,
    action: { type: 'modifyHeaders', requestHeaders: headers },
    condition: {
      requestDomains: domains,
      initiatorDomains: [chrome.runtime.id],
      resourceTypes: ['xmlhttprequest'],
    },
  });
  const rules = [
    mk(1, ['pan.baidu.com'], [{ header: 'Referer', operation: 'set', value: 'https://pan.baidu.com/' }]),
    mk(2, ['drive.quark.cn', 'pan.quark.cn'], [
      { header: 'Origin', operation: 'remove' },
      { header: 'Referer', operation: 'set', value: 'https://pan.quark.cn/' },
    ]),
    mk(3, ['api-drive.mypikpak.net', 'user.mypikpak.net', 'api-drive.mypikpak.com', 'user.mypikpak.com'], [
      { header: 'Origin', operation: 'remove' },
      { header: 'Referer', operation: 'set', value: 'https://mypikpak.com/' },
    ]),
  ];
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: rules.map((r) => r.id),
      addRules: rules,
    });
  } catch (e) {
    // 环境不允许移除 Origin 时降级为仅设置 Referer
    console.warn('[网盘快存] 完整请求头规则设置失败，尝试降级', e);
    try {
      const fallback = rules.map((r) => ({
        ...r,
        action: {
          type: 'modifyHeaders',
          requestHeaders: r.action.requestHeaders.filter((h) => h.operation !== 'remove'),
        },
      }));
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: rules.map((r) => r.id),
        addRules: fallback,
      });
    } catch (e2) {
      console.error('[网盘快存] 请求头改写规则设置失败', e2);
    }
  }
}
setupHeaderRules();

// 解析链接；消息中显式携带的 pwd（面板的提取码输入框）优先于链接文本中解析出的
function parseMsg(msg) {
  const parsed = globalThis.NSParser.parseLink(msg.text);
  if (parsed && msg.pwd && String(msg.pwd).trim()) {
    parsed.pwd = String(msg.pwd).trim();
    parsed.url = globalThis.NSParser.canonicalUrl(parsed, parsed.pwd);
  }
  return parsed;
}

async function route(msg, sender) {
  if (!msg || !msg.type) return { ok: false, message: '空消息' };
  if (msg.type.startsWith('tabGuard.') || ['get-prompt', 'decide'].includes(msg.type)) return tabGuard.route(msg, sender);
  if (msg.type.startsWith('pageReview.')) return routeBatch(msg, sender); // 查看或校准不会唤醒任务调度。
  if (msg.type.startsWith('panelFiles.')) return panelFiles(msg, sender);
  if (msg.type === 'workbench.takeContext') {
    if (!isWorkbenchAdmin(chrome, sender, 'batch') || !Number.isInteger(sender.tab?.id)) return { ok: false, message: '非工作台宿主' };
    return { ok: true, context: await openWorkbench.takeContext(sender.tab.id) };
  }
  if (msg.type === 'dedup.command') {
    if (!isWorkbenchAdmin(chrome, sender, 'dedup')) return { ok: false, code: 'forbidden-sender', message: '仅综合工作台的去重分区可执行此操作' };
    const { type, command, ...fields } = msg;
    return dedup.route({ ...fields, type: command }, sender);
  }
  if (msg.type === 'batch.updated') return { ok: true }; // 通知不带数据，也不触发调度。
  if (msg.type === 'batch.open' || msg.type === 'batch.probeDialog' || (msg.type === 'batch.log' && msg.stage === '弹窗检测')) return routeBatch(msg, sender); // 打开/诊断入口不恢复或调度批次。
  if (msg.type.startsWith('batch.')) {
    await initializeBatch();
    return routeBatch(msg, sender);
  }

  switch (msg.type) {
    case 'checkLogin': {
      const [b, q, p, x] = await Promise.all([
        baidu.checkLogin().catch((e) => ({ ok: false, message: e.message })),
        quark.checkLogin().catch((e) => ({ ok: false, message: e.message })),
        readPikpakSession().then(({ok,reason,message})=>({ok,reason,message})),
        xunlei.checkLogin(),
      ]);
      return { ok: true, baidu: b, quark: q, pikpak: p, xunlei: x };
    }

    case 'resourceNames.match':
    case 'resourceNames.remember': {
      if (sender?.id !== chrome.runtime.id || sender.frameId !== 0 || !sender.tab || sender.tab.incognito || !/^https?:\/\//.test(sender.url || '') || !NSPanelDomains.matches(new URL(sender.url).hostname,(await chrome.storage.local.get('settings')).settings?.panelDomains)) return {ok:false};
      if (msg.type === 'resourceNames.match') return {ok:true,name:matchResourceName(sender.tab.title || '',await resourceConfig.names())};
      if (typeof msg.name !== 'string' || !msg.name.trim() || msg.name.length>200 || /[\r\n\0]/.test(msg.name)) return {ok:false};
      await resourceConfig.remember([msg.name]); return {ok:true};
    }
    case 'validateLink': {
      const parsed = parseMsg(msg);
      if (!parsed) return { ok: false, message: '未识别到支持的网盘链接' };
      const api = APIS[parsed.platform];
      if (!api) return { ok: false, message: LOCAL_ONLY_PLATFORM_MESSAGE };
      let r = await withPlatformLock(parsed.platform, () => (api.inspectAvailability || api.validate)(parsed));
      if (!r.ok && !r.status) r = {...r,...availabilityIssue(r.message || r.reason,parsed.pwd)};
      return { ...r, platform: parsed.platform, pwd: parsed.pwd, url: parsed.url };
    }

    case 'saveLink': {
      const parsed = parseMsg(msg);
      if (!parsed) return { ok: false, retrySafe: true, message: '未识别到支持的网盘链接' };
      const api = APIS[parsed.platform];
      if (!api?.saveOne) return { ok: false, retrySafe: true, message: LOCAL_ONLY_PLATFORM_MESSAGE };
      if(parsed.platform==='xunlei' && sender.tab?.incognito) return {ok:false,retrySafe:true,message:'请在普通窗口使用迅雷转存，避免混用无痕与普通窗口账号'};
      if(parsed.platform==='pikpak' && sender.tab?.incognito) return {ok:false,retrySafe:true,message:'请在普通窗口使用 PikPak 转存，避免混用无痕与普通窗口账号'};
      if (!msg.dirPath) return { ok: false, retrySafe: true, message: '缺少保存路径' };
      let submitted = false; // 适配器即将发送转存 POST 时标记；此后错误不能反推远端未写入。
      try {
        const r = await withPlatformLock(parsed.platform, () => api.saveOne(parsed, msg.dirPath, null, () => { submitted = true; }));
        if (!r.pending && r.ok !== false && !sender?.tab?.incognito) await resourceConfig.remember([String(msg.dirPath).split('/').filter(Boolean).at(-1) || '']).catch(error=>console.warn('[资源名库]',error.message));
        return { ok: true, ...r, platform: parsed.platform, url: parsed.url };
      } catch (error) {
        return { ok: false, retrySafe: !submitted, pending: submitted, message: error.message };
      }
    }

    case 'openLogin': {
      const url = LOGIN_URLS[msg.platform] || LOGIN_URLS.baidu;
      await chrome.tabs.create({ url });
      return { ok: true };
    }

    case 'clearAuth': {
      if (!isWorkbenchAdmin(chrome, sender, 'settings')) return { ok: false, message: '请在工作台账号设置中操作' };
      if (msg.platform !== 'pikpak') {
        return { ok: false, message: '该平台不支持清除扩展登录态' };
      }
      await APIS.pikpak.clearAuth('user_cleared');
      await dedup.authChanged();
      return { ok: true };
    }

    case 'tokenSync': {
      const snapshot = msg.snapshot;
      const api = snapshot && APIS[snapshot.platform];
      if (!snapshot || snapshot.schemaVersion !== 2 || !api || typeof api.saveAuthSnapshot !== 'function') {
        return { ok: false, message: '登录态格式无效' };
      }
      if (sender?.id !== chrome.runtime.id || sender.frameId > 0 || !globalThis.NSAuthSession.isAllowedSyncSender(snapshot.platform, sender.url)) {
        return { ok: false, message: '来源页面不可信，已拒绝同步登录态' };
      }
      await api.saveAuthSnapshot(snapshot);
      await dedup.authChanged();
      return { ok: true };
    }

    case 'tokenSyncIssue': {
      const api = APIS[msg.platform];
      if (!api || typeof api.saveAuthIssue !== 'function') return { ok: false, message: '未知平台' };
      if (sender?.id !== chrome.runtime.id || sender.frameId > 0 || !globalThis.NSAuthSession.isAllowedSyncSender(msg.platform, sender.url)) {
        return { ok: false, message: '来源页面不可信，已拒绝同步诊断' };
      }
      await api.saveAuthIssue(msg.issue || {});
      await dedup.authChanged();
      return { ok: true };
    }

    default:
      return { ok: false, message: `未知消息类型：${msg.type}` };
  }
}
