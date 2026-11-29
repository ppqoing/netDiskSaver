// 仅验证浏览器能力：三条虚拟资源，持久化编辑并在画中画中复用同一组控件。
(async () => {
  const stateKey = 'batch-pip-spike'; // 与正式插件完全隔离的本地草稿键。
  const host = document.getElementById('host'); // 保持打开的扩展管理页宿主。
  const workspace = document.getElementById('workspace'); // 在管理页和画中画之间移动的实际控件。
  const status = document.getElementById('status'); // 生命周期与错误提示。
  const saved = document.getElementById('saved'); // 草稿落盘确认。
  const previous = await chrome.storage.local.get(stateKey); // 仅读取验证扩展自己的演示数据。
  const rows = previous[stateKey] || [
    { name: '示例资源 A', pwd: 'a123', archivePwd: '', mode: 'cloud', size: '256 MB', platform: '百度网盘' },
    { name: '示例资源 B', pwd: 'b456', archivePwd: 'demo', mode: 'local', size: '1.25 GB', platform: '夸克网盘' },
    { name: '示例磁力链接', pwd: '', archivePwd: '', mode: 'local', size: '未知', platform: '仅本地记录' },
  ];
  let pendingSave = Promise.resolve(); // 串行落盘，避免快速输入的旧值覆盖新值。

  // 每次输入立即更新内存并排队保存，切换标签不依赖资源页面的存活。
  function persist() {
    const snapshot = structuredClone(rows); // 固定本次编辑的快照。
    saved.textContent = '保存中…';
    pendingSave = pendingSave.then(() => chrome.storage.local.set({ [stateKey]: snapshot }))
      .then(() => { saved.textContent = '编辑已保存（演示）'; })
      .catch((error) => { saved.textContent = `保存失败：${error.message}`; });
  }

  // 所有跳转仅指向原型自带的资源页；优先复用已有标签，不访问真实网站。
  async function jump(index, kind) {
    const url = chrome.runtime.getURL(`resource.html?item=${index}&kind=${kind}`); // 演示目标地址。
    const tabs = await chrome.tabs.query({}); // 验证扩展所在隔离配置中的标签。
    const existing = tabs.find((tab) => tab.url === url); // 有现成标签时直接定位。
    const tab = existing
      ? await chrome.tabs.update(existing.id, { active: true })
      : await chrome.tabs.create({ url, active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  }

  // 控件采用 DOM 创建及 textContent，资源名称不会被解释成 HTML。
  rows.forEach((row, index) => {
    const tr = document.createElement('tr'); // 单条演示资源行。
    const nameCell = document.createElement('td'); // 名称字段。
    const pwdCell = document.createElement('td'); // 两种密码字段。
    const modeCell = document.createElement('td'); // 处理方式字段。
    const sizeCell = document.createElement('td'); // 虚拟大小。
    const linkCell = document.createElement('td'); // 跳转按钮容器。
    nameCell.className = 'name';
    pwdCell.className = 'passwords';
    modeCell.className = 'mode';
    for (const [key, label, cell] of [['name', '资源名称', nameCell], ['pwd', '提取码', pwdCell], ['archivePwd', '解压密码', pwdCell]]) {
      const input = document.createElement('input'); // 当前资源的可编辑字段。
      input.value = row[key];
      input.id = `${key}-${index}`;
      input.setAttribute('aria-label', `${label} ${index + 1}`);
      input.placeholder = label;
      input.addEventListener('input', () => { row[key] = input.value; persist(); });
      cell.append(input);
    }
    const platform = document.createElement('span'); // 展示虚拟资源的平台归属。
    platform.className = 'muted';
    platform.textContent = row.platform;
    nameCell.append(platform);
    const mode = document.createElement('select'); // 每条独立选择云端或本地记录。
    mode.id = `mode-${index}`;
    for (const [value, label] of [['cloud', '保存到网盘'], ['local', '仅本地记录'], ['skip', '跳过']]) {
      mode.add(new Option(label, value));
    }
    mode.value = row.mode;
    mode.addEventListener('change', () => { row.mode = mode.value; persist(); });
    modeCell.append(mode);
    sizeCell.textContent = row.size;
    const links = document.createElement('div'); // 原帖、分享页、目标目录的跳转入口。
    links.className = 'links';
    for (const [kind, label] of [['source', '原帖'], ['share', '分享页'], ['target', '保存目录']]) {
      const button = document.createElement('button'); // 验证点击可调用原宿主的扩展 API。
      button.textContent = label;
      button.id = `jump-${kind}-${index}`;
      button.addEventListener('click', () => jump(index, kind).catch((error) => { saved.textContent = error.message; }));
      links.append(button);
    }
    linkCell.append(links);
    tr.append(nameCell, pwdCell, modeCell, sizeCell, linkCell);
    document.getElementById('rows').append(tr);
  });
  saved.textContent = '演示数据就绪';

  // 画中画由管理页上的实际用户点击打开；不依附任何会被刷新的资源页。
  document.getElementById('open-pip').addEventListener('click', async () => {
    try {
      if (documentPictureInPicture.window) { documentPictureInPicture.window.focus(); return; }
      const pip = await documentPictureInPicture.requestWindow({ width: 920, height: 480 }); // 浏览器提供的置顶窗口。
      const style = document.createElement('link'); // 将原型样式同步到画中画文档。
      style.rel = 'stylesheet';
      style.href = chrome.runtime.getURL('style.css');
      pip.document.head.append(style);
      pip.document.title = '网盘快存 · 悬浮验证';
      pip.document.body.append(workspace);
      status.textContent = '悬浮窗已打开，可切换其他标签；请保留本管理页。';
      pip.addEventListener('pagehide', () => {
        host.append(workspace);
        status.textContent = '悬浮窗已关闭，编辑内容已保留在管理页。';
      }, { once: true });
    } catch (error) {
      status.textContent = `此环境未能打开画中画：${error.message}`;
    }
  });
})();
