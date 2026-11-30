import '../lib/panel-domains.js';
import {pikpakLocation} from '../lib/pikpak-location.js';
import { pageKey, editGroup, editResource, resourceProtected, groupPreview, targetPath } from './model.js';
import { addResource, groupResources, removeResource } from './resource-groups.js';
import { progressStage, progressRun, stageProgress } from './display.js';

const tabKey = id => 'pageReview.tab.' + id; // 只在显式跳转时记住选中的批次，不把整份结果复制到标签。
const finishedScan = page => ['done', 'needs_attention', 'failed'].includes(page.status);
const framePath = 'workbench/page-review.html'; // 独立扩展源的编辑器，网页本身只能查询是否有结果。

// 只取当前原网页已产生的扫描记录；同标题或不同查询参数不能相互匹配。
function matchPage(batch, url, tabId) {
  const group = batch?.groups?.find(item => item.url === url);
  if (!group) return null;
  const pages = batch.pages.filter(page => group.pageIds.includes(page.id) && finishedScan(page));
  const page = pages.find(item => item.tabId === tabId) || pages[0];
  return page ? { group, page } : null;
}

// 精简为编辑器需要的单组视图：不传其他网址、文件记录、网盘回执或完整批次。
function snapshot(batch, {group, page}) {
  const {id, url, name, dirPath, archivePwd, version} = group;
  const visibleRows = groupResources(batch, id); // 本组引用的所有行可展示，只有所属行计入保存进度。
  const resources = visibleRows.map(row => {
    const {id: rowId, groupId, url, pwd, mode, platform, resourceName, size, version, status, error, fileStatus} = row;
    const shared = row.sources.some(source => !group.pageIds.includes(source.pageId));
    const validation = row.validation && {status:row.validation.status, message:row.validation.message, checkedAt:row.validation.checkedAt};
    const fileWrites = Object.fromEntries(Object.entries(row.fileWrites || {}).map(([kind, entry]) => [kind, {status:entry.status}]));
    const saveVerification = row.saveVerification && {...(row.saveVerification.source === 'destination' && {source:'destination'}), status:row.saveVerification.status, message:row.saveVerification.message, checkedAt:row.saveVerification.checkedAt};
    // 本页只展示本组已核对的目录，不传账号、任务编号或原始回执。
    const actual=groupId===group.id?pikpakLocation(row):null;
    return {id:rowId, groupId, url, pwd, mode, platform, resourceName, size, version, status, error, fileStatus, fileWrites, validation, saveVerification,
      ...(actual&&{pikpakLocationLabel:actual.label}),
      ...(row.alsoWriteThirdParty && {alsoWriteThirdParty:true}), // 原网页也能正确显示这条分享仍需双文件的标记，不传文件文本。
      // 用完整批次计算本组的实际目录；别组的目录和全局设置不进入原网页快照。
      dirPath:groupId === id ? (actual?actual.path:targetPath(batch, row)) : '', reviewShared:shared, reviewProtected:resourceProtected(row)};
  });
  // 只向本组校准视图提供可展示结果；购买令牌、窗口编号和其他网页记录始终留在后台。
  const pageIds = new Set(group.pageIds);
  const pages = batch.pages.filter(item => pageIds.has(item.id)).map(item => ({
    id:item.id, status:item.status, error:item.error || '', scanIssue:item.scanIssue, purchaseRequired:item.purchaseRequired,
    purchase:item.purchase && {state:item.purchase.state, message:item.purchase.message || '', submittedAt:item.purchase.submittedAt},
  }));
  const stage = progressStage(batch), groupNumber = batch.groups.indexOf(group) + 1;
  const progressRows = stage === 'groupSave' ? batch.groupSave?.groupId === id ? visibleRows : [] : visibleRows.filter(row => row.groupId === id);
  const groupProgress = stageProgress(stage, pages, progressRows, progressRun(batch, stage));
  return {id:batch.id, revision:batch.revision, createdAt:batch.createdAt, settings:{rootPath:batch.settings.rootPath}, status:batch.status, mode:batch.mode, pages, groupNumber, groupProgress,
    page:{status:page.status, error:page.error || '', purchaseRequired:!!page.purchaseRequired},
    groups:[{id,url,name,dirPath:groupPreview(batch,group),generatedPath:group.generatedPath===dirPath ? groupPreview(batch,group) : undefined,savedDate:group.savedDate,savedPrefix:group.savedPrefix,archivePwd,version,pageIds:[...pageIds]}], resources};
}

