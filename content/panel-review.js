// 已扫描页在前台时才查询批次；正文不接触校准表单，普通网页仍保持原小图标。
(function (global) {
  'use strict';
  function bind(els, { enabled, expand, collapse, quick }) {
    let batchId = null, frame = null, address = '', turn = 0, dismissed = null; // 上次主动收起的批次不自动弹回。
    const key = () => location.href.split('#')[0]; // 与批次分组一样忽略片段，但保留查询参数。
    function select(review) {
      els.quick.hidden = review; els.review.hidden = !review;
      els.viewReview.setAttribute('aria-pressed', String(review));
      els.viewQuick.setAttribute('aria-pressed', String(!review));
    }
    function clear() {
      turn++; batchId = null; dismissed = null; frame?.remove(); frame = null;
      els.views.hidden = true; select(false);
    }
    // 保留同一批次的 iframe：收起面板和切换单页快存不会丢失正在校准的字段。
    function show() {
      if (!batchId || !enabled()) return false;
      if (!frame) {
        frame = document.createElement('iframe'); frame.id = 'ns-review-frame'; frame.title = '本页扫描结果与校准';
        frame.referrerPolicy = 'no-referrer';
        frame.src = chrome.runtime.getURL('workbench/page-review.html') + '?batchId=' + encodeURIComponent(batchId);
        els.review.append(frame);
      }
      dismissed = null; expand(); select(true); return true;
    }
    // 跳转、切换标签或刷新时重新匹配；慢响应不能把离开的网址重新显示出来。
    async function inspect(explicit = false, fallback = false) {
      if (!enabled() || (!explicit && document.hidden)) return false;
      const url = key();
      if (url !== address) {
        const wasReview = !els.review.hidden; clear(); address = url;
        if (wasReview) collapse(false);
      }
      const sequence = ++turn;
      try {
        const result = await chrome.runtime.sendMessage({ type:'pageReview.peek' });
        if (sequence !== turn || !enabled() || key() !== url) return false;
        const id = result?.ok && result.batchId;
        if (!id) {
          const wasReview = !els.review.hidden; clear();
          if (wasReview && !fallback) collapse(false);
          return fallback ? quick() : false;
        }
        const changed = id !== batchId;
        if (changed) { clear(); batchId = id; }
        els.views.hidden = false;
        if (explicit || (dismissed !== id && (changed || els.panel.hidden))) return show();
        return true;
      } catch { return fallback && enabled() ? quick() : false; }
    }
    els.viewReview.addEventListener('click', show);
    els.viewQuick.addEventListener('click', () => { dismissed = batchId; select(false); quick(); });
    // 仅信任自己创建的扩展 iframe 发来的收起请求；不向网页开放编辑消息。
    window.addEventListener('message', event => {
      if (event.source === frame?.contentWindow && event.origin === new URL(chrome.runtime.getURL('/')).origin &&
          event.data === 'netdisk-saver:collapse-review') collapse();
    });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) inspect(); });
    window.addEventListener('pageshow', () => inspect());
    window.addEventListener('popstate', () => inspect());
    return { inspect, show, clear, dismiss() { dismissed = batchId; }, selectQuick() { select(false); } };
  }
  global.NSPanelReview = {bind};
})(globalThis);
