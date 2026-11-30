import { TabGuard } from './guard.js';

// 后台唯一的管理器；会话状态由其保存，休眠唤醒后自动恢复。
const guard = new TabGuard(chrome);

// 汇总异步事件错误；浏览器临时拒绝操作时保留页面，不自动删除。
function reportError(error) {
  console.error('重复标签页提醒：', error);
}

// 监听器同步注册，确保后台被事件唤醒时不丢掉创建或更新通知。
chrome.tabs.onCreated.addListener((tab) => guard.created(tab).catch(reportError));
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.url !== undefined || change.title !== undefined || change.status !== undefined) {
    guard.updated(tabId, change, tab).catch(reportError);
  }
});
chrome.tabs.onRemoved.addListener((tabId) => guard.removed(tabId).catch(reportError));
chrome.tabs.onReplaced.addListener((addedId, removedId) => guard.replaced(addedId, removedId).catch(reportError));
chrome.windows.onRemoved.addListener((windowId) => guard.windowRemoved(windowId).catch(reportError));

// 仅接收本插件确认页或注入到原页面顶层框架的消息；管理器再次核对所属标签。
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const confirmUrl = chrome.runtime.getURL('confirm/confirm.html'); // 允许消息的唯一页面。
  const isConfirmPage = sender.url?.split('#')[0] === confirmUrl; // 独立窗口消息。
  const isSourcePage = Number.isInteger(sender.tab?.id) && sender.frameId === 0; // 原页面隔离脚本。
  if (sender.id !== chrome.runtime.id || (!isConfirmPage && !isSourcePage)
    || typeof message?.token !== 'string') return false;
  let task; // 对应确认页的读取或决定操作。
  if (message.type === 'get-prompt' && isConfirmPage) task = guard.getPrompt(message.token);
  else if (message.type === 'decide') {
    task = guard.decide(message.token, message.choice, isConfirmPage ? null : sender.tab.id);
  }
  else return false;
  task.then(sendResponse).catch((error) => {
    reportError(error);
    sendResponse({ ok: false, error: '暂时无法完成操作，页面已保留。请稍后重试。' });
  });
  return true;
});

guard.start().catch(reportError);
