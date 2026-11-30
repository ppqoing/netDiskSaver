// 确认令牌仅标识本次提示，网址和标题通过受限的扩展消息读取。
const token = location.hash.slice(1);
const keepButton = document.getElementById('keep'); // 默认焦点，避免回车误关闭新页。
const closeButton = document.getElementById('close'); // 必须明确点击才请求关闭。
const status = document.getElementById('status'); // 显示加载或操作错误。
let active = false; // 提示失效后，保留按钮只关闭当前提示窗口。

// 统一锁定按钮，阻止用户快速重复提交决定。
function setBusy(busy) {
  keepButton.disabled = busy;
  closeButton.disabled = busy || !active;
}

// 所有网页信息使用 textContent，标题中的 HTML 不会变成脚本。
function showPage(prefix, page) {
  document.getElementById(`${prefix}-title`).textContent = page.title || '（无标题）';
  document.getElementById(`${prefix}-url`).textContent = page.url;
}

// 失败时保留新页，并给用户一个可关闭提示窗口的出口。
function showError(message) {
  active = false;
  status.textContent = message;
  status.classList.add('error');
  keepButton.textContent = '关闭提示';
  setBusy(false);
  keepButton.focus();
}

// 用户提交决定；后台负责复核并执行页面关闭。
async function decide(choice) {
  if (!active) { window.close(); return; }
  setBusy(true);
  try {
    const result = await chrome.runtime.sendMessage({ type: 'decide', token, choice });
    if (!result?.ok) showError(result?.error || '提示已失效，页面已保留。');
    else window.close();
  } catch {
    showError('暂时无法连接插件后台，页面已保留。');
  }
}

keepButton.addEventListener('click', () => decide('keep'));
closeButton.addEventListener('click', () => decide('close'));
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') window.close();
});

// 初始化后再允许点击，避免尚未取得数据就发送关闭请求。
try {
  const prompt = await chrome.runtime.sendMessage({ type: 'get-prompt', token });
  if (!prompt?.newTab || !prompt.oldTab) {
    showError('这条提示已经结束，页面已保留。');
  } else {
    const reasons = { url: '网址相同', title: '标题相同', both: '网址和标题均相同' }; // 匹配原因的中文名称。
    document.getElementById('reason').textContent = reasons[prompt.reason];
    showPage('old', prompt.oldTab);
    showPage('new', prompt.newTab);
    active = true;
    setBusy(false);
    keepButton.focus();
  }
} catch {
  showError('无法读取页面信息，页面已保留。');
}
