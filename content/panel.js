// 悬浮保存面板：Shadow DOM 注入页面，固定在右侧中间，不随页面滚动移动
(function (global) {
  'use strict';

  // 平台名称用于链接行徽标；迅雷只支持识别和本地记录。
  const PLATFORM_NAMES = { baidu: '百度', quark: '夸克', pikpak: 'PikPak', xunlei: '迅雷' };
  // 正文选择器覆盖常见文章节点和 Discuz 主帖外置下载框容器。
  const CONTENT_SCOPE_SELECTOR = '[id^="postmessage_"], .t_f, [id^="post_"] .pcb, article';
  // 这些元素不属于用户可见正文，尤其 .jammer 是 Discuz 常见反复制噪声。
  const IGNORED_TEXT_SELECTOR =
    'script, style, noscript, template, [hidden], [aria-hidden="true"], .jammer, #netdisk-saver-host';
  // 块级标签用于把递归读取的文字恢复成稳定行边界，便于邻近提取码匹配。
  const TEXT_BLOCK_TAGS = new Set([
    'ADDRESS',
    'ARTICLE',
    'BLOCKQUOTE',
    'DIV',
    'DL',
    'FIGCAPTION',
    'FIGURE',
    'FOOTER',
    'H1',
    'H2',
    'H3',
    'H4',
    'H5',
    'H6',
    'HEADER',
    'LI',
    'MAIN',
    'P',
    'SECTION',
    'TD',
    'TR',
  ]);

  let created = false;
  let shadow = null;
  let settings = { rootPath: '/网盘快存' };
  let mappingHandle = null; // 网盘资源映射文件（含提取码字段）
  let otherHandle = null; // 其他链接文件（无提取码字段）
  const els = {};

  const IDS = [
    'ns-launcher', 'ns-panel', 'ns-close', 'ns-links', 'ns-addlink', 'ns-pagelinks',
    'ns-otherlinks', 'ns-name', 'ns-date', 'ns-respwd', 'ns-pathpreview',
    'ns-filename', 'ns-pickfile', 'ns-newfile',
    'ns-filename2', 'ns-pickfile2', 'ns-newfile2',
    'ns-validate', 'ns-save', 'ns-localonly', 'ns-status',
  ];

  async function ensureCreated() {
    if (created) return;
    created = true;

    const [html, css] = await Promise.all([
      fetch(chrome.runtime.getURL('content/panel.html')).then((r) => r.text()),
      fetch(chrome.runtime.getURL('content/panel.css')).then((r) => r.text()),
    ]);

    const host = document.createElement('div');
    host.id = 'netdisk-saver-host';
    // 固定在视口右侧中间；z-index 取最大值避免被页面遮挡
    Object.assign(host.style, {
      position: 'fixed',
      right: '0',
      top: '50%',
      transform: 'translateY(-50%)',
      zIndex: '2147483647',
    });
    shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<style>${css}</style>${html}`;
    document.documentElement.appendChild(host);

    for (const id of IDS) {
      const key = id.replace(/^ns-/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      els[key] = shadow.getElementById(id);
    }
    wireEvents();

    try {
      mappingHandle = await global.NSFileStore.loadHandle('mapping');
    } catch (e) {
      mappingHandle = null;
    }
    try {
      otherHandle = await global.NSFileStore.loadHandle('other');
    } catch (e) {
      otherHandle = null;
    }
    updateFileLabel();
    updatePreview();
  }

  function wireEvents() {
    els.launcher.addEventListener('click', open);
    els.close.addEventListener('click', close);
    els.addlink.addEventListener('click', () => addLinkRow('').linkInput.focus());
    els.pagelinks.addEventListener('click', () => fillFromPage());
    els.validate.addEventListener('click', () => validateAll());
    els.save.addEventListener('click', () => saveAll());
    els.localonly.addEventListener('click', () => localOnly());
    els.pickfile.addEventListener('click', () => pickFile('mapping'));
    els.newfile.addEventListener('click', () => newFile('mapping'));
    els.pickfile2.addEventListener('click', () => pickFile('other'));
    els.newfile2.addEventListener('click', () => newFile('other'));
    els.name.addEventListener('input', updatePreview);
    // 日期默认今天，可在面板中另行选择，变动时刷新路径预览
    els.date.value = NSParser.todayStr();
    els.date.addEventListener('input', updatePreview);
    addLinkRow('');
  }

  function setSettings(s) {
    settings = { ...settings, ...(s || {}) };
    updatePreview();
  }

  function rootPath() {
    return (settings.rootPath || '/网盘快存').replace(/\/+$/, '') || '/网盘快存';
  }

  function resourceName() {
    return NSParser.sanitizeDirName(els.name.value.trim()) || '未命名资源';
  }

  function dateDir() {
    return (els.date && els.date.value) || NSParser.todayStr();
  }

  function dirPath() {
    return `${rootPath()}/${dateDir()}/${resourceName()}`;
  }

  function updatePreview() {
    if (els.pathpreview) els.pathpreview.textContent = `保存位置：${dirPath()}`;
  }

  function setStatus(msg) {
    els.status.textContent = msg || '';
  }

  function updateFileLabel() {
    els.filename.textContent = mappingHandle ? mappingHandle.name : '未选择';
    els.filename2.textContent = otherHandle ? otherHandle.name : '未选择';
  }

  // ---------- 链接行（仅四平台网盘链接） ----------

  // 每行 = 链接输入框 + 提取码输入框，分开填写避免格式干扰
  function addLinkRow(link, pwd) {
    const row = document.createElement('div');
    row.className = 'ns-row';

    const main = document.createElement('div');
    main.className = 'ns-row-main';

    const linkInput = document.createElement('input');
    linkInput.className = 'ns-link-input';
    linkInput.type = 'text';
    linkInput.placeholder = '粘贴百度/夸克/PikPak/迅雷链接';
    linkInput.value = link || '';

    const pwdInput = document.createElement('input');
    pwdInput.className = 'ns-pwd-input';
    pwdInput.type = 'text';
    pwdInput.placeholder = '提取码';
    pwdInput.title = '提取码（没有则留空）';
    pwdInput.value = pwd || '';

    const del = document.createElement('button');
    del.className = 'ns-row-del';
    del.type = 'button';
    del.title = '删除此行';
    del.textContent = '×';
    del.addEventListener('click', () => {
      row.remove();
    });

    const meta = document.createElement('div');
    meta.className = 'ns-row-meta';
    const badge = document.createElement('span');
    badge.className = 'ns-badge';
    const rowStatus = document.createElement('span');
    rowStatus.className = 'ns-row-status';
    meta.appendChild(badge);
    meta.appendChild(rowStatus);

    main.appendChild(linkInput);
    main.appendChild(pwdInput);
    main.appendChild(del);
    row.appendChild(main);
    row.appendChild(meta);
    els.links.appendChild(row);

    row.linkInput = linkInput;
    row.pwdInput = pwdInput;
    row.badge = badge;
    row.statusEl = rowStatus;

    linkInput.addEventListener('input', () => {
      // 链接中带 ?pwd= 且提取码框为空时自动填入
      const p = NSParser.parseLink(linkInput.value);
      if (p && p.pwd && !pwdInput.value.trim()) pwdInput.value = p.pwd;
      refreshRowBadge(row);
    });
    pwdInput.addEventListener('input', () => refreshRowBadge(row));

    // 粘贴时自动分离链接与提取码；一次粘贴多条链接则自动拆成多行
    linkInput.addEventListener('paste', () => {
      setTimeout(() => {
        const parts = NSParser.splitLinks(linkInput.value);
        if (!parts.length) {
          refreshRowBadge(row);
          return;
        }
        fillRow(row, parts[0]);
        for (let i = 1; i < parts.length; i++) fillRow(addLinkRow(''), parts[i]);
      }, 0);
    });

    refreshRowBadge(row);
    return row;
  }

  // 把一段可能混有提取码的文本规范地填进行内：链接框只留纯链接，提取码进提取码框
  function fillRow(row, text) {
    const p = NSParser.parseLink(text);
    if (p) {
      row.linkInput.value = NSParser.canonicalUrl(p, '');
      if (p.pwd) row.pwdInput.value = p.pwd;
    } else {
      row.linkInput.value = text;
    }
    refreshRowBadge(row);
  }

  // 行内最终生效的提取码：提取码输入框优先，其次链接中携带的
  function rowPwd(row) {
    const p = NSParser.parseLink(row.linkInput.value);
    return row.pwdInput.value.trim() || (p && p.pwd) || '';
  }

  function refreshRowBadge(row) {
    const p = NSParser.parseLink(row.linkInput.value);
    if (p) {
      const pwd = rowPwd(row);
      row.badge.textContent = (PLATFORM_NAMES[p.platform] || p.platform) + (pwd ? ` · 提取码 ${pwd}` : '');
      row.badge.style.color = '#2563eb';
    } else {
      row.badge.textContent = row.linkInput.value.trim() ? '未识别' : '';
      row.badge.style.color = '#dc2626';
    }
  }

  // 返回包含可识别网盘链接的行
  function validRows() {
    return [...els.links.querySelectorAll('.ns-row')].filter((row) => NSParser.parseLink(row.linkInput.value));
  }

  // 其他链接区域：按行取原文，不做任何解析
  function otherLines() {
    return els.otherlinks.value
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  }

  // ---------- 页面提取 ----------

  // 判断节点是否应从页面文字中排除：除显式隐藏元素外，也过滤零透明度和零字号内容。
  function isIgnoredTextElement(element) {
    if (element.matches(IGNORED_TEXT_SELECTOR)) return true;
    const style = getComputedStyle(element);
    return (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.visibility === 'collapse' ||
      style.opacity === '0' ||
      style.fontSize === '0px'
    );
  }

  // 只读遍历可见文本并保留块级换行，避免 innerText 混入论坛反复制字符。
  function visibleText(root) {
    const chunks = [];

    function visit(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        chunks.push(node.nodeValue || '');
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || isIgnoredTextElement(node)) return;
      if (node.tagName === 'BR') {
        chunks.push('\n');
        return;
      }

      const isBlock = TEXT_BLOCK_TAGS.has(node.tagName);
      if (isBlock) chunks.push('\n');
      for (const child of node.childNodes) visit(child);
      if (isBlock) chunks.push('\n');
    }

    visit(root);
    return chunks
      .join('')
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  // 收集锚点后方的同一段文字，使“点击下载 提取码: abcd”能与 href 正确关联。
  function anchorContext(anchor) {
    const chunks = [];
    for (let node = anchor.nextSibling; node; node = node.nextSibling) {
      if (node.nodeType === Node.ELEMENT_NODE && (node.tagName === 'BR' || node.matches('a[href]'))) break;
      if (node.nodeType === Node.TEXT_NODE) chunks.push(node.nodeValue || '');
      else if (node.nodeType === Node.ELEMENT_NODE) chunks.push(visibleText(node));
    }
    const followingText = chunks.join(' ').trim();
    return followingText || visibleText(anchor.parentElement || anchor);
  }

  // 收集页面文本供解析。优先扫描常见正文容器，并额外扫描整页中真正指向网盘的锚点；
  // 锚点 href 可能是跳转包装（out.php?url=编码/base64），使用 unwrapLink 还原。
  // forceBody 为 true 时无视正文容器、整页扫描（用于正文区域未命中时的回退）。
  // 全程只读，不改动页面 DOM、不触发页面事件。
  function collectPageText(forceBody) {
    const chunks = [];
    const scopes = forceBody ? [] : document.querySelectorAll(CONTENT_SCOPE_SELECTOR);
    const roots = scopes.length ? [...scopes] : [document.body].filter(Boolean);
    for (const root of roots) {
      const text = visibleText(root);
      if (text) chunks.push(text);
    }
    for (const anchor of document.querySelectorAll('a[href]')) {
      const parsed = NSParser.unwrapLink(anchor.href);
      if (!parsed) continue;
      chunks.push(`${NSParser.canonicalUrl(parsed, parsed.pwd)} ${anchorContext(anchor)}`);
    }
    return chunks.join('\n');
  }

  // 「提取本页链接」：扫描页面，自动填充链接行与提取码；页面含解压码且面板未填时顺带填充
  function fillFromPage() {
    let text = collectPageText(false);
    let found = NSParser.extractLinks(text);
    if (!found.length) {
      // 正文区域未命中时退回整页扫描，应对非标准模板或正文容器识别偏差
      text = collectPageText(true);
      found = NSParser.extractLinks(text);
    }
    if (!found.length) {
      // 便于排查：控制台输出扫描样本与锚点数量
      console.info('[网盘快存] 页面提取未命中，文本样本：', text.slice(0, 500));
      setStatus('未在本页发现支持的网盘链接（扫描样本已输出到控制台）');
      return;
    }
    // 清掉空白行，保留用户已填写的行
    for (const row of [...els.links.querySelectorAll('.ns-row')]) {
      if (!row.linkInput.value.trim() && !row.pwdInput.value.trim()) row.remove();
    }
    const existing = new Set(
      validRows().map((row) => {
        const p = NSParser.parseLink(row.linkInput.value);
        return p ? NSParser.canonicalUrl(p, '') : '';
      })
    );
    let added = 0;
    for (const p of found) {
      const key = NSParser.canonicalUrl(p, '');
      if (!key || existing.has(key)) continue;
      existing.add(key);
      fillRow(addLinkRow(''), NSParser.canonicalUrl(p, p.pwd));
      added++;
    }
    if (!els.respwd.value.trim()) {
      const rp = NSParser.extractResPwd(text);
      if (rp) els.respwd.value = rp;
    }
    setStatus(added ? `已从本页提取 ${added} 条链接，请核对后校验` : '本页链接均已在列表中');
  }

  function setRowStatus(row, msg, state) {
    row.statusEl.textContent = msg || '';
    row.classList.remove('ns-ok', 'ns-err');
    if (state === 'ok') row.classList.add('ns-ok');
    if (state === 'err') row.classList.add('ns-err');
  }

  function setBusy(busy) {
    for (const b of [els.validate, els.save, els.localonly, els.addlink, els.pagelinks]) b.disabled = busy;
  }

  // ---------- 校验 / 转存 ----------

  // 校验全部网盘链接，全部有效返回行数组，否则返回 null
  async function validateAll() {
    const rows = validRows();
    if (!rows.length) {
      setStatus('请先粘贴至少一条网盘链接');
      return null;
    }
    setBusy(true);
    let allOk = true;
    try {
      for (const row of rows) {
        setRowStatus(row, '校验中…');
        let r;
        try {
          r = await chrome.runtime.sendMessage({ type: 'validateLink', text: row.linkInput.value, pwd: rowPwd(row) });
        } catch (e) {
          r = { ok: false, message: e.message };
        }
        if (r && r.ok) {
          setRowStatus(row, `有效 · ${r.count} 项${r.title ? ` · ${r.title}` : ''}`, 'ok');
          // 资源名为空时用第一条有效链接的标题自动填充
          if (!els.name.value.trim() && r.title) {
            els.name.value = NSParser.sanitizeDirName(r.title);
            updatePreview();
          }
        } else {
          allOk = false;
          setRowStatus(row, `无效：${(r && r.message) || '未知错误'}`, 'err');
        }
      }
    } finally {
      setBusy(false);
    }
    setStatus(allOk ? '全部链接校验通过' : '存在无效链接，请修正后重试');
    return allOk ? rows : null;
  }

  async function saveAll() {
    const rows = await validateAll();
    if (!rows) return;

    setBusy(true);
    const path = dirPath();
    const okRows = [];
    try {
      for (const row of rows) {
        setRowStatus(row, '转存中…');
        let r;
        try {
          r = await chrome.runtime.sendMessage({ type: 'saveLink', text: row.linkInput.value, pwd: rowPwd(row), dirPath: path });
        } catch (e) {
          r = { ok: false, message: e.message };
        }
        if (r && r.ok) {
          setRowStatus(row, `已保存到网盘（${r.count} 项）`, 'ok');
          okRows.push(row);
        } else {
          setRowStatus(row, `转存失败：${(r && r.message) || '未知错误'}`, 'err');
        }
      }
    } finally {
      setBusy(false);
    }

    if (okRows.length) {
      const err = await writeMapping(okRows);
      setStatus(
        `转存完成 ${okRows.length}/${rows.length} 条，保存位置：${path}` +
          (err ? `，${err}` : '，已写入映射文件')
      );
    } else {
      setStatus('全部转存失败');
    }
  }

  // ---------- 本地文件 ----------

  // 网盘链接 → 映射文件（含提取码字段）；返回错误文案或 null
  async function writeMapping(rows) {
    if (!mappingHandle) return '未选择映射文件，请先点「选择」或「新建」';
    const resName = resourceName();
    const respwd = els.respwd.value.trim() || '-';
    const lines =
      rows
        .map((row) => {
          const p = NSParser.parseLink(row.linkInput.value);
          const pwd = rowPwd(row);
          const url = p ? NSParser.canonicalUrl(p, pwd) : row.linkInput.value.trim();
          return `${NSParser.nowStr()} | ${resName} | ${url} | 提取码:${pwd || '-'} | 密码:${respwd} | 页面:${location.href}`;
        })
        .join('\n') + '\n';
    try {
      await global.NSFileStore.appendText(mappingHandle, lines);
      return null;
    } catch (e) {
      return `写入映射文件失败：${e.message}`;
    }
  }

  // 其他链接（原文，不解析）→ 其他链接文件（无提取码字段）；返回错误文案或 null
  async function writeOther(lines) {
    if (!otherHandle) return '未选择其他链接文件，请先点「选择」或「新建」';
    const resName = resourceName();
    const respwd = els.respwd.value.trim() || '-';
    const text =
      lines
        .map((url) => `${NSParser.nowStr()} | ${resName} | ${url} | 密码:${respwd} | 页面:${location.href}`)
        .join('\n') + '\n';
    try {
      await global.NSFileStore.appendText(otherHandle, text);
      return null;
    } catch (e) {
      return `写入其他链接文件失败：${e.message}`;
    }
  }

  async function localOnly() {
    const ndRows = validRows();
    const otLines = otherLines();
    if (!ndRows.length && !otLines.length) {
      setStatus('请先粘贴至少一条链接');
      return;
    }
    const notes = [];
    if (ndRows.length) notes.push((await writeMapping(ndRows)) || `映射文件 +${ndRows.length} 条`);
    if (otLines.length) notes.push((await writeOther(otLines)) || `其他链接文件 +${otLines.length} 条`);
    setStatus(notes.join('；'));
  }

  async function pickFile(kind) {
    if (!window.showOpenFilePicker) {
      setStatus('当前环境不支持 File System Access API');
      return;
    }
    try {
      const [h] = await window.showOpenFilePicker({ multiple: false });
      if (kind === 'other') otherHandle = h;
      else mappingHandle = h;
      await global.NSFileStore.saveHandle(h, kind);
      updateFileLabel();
      setStatus(`已选择${kind === 'other' ? '其他链接' : '映射'}文件：${h.name}`);
    } catch (e) {
      if (e.name !== 'AbortError') setStatus(`选择文件失败：${e.message}`);
    }
  }

  async function newFile(kind) {
    if (!window.showSaveFilePicker) {
      setStatus('当前环境不支持 File System Access API');
      return;
    }
    try {
      const h = await window.showSaveFilePicker({
        suggestedName: kind === 'other' ? '其他链接.txt' : '资源映射.txt',
        types: [{ description: '文本文件', accept: { 'text/plain': ['.txt'] } }],
      });
      if (kind === 'other') otherHandle = h;
      else mappingHandle = h;
      await global.NSFileStore.saveHandle(h, kind);
      updateFileLabel();
      setStatus(`已新建${kind === 'other' ? '其他链接' : '映射'}文件：${h.name}`);
    } catch (e) {
      if (e.name !== 'AbortError') setStatus(`新建文件失败：${e.message}`);
    }
  }

  // ---------- 开合 ----------

  function isOpen() {
    return created && els.panel && !els.panel.hidden;
  }

  function open() {
    els.panel.hidden = false;
    els.launcher.style.display = 'none';
    updatePreview();
    const first = els.links.querySelector('.ns-link-input');
    if (first) first.focus();
  }

  function close() {
    els.panel.hidden = true;
    els.launcher.style.display = '';
  }

  function toggle() {
    if (isOpen()) close();
    else open();
  }

  global.NSPanel = { ensureCreated, setSettings, toggle, open, close, isOpen };
})(globalThis);
