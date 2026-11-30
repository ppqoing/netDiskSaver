import { isOwnTab } from '../workbench/navigation.js';

// 独立清理预算：浏览器 API 无回执时停止等待，不让恢复设置吞掉已知业务结果。
async function cleanupStep(operation, deadline) {
  if (Date.now() >= deadline) throw new Error('标签清理超时');
  let timer;
  try {
    return await Promise.race([operation(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('标签清理超时')), Math.max(1, deadline - Date.now()));
    })]);
  } finally { clearTimeout(timer); }
}

// Chromium 在标签被替换或关闭时返回此错误；权限、缺脚本和页面导航不能按换号处理。
export function isMissingTabError(message) {
  return /^(?:No tab with id|Invalid tab ID):\s*\d+\.?$/i.test(String(message));
}

// 比较完整窗口和地址身份；丢弃页可能暂时没有实际 URL，但待加载地址不能冲突。
function sameSource(page, tab) {
  if (!tab || tab.windowId !== page.windowId) return false;
  const pending = tab.pendingUrl || '';
  if (pending && pending !== page.url) return false;
  if (tab.url === page.url) return true;
  return !tab.url && pending === page.url && (tab.discarded || tab.status === 'unloaded');
}

// 站内付款 POST 可能短暂离开原帖；只允许同窗口同标签进入已核实的付款端点。
function isPaymentTransition(page, tab) {
  if (!tab || tab.windowId !== page.windowId || tab.id !== page.tabId) return false;
  const urls = [tab.url, tab.pendingUrl].filter(Boolean);
  const payment = urls.some(address => {
    try {
      const source = new URL(page.url), target = new URL(address);
      return target.origin === source.origin && target.pathname.endsWith('/plugin.php') &&
        target.searchParams.get('id') === 'jnpar_pansell:pay';
    } catch { return false; }
  });
  return payment && urls.every(address => address === page.url || (() => {
    try {
      const source = new URL(page.url), target = new URL(address);
      return target.origin === source.origin && target.pathname.endsWith('/plugin.php') &&
        target.searchParams.get('id') === 'jnpar_pansell:pay';
    } catch { return false; }
  })());
}

