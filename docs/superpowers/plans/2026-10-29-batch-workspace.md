# 网盘快存批量工作区 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
> 本项目建议由当前代理直接执行，最后仅一次独立检查。计划及执行方式仍需用户确认；不因设计已确认而跳过本计划的确认步骤。

**Goal:** 对独立浏览器窗口的数百个标签建立可恢复批量任务，在置顶控制台编辑、查看大小，并按每条选择自动转存或保存本地记录。

**Architecture:** 现有原生 JavaScript 扩展内增加独立 `batch/` 模块，后台作为任务状态的唯一写入者，IndexedDB 持久化批次和结果。内容脚本只读提取、网盘适配器负责可确认的转存边界，管理页负责编辑与本地文件授权；画中画只是管理页的另一种显示形式。保持单页功能，复用提取与平台串行锁，不直接把演示原型转成生产代码。

**Tech Stack:** Manifest V3、原生 JavaScript/HTML/CSS、IndexedDB、Node.js 内置测试、现有 Puppeteer Core；不新增依赖。

**Spec:** `docs/superpowers/specs/2026-10-29-batch-workspace-design.md`（用户于 2026-10-29 确认）。

## Global Constraints

- 保持现有单页面板、快捷键、登录同步和单页购买功能可用。
- 不创建新分支，不提交或推送，不引入新第三方库。用户已有未提交修改和其他插件目录不在改动范围内。
- 本地保存沿用项目含义：记录链接、名称、提取码、解压密码和来源，不下载资源文件。
- 不新增迅雷转存或磁力离线下载能力，不做跨网盘内容去重，不批量关闭用户标签，不绕过登录、验证码或付费。
- 初始加载并发 2 页，网盘请求每个平台串行；限流时退避。
- 所有新增文案和说明使用中文；方法、变量和关键逻辑添加中文注释，遵循现有编码风格。
- 保持 `manifest.version = 1.0.0`、`minimum_chrome_version = 101`；画中画检测能力后启用，不支持时使用普通管理页。
- 临时测试服务和浏览器必须绑定可跟踪会话，所有成功/失败出口清理本任务进程及专用临时配置；不按进程名批量终止。
- 不使用真实账号测试写入；实际转存另需小型测试分享与具体目录授权。发布包只生成到项目 `dist/`，不自动推送或覆盖之前交付到其他位置的包。

## Review Focus

1. 转存 POST 已到服务端、结果尚未落盘时后台重启：必须待确认，不能再提交。由任务 1、4 测试。
2. 扫描期间标签导航、关闭或窗口变化：旧响应不得绑定新页面，不扫描其他窗口。由任务 3、4 测试。
3. 多页清单、递归目录、部分无权限和超大字节数：不漏存，不把未知按零计，不损失整数精度。由任务 1、2 测试。
4. 两个控制台或输入中的编辑与进度更新交错：使用版本校验，不覆盖用户正在输入的内容，不改变已提交请求。由任务 2、5 测试。
5. 本地文件写入途中权限撤销或管理页关闭：区分已入库与已写文件，不能盲目重复追加。由任务 2、5 测试。

## 当前基线与文件分工

2026-10-29 当前单元测试实跑 69/69 通过；这不是新增批处理的测试结果。本轮尚未运行正式集成测试。现有未提交修改保留在原处，不使用 reset/clean，不全量暂存。

| 文件 | 职责 |
| --- | --- |
| `api/baidu.js`、`api/quark.js`、`api/pikpak.js` | 扩展清单、提交分段、结果确认；兼容现有对外函数 |
| `lib/share-inventory.js`、`lib/platform-queue.js` | 完整分页/大小汇总公共逻辑；按平台串行执行 |
| `lib/page-extractor.js` | 从现有面板抽出的共享只读提取器，使用经典内容脚本导出 `NSPageExtractor` |
| `batch/model.js`、`batch/store.js` | 纯状态规则、版本控制、批次/本地记录/文件句柄存储 |
| `batch/tab-scanner.js`、`batch/runner.js`、`batch/router.js` | 加载扫描、持久调度、消息来源校验和跳转 |
| `batch/manager.html`、`batch/manager.css`、`batch/manager.js`、`batch/file-writer.js` | 普通/浮窗界面、编辑、结果导出、串行文件追加 |
| `background.js`、`content/content.js`、`content/panel.*`、`options/options.*`、`manifest.json` | 注册和入口；保留现有单页行为 |
| `tests/helpers/batch-fixtures.js`、新增 `tests/batch-*.test.js` 与 `tests/chrome/batch-*.test.js` | 无外网模拟数据、状态测试与真实隔离浏览器测试 |
| `scripts/package.ps1`、`README.md`、`docs/batch-workspace.md` | 可重复打包、中文使用说明、验收边界 |

