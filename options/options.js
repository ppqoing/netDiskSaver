// 配置页：快捷键录制、保存目录、账号登录状态、本地文件查看
(function () {
  'use strict';

  const DEFAULT_SETTINGS = {
    shortcut: { key: 'q', ctrl: false, alt: true, shift: false, meta: false },
    rootPath: '/网盘快存',
  };
  const PLATFORMS = ['baidu', 'quark', 'pikpak', 'xunlei']; // 供账号设置逐一显示实际检测结果。
  const AUTH_HINTS = {
    missing_snapshot: '请打开官方网页并完成登录',
    ambiguous_snapshot: '检测到多个登录态，请退出其他账号或清理该站点数据后重新登录',
    ambiguous_device_context: '检测到多个网页设备信息，请清理该站点数据后重新登录',
    missing_device_context: '请保持官方网页已登录，刷新网页后重新检测',
    access_expired: '登录已过期，请重新网页登录',
    refresh_rejected: '刷新凭证被拒绝，请重新网页登录',
    needs_web_verification: '请打开官方网页完成人机验证后重试',
    client_mismatch: '网页客户端版本与扩展不兼容，请更新扩展',
  };

  const shortcutInput = document.getElementById('shortcut');
  const rootpathInput = document.getElementById('rootpath');
  const domainsInput = document.getElementById('panel-domains'); // 域名逐行编辑，空表即全部隐藏。
  const saveBtn = document.getElementById('save');
  const saveStatus = document.getElementById('save-status');

  let shortcut = { ...DEFAULT_SETTINGS.shortcut };


  // ---------- 配置读写 ----------

  async function load() {
    const s = await chrome.storage.local.get('settings');
    const settings = { ...DEFAULT_SETTINGS, ...(s.settings || {}) };
    shortcut = settings.shortcut;
    shortcutInput.value = NSParser.formatCombo(shortcut);
    rootpathInput.value = settings.rootPath;
    domainsInput.value = Array.isArray(settings.panelDomains) ? settings.panelDomains.join('\n') : '';
    document.getElementById('quick-preferences').disabled = false; // 旧偏好全部回填后才能编辑，避免慢读取覆盖新输入。
  }

  async function save() {
    let panelDomains; // 先完成域名校验，有错时不改动任何已保存的偏好。
    try { panelDomains = NSPanelDomains.parse(domainsInput.value); }
    catch (error) { domainsInput.setAttribute('aria-invalid', 'true'); domainsInput.focus(); throw error; }
    const rootPath = rootpathInput.value.trim().replace(/\\/g, '/') || DEFAULT_SETTINGS.rootPath;
    const previous = (await chrome.storage.local.get('settings')).settings || {}; // 原地升级不得清空其他已有配置。
    await chrome.storage.local.set({ settings: { ...previous, shortcut, rootPath, panelDomains } });
    domainsInput.value = panelDomains.join('\n');
    domainsInput.removeAttribute('aria-invalid');
    saveStatus.textContent = '已保存';
  }

  // ---------- 快捷键录制 ----------

  shortcutInput.addEventListener('keydown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return; // 等待非修饰键
    shortcut = { key: e.key, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey };
    shortcutInput.value = NSParser.formatCombo(shortcut);
  });

  document.getElementById('reset-shortcut').addEventListener('click', () => {
    shortcut = { ...DEFAULT_SETTINGS.shortcut };
    shortcutInput.value = NSParser.formatCombo(shortcut);
  });

  domainsInput.addEventListener('input', () => { domainsInput.removeAttribute('aria-invalid'); saveStatus.textContent = ''; });
  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    saveStatus.textContent = '';
    try { await save(); } catch (error) { saveStatus.textContent = error.message; }
    finally { saveBtn.disabled = false; }
  });

  // ---------- 账号登录 ----------

  function renderLogin(platform, info) {
    const el = document.getElementById(`${platform}-status`);
    if (info.ok) {
      el.textContent = `已登录${info.name ? `：${info.name}` : ''}${info.message ? `（${info.message}）` : ''}`;
      el.className = 'status ok';
    } else {
      const detail = AUTH_HINTS[info.reason] || info.message || '';
      el.textContent = `${info.reason==='unconfirmed'?'未能确认':'未登录'}${detail ? `（${detail}）` : ''}`;
      el.className = 'status err';
    }
  }

  async function checkLogin() {
    for (const p of PLATFORMS) {
      document.getElementById(`${p}-status`).textContent = '检测中…';
    }
    const r = await chrome.runtime.sendMessage({ type: 'checkLogin' });
    if (r && r.ok) {
      for (const p of PLATFORMS) renderLogin(p, r[p] || { ok: false, message: '无返回' });
    } else {
      for (const p of PLATFORMS) {
        const el = document.getElementById(`${p}-status`);
        el.textContent = `检测失败：${(r && r.message) || '未知错误'}`;
        el.className = 'status err';
      }
    }
  }

  document.getElementById('check-login').addEventListener('click', checkLogin);

  for (const btn of document.querySelectorAll('.login-btn')) {
    btn.addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'openLogin', platform: btn.dataset.platform });
    });
  }

  for (const btn of document.querySelectorAll('.clear-auth-btn')) {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const r = await chrome.runtime.sendMessage({ type: 'clearAuth', platform: btn.dataset.platform });
        if (!r || !r.ok) throw new Error((r && r.message) || '清除失败');
        // 清除的是扩展记录，不能据此判断 PikPak 官网页面的登录状态，也不自动重建缓存。
        const status=btn.dataset.platform==='pikpak'
          ? {ok:false,reason:'unconfirmed',message:'已清除扩展缓存，不会退出官网。可点击「刷新登录状态」重新检查'}
          : {ok:false,reason:'missing_snapshot'};
        renderLogin(btn.dataset.platform,status);
      } catch (e) {
        renderLogin(btn.dataset.platform, { ok: false, message: e.message });
      } finally {
        btn.disabled = false;
      }
    });
  }

  // ---------- 本地文件查看 ----------

  document.getElementById('open-mapping').addEventListener('click', async () => {
    const pre = document.getElementById('mapping-content');
    try {
      const [h] = await window.showOpenFilePicker({ multiple: false });
      const f = await h.getFile();
      const text = await f.text();
      const lines = text.split('\n').filter((l) => l.trim());
      pre.textContent = `【${h.name}】共 ${lines.length} 条记录\n\n${text || '(空文件)'}`;
    } catch (e) {
      if (e.name !== 'AbortError') pre.textContent = `读取失败：${e.message}`;
    }
  });

  window.addEventListener('resource-config-imported',()=>load().catch(error=>{saveStatus.textContent=error.message;}));
  load().catch(error => { saveStatus.textContent = error.message; }); // 登录检测只由用户点击触发。
})();
