// 在原页面的隔离脚本环境中运行；重复注入只复用同一个消息监听器。
(() => {
  if (globalThis.__edgeTabGuardPromptInstalled) return;
  globalThis.__edgeTabGuardPromptInstalled = true;

  const pending = []; // 同一原页面连续打开多个重复标签时，逐个确认。
  let current = null; // 当前显示的提示，令牌只保存在隔离脚本内存中。
  let host = null; // Shadow DOM 宿主，样式不会影响原网站。
  let dialog = null; // 原生顶层模态框，保持用户在原页面操作。
  let shadow = null; // 确认界面的隔离节点树。

  // 撤销指定提示；后台关闭新页或用户完成选择后调用。
  function dismiss(token) {
    const index = pending.findIndex((item) => item.token === token); // 尚未展示的排队项。
    if (index >= 0) pending.splice(index, 1);
    if (current?.token !== token) return;
    dialog.close();
    host.remove();
    current = null;
    host = null;
    dialog = null;
    shadow = null;
    showNext();
  }

  // 将用户的真实点击或 Esc 决定交给后台；关闭操作始终由后台重新核对。
  async function decide(choice) {
    if (!current || current.busy) return;
    const token = current.token; // 固定本次提交，避免响应误改下一条提示。
    if (current.failed) {
      chrome.runtime.sendMessage({ type: 'decide', token, choice: 'keep' }).catch(() => {});
      dismiss(token);
      return;
    }
    current.busy = true;
    shadow.getElementById('keep').disabled = true;
    shadow.getElementById('close').disabled = true;
    try {
      const result = await chrome.runtime.sendMessage({ type: 'decide', token, choice });
      if (current?.token !== token) return;
      if (result?.ok) { dismiss(token); return; }
      throw new Error(result?.error || '这条提示已失效，页面已保留。');
    } catch (error) {
      if (current?.token !== token) return;
      current.busy = false;
      current.failed = true;
      shadow.getElementById('status').textContent = error.message || '暂时无法连接插件后台，页面已保留。';
      shadow.getElementById('keep').textContent = '关闭提示';
      shadow.getElementById('keep').disabled = false;
    }
  }

  // 创建当前确认界面；模板完全静态，网页标题与网址均通过 textContent 填写。
  function showNext() {
    if (current || !pending.length) return;
    current = pending.shift();
    host = document.createElement('div');
    host.id = 'edge-tab-guard-host';
    shadow = host.attachShadow({ mode: current.privateSurface ? 'closed' : 'open' }); // 合并版不向来源网页暴露其他标签的标题或网址。
    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        * { box-sizing: border-box; }
        dialog { width: min(560px, calc(100vw - 32px)); max-height: calc(100vh - 32px);
          overflow: auto; margin: auto; padding: 26px; border: 1px solid #dbe4ef;
          border-radius: 14px; color: #202b3a; background: #f6f8fb;
          box-shadow: 0 20px 70px #15264438; font: 14px/1.6 "Segoe UI", "Microsoft YaHei", sans-serif; }
        dialog::backdrop { background: #18263c66; }
        header { color: #63738b; font-size: 12px; margin-bottom: 14px; }
        h1 { font-size: 24px; line-height: 1.3; margin: 0 0 9px; }
        .intro { color: #657083; font-size: 13px; margin: 0 0 12px; }
        #reason { display: inline-block; color: #1e57ac; background: #e8f0ff;
          font-size: 12px; padding: 4px 10px; border-radius: 5px; margin-bottom: 14px; }
        section { padding: 13px 16px; margin-bottom: 10px; border: 1px solid #dfe5ed;
          border-radius: 9px; background: white; }
        section:first-of-type { border-left: 3px solid #3574d0; }
        h2 { margin: 0 0 6px; color: #798498; font-size: 11px; font-weight: 500; }
        .title { margin: 0 0 5px; font-weight: 600; max-height: 44px; overflow: auto; overflow-wrap: anywhere; }
        .url { margin: 0; color: #788396; font-size: 12px; max-height: 40px; overflow: auto; overflow-wrap: anywhere; }
        #status { color: #788396; font-size: 12px; margin: 14px 0 18px; }
        footer { display: flex; justify-content: flex-end; gap: 10px; flex-wrap: wrap; }
        button { min-height: 38px; padding: 0 18px; border: 1px solid #d4dce7;
          border-radius: 6px; color: #3d4b5e; background: #fff; cursor: pointer; font: inherit; font-size: 13px; }
        #close { background: #2563c7; border-color: #2563c7; color: #fff; }
        button:focus-visible { outline: 3px solid #aac9fa; outline-offset: 2px; }
        button:disabled { opacity: .5; cursor: wait; }
      </style>
      <dialog aria-labelledby="heading" aria-describedby="intro">
        <header>重复标签页提醒</header>
        <h1 id="heading">这个页面已经打开过</h1>
        <p class="intro" id="intro">刚打开的新标签页与已有页面重复，要关闭新标签页吗？</p>
        <span id="reason"></span>
        <section><h2>已有标签页</h2><p id="old-title" class="title"></p><p id="old-url" class="url"></p></section>
        <section><h2>新打开的标签页</h2><p id="new-title" class="title"></p><p id="new-url" class="url"></p></section>
        <p id="status">操作完成后仍留在当前页面。按 Esc 可保留新标签页。</p>
        <footer><button id="keep" type="button">保留新标签页</button><button id="close" type="button">关闭新标签页</button></footer>
      </dialog>`;
    const reasons = { url: '网址相同', title: '标题相同', both: '网址和标题均相同' }; // 中文匹配原因。
    shadow.getElementById('reason').textContent = reasons[current.reason];
    for (const [prefix, page] of [['old', current.oldTab], ['new', current.newTab]]) {
      shadow.getElementById(`${prefix}-title`).textContent = page.title || '（标题尚未加载）';
      shadow.getElementById(`${prefix}-url`).textContent = page.url;
    }
    for (const choice of ['keep', 'close']) {
      shadow.getElementById(choice).addEventListener('click', (event) => {
        if (event.isTrusted) decide(choice);
      });
    }
    dialog = shadow.querySelector('dialog');
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      if (event.isTrusted) decide('keep');
    });
    document.documentElement.append(host);
    dialog.showModal();
    shadow.getElementById('keep').focus();
  }

  // 后台只向原页面顶层框架发送消息；页面本身无法调用这个隔离脚本监听器。
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || sender.tab) return false;
    if (message.type === 'show-prompt' && message.prompt?.token) {
      if (current?.token !== message.prompt.token && !pending.some((item) => item.token === message.prompt.token)) {
        pending.push({ ...message.prompt, privateSurface: message.privateSurface === true });
        showNext();
      }
      respond({ shown: true });
    } else if (message.type === 'dismiss-prompt') {
      dismiss(message.token);
      respond({ dismissed: true });
    }
    return false;
  });
})();