三个网盘 API 目前主要按首批读取；PikPak 保存后以提交数量返回，不能用于新增批量功能的“已保存”判断。先改边界，再接调度。各任务紧密共享同一资源状态和回执协议，使用一个计划按顺序完成，不拆成互不相容的并行实现。

## 统一接口约定

- `SizeInfo = { bytes: string, status: 'complete'|'partial'|'unknown', unknownCount: number, reason: string }`。字节以十进制整数字符串存储，计算用 `BigInt`；只有展示时转换单位。
- `ShareEntry = { id, parentId, name, kind: 'file'|'folder', bytes: string|null }`，不把鉴权 token 放入条目。
- `ShareInspection = { ok, title, entries: ShareEntry[], inventoryComplete, size: SizeInfo, maxChunkSize: number|null, reason }`。`entries` 是要转存的顶层条目，递归文件只参与大小；目录与子文件不重复计数。
- `TransferReceipt = { platform, taskId, shareId, ownerId, expectedIds: string[], destination: { path, id, url } }`，无 Cookie/token；可缺少服务端未返回的字段。
- `TransferResult = { status: 'confirmed'|'pending'|'failed', confirmedCount, receipt: TransferReceipt|null, retrySafe, message }`。发送转存后无法确认结果时只能为 `pending`；`confirmedCount` 来自服务端证据而非请求数组长度。
- `PageExtraction = { url, title, links: Array<{url,pwd,platform}>, magnets: string[], archivePwd, purchaseRequired, warnings: string[] }`。内容脚本回复外层携带本次 `token`，不把令牌写入 DOM。
- `Batch` 至少含 `id, schemaVersion:1, revision, sourceWindowId, createdAt, status, settings, pages, resources`。`settings` 为 `rootPath, date, concurrency:2, pikpakLocal:false, restoreDiscarded:false`；加载并发仅允许 1～4。
- 资源至少含 `id, version, key, sources, name, url, pwd, archivePwd, mode:'cloud'|'local'|'skip', modeExplicit, dirPath, size, status, chunks, fileStatus, error`。状态使用 `pending_validation/ready/saving/pending_confirmation/cloud_saved/local_saved/failed/needs_attention/skipped`；文件状态独立为 `none/queued/writing/written/needs_permission/unknown`。
- `Summary = {pages:{total,done,failed,needsAction},resources:{total,waiting,succeeded,failed,needsAction,unknownSize},size:{all:SizeInfo,selected:SizeInfo,cloudSaved:SizeInfo,localSaved:SizeInfo}}`；unknownSize 按资源条数计算，不与递归统计的未知文件数混用。
- 对外异步结果只用结构化可复制数据。测试通过依赖注入替换浏览器/存储/网络边界，运行真实业务逻辑，不用源码字符串检测代替行为测试。

### Task 1: 完整清单、大小与可恢复的转存边界

**Files:** 新增 `lib/share-inventory.js`、`lib/platform-queue.js`、`tests/share-inventory.test.js`、`tests/platform-queue.test.js`、`tests/provider-transfer.test.js`、`docs/provider-batch-contracts.md`；修改三个 `api/*.js`、`background.js` 和相应现有测试。

**Interfaces:**
- `collectInventory({readPage, signal, maxPages=1000, maxEntries=100000}) -> Promise<{entries,inventoryComplete,size}>`；`readPage({parentId,cursor,signal}) -> Promise<{items:ShareEntry[],nextCursor:string|null,complete:boolean}>`，根 parentId 为空串。分页游标、目录身份由适配器转为统一数据，检测重复游标和目录环；无法读取子目录时不推测完整大小。
- `withPlatformLock(platform, operation) -> Promise<T>`，失败不阻塞下一次调用；所有单页及批量校验/写入共享此锁。锁只由后台路由和 runner 获取，适配器内部不重复取锁，避免嵌套死锁。
- 各适配器新增 `inspectShare(parsed,{signal}={}) -> Promise<ShareInspection>`、`saveChunk(parsed,{entryIds,dirPath,operationId},onCheckpoint) -> Promise<TransferResult>`、`confirmChunk(parsed,receipt,{signal}={}) -> Promise<TransferResult>`；`onCheckpoint(receipt)` 必须被等待，用于在返回任务 ID 后立即落盘。
- 原 `validate(parsed)`、`saveOne(parsed,dirPath)` 保留调用和返回兼容性，但不能绕过完整性检查；单页超时继续呈现待确认，不虚报成功。

