// 切换工作区只改变可见性；批次宿主和已加载的去重列表都保留，不重新初始化任务。
export function mountWorkbench(elements) {
  const buttons = [...document.querySelectorAll('button[data-view]')];
  elements['build-version'].textContent = 'v' + chrome.runtime.getManifest().version;
  function select(requested) {
    const selected = buttons.find(button => button.dataset.view === requested) || buttons[0];
    for (const button of buttons) {
      const active = selected === button, key = button.dataset.view;
      const pane = elements[key + '-view']; pane.hidden = !active;
      if (active) {
        button.setAttribute('aria-current', 'page'); elements['area-title'].textContent = button.textContent.trim();
        const frame = elements[key + '-frame'];
        if (frame && !frame.hasAttribute('src')) frame.src = frame.dataset.src;
        else if (frame && key === 'dedup') frame.contentWindow?.dispatchEvent(new Event('workbench:activate')); // 不重载审核页，只更新真实账号状态。
      } else button.removeAttribute('aria-current');
    }
    const url = new URL(location.href); url.searchParams.set('view', selected.dataset.view);
    window.history.replaceState(null, '', url);
  }
  for (const button of buttons) button.addEventListener('click', () => select(button.dataset.view));
  // 设置中的快捷入口只切换现有工作区，不跳转或卸载正在编辑的批次。
  elements['settings-frame'].addEventListener('workbench:open-names', event => { event.preventDefault(); select('names'); });
  select(new URL(location.href).searchParams.get('view'));
  return select;
}
