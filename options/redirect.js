// 兼容原扩展配置入口，只定位到设置区，不把任意 URL 或查询参数转成执行命令。
location.replace(chrome.runtime.getURL('batch/manager.html?view=settings'));
