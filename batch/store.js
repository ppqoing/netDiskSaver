import { normalizeBatch } from './model.js';
import { appendLog, recordChanges } from './activity-log.js';

// 业务存储封装：后台通过同一实例串行更新，防止同时完成的扫描覆盖彼此。
export function createStore(backend) {
  let tail = Promise.resolve(); // 同一存储实例的写入队列。
  const serialize = (operation) => {
    const result = tail.then(operation); // 失败只反馈当前调用者。
    tail = result.catch(() => {});
    return result;
  };
  return {
    getBatch: async (id) => normalizeBatch(await backend.get('batches', id)),
    listBatches: async () => (await backend.all('batches')).map(normalizeBatch),
    putBatch: (batch) => serialize(async () => {
      const next = structuredClone(batch); // 日志不反向修改调用方的建批次快照。
      if (next.pages && next.settings && !next.logs?.length) appendLog(next, { stage: '任务', message: `已建立批次，固定 ${next.pages.length} 个标签` });
      await backend.put('batches', next.id, next); return next;
    }),
    updateBatch: (id, mutate) => serialize(async () => {
      const before = await backend.get('batches', id); // 修改已提交快照而不是旧界面副本。
      if (!before) throw new Error('批次不存在');
      const next = mutate(normalizeBatch(before)); // 归一化本身已克隆；禁止在原子变换中等待网络。
      if (!next || typeof next.then === 'function' || next.id !== id) throw new Error('批次变换必须同步且保持身份');
      next.revision = (before.revision || 0) + 1;
      recordChanges(before, next);
      // 批量入库和移除可能同时涉及数百条记录；真实数据库在同一个事务内提交，界面不会看见半份结果。
      const previous = new Map((before.resources || []).map(row => [row.id,row.status]));
      const records = (next.resources || []).filter(row => row.status === 'local_saved' && previous.get(row.id) !== 'local_saved')
        .map(({id:resourceId,name,url,pwd,archivePwd,sources}) => ({batchId:id,resourceId,name,url,pwd,archivePwd,sources,savedAt:new Date().toISOString()}));
      const retained = new Set((next.resources || []).map((row) => row.id));
      const removed = (before.resources || []).filter(row => !retained.has(row.id)).map(row => id + ':' + row.id);
      if (backend.commitRecords && (records.length || removed.length)) await backend.commitRecords(next,records,removed);
      else {
        for (const record of records) await backend.put('records', id + ':' + record.resourceId, record);
        await backend.put('batches', id, next);
        for (const key of removed) await backend.remove('records', key);
      }
      return next;
    }),
    deleteBatch: (id, guard = () => {}) => serialize(async () => {
      const current = await backend.get('batches', id); // 与其他写入共用队列，删除前检查最新而不是旧快照。
      if (!current) throw new Error('批次不存在');
      guard(current);
      await backend.remove('batches', id);
      for (const record of await backend.all('records')) {
        if (record.batchId === id) await backend.remove('records', record.batchId + ':' + record.resourceId);
      }
    }),
    putLocalRecord: (record) => serialize(() => backend.put('records', record.batchId + ':' + record.resourceId, record)),
    listLocalRecords: async (batchId) => (await backend.all('records')).filter((record) => record.batchId === batchId),
    getHandle: (kind) => backend.get('handles', kind),
    setHandle: (kind, handle) => serialize(() => backend.put('handles', kind, handle)),
    // 复用同一数据库但使用数组键，网页追加凭据和原来的两个文件句柄不会冲突。
    getPanelWrite: (key) => backend.get('handles', ['panel-write', ...key]),
    setPanelWrite: (key, proof) => backend.put('handles', ['panel-write', ...key], proof),
    clearPanelWrite: (key) => backend.remove('handles', ['panel-write', ...key]),
  };
}

// 真实扩展源 IndexedDB；文件句柄可结构化克隆，但不会迁移其他网页源的旧句柄。
export function createBatchStore({ indexedDB = globalThis.indexedDB } = {}) {
  let opening; // 延迟打开，导入模块本身不执行数据库写入。
  function open() {
    if (!opening) opening = new Promise((resolve, reject) => {
      const request = indexedDB.open('netdisk-saver-batch', 1);
      request.onupgradeneeded = () => {
        for (const name of ['batches', 'records', 'handles']) if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name);
      };
      request.onerror = () => { opening = null; reject(request.error); };
      request.onblocked = () => reject(new Error('任务数据库被旧控制台占用，请关闭旧页后重试'));
      request.onsuccess = () => {
        const db = request.result; // 版本升级时释放旧连接。
        db.onversionchange = () => { db.close(); opening = null; };
        resolve(db);
      };
    });
    return opening;
  }
  // 等事务完成才报告成功；request 成功但事务尚未提交不能作为持久化依据。
  async function execute(name, mode, action) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(name, mode);
      const request = action(transaction.objectStore(name));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error || request.error);
      transaction.onabort = () => reject(transaction.error || new Error('数据库事务已中止'));
    });
  }
  return createStore({
    // 只改当前批次的内部记录索引；已写好的外部文本不属于这个事务。
    async commitRecords(batch, records, removed) {
      const db = await open();
      return new Promise((resolve,reject) => {
        const tx = db.transaction(['batches','records'],'readwrite'), index = tx.objectStore('records');
        tx.oncomplete = resolve; tx.onabort = tx.onerror = () => reject(tx.error || new Error('本地记录未提交'));
        for (const record of records) index.put(record,batch.id + ':' + record.resourceId);
        for (const key of removed) index.delete(key);
        tx.objectStore('batches').put(batch,batch.id);
      });
    },
    get: (name, key) => execute(name, 'readonly', (store) => store.get(key)),
    all: (name) => execute(name, 'readonly', (store) => store.getAll()),
    put: (name, key, value) => execute(name, 'readwrite', (store) => store.put(value, key)),
    remove: (name, key) => execute(name, 'readwrite', (store) => store.delete(key)),
  });
}
