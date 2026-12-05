# 商业情报 fake-site 验收

1. 运行 `npm run fake-site`。服务用临时数据库（不要重置本机库）：在启动服务的 PowerShell 设置 `$env:DB_PATH = Join-Path $env:TEMP ("solo-business-" + [guid]::NewGuid() + ".db")`，再运行 `npm start`。采集仍需已启动的调试 Chrome；AI 需要在设置中选中可用端点。离线测试使用替身，不发送任何文章到真实 AI。
2. 在「采集管理」建规则组，入口 `http://localhost:3100/business/index.html`，URL include 为 `/business/(launch|interview|roundup)\.html$`（正则），发现和分析上限都设至少 3，复查小时设为 0。选「商业情报」，先发现，再分析；两步各按正常人工预检确认。若规则组有自定义清洗，须保留正文段落。
3. 打开「商业情报」。`launch.html` 的 `$19` 和 `120 users`、`interview.html` 的 `$2,400` 应带逐字引文。前两页明确标示同一个官网候选，应聚合为一个项目，两条来源提及分别可见；`roundup.html` 的通用外链与 GitHub 不是官网，应单列为疑似重复，且不能添加收入数字。模型漏提时记录属于抽查质量问题，不能用人工臆填来通过验收。
4. 收藏、忽略、修改名称并填写 `china_notes`；筛选列表检查状态。打开证据对应提取记录，检查清洗快照、来源 URL、候选链接；标记一条证据错误并确认原引文仍在。合并两个同名项目后撤销，检查来源和审核标记恢复；另试勾选一条来源拆出新项目。
5. 再次分析相同规则组，旧商业文章不重放；可从提取记录对话框重提取清洗快照，核对新增提取 ID、有父记录、没有重新导航。使用另一空的隔离数据库选「两者并行」可检查文章同时进入需求链路和商业链路；选默认「需求挖掘」时不得创建商业记录。
6. 按 README 中的 API 操作重抓 `http://localhost:3100/business/launch.html`。先取消预检并检查没有新增记录，再继续并检查 `kind=recrawl`。分析中断开 SSE 后，不应留下 `running` 记录；若已认领，状态应为 `canceled` 或已完成，不会触发自动重试。

离线：`node scripts/test-source-analysis.js`、`node scripts/test-business.js`、`node scripts/test-business-api.js`。最后一项需本机 Chrome（无头模式、隔离测试配置），但不需真实 Chrome 登录态或 AI 凭据。

## Chrome 翻译验收（需要有界面）

用非敏感测试数据，在 Chrome 打开商业情报列表。确认项目简述、来源标题和详情引文保留英文，筛选与状态等界面文字为中文。用右键菜单或地址栏的翻译入口尝试整页翻译为简体中文；观察简述是否实际变成中文，不只看翻译提示。若未翻译，选中整句英文后右键尝试翻译所选文字；还可点击来源标题，在独立英文来源页使用 Chrome 整页翻译。无头 Chrome 的 DOM 测试只验证 `lang="en"` 标注，不验证 Chrome 原生翻译功能。