// 共用工作台的串行写入和版本校验；这里没有扫描、购买、转存或文件操作入口。
export function createPageReview({ browser, store, update, editable }) {
  const pins = browser.storage?.session || browser.storage?.local; // 兼容还不支持会话存储的浏览器。
  async function pin(tab, batchId, url) {
    if (pins && !tab.incognito) await pins.set({[tabKey(tab.id)]:{batchId, url:pageKey(url)}});
  }
  // 以浏览器实际的顶层地址和生效域名授权；拒绝子网页、隐私窗口和已开始的新导航。
  async function source(sender, peek) {
    const tabId = sender?.tab?.id;
    if (sender?.id !== browser.runtime.id || !Number.isInteger(tabId) || sender.tab.incognito) throw new Error('无原网页校准权限');
    const tab = await browser.tabs.get(tabId), url = pageKey(tab.pendingUrl || tab.url);
    if (tab.incognito || !/^https?:\/\//i.test(url) || pageKey(sender.tab.url) !== url ||
        !(peek ? sender.frameId === 0 && pageKey(sender.url) === url :
          sender.frameId > 0 && sender.url?.split(/[?#]/)[0] === browser.runtime.getURL(framePath)) ||
        !NSPanelDomains.matches(new URL(url).hostname, (await browser.storage.local.get('settings')).settings?.panelDomains)) {
      throw new Error('请在已配置生效域名的当前原网页中校准');
    }
    return {tab, url};
  }
  async function route(message, sender) {
    const peek = message.type === 'pageReview.peek', {tab, url} = await source(sender, peek);
    if (peek) {
      const key = tabKey(tab.id), pinned = (await pins.get(key))[key];
      const candidates = pinned?.url === url ? [await store.getBatch(pinned.batchId)] :
        (await store.listBatches()).sort((a,b) => b.createdAt.localeCompare(a.createdAt));
      const batch = candidates.find(item => matchPage(item, url, tab.id));
      return {ok:true, batchId:batch?.id || null}; // 面板外的网页不接触链接和密码。
    }
    if (message.source && pageKey(message.source) !== url) throw new Error('原网页地址已改变，请重新打开扫描结果');
    const id = message.batchId;
    if (typeof id !== 'string' || !id || id.length > 100) throw new Error('缺少有效批次');
    if (message.type === 'pageReview.get') {
      const batch = await store.getBatch(id), match = matchPage(batch, url, tab.id);
      return {ok:true, batch:match ? snapshot(batch, match) : null};
    }
    if (message.type !== 'pageReview.change') throw new Error('未知的校准操作');
    const saved = await update(id, batch => {
      editable(batch);
      const found = matchPage(batch, url, tab.id);
      if (!found || found.group.id !== message.groupId) throw new Error('该扫描结果不属于当前原网页');
      const group = found.group, patch = message.patch || {}, version = message.version;
      if (message.action === 'groupEdit') return editGroup(batch, group.id, patch, version);
      if (message.action === 'add') return addResource(batch, group.id, patch, version);
      const row = groupResources(batch, group.id).find(item => item.id === message.resourceId);
      if (!row) throw new Error('该链接不在当前原网页中');
      if (message.action === 'remove') return removeResource(batch, row.id, version, group.id);
      if (message.action !== 'edit' || Object.keys(patch).some(key => !['url','pwd','mode'].includes(key))) throw new Error('不允许修改该字段');
      if (row.sources.some(source => !group.pageIds.includes(source.pageId))) throw new Error('跨网页共用的链接请在工作台核对后编辑');
      return editResource(batch, row.id, patch, version);
    });
    return {ok:true, batch:snapshot(saved, matchPage(saved, url, tab.id))};
  }
  return {pin, route};
}

// 标签关闭后释放精确批次选择；不碰用户的批次数据。
export function forgetPageReview(browser, tabId) {
  return (browser.storage.session || browser.storage.local).remove(tabKey(tabId));
}
