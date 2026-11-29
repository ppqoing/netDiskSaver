// 悬浮保存面板：仅在匹配域名时挂载，固定在右侧，可沿标题上下拖动。
(function (global) {
  'use strict';

  // 平台名称用于链接行徽标，与已实现的网盘操作一致。
  const PLATFORM_NAMES = { baidu: '百度', quark: '夸克', pikpak: 'PikPak', xunlei: '迅雷' };

  let creation = null; // 所有并发入口等待同一初始化，失败后允许重试。
  let enabled = false; // 异步初始化期间也使用最新域名规则，不把失效面板挂回页面。
  let host = null; // 隐藏时摘下原节点，保留本页草稿和待补写文件。
  let position = null, verticalRatio; // 标题拖动控制器和浏览器保存的纵向比例。
  let resumed = false; // 同一文档只检查一次待恢复的单页购买。
  let returnTarget = null; // 用户进入面板前的网页控件；仅在面板内响应 Esc。
  const pendingFiles = []; // 保留尚未写成的文件快照，补写不读取当前表单、不请求云端。
  const transfers = new Map(); // 当前文档已提交或结果未知的操作，修改提取码不能绕过防重。
  let shadow = null;
  let review; // 现有单页表单和独立批次校准视图共用一个停靠面板。
  let settings = { rootPath: '/网盘快存' };
  let mappingHandle = null; // 网盘资源映射文件（含提取码字段）
  let otherHandle = null; // 其他链接文件（无提取码字段）
  let sharedFiles = {}, fileRevision = 0; // 从设置读取显示摘要，扩展的文件句柄永不进入网页。
  let purchaseBusy = false; // 防止同一页面同时启动两次购买流程。
  const els = {};

  const IDS = [
    'ns-panel', 'ns-launcher', 'ns-collapse', 'ns-links', 'ns-addlink', 'ns-pagelinks', 'ns-buyfill', 'ns-retryfiles',
    'ns-stage-local', 'ns-otherlinks', 'ns-name', 'ns-date', 'ns-respwd', 'ns-pathpreview',
    'ns-filename', 'ns-pickfile', 'ns-newfile',
    'ns-filename2', 'ns-pickfile2', 'ns-newfile2',
    'ns-validate', 'ns-save', 'ns-localonly', 'ns-status', 'ns-views', 'ns-view-quick', 'ns-view-review', 'ns-quick', 'ns-review',
  ];

  // 显示前加载授权，移除域名时立即隐藏；重新开启原网页不丢输入或重复恢复购买。
  async function setEnabled(value) {
    enabled = value;
    if (!enabled) {
      if (host?.isConnected) { returnFocus(); position.cancel(); collapse(false); review.clear(); host.remove(); }
      return false;
    }
    if (!creation) creation = createPanel().catch(error => { creation = null; throw error; });
    await creation;
    if (!enabled) return false;
    if (!host.isConnected) { document.documentElement.appendChild(host); review.inspect(); }
    if (!resumed) {
      resumed = true;
      resumePurchase().catch(error => console.warn('[快存购买恢复]', error.message));
    }
    return true;
  }

  // 从独立键恢复位置，不回写整份设置，以免覆盖其他页刚修改的域名。
  function setPosition(ratio) {
    verticalRatio = ratio;
    position?.setRatio(ratio);
  }

  // 创建时先保留离线节点，由最新的显示规则决定是否挂载；不自动扫描或请求网盘。
  async function createPanel() {
    const [html, css] = await Promise.all([
      fetch(chrome.runtime.getURL('content/panel.html')).then((r) => r.text()),
      fetch(chrome.runtime.getURL('content/panel.css')).then((r) => r.text()),
    ]);

    host = document.createElement('div');
    host.id = 'netdisk-saver-host';
    // 横向始终贴右；纵向位置由标题拖动控制器设置。
    Object.assign(host.style, {
      position: 'fixed',
      right: '0',
      zIndex: '2147483647',
    });
    shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<style>${css}</style>${html}`;
    position = NSPanelPosition.bind(host, [shadow.querySelector('.ns-header'), shadow.querySelector('#ns-launcher')], ratio => {
      verticalRatio = ratio;
      chrome.storage.local.set({ panelVerticalRatio: ratio }).catch(error => console.warn('[快存面板位置]', error.message));
    });
    position.setRatio(verticalRatio);

    for (const id of IDS) {
      const key = id.replace(/^ns-/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      els[key] = shadow.getElementById(id);
    }
    review = NSPanelReview.bind(els, {enabled:() => enabled && host.isConnected, expand, collapse, quick:focusQuick});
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
    shadow.addEventListener('focusin', event => {
      if (event.relatedTarget && !shadow.contains(event.relatedTarget)) returnTarget = event.relatedTarget;
    });
    // 指针按下先记录网页焦点，避免按钮已获焦时丢失返回位置。
    els.launcher.addEventListener('pointerdown', () => {
      if (document.activeElement !== host) returnTarget = document.activeElement;
    });
    els.launcher.addEventListener('click', focus);
    els.collapse.addEventListener('click', collapse);
    els.addlink.addEventListener('click', () => addLinkRow('').linkInput.focus());
    els.pagelinks.addEventListener('click', () => fillFromPage());
    els.buyfill.addEventListener('click', buyAndFill);
    shadow.querySelector('#ns-batch').addEventListener('click', async () => {
      try {
        const result = await chrome.runtime.sendMessage({ type: 'batch.open', pikpakLocal: els.stageLocal.checked });
        if (!result.ok) setStatus(result.message);
      } catch (error) { setStatus(error.message); }
    });
    // 选项仅对当前页面生效；勾选立即扫描，取消勾选保留已暂存内容。
    els.stageLocal.addEventListener('change', () => {
      if (els.stageLocal.checked) fillFromPage();
    });
    els.validate.addEventListener('click', () => validateAll());
    // 网页能看到开放的 Shadow DOM，不能让它通过脚本 .click() 借用用户的落盘授权。
    for (const [button, action] of [[els.save, saveAll], [els.localonly, localOnly], [els.retryfiles, retryFiles]]) {
      button.addEventListener('click', event => { if (event.isTrusted && enabled && !els.panel.hidden && !button.disabled) action(); });
    }
    shadow.getElementById('ns-file-settings').addEventListener('click', async event => {
      if (!event.isTrusted) return;
      try {
        const result = await chrome.runtime.sendMessage({ type: 'batch.open', view: 'settings' });
        if (!result?.ok) throw new Error(result?.message || '工作台未响应');
      } catch (error) { setStatus(error.message); }
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes['recordFiles.changed'] && enabled && !els.panel.hidden) refreshSharedFiles();
    });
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
    return '/' + `${rootPath()}/${dateDir()}/${resourceName()}`.split('/').filter(Boolean).join('/');
  }

  function updatePreview() {
    if (els.pathpreview) els.pathpreview.textContent = `组保存位置：${dirPath()}（PikPak 使用官网默认位置）`;
  }

  function setStatus(msg) {
    els.status.textContent = msg || '';
  }

  function updateFileLabel() {
    for (const [kind, label, local, pick, create] of [
      ['mapping', els.filename, mappingHandle, els.pickfile, els.newfile],
      ['other', els.filename2, otherHandle, els.pickfile2, els.newfile2],
    ]) {
      const shared = sharedFiles[kind]; // 全局已经选定时，即便权限过期也不能悄悄改写站点旧文件。
      label.textContent = shared ? shared.name + (shared.permission === 'granted' ? '（共用）' : '（共用，待授权）') : local?.name || '未选择';
      pick.hidden = create.hidden = Boolean(shared);
    }
  }

  // 只有展开面板或设置变化才查询文件名，不后台弹授权框；忽略被更新请求超越的快照。
  async function refreshSharedFiles() {
    const revision = ++fileRevision;
    try {
      const result = await chrome.runtime.sendMessage({type:'panelFiles.status'});
      if (revision === fileRevision && result?.ok) { sharedFiles = result.files; updateFileLabel(); }
    } catch { /* 显示摘要不可用时，下次展开重读；保存时仍由后台核实实际配置。 */ }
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
        const raw=linkInput.value.trim();
        if (/^[a-z][a-z\d+.-]*:/i.test(raw) && !/[\r\n]/.test(raw) && !NSParser.parseExplicit(raw)) { refreshRowBadge(row);return; }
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
    const p = NSParser.parseExplicit(row.linkInput.value);
    return row.pwdInput.value.trim() || (p && p.pwd) || '';
  }

  function refreshRowBadge(row) {
    const p = NSParser.parseExplicit(row.linkInput.value);
    if (p) {
      const pwd = rowPwd(row);
      row.badge.textContent = (PLATFORM_NAMES[p.platform] || p.platform) + (pwd ? ` · 提取码 ${pwd}` : '');
      row.badge.style.color = '#2563eb';
    } else {
      row.badge.textContent = row.linkInput.value.trim() ? '其他 · 可本地记录' : '';
      row.badge.style.color = '#dc2626';
    }
  }

  // 返回包含可识别网盘链接的行
  function validRows() {
    return [...els.links.querySelectorAll('.ns-row')].filter((row) => NSParser.parseExplicit(row.linkInput.value));
  }

  // 其他链接区域：按行取原文，不做任何解析
  function otherLines() {
    return els.otherlinks.value
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  }

  // 合并自动识别的链接与用户原文；PikPak 按分享地址去重，必要时补全提取码。
  function appendOtherLinks(links) {
    const lines = otherLines(); // 原有手填内容优先保留。
    // PikPak 的提取码不参与去重，其他类型按完整文本去重。
    function linkKey(line) {
      const parsed = NSParser.parseLink(line);
      return parsed?.platform === 'pikpak' ? NSParser.canonicalUrl(parsed, '') : line;
    }
    const positions = new Map(lines.map((line, index) => [linkKey(line), index]));
    let added = 0; // 仅统计新追加的行，不把提取码补全计作新链接。
    for (const link of links) {
      const key = linkKey(link);
      if (positions.has(key)) {
        const index = positions.get(key);
        const parsed = NSParser.parseLink(link);
        if (parsed?.platform === 'pikpak' && parsed.pwd && !NSParser.parseLink(lines[index])?.pwd) {
          lines[index] = link;
        }
        continue;
      }
      positions.set(key, lines.length);
      lines.push(link);
      added++;
    }
    els.otherlinks.value = lines.join('\n');
    return added;
  }

  // 把既有 PikPak 行和页面识别结果转入本地暂存区，行内手填提取码优先。
  function stageLocalLinks(found, magnets) {
    const rows = validRows().filter((row) => NSParser.parseLink(row.linkInput.value).platform === 'pikpak');
    const pikpak = rows.map((row) => ({ ...NSParser.parseLink(row.linkInput.value), pwd: rowPwd(row) }));
    pikpak.push(...found.filter((parsed) => parsed.platform === 'pikpak'));
    const links = pikpak.map((parsed) =>
      NSParser.canonicalUrl(parsed, '') + (parsed.pwd ? `?pwd=${encodeURIComponent(parsed.pwd)}` : '')
    );
    const added = appendOtherLinks([...links, ...magnets]);
    for (const row of rows) row.remove();
    return added;
  }

  // ---------- 页面提取 ----------

  // 「提取本页链接」：扫描页面，自动填充链接行与提取码；页面含解压码且面板未填时顺带填充
  function fillFromPage() {
    if (!els.name.value.trim()) chrome.runtime.sendMessage({type:'resourceNames.match'}).then(r=>{ if (r?.name && !els.name.value.trim()) { els.name.value=r.name;updatePreview(); } }).catch(()=>{});
    const stageLocal = els.stageLocal.checked; // 默认关闭；开启也不扩大正文提取范围。
    const { links: found, magnets, archivePwd } = global.NSPageExtractor.extractPage({ includeMagnets: stageLocal });
    const localAdded = stageLocal ? stageLocalLinks(found, magnets) : 0;
    if (!found.length && !magnets.length && !localAdded) {
      setStatus('未在正文中发现支持的网盘或磁力链接（不扫描评论和其他区域）');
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
      if (stageLocal && p.platform === 'pikpak') continue;
      const key = NSParser.canonicalUrl(p, '');
      if (!key || existing.has(key)) continue;
      existing.add(key);
      fillRow(addLinkRow(''), NSParser.canonicalUrl(p, p.pwd));
      added++;
    }
    // 仅暂存链接时仍保留一个空白行，方便随后手动输入其他网盘链接。
    if (!els.links.querySelector('.ns-row')) addLinkRow('');
    if (!els.respwd.value.trim()) {
      if (archivePwd) els.respwd.value = archivePwd;
    }
    const notes = []; // 分别提示可转存链接与本地暂存链接的新增数量。
    if (added) notes.push(`已从本页提取 ${added} 条网盘链接，请核对后校验`);
    if (localAdded) notes.push(`已暂存 ${localAdded} 条链接到其他链接框，可点击「仅本地记录」保存`);
    setStatus(notes.join('；') || '本页链接均已在列表中');
  }

  function setRowStatus(row, msg, state) {
    row.statusEl.textContent = msg || '';
    row.classList.remove('ns-ok', 'ns-err');
    if (state === 'ok') row.classList.add('ns-ok');
    if (state === 'err') row.classList.add('ns-err');
  }

  function setBusy(busy) {
    for (const b of shadow.querySelectorAll('input,textarea,button')) b.disabled = busy;
  }

  // 保存刷新会丢失的用户输入，文件句柄仍由现有文件存储恢复。
  function purchaseDraft() {
    return {
      rows: [...els.links.querySelectorAll('.ns-row')].map((row) => [row.linkInput.value, row.pwdInput.value]),
      name: els.name.value, date: els.date.value, respwd: els.respwd.value,
      otherlinks: els.otherlinks.value, stageLocal: els.stageLocal.checked,
    };
  }

  // 先恢复草稿再提取，保留手填内容以及“链接暂存本地”的本次选择。
  function restorePurchaseDraft(draft) {
    if (draft && typeof draft === 'object') {
      for (const key of ['name', 'date', 'respwd', 'otherlinks']) {
        if (typeof draft[key] === 'string') els[key].value = draft[key];
      }
      els.stageLocal.checked = draft.stageLocal === true;
      if (Array.isArray(draft.rows)) {
        els.links.replaceChildren();
        for (const row of draft.rows) if (Array.isArray(row)) addLinkRow(row[0], row[1]);
        if (!els.links.children.length) addLinkRow('');
      }
    }
    updatePreview();
  }

  // 入口按钮只填充链接；购买失败不转存、不重试购买。
  async function buyAndFill() {
    if (purchaseBusy) return;
    purchaseBusy = true;
    setBusy(true);
    let navigating = false; // 刷新发起后继续锁定，避免页面切换前二次点击。
    try {
      navigating = await global.NSPurchase.start({ draft: purchaseDraft(), status: setStatus, fill: fillFromPage });
    } catch (error) {
      setStatus('购买并自动填充已停止：' + error.message);
    } finally {
      if (!navigating) { purchaseBusy = false; setBusy(false); }
    }
  }

  // 由内容脚本在配置和面板准备好后调用一次。
  async function resumePurchase() {
    await global.NSPurchase.resume({ restore: draft => {
      restorePurchaseDraft(draft);
      // 仅真正取到一次性购买恢复记录时展开，不抢网页焦点。
      els.panel.hidden = false;
      els.launcher.hidden = true;
      els.launcher.setAttribute('aria-expanded', 'true');
    }, status: setStatus, fill: fillFromPage });
  }

  // ---------- 校验 / 转存 ----------

  // 校验全部网盘链接，全部有效返回行数组，否则返回 null
  async function validateAll(rows = validRows(), manageBusy = true) {
    if (!rows.length) {
      setStatus('请先粘贴至少一条网盘链接');
      return null;
    }
    if (manageBusy) setBusy(true);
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
          setRowStatus(row, `有效${Number.isFinite(r.count) ? ' · '+r.count+' 项' : ''}${r.title ? ` · ${r.title}` : ''}`, 'ok');
          // 资源名为空时用第一条有效链接的标题自动填充
          if (!els.name.value.trim() && r.title) {
            els.name.value = NSParser.sanitizeDirName(r.title);
            updatePreview();
          }
        } else {
          allOk = false;
          setRowStatus(row, `校验未通过：${(r && r.message) || '未知错误'}`, 'err');
        }
      }
    } finally {
      if (manageBusy) setBusy(false);
    }
    setStatus(allOk ? '全部链接校验通过' : '存在无效链接，请修正后重试');
    return allOk ? rows : null;
  }

  // 同一文档以规范分享地址和网盘实际目录标识一次操作；提取码不影响身份。
  function transferKey(row, path) {
    const parsed=NSParser.parseLink(row.linkInput.value); // PikPak 总是同一官网默认位置；改组名不能导致再次提交。
    return JSON.stringify([NSParser.canonicalUrl(parsed,''),parsed?.platform==='pikpak'?'pikpak-default':path]);
  }

  // 同一分享的所有输入行共用一次请求和结果；仅明确未提交的失败不保留回执。
  async function saveAll() {
    if (els.save.disabled) return;
    const rows = validRows();
    if (!rows.length) { setStatus('请先粘贴至少一条网盘链接'); return; }
    setBusy(true);
    try {
      const initialPath = dirPath();
      const groups = new Map(); // 归并重复行，尽量选取已填提取码的行进行校验及转存。
      for (const row of rows) {
        const key = transferKey(row, initialPath);
        if (!groups.has(key)) groups.set(key, { primary: row, rows: [] });
        const group = groups.get(key);
        if (!rowPwd(group.primary) && rowPwd(row)) group.primary = row;
        group.rows.push(row);
      }
      const fresh = []; // 已知回执不再参与校验；其状态不因其它行失败而变回“有效”。
      for (const [key, group] of groups) {
        const receipt = transfers.get(key);
        if (!receipt) fresh.push(group.primary);
        else for (const row of group.rows) setRowStatus(row, receipt.message, receipt.style);
      }
      if (fresh.length && !await validateAll(fresh, false)) return;
      const path = dirPath(); // 首次校验可能按分享标题填充目录，提交身份必须按最终值重算。
      const okRows = [];
      let confirmed = 0, pending = 0;
      for (const group of groups.values()) {
        const row = group.primary, key = transferKey(row, path);
        let receipt = transfers.get(key);
        if (!receipt) {
          receipt = { message: '转存中…', style: '', state: 'pending' };
          transfers.set(key, receipt);
          for (const item of group.rows) setRowStatus(item, receipt.message);
          let result;
          try {
            result = await chrome.runtime.sendMessage({type: 'saveLink', text: row.linkInput.value, pwd: rowPwd(row), dirPath: path});
          } catch (error) { result = { message: error.message }; }
          if (result?.ok === true && !result.pending) {
            Object.assign(receipt, { state: 'saved', style: 'ok', message: `已保存到网盘（${result.count} 项）`+(result.platform==='pikpak'?' · '+(result.message||'PikPak 官网默认位置'):'') });
            okRows.push(row);
          } else if (result?.ok === false && result.retrySafe === true && !result.pending) {
            Object.assign(receipt, { state: 'failed', style: 'err', message: '转存失败：' + (result.message || '可重试') });
            transfers.delete(key);
          } else {
            receipt.message = '结果待确认：' + (result?.message || '未收到可靠回执，请在网盘核对');
          }
        }
        for (const item of group.rows) setRowStatus(item, receipt.message, receipt.style);
        if (receipt.state === 'saved') confirmed++;
        if (receipt.state === 'pending') pending++;
      }
      const files = okRows.length ? await writeRecords(okRows, [], false) : '';
      const hasPikpak=[...groups.values()].some(g=>NSParser.parseLink(g.primary.linkInput.value)?.platform==='pikpak');
      const summary = confirmed ? `转存完成 ${confirmed}/${groups.size} 条，`+(hasPikpak?'PikPak 的实际保存位置见对应链接；不使用组目录':'保存位置：'+path) : '';
      const unknown = pending ? `${pending} 条结果待确认，请到网盘核对，勿重复提交` : '';
      setStatus([summary, files, unknown].filter(Boolean).join('；') || '全部转存失败');
    } finally { setBusy(false); }
  }

  // ---------- 本地文件 ----------

  // 同一次操作按规范地址归并；暂存框也识别网盘及磁力，其他原文仅进第三方文件。
  async function writeRecords(rows, staged, local) {
    const resources = new Map(); // 一个地址只追加一次；后续可补齐缺失提取码。
    const plain = new Set(); // 暂存框里的独立备注只写第三方，明确添加的资源均写映射。
    function collect(text, override, explicit = false) {
      const parsed = NSParser.parseExplicit(text);
      const key = parsed ? NSParser.canonicalUrl(parsed, '') : (/^magnet:/i.test(text) && NSParser.extractMagnetLinks(text)[0]) || (explicit || /^[a-z][a-z\d+.-]*:/i.test(text) ? text : '');
      if (!key) { plain.add(text); return; }
      const pwd = override || parsed?.pwd || '';
      if (!resources.has(key) || (!resources.get(key).pwd && pwd)) {
        const url = parsed ? NSParser.canonicalUrl(parsed, pwd) : key;
        resources.set(key, { url, pwd, other: parsed?.platform === 'pikpak' && pwd ? url + '?pwd=' + encodeURIComponent(pwd) : url });
      }
    }
    for (const row of rows) collect(row.linkInput.value.trim(), rowPwd(row),true);
    for (const line of staged) collect(line);
    const prefix = `${NSParser.nowStr()} | ${resourceName()} | `;
    const suffix = ` | 密码:${els.respwd.value.trim() || '-'} | 页面:${location.href}\n`;
    const mapping = [], other = []; // 两个独立文件保持各自的历史文本格式。
    for (const entry of resources.values()) {
      mapping.push(prefix + entry.url + ' | 提取码:' + (entry.pwd || '-') + suffix);
      if (local) other.push(prefix + entry.other + suffix);
    }
    if (local) for (const line of plain) other.push(prefix + line + suffix);
    const records = []; // 每种文件一次追加；保留不可变文本，之后只补写失败的目标。
    if (mapping.length) records.push({ kind: 'mapping', lines: mapping });
    if (other.length) records.push({ kind: 'other', lines: other });
    if (local && records.length) { const ticket={name:resourceName(),pending:records.length}; for (const record of records) record.ticket=ticket; }
    return flushFiles(records);
  }

  // 每个目标独立确认成功；不在用户开始新操作时自动重试旧任务。
  async function flushFiles(records) {
    const notes = [];
    // 两个文件都完成才记名；补写沿用最初名称，不读用户之后的新输入。
    function learned(record) { if (record.ticket && --record.ticket.pending === 0) chrome.runtime.sendMessage({type:'resourceNames.remember',name:record.ticket.name}).catch(()=>{}); }
    for (const record of records) {
      const mapping = record.kind === 'mapping';
      const handle = mapping ? mappingHandle : otherHandle;
      const label = mapping ? '映射文件' : '其他链接文件';
      try {
        if (!record.handle && !chrome.extension?.inIncognitoContext) {
          record.id ||= Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
          const receipt = { id: record.id, kind: record.kind }; // 补写复用原编号，不能重复追加已落盘的记录。
          const result = await chrome.runtime.sendMessage({ type: 'panelFiles.append', ...receipt, lines: record.lines });
          if (result?.ok) {
            learned(record); notes.push(`${label} +${record.lines.length} 条`);
            chrome.runtime.sendMessage({ type: 'panelFiles.received', ...receipt }).catch(() => {});
            continue;
          }
          if (!result?.unconfigured) throw new Error(result?.message || '未收到文件写入回执，请补写核对');
        }
        if (!handle) throw new Error('请到工作台「账号与设置」选择文件并申请读写权限，或在本页选用站点文件');
        // 已尝试追加的文件不能被其他句柄替换；重新授权必须指向原文件。
        if (record.handle && !await record.handle.isSameEntry(handle)) throw new Error('请重新选择原文件再核对');
        if (!await global.NSFileStore.ensurePermission(handle)) throw new Error('未获得文件写入权限');
        const file = await handle.getFile();
        if (!record.handle) {
          record.handle = handle;
          record.offset = file.size; // 冻结原末尾，只核对本次追加区域，不把历史相同行误作本次成功。
          const last = file.size ? await file.slice(-1).text() : '';
          record.text = (last && !/[\r\n]/.test(last) ? '\n' : '') + record.lines.join('');
        }
        if (file.size === record.offset) {
          await global.NSFileStore.appendText(handle, record.text);
        } else {
          // 即使 close 的回报丢失，只要原位置已完整落盘即可确认；部分落盘/外部编辑不盲目追加。
          const byteLength = new TextEncoder().encode(record.text).length;
          const existing = await file.slice(record.offset, record.offset + byteLength).text();
          if (existing !== record.text) throw new Error('原文件内容已改变，无法确认追加结果，请手动核对');
        }
        learned(record); notes.push(`${label} +${record.lines.length} 条`);
      } catch (error) {
        pendingFiles.push(record);
        notes.push(`${label}待补写：${error.message}`);
      }
    }
    els.retryfiles.hidden = !pendingFiles.length;
    return notes.join('；');
  }

  // 补写仅使用先前失败的快照，不重放网盘请求或已成功的本地文件。
  async function retryFiles() {
    if (els.retryfiles.disabled || !pendingFiles.length) return;
    setBusy(true);
    try { setStatus(await flushFiles(pendingFiles.splice(0))); }
    finally { setBusy(false); }
  }

  // 仅本地记录：支持的资源写两个文件，不可解析的文本只写第三方文件。
  async function localOnly() {
    const rows = [...els.links.querySelectorAll('.ns-row')].filter(row=>row.linkInput.value.trim()), staged = otherLines();
    if (!rows.length && !staged.length) { setStatus('请先粘贴至少一条链接'); return; }
    setBusy(true);
    try { setStatus(await writeRecords(rows, staged, true)); }
    finally { setBusy(false); }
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

  // 自动展示已有结果时只展开，不抢正文焦点，也不加载文件权限或触发单页操作。
  function expand() {
    if (!enabled || !host?.isConnected) return false;
    if (els.panel.hidden && !shadow.activeElement) returnTarget = document.activeElement;
    els.panel.hidden = false;
    els.launcher.hidden = true;
    els.launcher.setAttribute('aria-expanded', 'true');
    return true;
  }
  // 用户主动切回单页快存才聚焦原来的快捷输入，保持独立草稿。
  function focusQuick() {
    if (!expand()) return false;
    review.selectQuick();
    refreshSharedFiles();
    (els.links.querySelector('.ns-link-input') || els.addlink).focus({ preventScroll: true });
    return true;
  }
  function focus() {
    if (!enabled || !host?.isConnected) return false;
    if (review.show()) return true;
    focusQuick(); review.inspect(true); return true;
  }

  // 收起仅改变显示状态，表单、文件句柄和购买草稿保持原节点。
  function collapse(restoreFocus = true) {
    if (!els.panel) return;
    review?.dismiss();
    const previous = returnTarget; // 先缓存网页目标，避免 focusin 覆盖它。
    shadow.activeElement?.blur();
    els.panel.hidden = true;
    els.launcher.hidden = false;
    els.launcher.setAttribute('aria-expanded', 'false');
    if (restoreFocus) {
      if (previous?.isConnected) previous.focus?.({ preventScroll: true });
      else els.launcher.focus({ preventScroll: true });
    }
    returnTarget = null;
  }

  // 仅在面板内接管 Esc；此前的网页控件已移除时退回网页本身。
  function returnFocus() {
    if (!shadow?.activeElement) return false;
    collapse();
    return true;
  }

  global.NSPanel = { setEnabled, setSettings, setPosition, focus, returnFocus,
    openResults:(fallback) => review?.inspect(true, fallback), checkResults:() => review?.inspect() };
})(globalThis);
