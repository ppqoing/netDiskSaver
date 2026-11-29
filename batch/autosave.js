// 自动保存协调器：合并输入、串行提交、按字段检测冲突；不删除尚未被服务器确认的新输入。
export function createAutosave({ drafts, getBatch, sendCommand, onSaved = () => {}, onState = () => {}, onError = () => {}, delay = 500 }) {
  const states = new Map(); // 每个编辑单元的待保存/保存中/失败状态。
  const saving = new Map(); // 输入状态可变为 pending，单独追踪仍在途的保存，不能误删改回原值的输入。
  let timer, tail = Promise.resolve(), generation = 0; // 切换批次使旧响应失效，已发出的命令仍绑定原批次。
  const entity = (batch, key) => key === 'settings' ? batch.settings : key.startsWith('group:')
    ? batch.groups.find((group) => group.id === key.slice(6)) : batch.resources.find((row) => row.id === key);
  const setState = (key, status, error = '') => { states.set(key, { status, error }); onState(key, states.get(key)); };
  const label = (key, batch) => key === 'settings' ? '批次规则' : key.startsWith('group:')
    ? `网页组 ${batch.groups.findIndex((group) => group.id === key.slice(6)) + 1}` : `链接 ${batch.resources.findIndex((row) => row.id === key) + 1}`;

  // 基线来自最新已确认快照，不能沿用焦点节点创建时的旧闭包值。
  function edit(key, field, value, fallback) {
    const batch = getBatch(); if (!batch) return;
    const current = entity(batch, key); if (!current) return;
    let draft = drafts.get(key);
    if (!draft) { draft = { base: {}, patch: {} }; drafts.set(key, draft); }
    if (!(field in draft.base)) draft.base[field] = current[field] ?? fallback ?? '';
    draft.patch[field] = value;
    // 在途保存期间即使改回原值也要保留，防止旧请求把原值覆盖掉。
    if (!saving.has(key) && value === draft.base[field]) delete draft.patch[field];
    if (!Object.keys(draft.patch).length) { drafts.delete(key); setState(key, 'saved'); }
    else setState(key, 'pending');
    clearTimeout(timer); timer = setTimeout(() => flush().catch(onError), delay);
  }

  async function save(key, draft, batchId, epoch) {
    const patch = { ...draft.patch }; // 本次请求快照，后续输入仍保存在原草稿中。
    const token = Symbol(); saving.set(key, token); // 切换批次后旧请求不能清除新一轮的在途标记。
    setState(key, 'saving');
    try {
      const { batch: latest } = await sendCommand({ type: 'batch.get', batchId });
      if (epoch !== generation) return;
      const current = entity(latest, key);
      if (!current) throw new Error('目标已删除，请撤销该项未保存修改');
      for (const field of Object.keys(patch)) {
        if ((current[field] ?? '') !== draft.base[field] && current[field] !== patch[field]) throw new Error('其他控制台已修改同一字段，发生冲突；输入已保留，请核对后撤销未保存修改再编辑');
      }
      let command;
      if (key === 'settings') command = { type: 'batch.settings', patch, base: Object.fromEntries(Object.keys(patch).map((field) => [field, current[field]])) }; // 仅提交修改字段，后台再次原子核对基线。
      else if (key.startsWith('group:')) command = { type: 'batch.groupEdit', groupId: key.slice(6), version: current.version, patch };
      else command = { type: 'batch.edit', resourceId: key, version: current.version, patch };
      const result = await sendCommand({ ...command, batchId });
      if (epoch !== generation) return;
      const updated = entity(result.batch, key), pending = drafts.get(key);
      if (pending === draft) {
        for (const [field, value] of Object.entries(patch)) {
          if (pending.patch[field] === value) delete pending.patch[field];
          pending.base[field] = updated[field] ?? ''; // 请求期间继续输入的下一版，以本次实际保存值作为基线。
        }
        if (!Object.keys(pending.patch).length) drafts.delete(key);
      }
      onSaved(result.batch);
      setState(key, drafts.has(key) ? 'pending' : 'saved');
    } catch (error) {
      if (epoch !== generation) return;
      const failure = new Error(`${label(key, getBatch())}自动保存失败：${error.message}`); failure.draftKey = key;
      setState(key, 'error', failure.message); throw failure;
    } finally { if (saving.get(key) === token) saving.delete(key); }
  }

  // 开始/切换批次前可等待此承诺；顺序保存规则、共用信息、链接，重新读取版本避免相互冲突。
  function flush(onlyKeys) {
    if (!onlyKeys) clearTimeout(timer); // 单组刷新不取消其他编辑原有的自动保存计时器。
    const epoch = generation, batchId = getBatch()?.id;
    const work = tail.then(async () => {
      while (epoch === generation && batchId) {
        const keys = [...drafts.keys()].filter((key) => !key.startsWith('add:') && (!onlyKeys || onlyKeys.has(key)));
        const key = keys.find((key) => key === 'settings') || keys.find((key) => key.startsWith('group:')) || keys[0];
        if (!key) return;
        await save(key, drafts.get(key), batchId, epoch);
      }
    });
    tail = work.catch(() => {}); return work;
  }
  function discard(key) { drafts.delete(key); setState(key, 'saved'); }
  function reset() { clearTimeout(timer); generation++; drafts.clear(); states.clear(); saving.clear(); }
  return { edit, flush, discard, reset, dispose: reset, state: (key) => states.get(key) || { status: 'saved', error: '' } };
}
