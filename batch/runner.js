import {availabilityIssue} from '../api/public-share.js';
import {resourceConfig} from '../workbench/resource-config.js';
import { lockTargetPath, mergeExtraction, recoverBatch, resourceDelay, targetPath, purchaseExtractionError } from './model.js';
import { isMissingTabError } from './tab-scanner.js';
import { sameManualUrl } from './manual-source.js';
import { canQuerySaveReceipt, pendingSaveVerification } from './saved-evidence.js';
import { snapshotExpectedEntries, verifySavedDirectory } from './verify-directory.js';
import { withPlatformLock } from '../lib/platform-queue.js';
import { groupResources, groupSaveRows, canStartGroupSave } from './resource-groups.js';
import { canRunManualNow, enqueueManualSave, activateManualSave, finishManualSave, cancelManualQueue } from './manual-group-save.js';

const claimedElsewhere = '匹配的标签已属于同一批次的其他来源，请核对原网页'; // 扫描和购买前均不得串组。
const purchaseBudgetMs = 90000; // 从认领原帖到允许最终确认，整组共用同一个截止时间。
const cleanupGraceMs = 3000; // 额外只允许归还标签和读取结果，不延长确认扣费的期限。
const cloudConfirmTimeoutMs = 15000; // 云端确认只允许有限时间，超时交给人工核对，不能卡住整个批次。
const cloudVerificationBudgetMs = 60000; // 单个资源的只读核验总预算，避免大量分段把按钮拖成无限等待。

// 停止自动确认，但保留提交痕迹，显式只读核验以后仍可使用原回执。
function stopCloudWait(row, reason) {
  row.status = 'needs_attention'; row.retrySafe = false; row.nextCheckAt = 0;
  row.cloudSubmissionUncertain = true; row.error = reason;
}

