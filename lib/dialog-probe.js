// 单帖购买弹窗采样。只打开已验证的入口；最终按钮只读，无确认、提交、刷新或续跑路径。
(function (global) {
  'use strict';
  const LIMIT = 45000; // 超过旧版 15 秒的等待仍可被观测；标签冻结时以实际采样时间为准。

  function run({ selector, tid, isVisible, buyButtons, matchesEntry, matchesConfirmation, entryReady = () => true, observeOnly }) {
    const start = performance.now(), original = location.href; // 所有时间都从本次检测起算。
    const marks = new Map(), visibility = []; // 固定阶段和前后台变化；不保存页面文字、链接或表单值。
    let mode = '未打开入口', count = 0, last = 0, gap = 0; // 最大采样间隔帮助区分未就绪与长时间没有采样。
    return new Promise(resolve => {
      let done = false, observer, timer, entry; // 延迟入口就绪后最多打开一次；已有弹窗永不接管。
      const elapsed = () => Math.max(0, Math.round(performance.now() - start));
      const mark = (key, observed, ms) => { if (observed && !marks.has(key)) marks.set(key, ms); };
      function finish(reason, ready = false) {
        if (done) return;
        done = true; observer?.disconnect(); clearInterval(timer);
        document.removeEventListener('visibilitychange', check); window.removeEventListener('pagehide', leaving);
        document.removeEventListener('DOMContentLoaded', check);
        const times = ['外框', '弹窗', '可见', '表单', '按钮', '可见且有表单', '就绪'].map(key =>
          key + ' ' + (marks.has(key) ? marks.get(key) + 'ms' : '未见')).join('，');
        resolve({ ready, text: `${reason}；未点击最终购买；${mode}；标签 ${visibility.join('→')}；${times}；最多 ${count} 个匹配；耗时 ${elapsed()}ms，最大采样间隔 ${gap}ms` });
      }
      function leaving() { finish('原帖已离开，检测停止'); }
      function sample() {
        if (done) return;
        if (location.href !== original) return leaving();
        const ms = elapsed(), state = document.hidden ? '后台' : '前台'; // 记录实际观察时刻，不推断未运行时网页的状态。
        if (!visibility.at(-1)?.startsWith(state) && visibility.length < 6) visibility.push(state + '@' + ms + 'ms');
        gap = Math.max(gap, ms - last); last = ms;
        const dialogs = document.querySelectorAll(selector), dialog = dialogs[0]; // 不选取歧义节点，不猜其他弹窗。
        count = Math.max(count, dialogs.length);
        mark('外框', document.querySelector('#fwin_jnpar_pay_win1'), ms);
        if (dialogs.length > 1) return finish('匹配到多个弹窗，已停止');
        const visible = isVisible(dialog), form = dialog?.querySelector('form#jnpar_pay_win1form');
        const button = form?.querySelector('button[type="submit"][name="submit"]'); // 永不调用此按钮。
        mark('弹窗', dialog, ms); mark('可见', visible, ms); mark('表单', form, ms); mark('按钮', button, ms);
        mark('可见且有表单', visible && form, ms);
        if (tid && visible && form && button && matchesConfirmation(form, button, tid)) {
          mark('就绪', true, ms); return finish('确认控件就绪', true);
        }
        if (ms >= LIMIT) return finish('观察到时：' + (entry && !entryReady(entry) ? '站点尚未启用入口' : !dialog ? '未见弹窗' : !visible ? '弹窗未显示' : !form ? '未见指定表单' : !button ? '未见确认按钮' : '确认按钮或表单尚不符合条件'));
        if (entry && (dialog || document.querySelector('#fwin_jnpar_pay_win1'))) { entry = null; mode = '已有弹窗，仅检查现状'; }
        if (entry && entryReady(entry)) {
          const button = entry, live = buyButtons(); // 先消费，再打开；同步 DOM 事件不能触发第二次。
          entry = null;
          if (live.length !== 1 || live[0] !== button || !matchesEntry(button, tid)) return finish('入口已改变，未打开弹窗');
          mode = '打开入口一次';
          const stayHere = event => event.preventDefault();
          button.addEventListener('click', stayHere, true);
          try { button.click(); } catch { return finish('未能打开入口，已停止'); }
          finally { button.removeEventListener('click', stayHere, true); }
        }
      }
      // 页面变化即时检查；间隔检查只补 CSS/布局变化，两个入口均不触发任何点击。
      const check = () => { try { sample(); } catch { finish('无法读取弹窗状态，已停止'); } };
      const existing = document.querySelector(selector) || document.querySelector('#fwin_jnpar_pay_win1');
      if (existing) mode = '已有弹窗，仅检查现状（不是上次加载耗时）';
      check();
      if (done) return;
      if (!tid) return finish('不是受支持的帖子');
      if (!existing) {
        if (observeOnly) return finish('购买状态待核对，只检查已有弹窗');
        const buttons = buyButtons(); // 仅识别约定的“点击购买”入口，不从任意按钮或链接查找。
        if (buttons.length !== 1) return finish(buttons.length ? '存在多个购买入口，未选择' : '没有可识别的购买入口');
        entry = buttons[0];
        if (!matchesEntry(entry, tid) || entry.target && entry.target !== '_self') return finish('购买入口不属于当前帖子或会打开其他标签');
      }
      observer = new MutationObserver(check);
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true,
        attributeFilter: ['id', 'style', 'class', 'hidden', 'disabled', 'type', 'name', 'action', 'method'] });
      document.addEventListener('visibilitychange', check); window.addEventListener('pagehide', leaving, { once: true });
      document.addEventListener('DOMContentLoaded', check);
      timer = setInterval(check, 500);
      check();
      if (!entry && !done) check(); // 同步创建的弹窗可立即采样，无需等后台定时器。
    });
  }
  global.NSDialogProbe = { run };
})(globalThis);
