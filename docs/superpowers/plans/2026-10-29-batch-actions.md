# 批量购买、校验与原文件流程实施计划

> 使用 superpowers:executing-plans 在当前会话逐项实施；用户已要求“直接做”，不再逐项确认。

**Goal:** 增加一键购买、一键只读校验、资源间隔，并继续使用第三方链接与资源映射两个文件。

**Architecture:** 复用现有批次调度、论坛购买确认与网盘只读清单接口。购买确认前持久化唯一操作身份，刷新后只提取；校验结果独立于转存状态。间隔与结果存储在现有批次数据库，文本文件仍为原格式追加。

**Tech Stack:** 原生 JavaScript、Chrome/Edge MV3、IndexedDB、现有 Puppeteer 测试；不增加第三方依赖。

**Spec:** 本轮用户需求及已同意的默认方案：购买不自动转存、默认间隔 5 秒可调、仅校验不购买不转存、两个文件保留原记录格式。

## 全局约束

- 原项目原分支修改，不清理用户改动，不提交或推送。
- 中文说明与新增逻辑注释。使用模拟站点，不消耗真实积分、不操作真实网盘。
- 购买结果不明不得重试；已有转存回执不得因校验或修改备注丢失。
- 文件只追加；PikPak 本地暂存和磁力写第三方链接，其余网盘记录及云端确认项写资源映射。

## 重点验证

- 购买提交后导航/后台重启：保留身份，只恢复读取，不再扣费。
- 已完成/部分转存资源再次校验：不重置分段或保存结果。
- 不同资源间隔跨暂停与恢复：持久期限仍然有效。
- 购买确认被伪造、标签移动或页面改变：拒绝提交。
- 文件授权丢失或追加结果不明：不能重复写入或误报成功。

### Task 1: 独立校验与资源间隔

**Files:** batch/model.js、batch/runner.js、batch/router.js、background.js；tests/batch-runner.test.js、tests/batch-model.test.js。

**Interfaces:** start(id, {mode:'validate'})；settings.delaySeconds（0–300，默认 5）；row.validation={runId,status,message,checkedAt}；batch.nextResourceAt/lastResourceId。

- [x] 先加行为测试：本地/已完成项校验无写入，分段不变；两个不同资源必须跨过设定期限才执行。
- [x] 运行 `node --test tests/batch-runner.test.js tests/batch-model.test.js`，确认新行为失败。
- [x] 实现独立只读校验、参数校验、持久节流与计时唤醒；已有一分钟 alarm 作重建后补偿。
- [x] 同一命令通过，记录结果，不提交。

### Task 2: 逐页购买及防重复提交

**Files:** lib/purchase.js、content/content.js、batch/tab-scanner.js、batch/runner.js、batch/router.js、batch/model.js；tests/batch-router.test.js、tests/batch-runner.test.js、tests/chrome/batch-purchase.test.js。

**Interfaces:** start(id,{mode:'purchase'})；page.purchase={token,state}；batch.purchaseCheckpoint / batch.purchaseResult 仅接受绑定来源标签；scanner.purchaseTab(page, options)。

- [x] 先加购买检查点授权、重复确认拒绝、重建后不重购，以及模拟购买刷新提取测试。
- [x] 运行新增测试，确认因缺少购买行为失败。
- [x] 复用单页购买逻辑，确认前等待后台持久化；完成后重新提取，余额/登录/未知结果停下本轮购买。
- [x] 运行购买、路由、调度测试通过，记录结果，不提交。

### Task 3: 控制台与两个文件

**Files:** batch/manager.html、batch/manager.js、batch/file-writer.js、batch/router.js、docs/batch-workspace.md；tests/batch-file-writer.test.js、tests/chrome/batch-manager.test.js。

**Interfaces:** 购买按钮有积分确认；校验按钮无写入；间隔输入应用至批次；recordLine(row) 按目标文件保留原格式。

- [x] 新增文件分流/格式/云端已确认项和按钮只读行为测试，运行并观察失败。
- [x] 添加按钮、间隔配置、逐项校验/购买结果，选择/新建原两类文件；更新中文使用说明。
- [x] 运行相关测试和 `npm test`，一轮定向复核重要风险，修复后验证。
- [x] 清理本任务临时浏览器/服务，说明重新加载扩展及测试边界。
