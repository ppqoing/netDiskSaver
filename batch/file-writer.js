import { fileReady, requiredFileKinds, retryFileKinds, normalizeFileWrites } from './file-records.js';
import { createRecordFiles, RECORD_FILE_LOCK } from '../workbench/record-files.js';
export { recordLine } from './file-records.js'; // 统一文本导出默认使用完整映射格式。

// 每个目标只读取一次，按冻结整行去重后合并追加；关闭失败也不报告成功，交给下次核对。
async function appendMissingLines(handle, lines) {
  const file = await handle.getFile(), text = await file.text(), existing = new Set(text.split(/\r?\n/)), missing = [];
  for (const line of lines) {
    const key = line.replace(/\r?\n$/,''); // 只移去行末换行，历史文本末尾的空格也是记录的一部分。
    if (!existing.has(key)) { existing.add(key); missing.push(line); }
  }
  if (!missing.length) return;
  const writable = await handle.createWritable({keepExistingData:true});
  try {
    await writable.seek(file.size);
    await writable.write((file.size && !/[\r\n]$/.test(text) ? '\n' : '') + missing.join(''));
    await writable.close();
  } catch (error) { await writable.abort().catch(() => {}); throw error; }
}

// 批次文件追加在宿主管理页执行；与单页快存共用用户在设置中选择的两个文件。
export function createFileWriter({ sendCommand, handleStore, locks = globalThis.navigator?.locks }) {
  const owner = crypto.randomUUID(); // 每次宿主加载都是新的租约身份。
  let running = null, stopped = false, lease = null, leaseBatch = '';
  async function selectFile(kind, { create = false } = {}) {
    const name = await createRecordFiles({ handleStore }).selectFile(kind, { create, authorize: true }); // 批次保留选择并授权的原流程。
    stopped = false; return name;
  }
  async function release() {
    if (lease) await sendCommand({ type: 'batch.fileAck', batchId: leaseBatch, owner, token: lease.token, release: true }).catch(() => {});
    lease = null;
  }
  // 自动追加不重试不明结果；手动重试可以只处理指定链接。
  async function append(batchId, { resourceId, retry = false } = {}) {
    let { batch } = await sendCommand({ type: 'batch.get', batchId });
    const eligible = state => ['pending', 'needs_permission'].includes(state) || (retry && state === 'unknown');
    // 整批自动追加仍只处理业务完成项。手动补写只看指定链接，并复用首次冻结的文本。
    const kindsFor = row => retry && resourceId === row.id ? retryFileKinds(row) : fileReady(row) ? requiredFileKinds(row) : [];
    const selected = row => (!resourceId || row.id === resourceId) && kindsFor(row).length > 0;
    const needsLease = batch.resources.some(row => {
      if (!selected(row)) return false;
      const writes = normalizeFileWrites(row);
      return kindsFor(row).some(kind => eligible(writes[kind].status) || writes[kind].status === 'writing');
    });
    if (!needsLease || stopped) return;
    lease = (await sendCommand({ type: 'batch.fileLease', batchId, owner })).lease; leaseBatch = batchId;
    try {
      // 刷新或关闭宿主留下的 writing 先由租约回收，再读取新状态；活跃宿主仍受锁和身份校验保护。
      ({ batch } = await sendCommand({ type: 'batch.get', batchId }));
      for (const row of batch.resources.filter(selected)) {
        normalizeFileWrites(row);
        if (stopped) break;
        for (const kind of kindsFor(row)) {
          if (stopped) break;
          if (!eligible(row.fileWrites[kind].status)) continue;
          const ack = (state, error = '') => sendCommand({ type: 'batch.fileAck', batchId, owner, token: lease.token, resourceId: row.id, kind, state, retry, error });
          let handle, permitted = false; // 查询权限不弹框，两个文件互不阻塞。
          try { handle = await handleStore.getHandle(kind); permitted = handle && await handle.queryPermission({ mode: 'readwrite' }) === 'granted'; }
          catch { /* 失效句柄按待授权处理。 */ }
          if (!permitted && row.fileWrites[kind].status === 'needs_permission') continue;
          const { file: checkpoint } = await ack('writing'); // 使用后台冻结的文本，而不是可能过期的界面快照。
          if (!permitted) { await ack('needs_permission', '请先选择此文件并允许追加'); continue; }
          try {
            await appendMissingLines(handle,[checkpoint.line]);
          } catch (error) {
            await ack('unknown', error.message || '写入失败，请手动重试核对'); continue;
          }
          await ack('written');
        }
      }
    } finally { await release(); }
  }
  // 自动追加、单条重试和整批双写都持有同一把跨窗口文件锁。
  function exclusive(task) {
    if (running) return running;
    const operation = locks ? locks.request(RECORD_FILE_LOCK,task) : task();
    running = operation.finally(() => { running = null; }); return running;
  }
  function drain(batchId, options) { return exclusive(() => append(batchId, options)); }
  // 只能由显式按钮触发。权限分别查询，成功或已有整行才确认；宿主退出时不清组。
  async function processLocal(batchId) {
    while (running) await running;
    stopped = false;
    return exclusive(async () => {
      if (stopped) throw new Error('本地处理已停止');
      lease = (await sendCommand({type:'batch.fileLease',batchId,owner,bulkLocal:true})).lease; leaseBatch = batchId;
      const command = (phase, data) => sendCommand({type:'batch.fileBulk',batchId,owner,token:lease.token,phase,...data});
      try {
        const {result:lines} = await command('prepare');
        const handles = {}; // 本轮固定选定的一对文件，不在两个写入之间更换路径。
        for (const kind of ['mapping','other']) if (lines[kind].length) {
          try { handles[kind] = await handleStore.getHandle(kind); } catch { /* 失效句柄单独提示待授权。 */ }
        }
        for (const kind of ['mapping','other']) {
          if (stopped) throw new Error('本地处理已停止，未移除网页组');
          if (!lines[kind].length) continue;
          let state = 'needs_permission', error = '请在账号与设置中选择该文件并授予读写权限';
          try {
            const handle = handles[kind];
            const same = kind === 'other' && handle && handles.mapping &&
              (handle === handles.mapping || await handle.isSameEntry?.(handles.mapping));
            if (same) error = '两个配置指向同一个文件，请选择不同的第三方链接文件';
            else if (handle && await handle.queryPermission({mode:'readwrite'}) === 'granted') {
              await appendMissingLines(handle,lines[kind]); state = 'written'; error = '';
            }
          } catch (cause) { state = 'unknown'; error = cause.message || '写入结果待核对'; }
          await command('result',{kind,state,error});
        }
        if (stopped) throw new Error('本地处理已停止，未移除网页组');
        return (await command('finish')).result;
      } finally { await release(); }
    });
  }
  async function stop() { stopped = true; if (running) await running.catch(() => {}); await release(); }
  // 等当前追加结束后重新读取该链接，不启用整批追加或重新转存网盘。
  async function retry(batchId, resourceId) {
    while (running) await running;
    stopped = false; return drain(batchId, { resourceId, retry: true });
  }
  return { selectFile, drain, retry, processLocal, stop };
}