// 指定窗口的按需扫描器：不偷焦点，不刷新已有表单，不接受导航前的响应。
export function createTabScanner(browser = globalThis.chrome) {
  async function snapshotWindow(windowId) {
    const window = await browser.windows.get(windowId);
    if (window.type !== 'normal' || window.alwaysOnTop) throw new Error('请选择普通浏览器窗口');
    return (await browser.tabs.query({ windowId })).filter(tab => !isOwnTab(browser, tab));
  }

  // 归还本次实际借用的标签。浏览器重新丢弃时可能再次换号，最终编号随结果返回。
  async function releaseTab(page, original, restoreDiscarded, activated, result) {
    const deadline = Date.now() + 1000; // 整段清理共用一秒，不按步骤累加等待。
    const bounded = operation => cleanupStep(operation, deadline);
    try {
      const owner = await bounded(() => browser.tabs.get(original.id));
      if (owner.id !== original.id || owner.windowId !== page.windowId) return;
      await bounded(() => browser.tabs.update(original.id, { autoDiscardable: original.autoDiscardable ?? true }));
      // 仅归还原本已卸载的后台页；保留用户/浏览器明确禁止丢弃或正在使用的页。
      const wasUnloaded = original.discarded || original.status === 'unloaded';
      if (!restoreDiscarded || !wasUnloaded || original.autoDiscardable === false || original.active || original.audible || activated()) return;
      const current = await bounded(() => browser.tabs.get(original.id));
      if (!current.active && !current.audible && !current.frozen && !current.pendingUrl &&
          current.status === 'complete' && !activated() && sameSource(page, current)) {
        const sleeping = await bounded(() => browser.tabs.discard(original.id));
        if (sameSource(page, sleeping)) result.tabId = sleeping.id;
      }
    } catch { /* 已关闭的标签无需恢复，不改动其他页。 */ }
  }

  // 只有只读提取允许换号：独立扫描和购买前检查均只在原窗口按完整网址匹配一次。
  async function scanTab(page, options = {}) {
    const retryAction = options.manualRescan ? '重新扫描此页' : options.takeProtection ? '一键购买资源' : '仅扫描';
    // 手动只读任务可能在定位后又失去标签，不应引导用户重绑或重启整批。
    const manualMissing = '刚定位的标签已关闭或移动；请直接点本组“重新扫描此页”';
    const deadline = Date.now() + (options.timeoutMs ?? 30000); // 换号不重置整页扫描时限。
    const run = tabId => scanBoundTab({ ...page, tabId }, { ...options, deadline });
    const first = await run(page.tabId);
    if (!isMissingTabError(first.reason)) return first;
    const attention = (scanIssue, reason) => ({ status: 'needs_attention', token: options.token, scanIssue, reason });
    // 临时页由调用方创建并负责关闭，失效时绝不改派到用户的同址标签。
    if (options.temporarySource) return attention('tab_missing', manualMissing);
    const stopped = () => options.signal?.aborted || Date.now() >= deadline;
    const interrupted = () => attention('tab_missing', '标签编号已改变，本次检查已中断，可再次点击“' + retryAction + '”');
    if (stopped()) return interrupted();
    let tabs;
    try { tabs = await cleanupStep(() => browser.tabs.query({ windowId: page.windowId }), deadline); }
    catch (error) {
      if (!/^No window with id:/i.test(error.message)) return attention('tab_missing', error.message);
      return attention('tab_missing', options.manualRescan ? manualMissing : '原窗口已关闭；请选择原工作区窗口并点击“重绑所选窗口”');
    }
    const matches = tabs.filter(tab => Number.isInteger(tab.id) && sameSource(page, tab));
    if (!matches.length) return attention('tab_missing', options.manualRescan ? manualMissing : '原窗口未找到相同网址；请恢复该标签后点“' + retryAction + '”，若窗口已更换请先重绑');
    if (matches.length !== 1) return attention('tab_ambiguous', '原窗口有多个相同网址，未自动选择；请核对后保留一个，再点“' + retryAction + '”');
    if (stopped()) return interrupted();
    const retry = await run(matches[0].id);
    return isMissingTabError(retry.reason) ? attention('tab_missing', '重试时标签再次消失，请待标签稳定后再点“' + retryAction + '”') : retry;
  }

  // 在指定编号上重新握手校验文档；只恢复本次确实借用过的内存设置。
  async function scanBoundTab(page, { token, signal, deadline = Date.now() + 30000, restoreDiscarded = false, onProtection = async () => {}, takeProtection, temporarySource = false, refresh = false, verifyPurchase = false }) {
    let original; // 临时保护前保存的标签属性，只恢复本次借用的设置。
    let protectedHere = false, outcome; // 操作前拒绝的候选不触碰；重新休眠后的最终编号随结果返回。
    let changed = false;
    let activated = false;
    let tracking = false;
    let awaitingCommit = temporarySource && !takeProtection, redirected = false; // 仅自建只读临时页允许等待初始空文档提交。
    let timer;
    let sentToken = token, extractionPending = false; // 结束/取消时只清理自己登记的正文观察器。
    let phase = '定位原标签'; // 附在超时警告上，区分载入、握手与正文提取。
    const timedOut = () => Object.assign(new Error('扫描超时（' + phase + '）'), { scanIssue: 'scan_timeout' });
    const navigation = (id, info) => {
      if (id !== page.tabId) return;
      if (awaitingCommit && info.url && info.url !== 'about:blank' && info.url !== page.url) redirected = true;
      if (tracking && (info.url || info.status === 'loading')) changed = true;
    };
    const activation = (info) => { if (info.tabId === page.tabId) activated = true; };
    const aborted = () => { if (signal?.aborted) throw new Error('扫描已暂停'); };
    const pause = async () => {
      aborted();
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw timedOut();
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, remaining)));
    };
    // 每个通信步骤都有剩余期限，后台不无限等待失效内容脚本。
    async function bounded(operation) {
      aborted();
      try {
        return await Promise.race([operation, new Promise((_, reject) => {
          timer = setTimeout(() => reject(timedOut()), Math.max(1, deadline - Date.now()));
        })]);
      } finally { clearTimeout(timer); }
    }
    browser.tabs.onUpdated.addListener(navigation);
    browser.tabs.onActivated.addListener(activation);
    try {
      original = await bounded(browser.tabs.get(page.tabId));
      if (awaitingCommit) {
        phase = '等待临时页提交原网址';
        while (true) {
          aborted();
          if (Date.now() >= deadline) throw timedOut();
          if (redirected || original.id !== page.tabId || original.windowId !== page.windowId ||
              (original.pendingUrl && original.pendingUrl !== page.url)) throw new Error('临时标签已移动或跳往其他地址，请重新扫描此页');
          if (original.url === page.url) break;
          if (original.url && original.url !== 'about:blank') throw new Error('临时标签已跳往其他地址，请重新扫描此页');
          await pause();
          original = await bounded(browser.tabs.get(page.tabId));
        }
        awaitingCommit = false;
      }
      if (original.id !== page.tabId || !sameSource(page, original)) throw new Error('标签已移动或地址已改变，请重扫');
      if (!/^https?:\/\//i.test(page.url)) throw new Error('此页面不支持扫描');
      aborted();
      phase = '登记标签保护';
      await bounded(Promise.resolve().then(() => onProtection(original.autoDiscardable, page.tabId)));
      protectedHere = true; // update 失败也可能已经改变浏览器状态，finally 必须尝试回收。
      await bounded(browser.tabs.update(page.tabId, { autoDiscardable: false }));
      const wake = original.discarded || original.frozen || original.status === 'unloaded' || refresh || (takeProtection && page.purchaseRetryFresh);
      let oldInstanceId = '';
      if (wake) {
        // 冻结/丢弃页有时仍能响应旧脚本；记录旧实例，重载后必须握手到新文档。
        if (!original.discarded && original.status !== 'unloaded') {
          let probeTimer;
          try {
            const probeBudget = Math.min(250, Math.max(1, deadline - Date.now()));
            const oldPing = await Promise.race([browser.tabs.sendMessage(page.tabId, { type: 'batch.ping' }),
              new Promise((_, reject) => { probeTimer = setTimeout(() => reject(new Error('旧文档握手超时')), probeBudget); })]);
            if (oldPing?.url === page.url && oldPing.instanceId) oldInstanceId = oldPing.instanceId;
          } catch (error) {
            if (isMissingTabError(error.message)) throw error;
            // 冻结页旧脚本可能不响应；短探测结束后仍要尝试唤醒。
          } finally { clearTimeout(probeTimer); }
        }
        phase = '唤醒原标签';
        await bounded(browser.tabs.reload(page.tabId));
      }
      // 购买前仅需证明原帖仍有可买入口；单独的随机数只用于这次只读检查，不能授权扣费。
      const preflightToken = takeProtection ? crypto.randomUUID() : '';
      let ping, locked = false;
      while (true) {
        aborted();
        if (Date.now() >= deadline) throw timedOut();
        phase = '等待原帖加载';
        const loading = await bounded(browser.tabs.get(page.tabId));
        if (loading.id !== page.tabId || !sameSource(page, loading)) throw new Error('标签已移动或地址已改变，请重扫');
        const ready = loading.status === 'complete';
        const stableUrl = loading.url === page.url && !loading.pendingUrl;
        // 休眠文档尚未换代、标签仍在导航时不能提前确认；普通扫描保持等整页载入。
        const early = preflightToken && stableUrl && loading.status === 'loading' && !loading.discarded && !loading.frozen &&
          (!original.frozen || oldInstanceId);
        if ((!ready && !early) || (preflightToken && !stableUrl)) { await pause(); continue; }
        phase = ready ? '等待原帖脚本握手' : '等待原帖正文和购买入口就绪';
        tracking = true; changed = false; // 把握手期间发生的导航也纳入最终身份复核。
        try { ping = await bounded(browser.tabs.sendMessage(page.tabId, { type: 'batch.ping', ...(preflightToken && { preflightToken }) })); } catch (error) {
          if (error.scanIssue === 'scan_timeout' || isMissingTabError(error.message)) throw error;
          if (ready && !wake && original.status !== 'loading') throw new Error('页面缺少插件脚本，请手动刷新后重扫');
          await pause(); continue;
        }
        // 提醒脚本可能先于正文脚本收到消息而没有应答；空回包不是跳转，更不是购买凭据。
        if (ping == null && (!ready || wake || original.status === 'loading')) { await pause(); continue; }
        if (!ping?.instanceId || ping.url !== page.url) throw new Error('页面重定向或加载未完成，请检查后重扫');
        if (oldInstanceId && ping.instanceId === oldInstanceId) { await pause(); continue; }
        locked = !!preflightToken && ping.preflightToken === preflightToken &&
          (ping.readyState === 'interactive' || (ready && ping.readyState === 'complete'));
        if (!ready && !locked) { await pause(); continue; } // 空白或半截页面不等于已解锁。
        break;
      }
      // 稳定期由扩展后台轮询推进，网页计时器被限速也不会卡住提取回包。
      async function readExtraction() {
        while (true) {
          const reply = await bounded(browser.tabs.sendMessage(page.tabId, { type: 'batch.extract', token: sentToken,
            waitForDom: true, ...((verifyPurchase || takeProtection) && { verifyPurchase: true }) }));
          if (reply?.ok === false) throw new Error(reply.message || '正文提取失败');
          if (!reply?.pending) { extractionPending = false; return reply; }
          extractionPending = true;
          if (changed || reply.token !== sentToken || reply.instanceId !== ping.instanceId || reply.url !== page.url) {
            throw new Error('等待正文期间页面发生导航，旧结果已忽略');
          }
          await pause();
        }
      }
      let result;
      phase = '等待正文提取回包';
      try {
        // 这份阳性证明只在购买前交接标签；已解锁、购买后及普通扫描仍提取完整资源。
        result = locked ? { token: sentToken, instanceId: ping.instanceId, extraction: { url: ping.url, purchaseRequired: true } }
          : await readExtraction();
      }
      catch (error) {
        // 丢弃恢复期间 Chromium 可能替换文档通信通道，仅允许一次新的只读提取。
        if (isMissingTabError(error.message) || !wake || Date.now() >= deadline) throw error;
        await pause();
        const latest = await bounded(browser.tabs.get(page.tabId));
        if (latest.id !== page.tabId || !sameSource(page, latest) || latest.status !== 'complete') throw error;
        ping = await bounded(browser.tabs.sendMessage(page.tabId, { type: 'batch.ping' }));
        if (!ping?.instanceId || ping.url !== page.url || (oldInstanceId && ping.instanceId === oldInstanceId)) throw error;
        changed = false; sentToken = crypto.randomUUID();
        result = await readExtraction();
      }
      phase = '复核原帖身份';
      const current = await bounded(browser.tabs.get(page.tabId));
      aborted();
      if (changed || current.id !== page.tabId || !sameSource(page, current) || (locked && current.pendingUrl) ||
          result?.token !== sentToken || result.instanceId !== ping.instanceId || result.extraction?.url !== page.url) {
        throw new Error('提取期间页面发生导航，旧结果已忽略');
      }
      // 固定记录通过握手并完成提取的标签；归还休眠后 tabId 可能由浏览器重新分配。
      outcome = { status: 'done', extraction: result.extraction, token, url: page.url, instanceId: ping.instanceId,
        tabId: page.tabId, extractedTabId: page.tabId };
    } catch (error) {
      outcome = { status: 'needs_attention', reason: error.message, scanIssue: error.scanIssue, token };
    } finally {
      clearTimeout(timer);
      if (extractionPending) {
        try { await cleanupStep(() => browser.tabs.sendMessage(page.tabId, { type: 'batch.extractCancel', token: sentToken }), Date.now() + 250); }
        catch { /* 文档已卸载或失联，不等待页面计时器回收。 */ }
      }
      if (protectedHere) {
        // 只把已核实、仍待解锁的页交给购买；交接期间不重新休眠、不打开弹窗。
        if (takeProtection && outcome?.status === 'done' && outcome.extraction?.purchaseRequired) {
          try { await takeProtection(original, activated); }
          catch (error) {
            outcome = { status: 'needs_attention', reason: error.message, scanIssue: error.scanIssue, token };
            await releaseTab(page, original, restoreDiscarded, () => activated || changed, outcome);
          }
        } else await releaseTab(page, original, restoreDiscarded, () => activated || changed, outcome);
      }
      browser.tabs.onUpdated.removeListener(navigation);
      browser.tabs.onActivated.removeListener(activation);
    }
    return outcome;
  }
  // 服务工作线程中断后恢复借用的设置，不依据旧 ID 覆盖另一张页面。
  async function restoreProtection(page) {
    const deadline = Date.now() + 1000; // 读取与写入共用预算，迟到的读取不能触发后续写入。
    try {
      const tab = await cleanupStep(() => browser.tabs.get(page.tabId), deadline);
      if (tab.id === page.tabId && sameSource(page, tab)) {
        await cleanupStep(() => browser.tabs.update(page.tabId, { autoDiscardable: page.originalAutoDiscardable }), deadline);
      }
    } catch { /* 标签已关闭或恢复超时，不继续修改页面。 */ }
  }
  // 只向原标签读取回跳后的新文档；响应后再握手、核对完整地址，换号或同址换文档都不采信。
  async function readReturnedPage(page, previousInstanceId, deadline) {
    const token = crypto.randomUUID(), until = Math.min(deadline, Date.now() + 1200); // 临时只读令牌，无提交权限。
    const send = message => cleanupStep(() => browser.tabs.sendMessage(page.tabId, message), until);
    try {
      const reply = await send({ type: 'batch.purchaseEvidence', token, url: page.url, previousInstanceId });
      if (reply?.token !== token || !reply.instanceId || reply.instanceId === previousInstanceId || reply.url !== page.url ||
          !['unlocked', 'locked', 'unconfirmed'].includes(reply.purchaseBox)) return null;
      const ping = await send({ type: 'batch.ping' });
      const tab = await cleanupStep(() => browser.tabs.get(page.tabId), until);
      if (ping?.url !== page.url || ping.instanceId !== reply.instanceId || tab.id !== page.tabId ||
          tab.pendingUrl || tab.url !== page.url || !sameSource(page, tab)) return null;
      return reply;
    } catch (error) {
      if (isMissingTabError(error.message)) throw error;
      return null; // 旧脚本退出或新脚本尚未就绪，稍后只读重查，不补发购买。
    }
  }

  // 购买分为可重新定位的只读检查和一次性发送。发送后只接受原标签的回报或正文证据。
  async function purchaseTab(page, { batchId, token, readPurchase, onProtection, restoreDiscarded = false, timeoutMs = 90000, deadlineAt }) {
    let held, activated = false, dispatched = false, result; // 记录验证过的标签及购买消息是否可能到达网页。
    const deadline = Math.min(Date.now() + timeoutMs, Number.isFinite(deadlineAt) ? deadlineAt : Infinity); // 兼容旧调用，上游期限只可收紧。
    // 购买发送和结果读取都受同一个截止时间约束；超时只返回待核对，绝不重发。
    async function bounded(operation) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('购买结果待确认，请核对原帖及购买记录；不会再次提交');
      let timer;
      try {
        return await Promise.race([operation, new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('购买结果待确认，请核对原帖及购买记录；不会再次提交')), remaining);
        })]);
      } finally { clearTimeout(timer); }
    }
    const activation = ({ tabId }) => { if (held?.id === tabId) activated = true; }; // 用户自行切到原帖时，结束后不恢复休眠。
    // 只有这条只读路径能接管替换后的编号；已解锁的页面直接返回提取结果。
    async function runPurchase() {
      if (Date.now() >= deadline) throw new Error('购买期限已到，未发送购买指令');
      const before = await scanTab(page, { token, onProtection, restoreDiscarded, timeoutMs: Math.min(30000, Math.max(1, deadline - Date.now())),
        takeProtection(tab, wasActivated) { held = tab; activated = wasActivated; } });
      if (before.status !== 'done') return before;
      if (!before.extraction.purchaseRequired) {
        if (before.extraction.purchaseBox && before.extraction.purchaseBox !== 'unlocked') throw new Error('原帖下载区未确认解锁，也没有可用的购买入口');
        return before;
      }
      const pinned = { ...page, tabId: held.id }; // 后续确认和结果只能来自这个编号与已握手的文档。
      await bounded(Promise.resolve().then(() => onProtection?.(held.autoDiscardable, held.id))); // 发送前再次核对本次购买仍有效。
      const target = await bounded(browser.tabs.get(held.id)); // 发送前再次排除包括同址刷新在内的待导航标签。
      if (target.id !== held.id || target.pendingUrl || !sameSource(page, target)) throw new Error('购买前标签已移动或地址已改变，请核对原帖');
      // 全程在后台执行，不切换管理页；仍须二次握手，排除预检后原帖已刷新。
      const current = await bounded(browser.tabs.get(held.id));
      const ping = await bounded(browser.tabs.sendMessage(held.id, { type: 'batch.ping' }));
      if (!sameSource(page, current) || current.pendingUrl || ping?.instanceId !== before.instanceId || ping.url !== page.url) {
        throw new Error('购买前页面已改变，未发送购买指令');
      }
      if (Date.now() >= deadline) throw new Error('购买期限已到，未发送购买指令');
      dispatched = true; // 即使 sendMessage 抛错，也不能假定网页没有收到消息。
      const reply = await bounded(browser.tabs.sendMessage(held.id, { type: 'batch.purchase', batchId, pageId: page.id,
        token, instanceId: before.instanceId, url: page.url, deadlineAt: deadline }));
      if (!reply?.ok) throw new Error(reply?.message || '页面未接受购买操作');
      let nextRead = 0, unknownSince = 0, extractionUntil = 0, negativeDoc = '', negativeSince = 0; // 已解锁只给短暂补读窗口，不等待购买总超时。
      while (Date.now() < deadline) {
        const state = await bounded(Promise.resolve().then(() => readPurchase?.() || {})); // 后台重建也能看到确认前的持久记录。
        if (state?.token && state.token !== token) throw new Error('本次购买任务已改变，停止核对');
        if (state?.state === 'done' && state.extractedAt) return { status: 'done', token, tabId: held.id, extractionSaved: true };
        if (state?.state === 'done' && !state.requiresBox) return scanBoundTab(pinned, { token, deadline });
        const confirmed = state?.state === 'done'; // 只对已经持久确认的原帖允许同文档复读，不以旧文档推断交易成功。
        if (confirmed) extractionUntil ||= Math.min(deadline, Date.now() + 3500);
        const authorized = confirmed || state?.submittedAt && ['submitted', 'unknown'].includes(state.state);
        if (state?.state === 'failed' || (state?.state === 'unknown' && !authorized)) throw new Error(state.message || '购买结果不明，请先核对原帖，勿重复购买');
        const current = await bounded(browser.tabs.get(held.id));
        if (current.id !== held.id || (!sameSource(page, current) &&
            !(authorized && isPaymentTransition(pinned, current)))) {
          throw new Error('购买过程中标签已移动或地址已改变，请核对购买记录');
        }
        if (authorized && current.url === page.url && !current.pendingUrl && !current.discarded && !current.frozen && Date.now() >= nextRead) {
          const proof = await readReturnedPage(pinned, confirmed ? null : before.instanceId, extractionUntil || deadline);
          nextRead = Date.now() + 750;
          const extraction = proof?.extraction; // 仅成功时取完整正文；不采信其他页面、只有链接或只有无锁状态的回包。
          if (proof?.purchaseBox === 'unlocked' && extraction?.url === page.url && extraction.purchaseRequired === false &&
              (extraction.links?.length || extraction.magnets?.length)) {
            return { status: 'done', token, tabId: held.id, extractedTabId: held.id, instanceId: proof.instanceId, url: page.url, extraction };
          }
          const key = proof?.readyState === 'complete' && ['locked', 'unconfirmed'].includes(proof.purchaseBox) ? proof.instanceId : '';
          if (!key || negativeDoc !== key) { negativeDoc = key; negativeSince = Date.now(); }
          else if (Date.now() - negativeSince >= 2000) throw new Error(confirmed ? '当前原帖下载区未读到已解锁的链接，请点“重新扫描此页”'
            : '已返回原帖，但下载区仍锁定或未识别到资源；请核对购买记录，不会再次提交');
        }
        if (extractionUntil && Date.now() >= extractionUntil) throw new Error('未读到解锁后的正文链接，请点“重新扫描此页”');
        if (state?.state === 'unknown') {
          unknownSince ||= Date.now(); // 给正在回跳的新文档短暂的接管机会，不为缺失回报等待整轮时限。
          if (Date.now() - unknownSince >= 3500) throw new Error(state.message || '原帖解锁尚未确认，不会再次提交');
        }
        await bounded(new Promise((resolve) => setTimeout(resolve, Math.min(150, Math.max(1, deadline - Date.now())))));
      }
      throw new Error('购买结果待确认，请核对原帖及购买记录；不会再次提交');
    }
    browser.tabs.onActivated.addListener(activation);
    try { result = await runPurchase(); }
    catch (error) { result = { status: 'needs_attention', reason: error.message, token }; }
    finally {
      if (held) await releaseTab(page, held, restoreDiscarded, () => activated, result);
      browser.tabs.onActivated.removeListener(activation);
    }
    if (result.status !== 'done') {
      result.purchaseNotSent = !dispatched; // 只由本次实际执行路径证明，不能从旧日志错误或缺少回执推断。
      if (isMissingTabError(result.reason)) result.reason = dispatched
        ? '购买指令已发出后标签发生变化，请核对原帖和站内购买记录；不会重复购买'
        : '发送前标签再次发生变化，请待原标签稳定后再点“一键购买资源”';
    }
    return result;
  }
  return { snapshotWindow, scanTab, restoreProtection, purchaseTab };
}
