// Discuz 网盘购买流程：只响应面板主动操作，复用站点按钮，不直接调用购买接口。
(function (global) {
  'use strict';

  const PENDING_KEY = 'netdisk-saver:purchase-fill'; // 当前标签页的一次性刷新恢复记录。
  const MAX_AGE = 120000; // 两分钟后失效，避免旧记录触发意外填充。
  const DIALOG = '#fwin_content_jnpar_pay_win1'; // 已核实的站内购买弹窗，不能匹配其他弹窗。
  const CONFIRMATION_TIMEOUT = 45000; // 动态站点的确认表单最多等待 45 秒，超过后必须人工核对。

  // 站点延迟加载器在启用内联按钮之后会补发文档就绪事件。提前监听，原生就绪不算；
  // 只观察公开事件，不设置网页标志，也不执行或改写站点脚本。
  let siteHandlersReady = false;
  function recordSiteReady(event) {
    if (event.isTrusted !== false || event.target !== document) return;
    siteHandlersReady = true;
    document.removeEventListener('DOMContentLoaded', recordSiteReady, true);
  }
  if (typeof document !== 'undefined' && /\/thread-\d+-|[?&]mod=viewthread(?:&|$)/.test(global.location?.href || '')) {
    document.addEventListener?.('DOMContentLoaded', recordSiteReady, true);
  }
  // 只有带已核实延迟前缀的入口才需要等待；普通原帖不等图片或整页加载。
  function entryReady(button) {
    return siteHandlersReady || !/^\s*if\s*\(\s*!window\.__cfRLUnblockHandlers\s*\)\s*return\s+false\b/.test(button.getAttribute?.('onclick') || '');
  }

  // 元素必须实际可见，忽略隐藏模板中的购买按钮。
  function isVisible(element) {
    return !!element && element.getClientRects().length > 0 &&
      getComputedStyle(element).visibility !== 'hidden';
  }

  // 只识别已适配的购买入口，不按整页任意“购买”文字点击。
  function buyButtons() {
    const root = document.querySelector?.('#postlist [id^="post_"]') || document; // 论坛限定首楼；兼容把入口放在正文旁的旧模板。
    return [...root.querySelectorAll('a.jnpar-buybtn')].filter((element) =>
      !element.closest?.('.otherfloor, .comment, .replies, .reply') && isVisible(element) && /^[【\[]?点击购买[】\]]?$/.test(element.textContent.trim()));
  }

  // 帖子 ID 不随分页/返回链接变化；非帖子地址不允许自动提交购买。
  function threadId(url) {
    return url.pathname.match(/\/thread-(\d+)-/)?.[1] ||
      (url.searchParams.get('mod') === 'viewthread' ? url.searchParams.get('tid') : '');
  }

  // 只接受当前站点已核实的购买表单目标。
  function isPaymentUrl(url) {
    return url.origin === location.origin && url.pathname.endsWith('/plugin.php') &&
      url.searchParams.get('id') === 'jnpar_pansell:pay';
  }

  // 购买入口只能留在原帖；target 省略或明确为 _self 才允许正式流程接管。
  function staysInPage(button) {
    const target = String(button?.target || '').trim().toLowerCase();
    return !target || target === '_self';
  }

  // 读取按钮的表单覆盖属性；空值代表沿用外层表单，避免接受隐藏的跨窗口提交。
  function overrideValue(element, property, attribute) {
    if (typeof element?.getAttribute === 'function') {
      const attributeValue = element.getAttribute(attribute);
      return attributeValue === null || attributeValue === undefined ? '' : String(attributeValue);
    }
    return element?.[property] == null ? '' : String(element[property]);
  }

  // 计算最终提交地址、方法和窗口目标，覆盖属性优先于表单属性。
  function confirmationValues(form, button) {
    const action = new URL(overrideValue(button, 'formAction', 'formaction') || form.action, location.href).href;
    const method = (overrideValue(button, 'formMethod', 'formmethod') || form.method || '').toLowerCase();
    const target = overrideValue(button, 'formTarget', 'formtarget') || String(form.target || '');
    return { action, method, target: target.trim().toLowerCase() };
  }

  // 真实购买和只读诊断共用同一组站点、帖子和按钮校验，避免诊断接受正式流程拒绝的表单。
  function matchesEntry(button, tid) {
    try {
      const url = new URL(button.href, location.href);
      return !!tid && staysInPage(button) && url.origin === location.origin &&
        url.pathname.endsWith('/jnpar_pansell-pay.html') && url.searchParams.get('tid') === tid;
    } catch {
      return false;
    }
  }

  // 确认表单必须使用站点支付地址、POST 和当前帖子身份，避免被替换成其他操作。
  function matchesConfirmation(form, button, tid) {
    try {
      const formTid = form.querySelector('[name="tid"]')?.value; // 只比对帖子身份，不将字段值写入报告。
      const values = confirmationValues(form, button);
      const buttonTarget = String(button.target || '').trim().toLowerCase();
      const linkedForm = button.form === undefined || button.form === form;
      return formTid === tid && isPaymentUrl(new URL(values.action)) && values.method === 'post' &&
        (!values.target || values.target === '_self') && (!buttonTarget || buttonTarget === '_self') &&
        linkedForm && isVisible(button) && !button.disabled && /^(购买|确认|确定)$/.test(button.textContent.trim());
    } catch {
      return false;
    }
  }

  // 只返回当前弹窗中唯一可见的确认表单和按钮；重复目标直接停止，不猜测扣费对象。
  function readConfirmation(tid, mark = () => {}) {
    const nodes = [...document.querySelectorAll(DIALOG)], dialogs = nodes.filter(isVisible);
    if (nodes.length || document.querySelector?.('#fwin_jnpar_pay_win1')) mark(1);
    if (!dialogs.length) return false;
    mark(2); // 弹窗已可见，不能再报“未出现窗口”。
    if (dialogs.length !== 1) throw new Error('购买确认窗口存在多个可见弹窗，已停止');
    const dialog = dialogs[0];
    purchaseResult(dialog); // 登录失效、积分不足等服务端错误在等待阶段立即终止。
    const forms = [...dialog.querySelectorAll('form#jnpar_pay_win1form')].filter(isVisible);
    if (!forms.length) return false; // 站点可能先插入外框，再异步补全表单。
    mark(3);
    if (forms.length !== 1) throw new Error('购买确认窗口存在多个可见表单，已停止');
    const form = forms[0];
    const buttons = [...form.querySelectorAll('button[type="submit"][name="submit"]')].filter(isVisible);
    if (!buttons.length) return false; // 按钮尚未渲染完成，继续等待但不点击。
    mark(4);
    if (buttons.length !== 1) throw new Error('购买确认窗口存在多个可见确认按钮，已停止');
    const button = buttons[0];
    if (button.disabled) return false; // 站点可能先禁用按钮，等待它明确变为可提交状态。
    if (!matchesConfirmation(form, button, tid)) {
      throw new Error('购买确认窗口不符合当前帖子，已停止');
    }
    const values = confirmationValues(form, button); // 首次通过校验的不可变提交快照。
    return {
      dialog, form, button,
      action: values.action, method: values.method, target: values.target,
      tid: form.querySelector('[name="tid"]')?.value,
      buttonText: button.textContent.trim(), buttonForm: button.form,
    };
  }

  // 检查点回调可能异步运行；回调前后都复核同一节点及其关键属性。
  function sameConfirmation(expected, tid) {
    const current = readConfirmation(tid);
    if (!current || current.dialog !== expected.dialog || current.form !== expected.form || current.button !== expected.button) {
      throw new Error('确认前页面或最终按钮已改变，已停止');
    }
    if (expected.action !== current.action || expected.method !== current.method || expected.target !== current.target ||
        expected.tid !== current.tid || expected.buttonText !== current.buttonText || expected.buttonForm !== current.buttonForm) {
      throw new Error('确认前表单或按钮参数已改变，已停止');
    }
    return current;
  }

  let activeOperation = false; // 面板购买、批量购买、诊断共用文档内互斥，诊断不能接管真实交易。
  async function exclusive(action) {
    if (activeOperation) throw new Error('该原帖已有购买或弹窗检测在进行，请等待结束');
    activeOperation = true;
    try { return await action(); } finally { activeOperation = false; }
  }

  // 有限等待异步弹窗/结果；首查、DOM 变化和定时兜底都只读检查，结束时统一清理。
  function waitFor(check, timeout, message, watchSiteReady = false) {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + timeout; // 本步骤的最晚结束时间。
      let timer, observer, done = false;
      const finish = (error, value) => {
        if (done) return;
        done = true; clearInterval(timer); observer?.disconnect();
        if (watchSiteReady) document.removeEventListener('DOMContentLoaded', sample);
        if (error) reject(error); else resolve(value);
      };
      const sample = () => {
        if (done) return;
        try {
          const value = check(); // 仅检查状态，调用方不得在此重复提交购买。
          if (value) finish(null, value);
          else if (Date.now() >= deadline) finish(new Error(typeof message === 'function' ? message() : message));
        } catch (error) {
          finish(error);
        }
      };
      if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.documentElement) {
        observer = new MutationObserver(sample);
        observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      }
      timer = setInterval(sample, 100);
      if (watchSiteReady) document.addEventListener('DOMContentLoaded', sample);
      sample(); // 动态弹窗可能在入口处理器中同步出现，不额外延迟确认。
    });
  }

  // 判断服务端失败短语；条件说明“若积分不足”本身不是失败结果。
  function isFailureText(text) {
    const compact = text.replace(/\s+/g, '');
    const failure = /购买(?:失败|错误)|支付(?:失败|错误)|(?:积分|余额)不足|未登录|请(?:先)?登录|登录已过期|无权|权限不足/.test(compact);
    const conditional = /若(?:用户)?(?:的)?(?:积分|余额)不足/.test(compact);
    return failure && (!conditional || /购买(?:失败|错误)|支付(?:失败|错误)/.test(compact));
  }

  // 从指定购买弹窗/结果页读取提示；失败优先，不能把“购买失败”当成成功。
  function purchaseResult(container) {
    if (!container) return false;
    const error = container.querySelector('.alert_error'); // 服务端错误区域。
    const result = container.querySelector('.alert_info, .alert_right'); // 成功或失败的结果区域。
    const text = (result || container).textContent.trim(); // 没有结果节点时只用于识别明确登录拦截。
    const loginBlocked = /未登录|请(?:先)?登录|登录已过期|无权|权限不足/;
    if (error || (result && isFailureText(text)) || (!result && loginBlocked.test(text))) {
      throw Object.assign(new Error((error?.textContent || text).trim().slice(0, 200)), { purchaseDenied: true });
    }
    return /购买成功|支付成功/.test(text);
  }

  // 写入必须成功后才允许确认购买，保证页面导航后还能恢复。
  function remember(state) {
    sessionStorage.setItem(PENDING_KEY, JSON.stringify(state));
  }

  // 某些页面禁用会话存储；清理失败不能影响原有面板及链接提取。
  function clearPending() {
    try { sessionStorage.removeItem(PENDING_KEY); } catch { /* 受限页面无可恢复操作。 */ }
  }

  // 读取并验证当前标签页记录；损坏/过期记录只清除，不产生购买行为。
  function readPending() {
    try {
      const state = JSON.parse(sessionStorage.getItem(PENDING_KEY) || 'null'); // 当前标签页待恢复的草稿。
      if (!state) return null;
      const target = new URL(state.url); // 限定为同站帖子，避免跨站续跑。
      if (target.origin !== location.origin || !threadId(target) ||
          !Number.isFinite(state.time) || Date.now() - state.time > MAX_AGE || state.time > Date.now()) {
        clearPending();
        return null;
      }
      return state;
    } catch {
      clearPending();
      return null;
    }
  }

  // 开始一次用户授权的操作：无入口直接填充；有入口仅确认一次并等待成功。
  async function start({ draft, status, fill, batch = null, deadlineAt = null, beforeConfirm = async () => {} }) {
    // 单页未传期限保持兼容；批量绝对期限在每个异步边界及最终点击前重新校验。
    function checkDeadline() {
      if (deadlineAt !== null && (!Number.isFinite(deadlineAt) || Date.now() >= deadlineAt)) {
        throw new Error('购买指令已过期，未提交购买，请核对任务状态');
      }
    }
    checkDeadline();
    const buttons = buyButtons(); // 当前可见的受支持入口集合。
    if (!buttons.length) {
      // 从批量预检到实际操作之间入口可能消失；楼主下载框仍锁定时不能回报“已解锁”。
      if (batch && ['locked', 'unconfirmed'].includes(global.NSPageExtractor?.purchaseBoxState())) {
        throw new Error('购买入口已消失，原帖下载区未确认解锁；未点击最终购买');
      }
      await fill(); return false;
    }
    if (buttons.length !== 1) throw new Error('页面存在多个购买入口，请先手动选择要购买的资源');
    const button = buttons[0]; // 唯一购买入口。
    const originalUrl = location.href; // 入口和确认过程都绑定这一个原帖地址。
    const tid = threadId(new URL(originalUrl)); // 本次操作绑定的帖子 ID。
    if (!matchesEntry(button, tid)) throw new Error('购买入口与当前帖子不匹配或会打开其他窗口，已停止');
    if ([...document.querySelectorAll(DIALOG)].some(isVisible)) throw new Error('请先关闭已有购买弹窗，再点击购买并自动填充');

    const dialogDeadline = Math.min(deadlineAt ?? Infinity, Date.now() + CONFIRMATION_TIMEOUT);
    if (!entryReady(button)) {
      status('正在等待站点启用购买入口…');
      await waitFor(() => {
        if (location.href !== originalUrl) throw new Error('等待站点启用入口时原帖已改变，未点击购买');
        return entryReady(button);
      }, dialogDeadline - Date.now(), '站点尚未启用购买入口；未打开弹窗，未点击最终购买', true);
      checkDeadline();
      const live = buyButtons(); // 延迟期间页面可能换帖、换按钮，或用户已经自行打开弹窗。
      if (Date.now() >= dialogDeadline || location.href !== originalUrl || live.length !== 1 || live[0] !== button ||
          !matchesEntry(button, tid) || [...document.querySelectorAll(DIALOG)].some(isVisible)) {
        throw new Error('等待后原帖、入口或弹窗已改变，未点击购买');
      }
    }
    status('正在打开购买确认窗口…');
    // 只拦截锚点默认导航，保留站点已有 click 处理器来创建弹窗。
    const stayHere = event => event.preventDefault();
    button.addEventListener('click', stayHere, true);
    try { button.click(); } finally { button.removeEventListener('click', stayHere, true); }
    if (location.href !== originalUrl) throw new Error('购买入口导致原帖离开，已停止');
    let stage = 0; // 保留实际见过的最远阶段；不记录网页文本、表单值或账号数据。
    const stages = ['未见弹窗外框', '已有外框，但弹窗未显示', '弹窗已显示，但未见可见确认表单', '已有表单，但未见可见购买按钮', '购买按钮尚未启用'];
    const confirmation = await waitFor(() => {
      checkDeadline();
      if (location.href !== originalUrl) throw new Error('等待购买窗口时原帖已改变，已停止');
      return readConfirmation(tid, value => { stage = Math.max(stage, value); });
    }, dialogDeadline - Date.now(), () => '等待购买确认窗口超时：' + stages[stage] + '；未点击最终购买');
    const state = { url: originalUrl, time: Date.now(), draft, batch, requiresBox: !!button.closest?.('.jnpar-pansell-wrap') }; // 在离开旧文档前记下本帖使用的下载框。
    remember(state);
    status('已确认购买，正在等待结果，请勿重复操作…');
    let clicked = false; // 区分确认前异常和提交后导航，后者必须保留恢复记录。
    try {
      checkDeadline();
      sameConfirmation(confirmation, tid); // 检查点前先确认等待期间没有替换表单。
      await beforeConfirm({ requiresBox: state.requiresBox }); // 确认前持久化身份及核验条件，失败时不点击。
      checkDeadline();
      if (location.href !== state.url) throw new Error('确认前页面或弹窗已改变，已停止');
      sameConfirmation(confirmation, tid); // 持久化检查点返回后再复核 action、帖子和按钮身份。
      checkDeadline(); // DOM 校验之后立即复核，截止时刻也不得提交。
      clicked = true;
      confirmation.button.click(); // 最终确认只允许调用一次。
      const result = await waitFor(() => {
        if (location.href !== state.url) return 'navigated'; // 普通 POST 结果页由新文档负责恢复。
        const dialogs = [...document.querySelectorAll(DIALOG)].filter(isVisible);
        if (!dialogs.length && state.requiresBox) return false; // 普通表单回跳时弹窗消失不是支付失败。
        if (dialogs.length !== 1 || dialogs[0] !== confirmation.dialog) throw new Error('购买结果窗口已改变，请核对购买记录');
        return purchaseResult(confirmation.dialog);
      },
        30000, '购买结果待确认，请先检查页面及购买记录，勿重复购买');
      if (result === 'navigated') return true;
      status('购买成功，正在刷新并自动填充…');
      location.reload();
      return true; // 保持按钮禁用直到新文档接管。
    } catch (error) {
      if (clicked && state.requiresBox && !error.purchaseDenied) error.purchaseUnconfirmed = true; // 原帖新文档仍可凭下载框复核。
      else if (!clicked || location.href === state.url) clearPending();
      throw error;
    }
  }

  // 页面刷新/普通表单跳转后的续跑；此路径永远不会点击购买或确认。
  async function resume({ restore, status, fill, batch = false, onError = async () => {} }) {
    const state = readPending(); // 恢复记录只能用于原帖子或对应购买结果页。
    if (!state) return;
    if (!!state.batch !== batch) return; // 单页面板不得消费批量任务，批量也不接管单页草稿。
    const current = new URL(location.href); // 刷新后所在页面。
    const original = new URL(state.url); // 用户发起购买的原帖。
    const sameThread = threadId(current) === threadId(original); // 区分原帖与中间结果页。
    if (!sameThread && !isPaymentUrl(current)) { clearPending(); return; }
    restore(state.draft, state.batch);
    status('正在等待页面加载，随后自动填充…');
    try {
      if (sameThread && state.requiresBox) {
        if (current.href !== original.href) throw new Error('返回地址不是购买时的原帖，未确认解锁');
        // 不等整页图片或“购买成功”弹窗；已授权也不能把评论链接、空正文认成成功。
        await waitFor(() => {
          if (document.readyState === 'loading') return false;
          const box = global.NSPageExtractor?.purchaseBoxState();
          if (box === 'locked' && document.readyState === 'complete') throw new Error('原帖下载区仍被锁定，请核对购买记录，勿重复购买');
          return box === 'unlocked';
        }, 8000, '原帖下载区尚未出现可识别的资源，请核对购买记录，勿重复购买');
      } else if (document.readyState !== 'complete') {
        await waitFor(() => document.readyState === 'complete', 30000, '页面加载超时，请手动提取本页链接');
      }
      if (!sameThread) {
        await waitFor(() => purchaseResult(document.querySelector('#messagetext') ||
          document.querySelector(DIALOG) || document.body), 15000, '购买结果待确认，请检查页面，勿重复购买');
        location.replace(state.url); // 结果页成功后回原帖，新文档再消费记录。
        return;
      }
      clearPending(); // 提取前消费，手动再次刷新不能重复续跑。
      if (buyButtons().length) throw new Error('尚未确认购买成功，请检查购买记录，勿重复购买');
      await fill(batch && state.requiresBox === true);
    } catch (error) {
      clearPending();
      if (state.requiresBox && !error.purchaseDenied) error.purchaseUnconfirmed = true; // 证据不足与站点明确拒绝分开显示。
      status('购买并自动填充已停止：' + error.message);
      await onError(error);
    }
  }

  // 批量扫描只判断购买锁，不产生扣费行为。
  function inspect() {
    const count = buyButtons().length;
    return { available: count > 0, count };
  }
  // 提前扫描仅信任唯一可见且与当前原帖匹配的入口；只读，不打开弹窗或修改存储。
  function preflight() {
    const buttons = buyButtons(); // 与正式购买使用相同的可见入口集合，重复入口不能放行。
    return buttons.length === 1 && matchesEntry(buttons[0], threadId(new URL(location.href)));
  }
  // 诊断只能获取识别控件的能力，不能调用正式确认、恢复、刷新或批次购买回报。
  function diagnose({ observeOnly }) {
    return exclusive(() => {
      let pending = true; // 只判断恢复标记是否存在，不解析、不清理；无法访问存储时仍只观察。
      try { pending = sessionStorage.getItem(PENDING_KEY) !== null; } catch { /* 保持只观察。 */ }
      return global.NSDialogProbe.run({ selector: DIALOG, tid: threadId(new URL(location.href)),
        isVisible, buyButtons, matchesEntry, matchesConfirmation, entryReady, observeOnly: observeOnly || pending });
    });
  }
  global.NSPurchase = { start: options => exclusive(() => start(options)), resume, inspect, preflight, diagnose };
})(globalThis);
