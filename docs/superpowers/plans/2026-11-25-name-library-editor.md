# 资源名库编辑页面实施计划

**目标：** 在综合工作台直接维护自动匹配使用的名称库，不必手改配置 JSON。

**实现：** 使用现有原生扩展页面、名称配置与同源锁；不新增权限、依赖、分支或第二份名称库。沿用[名称与匹配规则](../specs/2026-11-25-resource-library-and-validation-design.md)，不改变历史批次或移动文件。

- [x] 在 `tests/name-library-editor.test.js` 先验证逐条增改删、规范化冲突、过期编辑和后台新增不丢失，再给 `workbench/resource-config.js` 增加 `editName({action, original, value})`。只读写资源名这个键。
- [x] 在 `tests/chrome/name-library-editor.test.js` 先验证工作台与设置入口、搜索、取消和确认、实时更新，再实现 `workbench/name-library.html` 及其脚本，接入现有工作台。切换分区不重载批次，暂不一次渲染整库。
- [x] 实测编辑后的名字进入配置备份和新扫描，验证旧批次不变。运行现有回归，校验打包文件并更新既定部署目录，保留备份。

验证：611 项单元测试、99 项隔离浏览器测试通过；对解压发布包的 4 项操作验收通过。部署后 105 个运行文件与发布包逐个一致。
