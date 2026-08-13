// 内容脚本入口：加载配置、注入悬浮面板、监听快捷键
(async function () {
  'use strict';

  const DEFAULT_SETTINGS = {
    shortcut: { key: 'q', ctrl: false, alt: true, shift: false, meta: false }, // 默认 Alt+Q
    rootPath: '/网盘快存',
  };

  let settings = DEFAULT_SETTINGS;
  try {
    const s = await chrome.storage.local.get('settings');
    settings = { ...DEFAULT_SETTINGS, ...(s.settings || {}) };
  } catch (e) {
    /* 使用默认配置 */
  }

  await NSPanel.ensureCreated();
  NSPanel.setSettings(settings);

  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape' && NSPanel.isOpen()) {
        NSPanel.close();
        return;
      }
      if (NSParser.matchCombo(e, settings.shortcut)) {
        e.preventDefault();
        e.stopPropagation();
        NSPanel.toggle();
      }
    },
    true
  );

  // 配置页修改后实时生效
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings) {
      settings = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) };
      NSPanel.setSettings(settings);
    }
  });
})();
