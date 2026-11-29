# 文件记录与重试实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. 按任务逐项执行，保留原项目未提交修改。

**Goal:** 资源映射覆盖所有已保存链接，本地保存额外写第三方文件，逐链接显示文件状态并支持安全补写。

**Architecture:** 独立文件状态模块统一格式、旧数据迁移和状态汇总；宿主管理页负责追加，后台租约持久化检查点，分组视图显示结果。

**Tech Stack:** 现有 JavaScript ES modules、IndexedDB、File System Access API、Node 测试和 Puppeteer。

**Spec:** `docs/superpowers/specs/2026-10-31-file-record-status-design.md`

## Global Constraints

- 不创建分支、不增加依赖、不提交发布；保留未提交修改。
- 不操作真实资源或用户文件；保留文本格式和追加方式。
- 已成功文件不重复写，未知云端操作不重放。

## Review Focus

- 单文件未授权不能阻塞另一文件成功；任务 1 测试独立状态。
- 旧 PikPak 与旧百度本地记录应各自补齐缺失文件；任务 1 测试迁移。
- close 成功但响应丢失，重试不能重复追加；任务 1 测试核对原文本。
- 两个宿主和后台重启不能丢失写入检查点；任务 1 保留租约测试并覆盖恢复。
- 手动补写不得写入其他链接或发起网盘请求；任务 2 浏览器行为验证。

### 任务 1：文件状态与写入

文件：新增 `batch/file-records.js`，修改 `batch/file-writer.js`、`batch/router.js`、`batch/model.js`、`batch/activity-log.js`，测试 `tests/batch-file-writer.test.js`、`tests/batch-router.test.js`。

接口：`requiredFileKinds(row)` 决定目标；`normalizeFileWrites(row)` 迁移旧状态；`syncFileStatus(row)` 汇总兼容状态；`recordLine(row, kind)` 保留原格式；写入器增加 `retry(batchId, resourceId)`。

- [x] 先写失败测试：本地双写、云端仅映射、部分成功、历史迁移、未知结果核对、逐项重试和恢复。
- [x] 运行测试确认预期失败；初次夹具缺少 size 已纠正，旧单文件规则另由 red-routing-proof.log 验证。
- [x] 实现文件独立状态、稳定文本检查点和仅补缺失的重试。
- [x] 重跑上述测试确认通过，另覆盖关闭/刷新宿主后的恢复和活跃宿主互斥。

### 任务 2：链接旁状态与按钮

文件：修改 `batch/group-view.js`、`batch/manager.js`、`batch/manager.html`、`docs/batch-workspace.md`，新增 `tests/chrome/file-records.test.js`。

- [x] 真实隔离浏览器验证状态显示、刷新后保留以及单条重试，使用浏览器私有临时文件，不操作用户文件。
- [x] 加入每个目标文件的状态、原因和手动保存按钮，复用任务 1 接口。
- [x] 运行 `npm test`：162 个单元测试 + 29 个浏览器测试全部通过；本任务临时进程已核对清理，测试端口和配置目录无残留。