- [ ] 先整理 `docs/provider-batch-contracts.md`：逐平台记录现有代码支持的分页/子目录参数、完成证据、待验证字段、提交上限来源。仅依据代码、直接来源或授权的只读证据；无法证实的上限为 `null`，禁止对应自动提交。PikPak 无权威回执时明确降级待确认，不以模拟响应当成线上证明。
- [ ] 编写失败测试 `completePagesAndNestedSize`、`partialSizeDoesNotMeanEmpty`、`paginationLoopStops`、`largeByteCountIsExact`、`submissionWithoutReceiptIsPending`：至少覆盖 205 个顶层条目分 3 页、目录嵌套、无权限子目录、重复游标、`9007199254740993` 字节，以及保存响应丢失。

```javascript
assert.equal(result.entries.length, 205);
assert.equal(result.inventoryComplete, true);
assert.equal(large.size.bytes, '9007199254740993');
assert.equal(lostResponse.status, 'pending');
assert.equal(requests.filter((item) => item.isTransferPost).length, 1);
```

- [ ] 运行 `node --test tests/share-inventory.test.js tests/platform-queue.test.js tests/provider-transfer.test.js`，确认因新增接口缺失失败；随后实现上述接口。清单不完整不得建保存目录；大小不完整但转存清单完整时允许继续，显示部分/未知大小。凭据每次从现有账号模块取得，不持久化进回执。
- [ ] 给单页后台校验/保存增加同平台锁，验证两次百度操作的“设分享 Cookie → 读取 → 提交”不交错，夸克可与百度并行；单次查询有超时，限流只重试可安全重试的读取。
- [ ] 重跑新增测试及 `npm run test:unit`，要求全部通过；原百度防空目录和 PikPak 登录测试仍通过。更新证据文档的已实现/未知边界，检查限定文件差异，不提交。

### Task 2: 批次状态、去重、编辑与可靠存储

**Files:** 新增 `batch/model.js`、`batch/store.js`、`tests/batch-model.test.js`、`tests/batch-store.test.js`、`tests/helpers/batch-fixtures.js`。

**Interfaces:**
- `createBatch({id,windowId,tabs,settings,createdAt}) -> Batch`、`addExtraction(batch,pageId,extraction) -> Batch`、`editResource(batch,id,patch,expectedVersion) -> Batch`、`summarize(batch) -> Summary`、`recoverBatch(batch,{browserRestart}) -> Batch` 均为纯函数，返回新快照。
- `createBatchStore({indexedDB})` 返回 `getBatch(id), listBatches(), putBatch(batch), updateBatch(id,mutate), deleteBatch(id), putLocalRecord(record), listLocalRecords(batchId), getHandle(kind), setHandle(kind,handle)`，均返回 Promise；`mutate` 是同步纯变换，不能在事务中等待网络。
- 扩展源数据库 `netdisk-saver-batch`、版本 1，存储 `batches`、`records`、`handles`；本地记录主键 `batchId:resourceId`。`chrome.storage.local` 仅保存运行批次 ID 索引和设置，不存完整 DOM 或凭据。

- [ ] 写失败测试 `canonicalShareDedupKeepsSources`、`conflictingPasswordNeedsAttention`、`magnetHexAndBase32Dedup`、`unknownSizeExcludedFromExactTotal`、`staleEditRejected`、`sameNameGetsStablePath`。断言同分享保留两处来源但只有一个资源；相异提取码进入待确认；未知 1 条时汇总不是完整总大小。
- [ ] 运行 `node --test tests/batch-model.test.js tests/batch-store.test.js` 确认失败，再实现模型和存储。磁力 v1 十六进制/Base32 规范化后比较，v2 多哈希分别规范化，不把不同算法误合并；路径去掉非法段和 `..`，首次写入前固定日期/名称/稳定短 ID。
- [ ] 增加 `editInvalidatesOnlyUnsubmittedWork`、`localRecordPutIsIdempotent`、`concurrentUpdatesKeepBothResults`、`recoverDoesNotReplayWrites`：修改链接/提取码清空旧校验和大小；保存中拒绝修改请求字段；重启后的 `saving` 进入 `pending_confirmation`；重复入库仍仅一条。纯逻辑使用内存适配器，真实 IndexedDB 在任务 5 的浏览器测试验证。
- [ ] 重跑上述测试与单元测试，确认保存密码与解压密码独立、JSON 导出无鉴权字段、暂停/停止不删除任务。检查限定文件差异，不提交。

