// 运行在网盘网页版（mypikpak.com / pan.xunlei.com）页面中：
// 从同一个 localStorage 候选组选择完整登录快照，避免把不同 SDK/会话的 token 拼在一起。
(function () {
  'use strict';

  const PLATFORM = location.hostname.includes('xunlei') ? 'xunlei' : 'pikpak';
  function readEntries() {
    const entries = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key) continue;
        const value = localStorage.getItem(key);
        if (!value) continue;
        entries.push([key, value]);
      }
    } catch {
      return [];
    }
    return entries;
  }

  let lastSent = '';
  let lastIssue = '';

  async function sync() {
    const selected = NSAuthSession.selectSnapshot(readEntries(), { platform: PLATFORM });
    if (!selected.ok) {
      const issueSig = `${selected.reason}|${JSON.stringify(selected.diagnostics || {})}`;
      if (issueSig === lastIssue) return;
      try {
        const r = await chrome.runtime.sendMessage({
          type: 'tokenSyncIssue',
          platform: PLATFORM,
          issue: {
            reason: selected.reason,
            message: selected.message,
            diagnostics: selected.diagnostics || {},
          },
        });
        if (r && r.ok) { lastIssue = issueSig; lastSent = ''; } // 已通知失效；即使恢复到同一账号和凭据也必须重新同步。
      } catch {
        /* 后台未就绪，下轮再试 */
      }
      return;
    }
    const snapshot = selected.snapshot;
    const sig = `${snapshot.sessionId}|${snapshot.accessToken}|${snapshot.refreshToken}|${snapshot.captchaToken}`;
    if (sig === lastSent) return;
    try {
      const r = await chrome.runtime.sendMessage({ type: 'tokenSync', snapshot });
      if (r && r.ok) {
        lastSent = sig;
        lastIssue = '';
      }
    } catch {
      /* 后台未就绪，下轮再试 */
    }
  }

  sync();
  // 网页版是 SPA，登录后才会写入 token，做轮询兜底；token/captcha 变化时自动重新同步
  setInterval(sync, 5000);
})();
