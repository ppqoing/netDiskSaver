// 仅打开本地原型，不包含网盘请求、账号读取、购买或转存能力。
chrome.action.onClicked.addListener(() => chrome.tabs.create({ url: 'manager.html' }));
