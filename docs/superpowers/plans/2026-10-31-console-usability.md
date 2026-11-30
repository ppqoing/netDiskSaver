# 批量控制台易用性实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans inline. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 自动保存不阻塞开始，并交付删组、复用标签、迅雷本地选项、整页列表及可诊断日志。

**Architecture:** 继续使用现有后台串行更新。自动保存独立协调队列与版本冲突；日志在状态写入边界生成，管理页仅展示和补充操作失败。

**Tech Stack:** 原生 JavaScript、Chrome 扩展 MV3、IndexedDB、node:test、已有 Puppeteer Core。

**Spec:** `docs/superpowers/specs/2026-10-31-console-usability-design.md`

## Global Constraints

- 当前项目直接修改，不新建分支、不提交、不推送；保留其他改动。
- 中文文档与必要代码注释；无新依赖；只用隔离测试，不使用真实账号。
- 日志最多 1000 条，不包含密码、登录令牌或 Cookie。
- 自动保存 500 毫秒合并；真正冲突保留输入，不覆盖。

## Review Focus

- 保存请求未结束时继续输入，后续值不得被旧响应丢弃（任务 2）。
- 组编辑推进行版本时，行的不同字段编辑仍可安全保存（任务 2）。
- 删掉首个来源但另一组仍引用已保存链接，不得改变实际目录/回执（任务 1）。
- 原标签被关闭或导航而其他窗口存在休眠副本，不能重复开标签（任务 1）。
- 后台错误含 URL 密码参数时日志仍须脱敏（任务 3）。

### Task 1: 分组删除、标签复用和迅雷规则

**Files:** `batch/resource-groups.js`, `batch/model.js`, `batch/router.js`, `batch/store.js`; `tests/batch-groups.test.js`, `tests/batch-router.test.js`。

**Interfaces:** `removeGroup(batch, groupId, expectedVersion)`；路由 `batch.groupRemove` 必须 `confirmDelete:true`；`settings.xunleiLocal` 默认 true；编辑响应返回最新 `batch` 给自动保存。

- [ ] 新增行为测试：删组后不复活/重复来源保留/运行中拒绝；休眠标签复用与没有匹配时新建；迅雷开关只影响未执行且未显式选择项。
- [ ] 运行 `node --test tests/batch-groups.test.js tests/batch-router.test.js`，确认新增行为失败。
- [ ] 最小实现上述接口和规则，删除最后来源时同步删除其本机记录。
- [ ] 重跑同一命令，要求全部通过。

### Task 2: 自动保存与整页控件

**Files:** 新增 `batch/autosave.js`；修改 `batch/manager.js`, `batch/group-view.js`, `batch/manager.html`, `batch/manager.css`；测试 `tests/batch-autosave.test.js`, `tests/chrome/console-usability.test.js`。

**Interfaces:** `createAutosave({drafts,getBatch,sendCommand,onSaved,onState,onError,delay})` 返回 `edit(key,field,value,base)`, `flush()`, `discard(key)`, `reset()`, `dispose()`, `state(key)`；key 为 `group:<id>`、资源 id、`settings`，新增框单独保留。

- [ ] 测试保存进行中继续输入、同字段冲突、不同字段合并、组/链接同时编辑、无效链接阻止开始并明确错误。
- [ ] 执行单元及新浏览器用例，观察缺失功能失败。
- [ ] 实现自动保存协调器，移除手动保存入口；操作前 flush；空新增框不阻塞；取消分页；接入删组与迅雷控件。
- [ ] 更新既有浏览器用例，改为等待持久化结果；执行相关测试，要求全部通过。

### Task 3: 日志与交付验证

**Files:** 新增 `batch/activity-log.js`；修改 `batch/store.js`, `batch/router.js`, `batch/manager.js`, `batch/manager.html`, `batch/manager.css`, `docs/batch-workspace.md`；新增 `tests/batch-log.test.js`。

**Interfaces:** `appendLog(batch, entry)`, `recordChanges(before, next)`；日志条目 `{id,at,level,stage,message,pageId,resourceId}`；路由 `batch.log` 仅管理页可用。

- [ ] 测试阶段结果、失败位置、1000 条上限及密码脱敏，再观察失败。
- [ ] 实现日志持久化及展示/复制，更新中文使用说明。
- [ ] 完整 `npm test` 要求通过；一次轻量独立审查，仅处理重要问题。
- [ ] 核对临时进程、端口、配置目录清理；交付源码，说明刷新方式。
