// 本地文件读写：File System Access API + IndexedDB 持久化文件句柄
// 注意：句柄存在「页面源」的 IndexedDB 里，因此不同站点各自记住各自选过的文件（同一磁盘文件可重复选择）。
(function (global) {
  'use strict';

  const DB_NAME = 'netdisk-saver';
  const STORE = 'kv';
  // 两类本地文件：mapping=网盘资源映射文件（含提取码字段），other=其他链接文件（无提取码字段）
  const KEYS = { mapping: 'mappingFileHandle', other: 'otherFileHandle' };

  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function saveHandle(handle, kind = 'mapping') {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(handle, KEYS[kind] || kind);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function loadHandle(kind = 'mapping') {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(KEYS[kind] || kind);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async function ensurePermission(handle) {
    if (!handle) return false;
    const opts = { mode: 'readwrite' };
    if ((await handle.queryPermission(opts)) === 'granted') return true;
    return (await handle.requestPermission(opts)) === 'granted';
  }

  // 在文件末尾追加文本
  async function appendText(handle, text) {
    if (!(await ensurePermission(handle))) throw new Error('未获得文件写入权限');
    const size = (await handle.getFile()).size;
    const w = await handle.createWritable({ keepExistingData: true });
    await w.seek(size);
    await w.write(text);
    await w.close();
  }

  global.NSFileStore = { saveHandle, loadHandle, appendText, ensurePermission, KEYS };
})(globalThis);
