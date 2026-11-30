// 内容脚本入口：加载配置、注入悬浮面板、监听快捷键
(async function () {
  'use strict';
  if (window !== window.top || !['http:', 'https:'].includes(location.protocol)) return;

  const instanceId = crypto.randomUUID?.() || crypto.getRandomValues(new Uint32Array(4)).join('-'); // 普通 HTTP 也需独立的文档标识。
  let purchasing = false; // 同一文档只能发起一个购买，防止多个控制台同时确认。
  const extractionWaits = new Map(); // 不同批次的提取令牌各自计时，避免同页并行读取互相重置。
  function clearExtractionWait(token) {
    extractionWaits.get(token)?.observer.disconnect(); extractionWaits.delete(token);
  }
  window.addEventListener('pagehide', () => { for (const token of extractionWaits.keys()) clearExtractionWait(token); });
  // 每次请求立即回包；200ms 无变化或累计两秒后才读取正文，广告变化不能无限拖延。
  function extractForBatch(message) {
    if (!document.body) throw new Error('正文尚未就绪，请重新扫描此页');
    // 后台重建遗留的观察器在下次读取时回收，无需靠页面计时器执行清理。
    for (const [token, waiting] of extractionWaits) if (Date.now() - waiting.startedAt > 5000) clearExtractionWait(token);
    if (message.waitForDom) {
      if (!extractionWaits.has(message.token)) {
        const waiting = { token: message.token, startedAt: Date.now(), changedAt: Date.now() };
        waiting.observer = new MutationObserver(() => { waiting.changedAt = Date.now(); });
        waiting.observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        extractionWaits.set(message.token, waiting);
      }
      const extractionWait = extractionWaits.get(message.token);
      if (Date.now() - extractionWait.changedAt < 200 && Date.now() - extractionWait.startedAt < 2000) {
        return { ok: true, pending: true, instanceId, token: message.token, url: location.href };
      }
    }
    clearExtractionWait(message.token);
    return { ok: true, instanceId, token: message.token, extraction: NSPageExtractor.extractPage({ includeMagnets: true, verifyPurchase: message.verifyPurchase === true }) };
  }
  // 仅检查同址返回后的新文档；不会唤醒、刷新、打开弹窗或再次提交表单。
  function readReturnedPurchase(message) {
    const reply = { instanceId, url: location.href, token: message.token }; // 只读回包与本次查询、当前文档绑定。
    if (message.url !== reply.url || message.previousInstanceId === instanceId ||
        document.readyState === 'loading' || !document.body) return reply;
    const purchaseBox = NSPageExtractor.purchaseBoxState();
    return { ...reply, purchaseBox, readyState: document.readyState,
      ...(purchaseBox === 'unlocked' && { extraction: NSPageExtractor.extractPage({ includeMagnets: true }) }) };
  }
  // 批量回报带后台生成的身份；网页消息不经过这个入口。
  async function purchaseMessage(context, type, extra = {}) {
    const reply = await chrome.runtime.sendMessage({ ...context, type, ...extra });
    if (!reply?.ok) throw new Error(reply?.message || '购买任务身份已失效');
  }
  // 明确被站点拒绝才报失败；已点过确认但缺少解锁证据，只报待核对。
  function reportPurchaseError(context, error) {
    return purchaseMessage(context, 'batch.purchaseResult', { state: error.purchaseUnconfirmed ? 'unknown' : 'failed', message: error.message });
  }
  // 刷新或支付结果页只恢复提取，不会再次调用购买入口。
  async function resumeBatchPurchase() {
    let context;
    await NSPurchase.resume({ batch: true, restore: (_draft, value) => { context = value; }, status: () => {},
      fill: verifiedBox => {
        // 同一原帖已经证明解锁时顺带回传正文，避免关闭/休眠后再等一次提取。
        let extraction;
        if (verifiedBox) {
          try {
            const result = NSPageExtractor.extractPage({ includeMagnets: true, verifyPurchase: true });
            if (result.purchaseBox === 'unlocked' && !result.purchaseRequired && (result.links.length || result.magnets.length)) extraction = result;
          } catch { /* 提取异常仍单独保留解锁回报，交给后台只读补扫。 */ }
        }
        return purchaseMessage(context, 'batch.purchaseResult', { state: 'done', ...(extraction && { extraction }) });
      },
      onError: (error) => reportPurchaseError(context, error) });
  }
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || sender.tab) return;
    if (message.type === 'batch.ping') {
      const reply = { ok: true, instanceId, url: location.href, probeVersion: 1 }; // 普通握手不读取购买控件。
      if (typeof message.preflightToken === 'string' && message.preflightToken.length > 0 && message.preflightToken.length <= 100 &&
          ['interactive', 'complete'].includes(document.readyState) && document.body && NSPurchase.preflight()) {
        reply.preflightToken = message.preflightToken; // 仅回显本轮令牌，旧握手不能充当提前放行凭据。
        reply.readyState = document.readyState;
      }
      respond(reply);
    } else if (message.type === 'page.probeDialog') {
      // 仅接受后台刚握手的原文档；延迟送达的旧诊断不应再打开入口。
      if (message.instanceId !== instanceId || message.url !== location.href || !Number.isFinite(message.openBefore) || Date.now() >= message.openBefore) {
        respond({ ok: false, message: '原帖文档已改变或诊断指令已过期，未打开入口' }); return;
      }
      NSPurchase.diagnose({ observeOnly: message.observeOnly === true })
        .then(report => respond({ ok: true, instanceId, url: location.href, report }))
        .catch(() => respond({ ok: false, message: '该原帖正在购买、检测或无法读取；诊断已停止' }));
      return true;
    } else if (message.type === 'batch.purchaseEvidence') {
      respond(readReturnedPurchase(message));
    } else if (message.type === 'batch.purchase') {
      if (purchasing || message.instanceId !== instanceId || message.url !== location.href ||
          !Number.isFinite(message.deadlineAt) || Date.now() >= message.deadlineAt ||
          !['batchId', 'pageId', 'token'].every((key) => typeof message[key] === 'string' && message[key].length <= 100)) {
        respond({ ok: false, message: '购买页面身份已改变或已有购买操作' }); return;
      }
      purchasing = true;
      const context = { batchId: message.batchId, pageId: message.pageId, token: message.token }; // 不携带来自网页的回报目标。
      respond({ ok: true }); // 购买可能导航；完成结果另行回报，不能依赖此通信通道存活。
      NSPurchase.start({ batch: context, deadlineAt: message.deadlineAt, draft: null, status: () => {},
        beforeConfirm: evidence => purchaseMessage(context, 'batch.purchaseCheckpoint', evidence),
        fill: () => purchaseMessage(context, 'batch.purchaseResult', { state: 'done' }) })
        .catch((error) => reportPurchaseError(context, error))
        .catch((error) => console.warn('[批量购买]', error.message)).finally(() => { purchasing = false; });
    } else if (message.type === 'batch.extract' && typeof message.token === 'string' && message.token.length <= 100) {
      try { respond(extractForBatch(message)); }
      catch (error) { clearExtractionWait(message.token); respond({ ok: false, message: error.message, token: message.token, instanceId }); }
    } else if (message.type === 'batch.extractCancel') {
      clearExtractionWait(message.token);
      respond({ ok: true });
    } else if (message.type === 'batch.openSinglePanel') {
      initialPreferences.then(() => panelReady).then(() => message.batchId ? NSPanel.openResults(!message.reviewOnly) : NSPanel.focus()).then(shown => respond(shown ? { ok: true } :
        { ok: false, message: '此域名未启用快存面板，可在工作台「账号与设置」中添加。' }))
        .catch(error => respond({ ok: false, message: error.message }));
      return true;
    } else if (message.type === 'pageReview.addressChanged') {
      NSPanel.checkResults(); // 同文档导航也要解除旧网址的结果。
    }
  });
  resumeBatchPurchase().catch((error) => console.warn('[批量购买恢复]', error.message));

  const DEFAULT_SETTINGS = {
    shortcut: { key: 'q', ctrl: false, alt: true, shift: false, meta: false }, // 默认 Alt+Q
    rootPath: '/网盘快存',
  };

  let settings = DEFAULT_SETTINGS; // 当前页有效的快捷键、目录及生效域名。
  let panelReady = Promise.resolve(false); // 手动聚焦时等待本轮初始化结束，不能绕过域名限制。
  let settingsChanged = false, positionChanged = false; // 监听先于首次读取，分别防止旧快照覆盖新值。
  function applySettings(value) {
    settings = { ...DEFAULT_SETTINGS, ...value };
    NSPanel.setSettings(settings);
    panelReady = NSPanel.setEnabled(NSPanelDomains.matches(location.hostname, settings.panelDomains))
      .catch(error => { console.warn('[快存面板]', error.message); return false; });
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.panelVerticalRatio) { positionChanged = true; NSPanel.setPosition(changes.panelVerticalRatio.newValue); }
    if (changes.settings) { settingsChanged = true; applySettings(changes.settings.newValue); }
  });
  const initialPreferences = chrome.storage.local.get(['settings', 'panelVerticalRatio']).then(values => {
    if (!positionChanged) NSPanel.setPosition(values.panelVerticalRatio);
    if (!settingsChanged) applySettings(values.settings);
  }).catch(error => console.warn('[快存设置]', error.message)); // 无法读取保持隐藏，不影响批量消息。

  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape' && NSPanel.returnFocus()) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (NSParser.matchCombo(e, settings.shortcut) && NSPanel.focus()) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true
  );

})();
