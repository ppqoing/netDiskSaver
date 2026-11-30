const el = Object.fromEntries([...document.querySelectorAll('[id]')].map(node => [node.id, node]));
const selected = new Map(), candidates = new Map(); // 仅暂存本次预览，不在磁盘保存标签网址。
let groups = [], busy = false;
const request = async (type, fields = {}) => {
  const reply = await chrome.runtime.sendMessage({ type: 'tabGuard.' + type, ...fields });
  if (!reply?.ok) throw Error(reply?.error || reply?.message || '后台未响应，请重试');
  return reply;
};

// 所有选择变化共用同一份计数，勾选时不重绘整页。
function controls() {
  el.window.disabled = busy; el.refresh.disabled = busy; el.scan.disabled = busy || !el.window.value;
  el['select-all'].disabled = busy || !candidates.size;
  el['select-all'].checked = candidates.size > 0 && candidates.size === selected.size;
  el['select-all'].indeterminate = selected.size > 0 && selected.size < candidates.size;
  el['close-selected'].disabled = busy || !selected.size;
  el['close-selected'].textContent = '关闭选中副本（' + selected.size + '）';
  el.groups.inert = busy;
}

// 页面标题和网址一律作为纯文本展示；每组明确标示保留者和不可关闭的原因。
function render(scanned) {
  selected.clear(); candidates.clear(); const fragment = document.createDocumentFragment();
  for (const group of groups) {
    const box = document.createElement('div'), title = document.createElement('h3');
    box.className = 'group'; title.textContent = group.url; box.append(title);
    for (const tab of group.tabs) {
      const row = document.createElement('label'), check = document.createElement('input'), badge = document.createElement('span');
      row.className = 'copy'; check.type = 'checkbox'; check.disabled = !tab.canClose; check.checked = tab.canClose;
      if (tab.canClose) {
        const pick = { id: tab.id, keeperId: group.keeperId, url: group.url };
        check.dataset.copy = String(tab.id); candidates.set(tab.id, pick); selected.set(tab.id, pick);
      }
      badge.className = 'badge'; badge.textContent = [tab.id === group.keeperId && '保留页', tab.active && '活动页', tab.pinned && '固定', tab.discarded && '休眠'].filter(Boolean).join(' · ');
      row.append(check, document.createTextNode('第 ' + (tab.index + 1) + ' 页 · ' + tab.title), badge); box.append(row);
    }
    fragment.append(box);
  }
  el.groups.replaceChildren(fragment);
  el.summary.textContent = !scanned ? '尚未扫描。' : groups.length ? '发现 ' + groups.length + ' 组相同网址，' + candidates.size + ' 个副本可关闭。' : '该窗口未发现相同网址的标签页。';
  controls();
}

// 串行化界面操作，避免切换目标窗口后仍显示或执行旧结果。
async function run(action) {
  if (busy) return;
  busy = true; controls();
  try { await action(); } catch (error) { el.result.textContent = error.message; }
  finally { busy = false; controls(); }
}
async function refresh() {
  const previous = Number(el.window.value), result = await request('windows');
  const ids = result.windows.map(w => w.id);
  el.window.replaceChildren(...result.windows.map(w => new Option('窗口 ' + w.id + (w.id === result.current ? '（工作台所在）' : '') + ' · ' + w.count + ' 页 · ' + w.title, String(w.id))));
  if (ids.length) el.window.value = String(ids.includes(previous) ? previous : ids.includes(result.current) ? result.current : ids[0]);
  groups = []; render(false); el.result.textContent = result.windows.length ? '' : '没有可处理的普通窗口。';
}
async function scan() {
  groups = []; render(false);
  groups = (await request('scan', { windowId: Number(el.window.value) })).groups; render(true);
}
el.refresh.onclick = () => run(refresh);
el.window.onchange = () => { groups = []; render(false); el.result.textContent = ''; };
el.scan.onclick = () => run(async () => { el.result.textContent = ''; await scan(); });
el.groups.onchange = event => {
  const id = Number(event.target.dataset.copy);
  if (!candidates.has(id) || busy) return;
  if (event.target.checked) selected.set(id, candidates.get(id)); else selected.delete(id);
  controls();
};
el['select-all'].onchange = event => {
  const checked = event.target.checked; selected.clear();
  for (const checkbox of el.groups.querySelectorAll('[data-copy]')) {
    checkbox.checked = checked; const id = Number(checkbox.dataset.copy);
    if (checked) selected.set(id, candidates.get(id));
  }
  controls();
};
el['close-selected'].onclick = () => run(async () => {
  if (!selected.size || !confirm('关闭所选的 ' + selected.size + ' 个重复标签页？每个网址的保留页不会关闭。')) return;
  const result = await request('closeSelected', { windowId: Number(el.window.value), picks: [...selected.values()] });
  el.result.textContent = '已关闭 ' + result.closed + ' 个，跳过 ' + result.skipped + ' 个。';
  await scan();
});
run(refresh);