### Task 3: 共享页面提取、限定窗口及按需唤醒

**Files:** 新增 `lib/page-extractor.js`、`batch/tab-scanner.js`、`tests/batch-scanner.test.js`、`tests/chrome/batch-extraction.test.js`；修改 `content/panel.js`、`content/content.js`、`lib/purchase.js`、`manifest.json`。

**Interfaces:**
- `NSPageExtractor.collectPageText(forceBody=false) -> string` 与 `NSPageExtractor.extractPage({includeMagnets=false}={}) -> PageExtraction`，从现有单页实现平移并复用 `NSParser`；`NSPurchase.inspect() -> {available,count}` 只读复用现有购买入口识别，不能点击。
- `snapshotWindow(windowId) -> Promise<PageTask[]>` 仅查询指定普通窗口；`scanTab(pageTask,{token,signal,timeoutMs=30000,restoreDiscarded=false}) -> Promise<{status,extraction,token,url,documentId?,reason}>`；扫描前后复核页身份，超时至多自动重试一次只读扫描。
- 内容脚本只接受扩展后台的 `batch.extract`，返回相同 token 与实际 URL；`batch.openSinglePanel` 仅显示面板方便手动购买，不调用购买函数。

- [ ] 写失败测试 `snapshotNeverUsesLastFocusedWindow`、`wakeOnlyDiscardedTab`、`loadedTabWithoutScriptNeedsUserReload`、`navigationRejectsOldReply`、`restoreDiscardableOnFailure`；测试关闭标签、被丢弃、未加载、重定向、未授权页面及来源窗口消失。
- [ ] 运行 `node --test tests/batch-scanner.test.js` 确认失败，抽出提取器并替换单页调用；内容脚本监听尽早注册，不依赖面板创建成功。更新清单注入顺序为 parser → filestore → purchase → page-extractor → panel → content。Chrome 101 没有 documentId 时，使用内容脚本本次文档实例标识和导航代次；导航事件必须使旧 token 作废，即使新旧 URL 相同也不能复用旧响应。
- [ ] 实现 `scanTab`：只在取得名额后加载未加载/丢弃页；已加载无脚本不自动刷新；默认不激活标签。借用 `autoDiscardable` 前记录原值及页身份，finally 和重启恢复均恢复原值；可选重新丢弃只作用于原先已丢弃、未被用户激活的任务页。
- [ ] 浏览器失败测试 `singleAndBatchExtractionMatch` 覆盖隐藏字符、外置锚点、邻近提取码、解压码、磁力、购买锁；断言批量不会触发购买事件，原单页购买测试行为不变。运行 `node --test tests/chrome/batch-extraction.test.js tests/chrome/chrome-smoke.test.js tests/chrome/purchase-fill.test.js` 并通过。
- [ ] 新增权限仅 `tabs`、`alarms`，不新增全站主机权限或 `scripting`；若旧页缺脚本，使用已约定的手动刷新提示。检查限定差异，不提交。

### Task 4: 持久调度、消息安全、暂停恢复与结果汇报

**Files:** 新增 `batch/runner.js`、`batch/router.js`、`tests/batch-runner.test.js`、`tests/batch-router.test.js`；修改 `background.js` 和 `tests/background-route.test.js` 的浏览器模拟边界。

**Interfaces:**
- `createBatchRunner({store,scanner,providers,now,notify})` 返回 `start(batchId,{mode:'scan'|'auto'}), pause(batchId), stop(batchId), resume(batchId), retryFailed(batchId), recover({browserRestart}), tick()`；每个方法 Promise 化，调度共用一个在途注册表，状态修改通过 `store.updateBatch`。
- `routeBatch(message,sender) -> Promise<Response>`，消息为 `batch.open/windows/create/get/list/command/edit/appendTabs/rescanPage/rebind/jump/delete/export/fileLease/fileAck`；`batch.command` 使用 runner 的命令名，创建只建立草稿，不隐式开始转存。
- `batch.open` 从内容页仅允许打开自身窗口的控制台；其他控制消息校验 sender.id、URL protocol 为 `chrome-extension:`、host 为当前扩展 ID、pathname 为 `/batch/manager.html`，不能只检查 URL 字符串前缀。配置页仅可列出窗口/打开控制台；普通内容页不能启动队列。`batch.updated` 通知仅含批次 ID 和 revision，敏感数据通过受限 `get` 获取。

