import {resourceConfig, resourceNameKey} from './resource-config.js';

const byId = id => document.getElementById(id); // 页面控件只从当前编辑页获取。
const list = byId('library-list'), search = byId('name-search'), input = byId('name-value');
const fields = byId('edit-fields'), status = byId('edit-status'), pageSize = 80;
let entries = [], visibleLimit = pageSize, revision = 0; // 搜索全库，列表分段显示。
let original = null, saving = false; // 记住实际选中的原名，不能按筛选后的下标修改。

// 仅输出纯文本；名称中的 HTML、引号等不会被当作页面元素或选择器解释。
function actionButton(action, label, name) {
  const button = document.createElement('button');
  button.type = 'button'; button.dataset.action = action; button.textContent = label;
  button.setAttribute('aria-label', label + '：' + name);
  if (action === 'remove') button.className = 'danger';
  return button;
}

function render() {
  const raw = search.value.trim().normalize('NFKC'), query = resourceNameKey(raw);
  // 单独搜索 # 等分隔符时按原文找，不能把有内容的搜索误当作显示全库。
  const matches = !raw ? entries : entries.filter(({key, name}) =>
    query ? key.includes(query) : name.normalize('NFKC').includes(raw));
  const shown = matches.slice(0, visibleLimit), fragment = document.createDocumentFragment();
  for (const {name} of shown) {
    const row = document.createElement('li'), label = document.createElement('span');
    row.dataset.name = name; label.className = 'entry-name'; label.textContent = name;
    row.append(label, actionButton('rename', '改名', name), actionButton('remove', '删除', name));
    fragment.append(row);
  }
  list.replaceChildren(fragment);
  byId('library-count').textContent = '共 ' + entries.length + ' 个资源名' + (raw ? '，匹配 ' + matches.length + ' 个' : '') +
    (matches.length > shown.length ? '，已显示 ' + shown.length + ' 个' : '');
  byId('library-empty').hidden = !!matches.length;
  byId('library-empty').textContent = entries.length ? '没有匹配的名称，试试其他关键词。' : '名称库为空。可在上方添加，也可在成功保存资源后自动记入。';
  byId('show-more').hidden = shown.length === matches.length;
}

// 存储变化只刷新列表：保留搜索词和正在输入的草稿；晚返回的旧快照不能覆盖新快照。
async function refresh() {
  const request = ++revision, names = await resourceConfig.names();
  if (request !== revision) return;
  entries = names.map(name => ({name, key:resourceNameKey(name)})); render();
  fields.disabled = saving;
}

function message(text, failed = false) {
  status.className = failed ? 'err' : 'ok'; status.textContent = text;
}

// 新增、改名共用一个输入框，Enter 提交；取消只清除草稿，不写存储。
function setEditor(name = null) {
  original = name; input.value = name ?? '';
  byId('edit-heading').textContent = name === null ? '新增资源名' : '修改资源名';
  byId('value-label').textContent = name === null ? '资源名' : '原名：' + name;
  byId('save-name').textContent = name === null ? '添加' : '保存改名';
  byId('cancel-edit').hidden = name === null;
}

async function change(action, name, value) {
  if (saving) return;
  saving = true; fields.disabled = true;
  try {
    await resourceConfig.editName({action, original:name, value});
    if (action !== 'remove' || original === name) setEditor();
    message(action === 'remove' ? '已从名称库删除：' + name : (action === 'add' ? '已添加：' : '已改名为：') + value.trim());
  } catch (error) { message(error.message, true); }
  finally {
    saving = false; fields.disabled = false;
    resourceConfig.invalidate(); await refresh().catch(error => message('读取名称库失败：' + error.message, true));
  }
}

byId('name-form').addEventListener('submit', event => {
  event.preventDefault(); change(original === null ? 'add' : 'rename', original, input.value);
});
byId('cancel-edit').onclick = () => { setEditor(); message('已取消改名。'); input.focus(); };
input.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !event.isComposing && original !== null) byId('cancel-edit').click();
});
list.addEventListener('click', event => {
  const button = event.target.closest('button[data-action]');
  if (!button || saving) return;
  const name = button.closest('li').dataset.name;
  if (button.dataset.action === 'rename') { setEditor(name); message(''); input.select(); }
  else if (window.confirm('从资源名库删除「' + name + '」？已有批次和网盘文件不会改变。')) change('remove', name);
});
search.oninput = () => { visibleLimit = pageSize; render(); };
byId('show-more').onclick = () => { visibleLimit += pageSize; render(); };
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.resourceNames) return;
  resourceConfig.invalidate(); refresh().catch(error => message('读取名称库失败：' + error.message, true));
});
refresh().catch(error => message('读取名称库失败：' + error.message, true));
