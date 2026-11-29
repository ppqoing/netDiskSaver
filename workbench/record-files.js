import { createBatchStore } from '../batch/store.js';

export const FILES_CHANGED_KEY = 'recordFiles.changed'; // 只广播变更标记，句柄始终保存在扩展源 IndexedDB。
export const RECORD_FILE_LOCK = 'netdisk-saver-batch-file'; // 两个工作台、快捷面板共用同一把追加锁，避免互相覆盖。
const KINDS = ['mapping', 'other']; // 与批次写入共用的句柄键。

// 设置与批次共用文件选择；查询不弹授权框，也不会读取或改写文件内容。
export function createRecordFiles({ handleStore = createBatchStore(), environment = globalThis, storage = globalThis.chrome?.storage?.local } = {}) {
  const handles = new Map(); // 缓存当前显示句柄，使授权调用直接处于用户点击链。
  const lastState = new WeakMap(); // 只缓存界面所展示句柄的最近权限，实际写入仍查询浏览器。
  function validate(kind) { if (!KINDS.includes(kind)) throw new Error('无效文件类型'); }
  async function notify() {
    await storage?.set({ [FILES_CHANGED_KEY]: crypto.randomUUID() });
  }
  async function state(kind, handle) {
    let permission = 'unselected'; // 未选择、待授权、拒绝、不支持和失效分别呈现。
    if (handle) {
      try { permission = handle.queryPermission ? await handle.queryPermission({ mode: 'readwrite' }) : 'unsupported'; }
      catch { permission = 'unavailable'; }
    }
    if (handle) lastState.set(handle,permission);
    return { kind, name: handle?.name || '', permission, handle };
  }
  async function getState(kind) {
    validate(kind);
    const handle = await handleStore.getHandle(kind); // 每次刷新读数据库，接收其他入口的选择。
    handles.set(kind, handle);
    return state(kind, handle);
  }
  async function selectFile(kind, { create = false, authorize = false } = {}) {
    validate(kind);
    const picker = create ? environment.showSaveFilePicker : environment.showOpenFilePicker;
    if (!picker) throw new Error('此浏览器不支持文件选择，请使用统一导出');
    const options = { types: [{ description: '文本记录', accept: { 'text/plain': ['.txt'] } }] }; // 不创建可写流，保留原内容。
    const handle = create ? await picker.call(environment, { ...options, suggestedName: kind === 'mapping' ? '资源映射.txt' : '第三方链接.txt' }) : (await picker.call(environment, { ...options, multiple: false }))[0];
    if (!handle) throw new DOMException('已取消选择，保留原文件', 'AbortError');
    // 批次原入口明确选择并授权；拒绝时不替换旧目标。设置页则先保存待授权句柄。
    if (authorize && (await state(kind,handle)).permission !== 'granted' && (!handle.requestPermission || await handle.requestPermission({ mode: 'readwrite' }) !== 'granted')) throw new Error('未取得文件追加权限，已保留原文件选择');
    await handleStore.setHandle(kind, handle);
    handles.set(kind, handle);
    await notify();
    return handle.name;
  }
  function requestPermission(kind, displayedHandle = handles.get(kind)) {
    validate(kind);
    const handle = displayedHandle; // 必须针对界面已展示的句柄申请，不异步偷换为其他文件。
    if (!handle) return Promise.reject(new Error('请先选择文件'));
    if (lastState.get(handle) === 'granted') return state(kind,handle); // 复用已有授权，不主动弹窗。
    if (!handle.requestPermission) return Promise.reject(new Error('此浏览器不支持文件读写授权'));
    // 在任何 await 之前调用系统权限 API，保留点击手势；拒绝也保留句柄。
    return handle.requestPermission({ mode: 'readwrite' }).then(async permission => {
      lastState.set(handle,permission); await notify();
      return { kind, name: handle.name, permission };
    });
  }
  return { getState, selectFile, requestPermission };
}