// 对没有取消接口的网盘查询增加本地截止时间；迟到的网络结果不会再次修改批次。
async function boundedCloudCheck(task, message, timeoutMs = cloudConfirmTimeoutMs) {
  let timer, controller;
  try {
    controller = new AbortController();
    return await Promise.race([
      Promise.resolve().then(() => task(controller.signal)).catch((error) => {
        if (error?.code === 'PLATFORM_TIMEOUT' || error?.code === 'PLATFORM_ABORTED') return { status: 'pending', message };
        throw error;
      }),
      new Promise((resolve) => { timer = setTimeout(() => { controller.abort(); resolve({ status: 'pending', message }); }, timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
    controller?.abort();
  }
}

// 读取手动来源的有效地址；pendingUrl 存在时优先使用即将提交的地址。
function manualTabUrl(tab) {
  return tab?.pendingUrl || tab?.url || '';
}

// 校验并构造临时页身份；逻辑页的稳定 id、网址和来源窗口保持不变。
function temporaryScanPage(page, tab) {
  if (!Number.isInteger(tab?.id) || !Number.isInteger(tab?.windowId)) throw new Error('手动来源标签身份无效，请点击“重新扫描此页”');
  const url = manualTabUrl(tab);
  if (!sameManualUrl(page.url, url)) throw new Error('手动来源网址已改变，请点击“重新扫描此页”');
  return { ...page, tabId: tab.id, windowId: tab.windowId, url, pendingUrl: tab.pendingUrl || '' };
}

// 临时标签发生跨窗口迁移时只检查占用，不把候选写进逻辑页绑定。
function tabAvailable(batch, page, tabId) {
  if (!Number.isInteger(tabId)) return true;
  return !batch.pages.some(other => other.id !== page.id && (other.tabId === tabId || other.protectionTarget?.tabId === tabId));
}

// 实际标签已被同批其他来源占用时抛出可识别错误，由扫描流程转成单页待处理。
function ensureTabAvailable(batch, page, tabId) {
  if (!Number.isInteger(tabId)) return;
  if (!tabAvailable(batch, page, tabId)) {
    throw Object.assign(new Error(claimedElsewhere), { scanIssue: 'tab_ambiguous' });
  }
}

// 只更新可变的浏览器标签编号；稳定的页面、组、资源身份和此前校准的数据不变。
function bindScanTab(batch, page, tabId) {
  if (!Number.isInteger(tabId) || page.tabId === tabId) return true;
  if (batch.pages.some(other => other.id !== page.id && other.tabId === tabId)) return false;
  page.tabId = tabId;
  for (const row of batch.resources) {
    for (const source of row.sources || []) if (source.pageId === page.id) source.tabId = tabId;
  }
  return true;
}

// 旧版本只留下浏览器英文错误；只读重试不会重新排入待购买、已提交或其他业务错误。
function canRetryTabLookup(page) {
  return ['needs_attention', 'failed'].includes(page.status) && !page.purchase &&
    (['tab_missing', 'tab_ambiguous'].includes(page.scanIssue) || isMissingTabError(page.error));
}

// 购买只使用确认时选定的窗口。匹配不唯一的组留待核对，不阻塞其他可确定的组。
const windowBlocked = page => ['purchase_window_missing', 'purchase_window_ambiguous'].includes(page.scanIssue);
// 只有用户重新确认购买，才重置「确定未发送」；后台 tick 不能在同一轮反复挑中它。
const readyToBuy = page => page.purchaseRequired && !page.purchase && !windowBlocked(page) &&
  page.scanIssue !== 'purchase_not_sent' && !['done', 'skipped'].includes(page.status);
// 只在用户再次明确购买时复核旧警告；仍有效的授权窗口不与迟到的页面抢执行权。
function canRecheckPurchase(page, time) {
  const purchase = page.purchase;
  return purchase && typeof purchase.token === 'string' &&
    ((purchase.state === 'done' && page.scanIssue === 'purchase_extract_failed') ||
      (['unknown', 'failed'].includes(purchase.state) && Number.isFinite(purchase.deadlineAt) && purchase.deadlineAt <= time));
}
function preparePurchaseWindow(batch, target, time = Date.now()) {
  for (const page of batch.pages) if (page.scanIssue === 'purchase_not_sent' && !page.purchase) {
    delete page.scanIssue; page.error = '';
  }
  for (const page of batch.pages) if (canRecheckPurchase(page, time)) {
    page.purchaseReview = page.purchase.token; // 复核仍绑定旧凭据，不根据日志文字推测是否扣费。
    page.status = 'queued'; page.error = '正在核对上次购买结果，只读取原帖';
  }
  if (!target) return;
  batch.purchaseWindowId = target.id;
  const byUrl = new Map(); // 完整网址包含查询及片段；正在导航的旧地址不能用于购买。
  for (const tab of target.tabs) {
    const url = tab.pendingUrl || tab.url;
    if (!byUrl.has(url)) byUrl.set(url, []);
    byUrl.get(url).push(tab.id);
  }
  for (const page of batch.pages) {
    if ((page.purchase && !page.purchaseReview) || ['done', 'skipped'].includes(page.status) || !/^https?:\/\//i.test(page.url)) continue;
    const matches = byUrl.get(page.url) || [];
    if (matches.length !== 1 || !bindScanTab(batch, page, matches[0])) {
      page.status = 'needs_attention';
      page.scanIssue = matches.length ? 'purchase_window_ambiguous' : 'purchase_window_missing';
      page.error = '未发送购买指令：选定窗口 ' + target.id + (matches.length ? ' 匹配多个标签或标签与其他组重复' : ' 未找到相同网址');
    } else {
      const retryLookup = windowBlocked(page) || canRetryTabLookup(page);
      page.windowId = target.id;
      if (page.purchaseRequired || retryLookup || page.purchaseReview) {
        page.status = page.purchaseReview || !page.purchaseRequired ? 'queued' : 'needs_attention';
        delete page.scanIssue; page.error = '';
      }
    }
  }
}

// 从网盘本次返回的顶层清单生成名称；部分清单只报告已读取数，不冒充总数。
function inspectedName(result) {
  const name = String(result.title || result.entries?.find((entry) => entry.name)?.name || '').trim(); // 不使用来源网页标题。
  const count = result.entries?.length || 0; // 顶层文件与文件夹数量，不统计目录内后代。
  if (!name || count <= 1) return name;
  return name + (result.inventoryComplete === true ? `（共 ${count} 项）` : `（已读取 ${count} 项）`);
}

// 持久任务调度器；状态先提交，随后才允许外部写入。后台重建绝不重放不明请求。
export function createBatchRunner({ store, scanner, providers, now = Date.now, notify = async () => {}, confirmTimeoutMs = cloudConfirmTimeoutMs, verificationBudgetMs = cloudVerificationBudgetMs }) {
  const inflight = new Map(); // 批次/任务键 -> Promise，跨重复 alarm 防止重复派发。
  const manualHolds = new Set(); // 只读弹窗诊断期间仍可登记转存，但暂不发出写入。
  let ticking = Promise.resolve(); // 调度决策串行，网络操作在决策之外执行。
  let wakeTimer, wakeAt = Infinity; // 短间隔即时唤醒；后台休眠后由持久 alarm 补偿。
  const hasInflight = (id) => [...inflight.keys()].some((key) => key.startsWith(id + ':'));
  const rowInFlight = (id,rowId) => inflight.has(id + ':row:' + rowId); // 与行的 saving 状态合用，区分真实转存和陈旧回执。
  // 单页手动扫描不是批次队列；暂停/停止它时直接落到终态，不能留下无人排空的过渡状态。
  const hasImmediateScan = (id) => [...inflight.keys()].some((key) => key.startsWith(id + ':page-now:'));
  async function update(id, mutate) {
    const batch = await store.updateBatch(id, mutate);
    await notify(batch.id, batch.revision, batch); // 通知复用已提交快照，不再为同一版本重读整批历史。
    return batch;
  }
  async function rowUpdate(id,rowId,mutate) {
    let learned; // 转存回执真正入库后才记名，名称库失败不可重发转存。
    const saved = await update(id,batch=>{
      const row = batch.resources.find(item=>item.id === rowId);
      if (row) { const before=row.status; mutate(row,batch); row.version++; if (row.status==='cloud_saved' && before!==row.status) learned=row.name; }
      return batch;
    });
    if (learned) await resourceConfig.remember([learned]).catch(error=>console.warn('[资源名库]',error.message));
    return saved;
  }
  // 调度快照与真正取得执行权之间可能发生用户编辑，原子比较版本后才锁定字段。
  async function claimRow(id, expected, mutate, guard = () => true) {
    let claimed = false;
    const batch = await update(id, (value) => {
      const row = value.resources.find((item) => item.id === expected.id);
      if (row && row.version === expected.version && row.status === expected.status && guard(value, row)) {
        mutate(row, value); row.version++; claimed = true;
      }
      return value;
    });
    return claimed ? batch : null;
  }
  // 记录单个任务的生命周期；异常不得造成未处理拒绝或新一轮重复写入。
  function dispatch(key, operation) {
    if (inflight.has(key)) return;
    const work = Promise.resolve().then(operation).catch((error) => console.error('[批量任务]', error));
    inflight.set(key, work);
    work.finally(() => { inflight.delete(key); tick().catch(console.error); });
  }
  // 仅保留最早的唤醒，避免几百条资源各自创建计时器。
  function wake(at) {
    if (at >= wakeAt) return;
    clearTimeout(wakeTimer); wakeAt = at;
    wakeTimer = setTimeout(() => { wakeAt = Infinity; tick().catch(console.error); }, Math.max(1, at - now()));
    wakeTimer.unref?.(); // Node 测试无需为已经暂停的批次保活。
  }
  // 同一资源的分段连续处理；不同资源之间从上次操作结束时开始计算间隔。
  function dispatchResource(batch, key, operation) {
    if (batch.lastResourceId !== key && (batch.nextResourceAt || 0) > now()) { wake(batch.nextResourceAt); return; }
    dispatch(batch.id + ':row:' + key, async () => {
      try { await operation(); }
      finally { await update(batch.id, (value) => {
        value.lastResourceId = key; value.nextResourceAt = now() + resourceDelay(value.settings.delaySeconds) * 1000; return value;
      }); }
    });
  }
  // 复用批量扫描的完整只读流程；单页入口额外接入已锁定的临时来源页。
  async function runScan(id, pageId, { resolveSource, direct = false } = {}) {
    const token = crypto.randomUUID(); // 与这次提取、页面和尝试次数绑定。
    const manual = typeof resolveSource === 'function'; // 只有单页手动重扫才允许替换实际标签身份。
    const batch = await update(id, (value) => {
      const page = value.pages.find((item) => item.id === pageId);
      if (!page) throw new Error('来源页不存在');
      if (!manual && !direct && (!['running', 'waiting'].includes(value.status) || !['auto', 'scan', 'validate', 'purchase'].includes(value.mode))) return value;
      page.status = 'loading'; page.token = token; page.attempts++; page.error = '';
      if (!(page.purchase?.state === 'done' && page.scanIssue === 'purchase_extract_failed')) delete page.scanIssue;
      return value;
    });
    const pageClaimed = batch.pages.find((item) => item.id === pageId);
    if (!manual && !direct && (!['loading'].includes(pageClaimed?.status) || pageClaimed.token !== token)) return batch;
    const page = pageClaimed;
    const needsExtraction = page.purchase?.state === 'done' && page.scanIssue === 'purchase_extract_failed'; // 已有解锁凭据时，重扫只补正文。
    const manualReceipt = direct && ((page.purchase?.submittedAt && ['unknown', 'failed'].includes(page.purchase.state)) || needsExtraction)
      ? page.purchase.token : null; // 单组重扫只能核对已有授权，绝不作废或重领令牌。
    let scanPage = page, releaseSource, result; // 只有本次创建的后台标签才带归还动作。
    let protectedTabId = page.tabId, protectedWindowId = page.windowId; // 记录真正完成握手/提取的临时标签，兼容扫描器内部换号。
    try {
      if (manual) {
        // resolver 在单页占位锁已经登记且状态已落盘后调用，普通调度永远不会触发它。
        const occupied = new Set(batch.pages.filter(other => other.id !== pageId)
          .flatMap(other => [other.tabId, other.protectionTarget?.tabId]).filter(Number.isInteger));
        const source = await resolveSource(page, occupied);
        releaseSource = source.release;
        scanPage = temporaryScanPage(page, source.tab);
        protectedTabId = scanPage.tabId; protectedWindowId = scanPage.windowId;
      }
      const scanOptions = { token, restoreDiscarded: batch.settings.restoreDiscarded,
        ...(page.purchaseReview && { refresh: true }), // 整批旧警告复核会刷新；手动重扫不打断正在查看的原帖。
        ...((page.purchaseReview || manualReceipt || needsExtraction) && { verifyPurchase: true }),
        ...(manual && { manualRescan: true, temporarySource: !!releaseSource }),
        onProtection: (original, tabId) => update(id, (value) => {
          const current = value.pages.find((item) => item.id === pageId);
          if (!current || current.token !== token || current.status !== 'loading') throw new Error('本次扫描已失效');
          if (manual) {
            ensureTabAvailable(value, current, tabId);
            protectedTabId = tabId; protectedWindowId = scanPage.windowId;
            // 跨窗口来源只保存实际保护目标，不能改写购买/批次绑定；同窗口换号仍可安全认领。
            current.protectionTarget = { tabId, windowId: scanPage.windowId, url: scanPage.url, originalAutoDiscardable: original ?? true };
            if (!releaseSource && scanPage.windowId === current.windowId && !bindScanTab(value, current, tabId)) throw Object.assign(new Error(claimedElsewhere), { scanIssue: 'tab_ambiguous' });
          } else if (!bindScanTab(value, current, tabId)) throw Object.assign(new Error(claimedElsewhere), { scanIssue: 'tab_ambiguous' });
          current.protected = true; current.originalAutoDiscardable = original ?? true; return value;
        }) };
      result = await scanner.scanTab(scanPage, scanOptions);
    } catch (error) {
      result = { status: error.scanIssue ? 'needs_attention' : (manual ? 'needs_attention' : 'failed'),
        reason: error.message, scanIssue: error.scanIssue, token };
    } finally {
      try { await releaseSource?.(); } catch { /* 标签已关闭或清理失败不覆盖正文扫描结果。 */ }
    }
    if (manual && result.status === 'done') {
      // 只接受同一临时标签、令牌及同 origin/path/query 的回包，再把片段归一回逻辑页网址。
      const responseUrl = result.url || result.extraction?.url;
      const extractionUrl = result.extraction?.url || responseUrl;
      const extractedTabId = result.extractedTabId ?? result.tabId; // 归还休眠页后 tabId 可能换号，extractedTabId 保留实际提取标签。
      const sameTab = result.token === token && extractedTabId === protectedTabId &&
        (result.windowId === undefined || result.windowId === protectedWindowId);
      if (!sameTab || !sameManualUrl(responseUrl, scanPage.url) || !sameManualUrl(extractionUrl, scanPage.url)) {
        result = { status: 'needs_attention', token, scanIssue: 'scan_identity_mismatch', reason: '提取响应与实际来源标签不匹配，请点击“重新扫描此页”' };
      } else {
        result = { ...result, url: page.url, extraction: { ...result.extraction, url: page.url } };
      }
    }
    const names = result.extraction ? await resourceConfig.names() : [];
    return await update(id, (value) => {
      const current = value.pages.find((item) => item.id === pageId);
      if (!current || current.token !== token) return value;
      // 异窗或临时页仍可提取，但不改写原购买凭据；普通旧文章没有下载框也沿用单页扫描语义。
      const originalReceipt = manualReceipt && !releaseSource && protectedWindowId === page.windowId &&
        protectedTabId === page.tabId && scanPage.url === page.url && (result.extraction?.purchaseBox || current.purchase?.requiresBox);
      const reviewingPurchase = !!current.purchase?.token && (needsExtraction || current.purchaseReview === current.purchase.token ||
        (originalReceipt && manualReceipt === current.purchase.token));
      delete current.purchaseReview;
      current.protected = false;
      delete current.protectionTarget;
      if (result.token === token && result.status === 'done') {
        if (manual && !tabAvailable(value, current, result.extractedTabId ?? result.tabId)) {
          current.status = 'needs_attention'; current.error = claimedElsewhere; current.scanIssue = 'tab_ambiguous'; return value;
        }
        if (!manual && !bindScanTab(value, current, result.tabId)) {
          current.status = 'needs_attention'; current.error = claimedElsewhere; current.scanIssue = 'tab_ambiguous'; return value;
        }
        if (manual && !releaseSource && scanPage.windowId === current.windowId && !bindScanTab(value, current, result.tabId)) {
          current.status = 'needs_attention'; current.error = claimedElsewhere; current.scanIssue = 'tab_ambiguous'; return value;
        }
        try {
          const box = result.extraction.purchaseBox; // 旧帖可能没有记录模板；有楼主下载框证据时不能用正文其他链接替代。
          const unproven = reviewingPurchase && ((manualReceipt && !needsExtraction) || current.purchase.requiresBox || box) && box !== 'unlocked';
          mergeExtraction(value, pageId, unproven ? { ...result.extraction, links: [], magnets: [] } : result.extraction,names);
          if (reviewingPurchase) {
            if (!unproven && !result.extraction.purchaseRequired && (result.extraction.links?.length || result.extraction.magnets?.length)) {
              current.purchase.state = 'done'; current.purchase.message = ''; delete current.scanIssue;
            } else if (result.extraction.purchaseRequired && ['unknown', 'failed'].includes(current.purchase.state) &&
                !Object.hasOwn(current.purchase, 'submittedAt') && Number.isFinite(current.purchase.deadlineAt) && current.purchase.deadlineAt <= now()) {
              // 确认按钮必须先持久化 submittedAt 才能点击；旧期限结束且没有该字段，才能安全作废旧令牌。
              current.previousPurchase = current.purchase;
              delete current.purchase;
              current.purchaseRetryFresh = true; current.error = '已核实上次未获确认授权，本轮将刷新原帖后重新购买';
            } else {
              current.status = 'needs_attention';
              if (current.purchase.state === 'done') current.scanIssue = 'purchase_extract_failed';
              current.error = current.purchase.state === 'done' ? '原帖已解锁但正文未识别到资源链接，请重新扫描此页' :
                '已核对原帖，仍未确认解锁；上次已有确认授权，不会重复购买，请核对站内记录';
              current.purchase.message = current.error;
            }
          }
          return value;
        }
        catch (error) {
          current.status = 'needs_attention'; current.scanIssue = 'scan_identity_mismatch'; current.error = error.message || '提取响应身份不匹配'; return value;
        }
      }
      current.status = result.status === 'done' ? 'needs_attention' : result.status;
      if (needsExtraction) current.scanIssue = 'purchase_extract_failed';
      else if (result.scanIssue) current.scanIssue = result.scanIssue;
      current.error = result.reason || '提取响应身份不匹配'; return value;
    });
  }
  // 分页地址共享帖子身份，已经处理过的帖子不允许第二次自动购买。
  function purchaseKey(url) {
    const value = new URL(url);
    const tid = value.pathname.match(/\/thread-(\d+)-/)?.[1] || (value.searchParams.get('mod') === 'viewthread' && value.searchParams.get('tid'));
    return tid ? value.origin + ':thread:' + tid : url;
  }
  // 一次只处理一个来源：先落盘身份，内容页再请求一次性确认授权。
  async function purchase(id, pageId) {
    const token = crypto.randomUUID();
    const batch = await update(id, (value) => {
      const page = value.pages.find((item) => item.id === pageId);
      // 从调度到取得执行权之间可能收到暂停/停止；旧调度不能再创建购买操作。
      if (!page || value.mode !== 'purchase' || !['running', 'waiting'].includes(value.status) || !readyToBuy(page)) return value;
      if (value.pages.some((item) => item.id !== pageId && item.purchase && purchaseKey(item.url) === purchaseKey(page.url))) {
        page.purchase = { state: 'duplicate' }; page.status = 'skipped'; page.error = '相同帖子已处理，已跳过以免重复购买';
      } else {
        page.purchase = { state: 'preparing', token, deadlineAt: now() + purchaseBudgetMs };
        page.status = 'purchasing'; page.error = '';
      }
      return value;
    });
    const page = batch.pages.find((item) => item.id === pageId);
    if (page?.purchase?.token !== token) return;
    const { deadlineAt } = page.purchase; // 后台、标签和内容脚本均使用此绝对时间，不随换号或重载重新计时。
    let result, timer;
    try {
      const work = scanner.purchaseTab(page, { batchId: id, token, deadlineAt, restoreDiscarded: batch.settings.restoreDiscarded,
        readPurchase: async () => (await store.getBatch(id)).pages.find((item) => item.id === pageId).purchase,
        onProtection: (original, tabId) => update(id, (value) => {
          const current = value.pages.find((item) => item.id === pageId);
          if (now() >= deadlineAt || current?.purchase?.token !== token || current.purchase.state !== 'preparing' ||
              current.status !== 'purchasing' || value.mode !== 'purchase' || !['running', 'waiting'].includes(value.status)) {
            throw new Error('本次购买已暂停或失效');
          }
          const previous = current.tabId; // 换号后保护的是新标签，保留它自己的原值。
          if (!bindScanTab(value, current, tabId)) throw new Error(claimedElsewhere);
          if (!current.protected || previous !== current.tabId) current.originalAutoDiscardable = original ?? true;
          current.protected = true; return value;
        }) });
      // 即使浏览器永远不返回，也释放调度名额；迟到回调只能报告结果，不能再领取确认权。
      result = await Promise.race([work, new Promise(resolve => {
        timer = setTimeout(() => resolve({ status: 'needs_attention', reason: '本组购买超时，请核对原帖及购买记录；不会再次提交' }),
          Math.max(1, deadlineAt + cleanupGraceMs - now()));
      })]);
    } catch (error) { result = { status: 'needs_attention', reason: error.message }; }
    finally { clearTimeout(timer); }
    const names = result.extraction ? await resourceConfig.names() : [];
    await update(id, (value) => {
      const current = value.pages.find((item) => item.id === pageId);
      if (current?.purchase?.token !== token) return value;
      delete current.purchaseRetryFresh;
      current.protected = false;
      // 原帖回报已经在同一笔写入中保存链接；迟到的超时、失联都不能覆盖这笔结果。
      if (current.purchase.state === 'done' && current.purchase.extractedAt) {
        if (result.token === token) bindScanTab(value, current, result.tabId);
        return value;
      }
      if (result.token === token && !bindScanTab(value, current, result.tabId)) {
        result = { status: 'needs_attention', reason: claimedElsewhere }; // 保守保留购买记录，不清空既有凭据。
      }
      if (result.status === 'done' && result.token === token && result.extraction && !result.extraction.purchaseRequired) {
        current.purchase.state = 'done'; current.purchase.message = ''; delete current.scanIssue;
        return mergeExtraction(value, pageId, result.extraction,names);
      }
      current.status = 'needs_attention';
      if (current.purchase.state === 'done') {
        // 原帖已经确认解锁；随后读取正文失败，不把确认降级为未知，也不重购。
        current.scanIssue = 'purchase_extract_failed'; current.error = purchaseExtractionError(result.reason);
      } else if (result.token === token && result.purchaseNotSent === true && current.purchase.state === 'preparing' && !current.purchase.submittedAt) {
        delete current.purchase;
        current.scanIssue = 'purchase_not_sent'; // 只跳过此来源；下次明确确认购买才能重试。
        current.error = '未发送购买指令：' + result.reason;
      } else {
        current.purchase.state = current.purchase.state === 'failed' ? 'failed' : 'unknown';
        current.error = current.purchase.message || result.reason || '购买后仍需解锁，请核对记录，勿重复购买';
        current.purchase.message = current.error; // 单独保留购买原因，后续只读扫描可能更新页面提示。
      }
      return value;
    });
  }
  function parsedRow(row) {
    const parsed = globalThis.NSParser.parseLink(row.url);
    if (!parsed) throw new Error('链接无效');
    parsed.pwd = row.pwd; // 显式空密码也必须覆盖链接中的旧值。
    return parsed;
  }
  // 独立校验只读取分享信息，保留原保存状态/分段/文件结果，支持再次主动校验。
  async function validateRow(id, expected) {
    const batch = await claimRow(id, expected, (row) => { row.validation = { status: 'checking' }; row.resourceName = ''; },
      (value) => value.mode === 'validate' && ['running', 'waiting'].includes(value.status));
    if (!batch) return;
    const row = batch.resources.find((item) => item.id === expected.id);
    let status = 'valid', message = '', size;
    let resourceName = '', entries, sourceKey; // 只留核对所需的真实元数据。
    try {
      if (row.passwordCandidates.length > 1) { status = 'conflict'; message = '多个提取码冲突，请编辑确认后再校验'; }
      else if (!providers[row.platform]?.inspectAvailability && !providers[row.platform]?.inspectShare) { status = 'unsupported'; message = '此平台暂不支持在线校验；可以保留本地记录'; }
      else {
        const result = await withPlatformLock(row.platform, () => (providers[row.platform].inspectAvailability || providers[row.platform].inspectShare)(parsedRow(row), {}));
        size = result.size; entries = snapshotExpectedEntries(result); sourceKey = result.inspectionKey;
        resourceName = inspectedName(result);
        const issue = result.ok ? null : result.status ? result : availabilityIssue(result.message || result.reason,row.pwd);
        status = issue?.status || 'valid'; message = issue?.message || '链接可用';
      }
    } catch (error) { ({status,message} = availabilityIssue(error.message,row.pwd)); }
    await rowUpdate(id, row.id, (value) => {
      value.validation = { runId: batch.validationRun, status, message, checkedAt: new Date(now()).toISOString() };
      value.resourceName = resourceName;
      if (entries?.length && !value.chunks?.length && !['cloud_saved','pending_confirmation'].includes(value.status) && !value.cloudSubmissionUncertain) {
        value.expectedEntries = entries; if (sourceKey) value.inspectionKey = sourceKey;
      }
      if (size) value.size = size;
    });
  }
  // 手动核验只查目标目录，历史回执仅用于定位，不能证明文件仍然存在。
  async function verifySavedRow(id, expected, runId) {
    const batch = await claimRow(id, expected, row => {
      row.saveVerification = {source:'destination',runId,status:'checking',message:'正在读取目标目录'};
    }, value => value.mode === 'verifySaved' && value.verificationRun === runId && ['running','waiting'].includes(value.status));
    if (!batch) return;
    const row = batch.resources.find(item => item.id === expected.id);
    const paths = new Set((row.chunks || []).flatMap(c => [c.receipt?.destination?.path,c.parameters?.dirPath]).filter(Boolean));
    const dir = paths.values().next().value || targetPath(batch,row); // 优先检查原提交的实际路径。
    let result;
    try {
      result = row.platform==='pikpak'&&providers.pikpak?.verifySavedRow ? await boundedCloudCheck(signal=>withPlatformLock('pikpak',()=>
        providers.pikpak.verifySavedRow(parsedRow(row),row,{signal}),{signal}),'PikPak 实际位置暂时无法核对；不会重复提交',verificationBudgetMs)
        : paths.size > 1 ? {status:'unconfirmed',message:'历史分段指向多个目标目录，请分别核对。'}
        : await boundedCloudCheck(signal => withPlatformLock(row.platform, () =>
          verifySavedDirectory(providers[row.platform],parsedRow(row),row,dir,{signal}), {signal}),
          '目标目录读取超时，本轮停止等待；不会重复转存。', verificationBudgetMs);
    } catch (error) { result = {status:'unconfirmed',message:error.message}; }
    const status = result.status === 'pending' ? 'unconfirmed' : result.status;
    await rowUpdate(id,row.id,(value,current) => {
      if (current.mode !== 'verifySaved' || current.verificationRun !== runId) return;
      const found = new Set(result.confirmedIds);
      value.saveVerification = {source:'destination',runId,status,message:result.message,checkedAt:new Date(now()).toISOString(),confirmed:found.size};
      if (result.expectedEntries?.length) value.expectedEntries = result.expectedEntries;
      if(result.destination?.mode==='pikpak-default'){
        value.destination=result.destination;
        for(const chunk of value.chunks||[]){const d=result.locations?.find(x=>x.fileId===chunk.receipt?.destination?.fileId);if(d)chunk.receipt.destination=d;}
      }
      for (const chunk of value.chunks || []) if (chunk.entryIds?.length && chunk.entryIds.every(key => found.has(String(key)))) chunk.status = 'confirmed';
      if (status === 'confirmed') {
        value.dirPath = result.destination?.mode==='pikpak-default' ? result.destination.path : dir; value.status = 'cloud_saved'; value.recordedAt ||= NSParser.nowStr(); value.retrySafe = false;
        value.confirmAttempts = 0; value.nextCheckAt = 0; value.error = ''; value.cloudSubmissionUncertain = false;
      } else if (value.status === 'pending_confirmation') stopCloudWait(value, result.message);
    });
  }
  async function processRow(id, rowId) {
    // 单组和全批复用相同转存检查点；每次认领都重新检查持久范围和运行状态。
    const mayProcess = current => ['running','waiting'].includes(current.status) &&
      (current.mode === 'auto' || current.mode === 'groupSave' && groupSaveRows(current).some(item => item.id === rowId));
    let batch = await store.getBatch(id);
    if (!batch || !mayProcess(batch)) return;
    let row = batch.resources.find((item) => item.id === rowId);
    if (row.mode === 'local') {
      if (!await claimRow(id, row, (value, current) => { lockTargetPath(current,value,new Date(now())); value.status = 'saving'; },
        mayProcess)) return;
      // 存储层将 local_saved 与本机记录一同提交，不代表外部文本已写好。
      await rowUpdate(id, rowId, (value) => { value.status = 'local_saved'; value.fileStatus = 'pending'; value.recordedAt ||= NSParser.nowStr(); value.error = ''; });
      return;
    }
    const provider = providers[row.platform];
    if (!provider) return rowUpdate(id, rowId, (value) => { value.status = 'needs_attention'; value.error = '此平台仅支持本地记录'; });
    if (row.status === 'pending_validation') {
      if (!await claimRow(id, row, (value) => { value.status = 'validating'; value.resourceName = ''; },
        mayProcess)) return;
      try {
        const inspection = await withPlatformLock(row.platform, () => provider.inspectShare(parsedRow(row), {}));
        await rowUpdate(id, rowId, (value) => {
          value.size = inspection.size || value.size;
          value.resourceName = inspectedName(inspection);
          if (!inspection.ok || !inspection.inventoryComplete || !inspection.entries?.length || !inspection.maxChunkSize) {
            value.status = 'needs_attention'; value.error = inspection.reason || inspection.message || '分享清单不完整，不能保证全部保存'; return;
          }
          value.chunks = [];
          value.expectedEntries = snapshotExpectedEntries(inspection);
          if (['pikpak','xunlei'].includes(row.platform)) value.inspectionKey = inspection.inspectionKey || '';
          const count = Math.max(1, Math.floor(inspection.maxChunkSize));
          for (let i = 0; i < inspection.entries.length; i += count) {
            value.chunks.push({ id: crypto.randomUUID(), entryIds: inspection.entries.slice(i, i + count).map((entry) => String(entry.id)), status: 'queued' });
          }
          value.status = 'ready'; value.error = ''; value.readAttempts = 0;
        });
      } catch (error) {
        await rowUpdate(id, rowId, (value) => {
          value.readAttempts = (value.readAttempts || 0) + 1;
          value.status = value.readAttempts < 3 ? 'pending_validation' : 'failed';
          value.nextCheckAt = now() + 60000 * value.readAttempts; value.error = error.message; value.retrySafe = true;
        });
      }
      return;
    }
    // 每次只处理一个分段，已确认的分段在恢复、重试时均不会再提交。
    const chunk = row.chunks.find((item) => item.status !== 'confirmed');
    if (!chunk) return rowUpdate(id, rowId, (value) => {
      if (value.chunks?.length) {
        // 只有至少一个分段且全部已确认才是云端完成；空分段不能制造空文件夹。
        value.status = 'cloud_saved'; value.recordedAt ||= NSParser.nowStr(); if (value.fileStatus === 'none') value.fileStatus = 'pending'; value.error = '';
      } else {
        const wasPending = value.status === 'pending_confirmation';
        value.status = 'needs_attention'; value.retrySafe = false; value.nextCheckAt = 0;
        if (wasPending) value.cloudSubmissionUncertain = true;
        value.error = '没有已提交的转存分段，未确认保存；不会自动重复提交';
      }
    });
    const confirming = row.status === 'pending_confirmation' || !!(chunk.receipt || chunk.operationId); // 旧行即使标成就绪也不重放已提交分段。
    if (confirming && !canQuerySaveReceipt(row.platform, chunk.receipt)) return rowUpdate(id, rowId, (value) => {
      value.status = 'needs_attention'; value.retrySafe = false; value.nextCheckAt = 0;
      value.cloudSubmissionUncertain = true;
      value.error = '没有可查询的云端回执，请到网盘核对；不会自动重复提交'; value.confirmAttempts = 5;
    });
    if (!confirming) {
      batch = await claimRow(id, row, (value, currentBatch) => {
        lockTargetPath(currentBatch,value,new Date(now())); // 在锁定首次请求前读取共用目录，不采用旧批次遗留的行级路径。
        value.status = 'saving'; value.retrySafe = false;
        const current = value.chunks.find((item) => item.id === chunk.id);
        current.status = 'saving'; current.operationId = crypto.randomUUID(); value.lastCloudWrite = current.operationId;
        current.parameters = { url: value.url, pwd: value.pwd, dirPath: value.dirPath, version: value.version, entryIds: current.entryIds };
      }, mayProcess);
      if (!batch) return;
      row = batch.resources.find((item) => item.id === rowId);
    }
    let result;
    let checkpointed = !!chunk.receipt; // 适配器在真正转存 POST 前持久化；此前异常可安全修正。
    try {
      const operation = (signal) => withPlatformLock(row.platform, () => confirming
        ? provider.confirmChunk(parsedRow(row), chunk.receipt, { signal })
        : provider.saveChunk(parsedRow(row), { dirPath: row.dirPath, entryIds: chunk.entryIds, ...(['pikpak','xunlei'].includes(row.platform) ? { inspectionKey: row.inspectionKey } : {}) }, async (receipt) => {
          await rowUpdate(id, rowId, (value) => { value.chunks.find((item) => item.id === chunk.id).receipt = receipt; });
          checkpointed = true;
        }), confirming ? { signal, timeoutMs: confirmTimeoutMs, kind: 'read' } : undefined);
      result = confirming
        ? await boundedCloudCheck(operation, '云端确认超时，请人工核对目标目录；不会重复提交', confirmTimeoutMs)
        : await operation();
    } catch (error) {
      if (!confirming && !checkpointed && ['pikpak','xunlei'].includes(row.platform) && error.reason === 'session_changed') {
        // 旧清单没有账号归属或账号已经变更；人工重新校验，保留已确认分段。
        await rowUpdate(id, rowId, value => {
          const current = value.chunks.find(item => item.id === chunk.id);
          delete current.operationId; delete current.parameters;
          current.status = 'queued';
          value.status = 'needs_attention'; value.retrySafe = false; value.error = error.message;
        });
        return;
      }
      result = { status: confirming || checkpointed ? 'pending' : 'failed', message: error.message, retrySafe: !confirming && !checkpointed };
    }
    await rowUpdate(id, rowId, (value) => {
      const current = value.chunks.find((item) => item.id === chunk.id);
      if (result.receipt) current.receipt = result.receipt;
      current.status = result.status === 'confirmed' ? 'confirmed' : result.status === 'failed' ? 'failed' : 'pending';
      current.message = result.message || '';
      if (result.status === 'failed' && result.retrySafe && !current.receipt) { delete current.operationId; delete current.parameters; }
      value.destination = current.receipt?.destination || value.destination;
      value.retrySafe = !!result.retrySafe;
      value.error = result.message || '';
      if (current.status === 'confirmed') {
        value.status = value.chunks.every((item) => item.status === 'confirmed') ? 'cloud_saved' : 'ready';
        if (value.status === 'cloud_saved') { value.recordedAt ||= NSParser.nowStr(); if (value.fileStatus === 'none') value.fileStatus = 'pending'; value.cloudSubmissionUncertain = false; }
        value.confirmAttempts = 0; value.nextCheckAt = 0;
      } else if (current.status === 'failed') value.status = 'failed';
      else {
        const attempts = (value.confirmAttempts || 0) + (confirming ? 1 : 0);
        value.confirmAttempts = attempts;
        if (attempts >= 5 || !canQuerySaveReceipt(value.platform, current.receipt)) {
          const reason = attempts >= 5 ? '确认次数已用尽' : '缺少可查询的完成回执';
          stopCloudWait(value, reason + '，已停止自动等待；请核对网盘目标目录。' + (result.message || ''));
        } else {
          value.status = 'pending_confirmation'; value.nextCheckAt = now() + 60000;
          value.error ||= '已提交，等待远端完成确认；不要重复保存';
        }
      }
    });
  }
  async function schedule() {
    clearTimeout(wakeTimer); wakeAt = Infinity;
    for (let batch of await store.listBatches()) {
      if (['pausing', 'stopping'].includes(batch.status) && !hasInflight(batch.id)) {
        await update(batch.id, (value) => { value.status = value.status === 'pausing' ? 'paused' : 'stopped'; if (value.manualSaveQueue?.length) wake(now()); return value; });
        continue;
      }
      // 迁移旧版本遗留的 exhausted pending_confirmation，防止界面一直显示“待远端确认”。
      if (batch.mode === 'auto' && batch.resources.some((row) => row.status === 'pending_confirmation' &&
          (row.confirmAttempts >= 5 || !(row.chunks || []).length))) {
        batch = await update(batch.id, (value) => {
          if (value.mode !== 'auto' || ['pausing', 'stopping'].includes(value.status)) return value;
          for (const row of value.resources) if (row.status === 'pending_confirmation' &&
              (row.confirmAttempts >= 5 || !(row.chunks || []).length)) {
            row.status = 'needs_attention'; row.retrySafe = false; row.nextCheckAt = 0;
            row.cloudSubmissionUncertain = true;
            row.error ||= row.confirmAttempts >= 5 ? '云端确认次数已用尽，请人工核对目标目录；不会再次提交'
              : '保存请求结果未知且没有回执，请人工核对目标目录；不会再次提交'; row.version++;
          }
          return value;
        });
      }
      if (canRunManualNow(batch) && !manualHolds.has(batch.id)) {
        if (hasInflight(batch.id)) continue; // 等待这一笔网络调用返回，不打断或并发重发。
        const pending = batch.manualSaveQueue.length;
        batch = await update(batch.id, value => { activateManualSave(value); return value; });
        if (batch.manualSaveQueue.length && batch.manualSaveQueue.length < pending) wake(now());
      }
      if (!['running', 'waiting'].includes(batch.status)) continue;
      // 组转存直接使用已提取的链接，根本不进入页面扫描和购买队列。
      const singleGroup = batch.mode === 'groupSave', saving = singleGroup || batch.mode === 'auto';
      const saveRows = singleGroup ? groupSaveRows(batch) : batch.resources;
      // “校验网盘保存结果”是独立的只读队列，不扫描标签页，也不会进入购买或保存流程。
      if (batch.mode === 'verifySaved') {
        if (!hasInflight(batch.id)) {
          const row = batch.resources.find(item => pendingSaveVerification(item, batch.verificationRun));
          // 只读核验不继承上次保存的资源间隔，避免旧的 nextResourceAt 让按钮等待数分钟。
          if (row) dispatch(batch.id + ':verify:' + row.id, () => verifySavedRow(batch.id, row, batch.verificationRun));
        }
        if (!hasInflight(batch.id)) {
          const waiting = batch.resources.some(row => pendingSaveVerification(row, batch.verificationRun));
          const status = waiting ? 'waiting' : 'completed';
          if (batch.status !== status) await update(batch.id, (value) => {
            if (value.mode === 'verifySaved' && value.verificationRun === batch.verificationRun && ['running', 'waiting'].includes(value.status)) {
              value.status = status;
              if (status === 'completed' && value.manualSaveQueue?.length) wake(now());
            }
            return value;
          });
        }
        continue;
      }
      let scanning = [...inflight.keys()].filter((key) => key.startsWith(batch.id + ':page:')).length;
      for (const page of singleGroup ? [] : batch.pages) {
        if (scanning >= batch.settings.concurrency) break;
        const key = batch.id + ':page:' + page.id;
        if (page.status === 'queued' && !inflight.has(key)) { scanning++; dispatch(key, () => runScan(batch.id, page.id)); }
      }
      // 先汇合本轮全部来源，再进行写入，避免后来扫描到的密码冲突错过确认机会。
      if (!hasInflight(batch.id) && (singleGroup || !batch.pages.some((page) => ['queued', 'loading'].includes(page.status)))) {
        if (batch.mode === 'purchase') {
          const page = batch.pages.find(readyToBuy);
          if (page) dispatchResource(batch, 'purchase:' + page.id, () => purchase(batch.id, page.id));
        }
        const rows = batch.mode === 'validate'
          ? batch.resources.filter((row) => row.mode !== 'skip' && (row.validation?.runId !== batch.validationRun || row.validation?.status === 'queued'))
          : saving ? saveRows.filter((row) => ['pending_validation', 'ready', 'pending_confirmation'].includes(row.status) && !(row.status === 'pending_confirmation' && row.confirmAttempts >= 5)) : [];
        const row = rows.find((item) => batch.mode === 'validate' || (item.nextCheckAt || 0) <= now());
        if (row) dispatchResource(batch, row.id, () => batch.mode === 'validate' ? validateRow(batch.id, row) : processRow(batch.id, row.id));
        else for (const item of rows) if (item.nextCheckAt > now()) wake(item.nextCheckAt);
      }
      if (!hasInflight(batch.id)) {
        const waiting = batch.mode === 'purchase' ? batch.pages.some(readyToBuy) : batch.mode === 'validate'
          ? batch.resources.some((row) => row.mode !== 'skip' && (row.validation?.runId !== batch.validationRun || row.validation?.status === 'queued'))
          : saving && saveRows.some((row) => ['pending_validation', 'ready'].includes(row.status) ||
            row.status === 'pending_confirmation' && (row.confirmAttempts || 0) < 5);
        const status = waiting ? 'waiting' : 'completed'; // 本轮结束不代表全部购买成功，警告保留在对应组。
        if (batch.status !== status) await update(batch.id, (value) => {
          if (value.mode === batch.mode && ['running', 'waiting'].includes(value.status)) {
            value.status = status;
            if (status === 'completed') {
              if (value.mode === 'groupSave') finishManualSave(value);
              if (value.manualSaveQueue?.length || value.status === 'running') wake(now());
            }
          }
          return value;
        });
      }
    }
  }
  // 空闲批次只重扫指定来源页；不改批次调度状态、不触发其他页面、购买或资源转存。
  async function scanPageNow(id, pageId, options = {}) {
    const key = id + ':page-now:' + pageId;
    if (hasInflight(id)) throw new Error('批次已有在途任务，请先暂停后再单页重扫');
    let release;
    const reservation = new Promise((resolve) => { release = resolve; }); // 先登记占位，防止并发调用在首个 await 前同时通过检查。
    inflight.set(key, reservation);
    try {
      const batch = await store.getBatch(id);
      if (!batch) throw new Error('批次不存在');
      if (batch.fileLease?.bulkLocal) throw new Error('请等待批量本地写入完成');
      if (['running', 'waiting', 'pausing', 'stopping', 'scanning'].includes(batch.status)) {
        throw new Error('批次正在执行，请先暂停后再单页重扫');
      }
      const page = batch.pages.find((item) => item.id === pageId);
      if (!page) throw new Error('来源页不存在');
      if (['loading', 'purchasing'].includes(page.status) || ['preparing', 'submitted'].includes(page.purchase?.state)) {
        throw new Error('该来源页已有在途扫描或购买，请等待完成后再重扫');
      }
      return await runScan(id, pageId, { ...options, direct: true }); // 直接返回最终提交快照，避免单页重扫再读取整批历史。
    } finally {
      if (inflight.get(key) === reservation) inflight.delete(key);
      release(); if ((await store.getBatch(id))?.manualSaveQueue?.length) wake(now());
    }
  }
  function tick() { const work = ticking.then(schedule); ticking = work.catch(() => {}); return work; }
  // 人工请求与自动重试是两个入口：写入仍走同一调度器、网盘锁和回执检查点。
  async function manualGroupSave(id, request) {
    let message;
    await update(id, batch => {
      message = enqueueManualSave(batch,request,rowId => rowInFlight(id,rowId)); return batch;
    });
    await tick(); return message;
  }
  async function start(id, { mode = 'auto', purchaseWindow, groupId } = {}) {
    if (!['auto', 'scan', 'validate', 'purchase', 'verifySaved','groupSave'].includes(mode)) throw new Error('无效执行模式');
    await update(id, (batch) => {
      if (batch.fileLease?.bulkLocal) throw new Error('请等待批量本地写入完成');
      // 空闲批次可直接进入只读核验；若仍处于 waiting，只有旧 auto 批次且没有在途任务可以接管。
      const switchToReadOnlyVerification = mode === 'verifySaved' && !hasInflight(id) &&
        (!['running', 'waiting'].includes(batch.status) || (batch.mode === 'auto' && batch.status === 'waiting'));
      if (mode === 'verifySaved' && !switchToReadOnlyVerification) throw new Error('批次仍有在途任务，不能切换到云端核验');
      if (hasInflight(id) || ['pausing', 'stopping'].includes(batch.status) ||
          (!switchToReadOnlyVerification && ['running', 'waiting'].includes(batch.status))) throw new Error('请先暂停当前操作');
      batch.mode = mode; batch.status = 'running';
      if (mode === 'groupSave') {
        if (!batch.groups.some(group => group.id === groupId)) throw new Error('指定网页组不存在');
        const rows = groupResources(batch,groupId).filter(canStartGroupSave);
        if (!rows.length) throw new Error('此组没有可安全转存的云端链接；已保存、本地、跳过或待核对项不重复提交');
        batch.groupSave = {groupId, ids:rows.map(row => row.id)};
        for (const row of rows) if (['failed','needs_attention'].includes(row.status)) {
          row.status = row.chunks?.length ? 'ready' : 'pending_validation'; row.error = ''; row.readAttempts = 0; row.nextCheckAt = 0; row.version++;
        }
      } else delete batch.groupSave;
      if (mode === 'purchase') preparePurchaseWindow(batch, purchaseWindow, now());
      if (mode === 'scan') {
        for (const page of batch.pages) if (canRetryTabLookup(page)) page.status = 'queued';
      }
      if (mode === 'validate') batch.validationRun = crypto.randomUUID();
      if (mode === 'verifySaved') {
        batch.verificationRun = crypto.randomUUID();
        for (const row of batch.resources) if (row.mode === 'cloud') {
          row.saveVerification = {source:'destination',runId:batch.verificationRun,status:'queued',message:'等待核对目标目录'}; row.version++;
        }
      }
      return batch;
    });
    await tick();
  }
  async function pause(id) { await update(id, (batch) => { cancelManualQueue(batch); batch.status = hasImmediateScan(id) || !hasInflight(id) ? 'paused' : 'pausing'; return batch; }); await tick(); }
  async function stop(id) { await update(id, (batch) => { cancelManualQueue(batch); batch.status = hasImmediateScan(id) || !hasInflight(id) ? 'stopped' : 'stopping'; return batch; }); await tick(); }
  // 恢复和重试也按本次确认取窗口，不在已有在途操作期间改绑。
  function prepareRestart(batch, purchaseWindow) {
    if (batch.fileLease?.bulkLocal) throw new Error('请等待批量本地写入完成');
    if (hasInflight(batch.id) || ['running', 'waiting', 'pausing', 'stopping'].includes(batch.status)) throw new Error('请先暂停当前操作');
    if (batch.mode === 'purchase') preparePurchaseWindow(batch, purchaseWindow, now());
  }
  async function resume(id, {purchaseWindow} = {}) {
    await update(id, (batch) => {
      prepareRestart(batch, purchaseWindow);
      batch.status = 'running';
      for (const row of batch.mode === 'groupSave' ? groupSaveRows(batch) : batch.resources) { row.nextCheckAt = 0; if (row.status === 'pending_confirmation') row.confirmAttempts = 0; }
      return batch;
    });
    await tick();
  }
  async function retryFailed(id, {purchaseWindow} = {}) {
    await update(id, (batch) => {
      prepareRestart(batch, purchaseWindow);
      if (batch.mode !== 'groupSave') for (const page of batch.pages) if (page.status === 'failed' && !page.purchase) page.status = 'queued';
      for (const row of batch.mode === 'groupSave' ? groupSaveRows(batch).filter(canStartGroupSave) : batch.resources) if (row.status === 'failed' && row.retrySafe) {
        row.status = row.chunks.length ? 'ready' : 'pending_validation'; row.nextCheckAt = 0; row.readAttempts = 0;
      }
      batch.status = 'running'; return batch;
    });
    await tick();
  }
  async function recover({ browserRestart = false } = {}) {
    for (const batch of await store.listBatches()) {
      for (const page of batch.pages.filter((item) => item.protected)) {
        // 手动跨窗口重扫的真实标签不在 page.tabId 上，恢复必须使用单独快照避免误改旧页。
        await scanner.restoreProtection?.(page.protectionTarget || page);
      }
      await update(batch.id, (value) => {
        const recovered = recoverBatch(value, { browserRestart });
        if (browserRestart) cancelManualQueue(recovered);
        for (const page of recovered.pages) { page.protected = false; delete page.protectionTarget; }
        return recovered;
      });
    }
  }
  // 诊断释放或文件写入结束后唤醒，不为没有手动请求的批次额外调度。
  function holdManual(id, on) { if (on) manualHolds.add(id); else manualHolds.delete(id); }
  return { start, pause, stop, resume, retryFailed, recover, tick, scanPageNow, manualGroupSave, holdManual, rowInFlight, hasInflight, update };
}
