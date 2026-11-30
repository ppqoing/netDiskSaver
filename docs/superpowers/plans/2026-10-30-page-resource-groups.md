# 网页资源分组实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 网页级共用信息、链接级增删改和可见状态，以及明确的批次删除入口。
**Architecture:** 保留 resources 的全批次去重与转存状态，新增 groups 作为来源网页的共用信息；旧批次在读取时兼容补齐。管理页按组分页并调用原子业务接口。
**Tech Stack:** 现有 JavaScript ES modules、Chrome MV3、IndexedDB、Node test、Puppeteer；无新依赖。
**Spec:** docs/superpowers/specs/2026-10-30-page-resource-groups-design.md

## Global Constraints

- 在当前分支原地修改；保留已有未提交工作，不提交、不推送。
- 不变更两个文本文件格式，不触碰真实购买、网盘转存或用户已有文件。
- 中文注释；旧记录的提交参数、未知结果和已写文件不可重置。
- 用户要求直接实施，计划与设计作为执行记录，不再追加审批轮次。

## Review Focus

- 同标题不同 URL、同 URL 多标签不能错误合并或拆组。
- 跨网页同分享只执行一次，编辑/删除不能丢失其他来源。
- 重扫不能恢复手动移除项、覆盖共用编辑，修改密码必须清除旧校验和大小。
- 已提交/文件写入中的组不能被编辑或删除绕过安全保护。
- 删除历史批次不能误删当前批次；浮窗与草稿保持正常。

### Task 1: 分组模型与业务接口

**Files:** batch/model.js、batch/resource-groups.js、batch/store.js、batch/router.js、tests/batch-groups.test.js、tests/batch-router.test.js。
**Interfaces:** normalizeBatch(batch)、groupResources(batch, groupId)、editGroup(batch,id,patch,version)、addResource(batch,groupId,patch,version)、removeResource(batch,id,version,groupId)。全部返回新快照；组与资源分别版本化。组删除键持久化，重复来源只移除当前组关联。

- [x] 编写行为测试：同页两链接共享目录；同名不同页分组；跨页去重可见；共用编辑保留行密码/方式；增删重扫；旧批次不改已提交参数；版本冲突与在途保护。
- [x] 运行 `node --test tests/batch-groups.test.js`，预期新增功能断言失败。
- [x] 实现模型兼容与增删改接口、路由身份和暂停保护；删除接口要求明确确认，并在串行存储队列中再次检查最新状态。
- [x] 运行分组、模型、路由、存储单元测试，预期全通过。

### Task 2: 分组控制台与删除入口

**Files:** batch/manager.js、batch/manager.html、batch/manager.css、tests/chrome/batch-groups.test.js、已有 manager/pip 测试。
**Interfaces:** batch.groupEdit、batch.resourceAdd、batch.resourceRemove；batch.delete 使用 confirmDelete=true。共用草稿用 group:<id> 键，链接草稿仍用资源 ID；每页 20 组。

- [x] 编写隔离浏览器行为测试：建立批次并扫描、共用字段保存、链接新增/编辑/移除与持久化、状态/大小在对应行、同名组分离；取消删除不变，确认仅删除所选历史批次。
- [x] 执行新浏览器测试，预期界面功能缺失失败。
- [x] 实现来源卡片、紧凑链接行、独立组/行草稿、显式历史删除，保留浮窗节点与已有入口。
- [x] 更新原管理页/浮窗测试的操作位置，运行新旧管理页与浮窗浏览器测试，预期全通过。

### Task 3: 验证、说明与交付

**Files:** docs/batch-workspace.md、README.md；本计划及对应执行记录。
- [x] 更新中文使用说明，说明去重来源、共用字段、保护状态、删除范围。
- [x] 执行 `npm test`，预期全部通过；核对测试进程及端口退出。
- [x] 进行一次聚焦复核（不反复审查），严重问题补回归后修复；记录结果。
- [x] 交付当前源码修改及重新加载扩展说明，不自动提交或发布。
