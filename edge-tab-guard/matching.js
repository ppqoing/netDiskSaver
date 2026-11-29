// 仅比较实际网页和本地文件；空白页、浏览器设置和扩展自身不参与。
export function isPageUrl(url) {
  return typeof url === 'string' && /^(https?|file):\/\//i.test(url);
}

// 新页可能尚未提交导航，此时 pendingUrl 比空网址或旧文档网址更准确。
export function pageUrl(tab) {
  return tab.pendingUrl || tab.url || '';
}

// 比较两个标签页，返回网址、标题命中的原因；由后台检测与确认前复核共同调用。
export function duplicateReason(newTab, oldTab, urlOnly = false) {
  if (newTab.id === oldTab.id || Boolean(newTab.incognito) !== Boolean(oldTab.incognito)
    || !isPageUrl(pageUrl(newTab)) || !isPageUrl(pageUrl(oldTab))) return null;

  // 完整网址保留参数与锚点，标题只去掉首尾空白。
  const sameUrl = pageUrl(newTab) === pageUrl(oldTab);
  if (urlOnly) return sameUrl ? 'url' : null; // 综合插件只按完整网址判定，标题不作候选。
  const title = newTab.title?.trim();
  const sameTitle = Boolean(title) && title === oldTab.title?.trim()
    && newTab.status === 'complete' && !newTab.pendingUrl
    && !oldTab.pendingUrl && (oldTab.status === 'complete' || oldTab.status === 'unloaded' || oldTab.discarded);
  return sameUrl && sameTitle ? 'both' : sameUrl ? 'url' : sameTitle ? 'title' : null;
}

// 每轮按隐私窗口类别建立网址和标题索引；数百个新页共享一次遍历，不逐页排序。
export function indexDuplicates(tabs, records, isIgnored = () => false, urlOnly = false) {
  const scopes = Array.from({ length: 2 }, () => ({ urls: new Map(), titles: new Map() }));
  const earlier = (a, b) => !a ? b : !b ? a : a.order < b.order || (a.order === b.order && a.index < b.index) ? a : b;
  for (const [index, tab] of tabs.entries()) {
    const record = records[tab.id], url = pageUrl(tab);
    if (!record || isIgnored(tab.id) || !isPageUrl(url)) continue;
    const scope = scopes[Number(!!tab.incognito)], entry = { tab, index, order: record.order };
    scope.urls.set(url, earlier(scope.urls.get(url), entry));
    if (urlOnly) continue; // 大工作区跳过整张标题索引。
    const title = tab.title?.trim();
    if (title && !tab.pendingUrl && (tab.discarded || ['complete', 'unloaded'].includes(tab.status))) {
      scope.titles.set(title, earlier(scope.titles.get(title), entry));
    }
  }
  return (tab, preferUrl = false) => {
    const scope = scopes[Number(!!tab.incognito)], order = records[tab.id]?.order;
    const byTitle = tab.status === 'complete' && !tab.pendingUrl && scope.titles.get(tab.title?.trim());
    const byUrl = scope.urls.get(pageUrl(tab));
    const match = preferUrl && byUrl?.order < order ? byUrl : earlier(byUrl, byTitle); // 静默判断优先取真正同址的旧页。
    if (!match || !(match.order < order) || isIgnored(tab.id)) return null;
    const reason = duplicateReason(tab, match.tab,urlOnly);
    return reason ? { tab: match.tab, reason } : null;
  };
}

// 独立版也复用相同的精确匹配和创建顺序规则。
export function findDuplicate(newTab, tabs, records) {
  return indexDuplicates(tabs, records)(newTab);
}