- [ ] 写失败测试 `threeHundredPagesRespectConcurrency`、`pauseDrainsInflightOnly`、`stopDoesNotCancelSubmittedTransfer`、`workerRestartDoesNotResubmit`、`browserRestartPauses`：模拟 300 页、并发 2，断言峰值不超过 2；同平台请求峰值为 1；重复 alarm/tick 不重复派发。
- [ ] 运行 `node --test tests/batch-runner.test.js tests/batch-router.test.js` 确认失败，实现调度。外部写入前持久化 operationId、参数版本及分段；任务 1 的 onCheckpoint 立即保存回执；已确认分段跳过，仅查询未决分段。没有可信回执的未决请求必须人工确认，不进入“重试失败”。
- [ ] 接入 `chrome.alarms`（1 分钟周期，兼容最低版本），页面/网络完成时也触发 tick；仅有活动任务才保留 alarm。后台模块导入不盲目执行；`runtime.onStartup` 将原任务暂停，普通 service worker 重建根据持久状态恢复。读取退避有上限，写请求不按通用网络重试器重放。
- [ ] 写 `untrustedSenderCannotStartOrWrite`、`spoofedWindowIgnored`、`staleNonceRejected`、`batchDeletionCannotRaceTransfer`、`fileLeaseHasOneOwner`；扩展页身份、任务令牌、版本、状态都在后台验证。删除仅限无在途操作的批次，不删除远端文件；两个管理页不能同时成为文件写入者。
- [ ] 完成手动追加新标签、重扫单页、明确重绑窗口、来源/分享/目标跳转。来源标签 URL 不匹配时新开原帖而不覆盖现有标签；目标深链未经证实则打开网盘首页并提供路径。重扫与失败重试不得重复添加已处理分享。
- [ ] 重跑新增测试、`tests/background-route.test.js` 和单元测试；断言每次状态通知来自已成功持久化的数据。检查限定差异，不提交。

### Task 5: 置顶控制台、逐条编辑及本地记录文件

**Files:** 新增 `batch/manager.html`、`batch/manager.css`、`batch/manager.js`、`batch/file-writer.js`、`tests/batch-file-writer.test.js`、`tests/chrome/batch-manager.test.js`、`tests/chrome/batch-pip.test.js`；修改 `content/panel.html`、`content/panel.css`、`content/panel.js`、`options/options.html`、`options/options.js`。

**Interfaces:**
- 管理页只使用任务 4 的消息接口，订阅 revision 后获取数据；`renderBatch(batch,{filter,page,pageSize:50})` 安全创建 DOM，不执行资源字符串中的 HTML。
- `openFloatingWindow()` 从实际用户点击调用 Document PiP，把真实控件移入浮窗并复制样式；pagehide 移回。能力缺失或打开失败时保留普通管理页，不假装置顶。
- `createFileWriter({sendCommand,handleStore})` 返回 `selectFile(kind), drain(batchId), stop()`；kind 为 mapping/other，与旧单页句柄互不迁移。宿主页唯一写入者通过 `fileLease/fileAck` 与后台记账。

- [ ] 写失败测试 `localAppendIsSerialAndIdempotent`、`permissionLossDoesNotClaimWritten`、`crashDuringAppendNeedsConfirmation`；追加前取得文件权限与写入租约，异常结束保持 unknown/needs_permission，不盲重试。入库成功与文本写入成功分别报告，恢复可从记录库重新导出完整文件。
- [ ] 运行 `node --test tests/batch-file-writer.test.js` 确认失败，实现单写入器。选择/重新授权在管理页明确点击发生，不能后台弹框；关闭管理页释放租约，未决 writing 转为 unknown，由用户核对。
- [ ] 先写浏览器失败用例 `managerEditsPersistAndVersionsConflict`、`noPipFallsBackToManager`、`closedManagerKeepsBatch`，再实现界面：窗口范围、仅扫描/自动处理、并发、PikPak 本地默认规则、暂停/继续/停止/重试、按原帖分组、状态筛选、50 条分页、逐条模式/名称/两种密码/路径编辑与三个跳转入口。
- [ ] UI 输入中的草稿不被进度刷新覆盖；提交携带 expectedVersion，冲突保留草稿并提示。保存中锁定请求字段；完成项改备注不自动重存。未知大小明确显示，汇总注明“按分享链接统计”；提供本机密码存储提示、删除历史和文本/JSON 导出，不使用需新库的电子表格格式。
- [ ] 添加单页“批量处理当前窗口”入口，透传当前 PikPak 暂存偏好但不透传自报窗口 ID；配置页增加手动选择窗口入口。购买待办仅跳回来源并打开现有面板，不自动确认支付；结果页显示“购买后重扫此页”。
- [ ] 运行 `node --test tests/chrome/batch-manager.test.js tests/chrome/batch-pip.test.js`。真实隔离 Edge 与 Chrome 验证置顶元数据、键盘编辑、切换标签、重复跳转复用、关闭/重开、刷新恢复、双控制台冲突；核验真实 IndexedDB 升级/读写和句柄恢复。使用 `protocolTimeout` 和明确测试超时，finally 清理浏览器、服务及临时目录。检查限定差异，不提交。

