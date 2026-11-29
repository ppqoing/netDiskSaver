import { normalizeBatch, mergeExtraction, editResource, manualReference, resourceBusy, resourceProtected, CLOUD_PLATFORMS } from './model.js';

// 重复分享可出现在多个网页组中，底层仍是同一项转存任务。
export function groupResources(batch, groupId) {
  const group = batch.groups.find((item) => item.id === groupId);
  return group ? batch.resources.filter((row) => row.sources.some((source) => group.pageIds.includes(source.pageId))) : [];
}

// 未经人工逐条授权的组任务只接收安全云端项，旧回执不在自动重试中重放。
export function canStartGroupSave(row) {
  if (row.mode !== 'cloud' || !CLOUD_PLATFORMS.has(row.platform) || resourceBusy(row) ||
      row.cloudSubmissionUncertain || row.passwordCandidates?.length > 1) return false;
  const chunks = row.chunks || [];
  if (chunks.some(c => c.status !== 'confirmed' && (c.operationId || c.receipt))) return false;
  if (row.status === 'ready' || row.status === 'failed' && row.retrySafe) return true;
  return ['pending_validation','needs_attention'].includes(row.status) && !resourceProtected(row);
}

// 继续、重试和后台重启都取与点击时的交集；组已移除或范围损坏时不得回退至整批。
export function groupSaveRows(batch) {
  const scope = batch.groupSave;
  if (!scope || !Array.isArray(scope.ids)) return [];
  const ids = new Set(scope.ids);
  return groupResources(batch, scope.groupId).filter(row => row.mode === 'cloud' && ids.has(row.id));
}

// 人工补录接受任意非空链接内容；不扩大自动扫描或自动打开的范围。
export function addResource(batch, groupId, patch, expectedVersion) {
  let next = normalizeBatch(batch);
  const group = next.groups.find((item) => item.id === groupId);
  if (!group) throw new Error('来源网页不存在');
  if (group.version !== expectedVersion) throw new Error('网页信息已更新，请重新确认');
  if (Object.keys(patch).some((key) => !['url', 'pwd', 'mode'].includes(key))) throw new Error('不允许修改该链接字段');
  const {url,key,parsed,platform} = manualReference(patch.url);
  const existing = next.resources.find((row) => row.key === key);
  if (existing && groupResources(next, groupId).some((row) => row.id === existing.id)) throw new Error('该网页已包含此链接');
  if (patch.mode && (!['cloud', 'local', 'skip'].includes(patch.mode) || (patch.mode === 'cloud' && !CLOUD_PLATFORMS.has(platform)))) throw new Error('此链接不支持保存到网盘');
  if (existing && (resourceBusy(existing) || resourceProtected(existing))) throw new Error('该分享已有执行或保存记录，不能重新添加');
  const page = next.pages.find((item) => group.pageIds.includes(item.id)), original = structuredClone(page); // 保存原扫描进度。
  group.removedKeys = group.removedKeys.filter((value) => value !== key);
  next = mergeExtraction(next, page.id, { url: page.url, title: group.name, archivePwd: group.archivePwd,
    links: [{ url, pwd: patch.pwd ?? parsed?.pwd ?? '' }], purchaseRequired: page.purchaseRequired },[],true);
  Object.assign(next.pages.find((item) => item.id === page.id), original);
  if (!existing) {
    const row = next.resources.find((item) => item.key === key);
    const changes = { pwd: patch.pwd ?? parsed?.pwd ?? '' }; // 显式空密码也能清空 URL 自带密码。
    if (patch.mode) changes.mode = patch.mode;
    next = editResource(next, row.id, changes, row.version);
  }
  return next;
}

// 从当前网页移除关联；最后一个来源移除后才删除任务，不触碰远端或文本文件。
export function removeResource(batch, id, expectedVersion, groupId) {
  const next = normalizeBatch(batch), row = next.resources.find((item) => item.id === id);
  const group = next.groups.find((item) => item.id === groupId);
  if (!row || !group || !groupResources(next, groupId).some((item) => item.id === id)) throw new Error('该网页中没有此资源');
  if (row.version !== expectedVersion) throw new Error('资源已更新，请重新确认');
  if (resourceBusy(row) || resourceProtected(row)) throw new Error('资源正在执行或已经保存/提交，不能移除追踪记录');
  if (!group.removedKeys.includes(row.key)) group.removedKeys.push(row.key);
  group.version++;
  row.sources = row.sources.filter((source) => !group.pageIds.includes(source.pageId));
  if (!row.sources.length) next.resources = next.resources.filter((item) => item.id !== id);
  else {
    if (row.groupId === group.id) {
      const owner = next.groups.find((item) => item.pageIds.includes(row.sources[0].pageId)); // 原拥有者移除后由剩余首次来源接管。
      row.groupId = owner.id; row.name = owner.name; row.archivePwd = owner.archivePwd; row.dirPath = owner.dirPath; owner.version++;
    }
    row.version++;
  }
  return next;
}

// 删除整个网页组及独占任务；其他来源仍引用的已保存任务必须保留实际参数和回执。
export function removeGroup(batch, groupId, expectedVersion) {
  const next = normalizeBatch(batch), group = next.groups.find((item) => item.id === groupId);
  if (!group) throw new Error('来源网页不存在');
  if (group.version !== expectedVersion) throw new Error('网页信息已更新，请重新确认删除');
  const rows = groupResources(next, groupId); // 包含其他组拥有的重复链接，均需检查在途状态。
  if (rows.some(resourceBusy) || next.pages.some((page) => group.pageIds.includes(page.id) && ['loading', 'purchasing'].includes(page.status))) throw new Error('组内资源正在执行或文件写入，请等待结束');
  detachGroups(next,new Set([groupId]));
  return next;
}

// 一次移除指定组的来源关系；共享资源若仍有来源，保留其实际保存参数和文件回执。
export function detachGroups(next, ids) {
  const removedPages = new Set(next.groups.filter(group => ids.has(group.id)).flatMap(group => group.pageIds));
  next.groups = next.groups.filter(group => !ids.has(group.id));
  next.pages = next.pages.filter(page => !removedPages.has(page.id));
  const owners = new Map(next.groups.flatMap(group => group.pageIds.map(id => [id,group])));
  next.resources = next.resources.filter(row => {
    if (!row.sources.some(source => removedPages.has(source.pageId))) return true;
    row.sources = row.sources.filter(source => !removedPages.has(source.pageId));
    if (!row.sources.length) return false;
    if (ids.has(row.groupId)) {
      const owner = owners.get(row.sources[0].pageId);
      row.groupId = owner.id; owner.version++;
      if (!resourceProtected(row)) { row.name = owner.name; row.archivePwd = owner.archivePwd; row.dirPath = owner.dirPath; }
    }
    row.version++; return true;
  });
}
