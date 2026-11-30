# 合并插件实施计划

> 按用户的“执行”在原项目完成，按 Superpowers 的测试驱动与执行流程验证，保留现有修改，不建立新分支、工作树或提交。

**目标：** 一个可独立加载的 Chrome/Edge 扩展；网页常驻快存，图标进入综合工作台。

**架构：** `batch/manager.html` 保留原批次宿主及其身份，升级成工作台；新 `workbench/navigation.js` 统一复用标签页。去重运行文件纳入根项目 `dedup/`，只使用一个后台和已有的 PikPak 会话。三块界面分别负责单页、批次及云端去重，不用扩展间通信。

**技术：** 原生 JS/HTML/CSS、MV3、IndexedDB、Node 和隔离的 Chromium 测试。**设计：** [已确认设计](../specs/2026-11-13-unified-netdisk-workbench-design.md)。

## 全局约束与重点验证

- 不碰真实网盘、账号、旧插件或旧发布包；接口只在隔离测试中使用。无新主机权限、无永久删除、无第二份 MD5。
- 聚焦输入时面板不得抢焦点；连点图标、休眠页或其他窗口不得多开工作台。
- 切换工作区保留批次、文件写入和浮窗；旧入口不自动执行任务。
- 不同账号的扫描、选择和回收不可串用；未知写入不能自动重放。
- 文件分别确认，补写缺失项不重复云端操作；包不能依赖嵌套工作树。

### Task 1: 常驻快存与文件记录

- [x] 在隔离浏览器验证首次可见、焦点不变、Alt+Q 聚焦、Esc 不隐藏及双文件记录，先确认原行为不满足。
- [x] 改 `content/panel.*`、`content/content.js`，需要时增 `lib/panel-records.js`；保留原站点文件授权，逐目标处理和重试。
- [x] 更新反映旧开合行为的测试并跑定向回归。

### Task 2: 去重后台和共享会话

- [x] 对 `dedup/service.js` 的 `createDedupService(browser)` 建立行为测试：`route({type, ...})` 接收内部命令、`handleAlarm(alarm)`、`recover()`、`authChanged()`。
- [x] 从独立工程复用去重的索引、任务、诊断等运行模块，适配根 `api/pikpak.js` 的唯一凭据源；只读扫描、复核后回收、跨账号/失联保护。
- [x] 在内存或浏览器私有数据库运行定向测试，原独立工程不改动。

### Task 3: 综合工作台与导航

- [x] 建立工作台 UI、导航并发/身份测试；验证原图标仅打开设置、现页没有三个工作区。
- [x] `batch/manager.html` 为唯一顶层工作台，分区保留挂载；设置和去重允许同源子页。`workbench/navigation.js` 提供 `createWorkbenchOpener(browser)` 返回异步 `open({windowId,view,pikpakLocal,incognito,navigationIntent})`。图标仅激活；显式面板/设置请求向已打开的目标页发送 `workbench.context`（只带目标 `tabId`；工作台按自身身份一次性领取来源窗口、视图及偏好）。
- [x] 去重 UI 使用 `dedup.command` 信封（`command` 为旧内部命令），仅从获准的工作台管理面进入；保留购买、补写、浮窗、账号和文件设置。

### Task 4: 整合、验证与交付

- [x] 根 `background.js`、`batch/router.js`、`manifest.json` 和打包白名单接入一个后台；检验实际包在两种浏览器加载、旧批次恢复和任务路由。
- [x] 中文 README/使用说明更新，运行完整测试，核对包内容与哈希、清理测试进程，仅在本项目 `dist` 生成新包。