### Task 6: 端到端回归、中文文档与可安装发布包

**Files:** 新增 `tests/chrome/batch-workflow.test.js`、`scripts/package.ps1`、`tests/package.test.js`、`docs/batch-workspace.md`；修改 `README.md`、`package.json`，按需更新测试辅助模块；不打包 `docs/spikes/`。

**Interfaces:**
- 测试入口继续使用 `npm run test:unit`、`npm run test:chrome`；增加 `npm run test:batch`（所有新增批量行为与浏览器测试，避免重复运行旧测试）。
- `scripts/package.ps1 -DestinationPath <完整路径>` 使用运行文件白名单，包含新 `batch/`；默认输出 `dist/netdisk-saver-1.0.0-batch-YYYYMMDD-HHmmss.zip`，已有目标则拒绝覆盖。支持 Windows PowerShell 5.1，不增加 npm 打包库。

- [ ] 写端到端失败用例：本机 300 个标签，其中 240 个先丢弃、若干无链接/超时/需购买页；完成扫描、编辑、局部本地/局部模拟云端转存、失败筛选、重试与导出。另测 205 项分页分享、分段部分失败、POST 后断开、后台重启和窗口关闭后重绑。平台边界拦截为 fixture，任何非许可网络请求立即失败，真实账号不进入测试。
- [ ] 实现遗漏连接并运行 `npm run test:batch`、`npm test`；Node 与浏览器用例都必须通过。单页、购买续跑、登录同步、完整性及持久化回归不允许跳过来换取通过。出现故障先记录边界证据，按 systematic-debugging 定位后最小修正。
- [ ] 写包内容失败测试，再实现白名单打包：ZIP 根目录有 manifest，引用文件全部存在，无 tests/docs/node_modules/.git/其他插件/本地账号/任务记录。运行 `node --test tests/package.test.js`，然后解压生成包到专用临时目录，用隔离浏览器加载包内扩展并跑核心入口与本地模拟流程。
- [ ] 更新中文 README 的介绍、使用、构建三部分和 `docs/batch-workspace.md`：目标窗口、两种运行方式、浮窗宿主限制、每条模式、大小含义、待确认处理、文件授权/迁移、权限变化及实际测试范围；说明并发与不自动购买。给出可复制的 PowerShell 打包/测试命令。
- [ ] 验证最终包 SHA-256、文件白名单及全套测试结果；仅进行一次独立的整体实现检查，修复确切问题后重跑受影响测试，不循环泛化审查。使用 verification-before-completion 后才能声称通过；不声称已真实网盘验收。
- [ ] 结束前正常退出本任务所有测试浏览器/服务，确认会话退出、端口释放，必要时按已核对 PID/启动时间/命令终止遗留进程树。给出发布包链接、测试结果、已知平台限制、真实账号验收尚待授权的边界；本阶段不提交、不推送、不部署到用户安装目录。

## 计划自检与执行选择

已逐项对应设计：接口安全与大小（任务 1）、状态与记录（任务 2）、未加载标签与提取（任务 3）、恢复与汇报（任务 4）、浮窗和编辑（任务 5）、安装与交付（任务 6）。五类 Review Focus 均有明确行为测试；统一类型名、消息名和状态名在后续任务保持一致。

推荐由当前代理直接执行：六个任务共享回执、状态和消息协议，持续保留上下文比逐任务交接更合适；最后只做一次独立检查。另一选择是每个任务交给新子代理并逐项检查，独立核对更多但上下文和审查成本更高。两种方式都不创建分支或提交。

用户已确认本计划并选择当前代理直接执行，2026-10-29 开始实施。
