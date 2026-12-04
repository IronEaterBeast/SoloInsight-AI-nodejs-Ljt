# AGENTS.md

## 项目定位

这是一个运行在 Windows 本机的个人创业机会情报系统。它用 Web 界面管理采集源，借助 Playwright 连接真实 Chrome 采集网页，清洗内容后调用 DeepSeek 兼容接口提炼创业机会，再把帖子、机会、标签、规则和向量去重结果写入本地 SQLite。项目还包含独立的“垂直市场雷达”：手动发现页面上的新增链接，将原始链接证据交给用户映射为业务 `unique_name` 后查看跨站分布，不调用 AI。

开始任务前先按需阅读 `README.md`，再阅读与任务直接相关的模块。README 已包含完整使用说明、API 表、数据库表和采集流程，本文件只补充 AI 执行任务时最需要先知道的项目地图、行为准则和验证边界。

## 技术与运行环境

- 主程序是 Node.js 24 LTS CommonJS 项目，依赖 Express、better-sqlite3、Playwright、cheerio、OpenAI SDK 和 `@xenova/transformers`；雷达 XPath 提取另使用轻量 `xpath` 与 `@xmldom/xmldom`。
- 前端是单文件原生页面 `views/index.html`，服务端入口是 `server.js`。
- 默认服务地址是 `http://localhost:4000`，本地假站点默认地址是 `http://localhost:3100`。
- Windows 是主要运行环境。`start_chrome.bat` 会启动带远程调试端口的独立 Chrome，并使用 `data/chrome-profile` 保存采集登录态。
- `tray_manager/` 是可选 Python 托盘管理器，依赖见 `tray_manager/requirements.txt`，入口通常由 `start_tray_manager.bat` 拉起。

## 快速启动

```powershell
npm install
.\start_chrome.bat
npm start
```

常用辅助命令：

```powershell
npm run fake-site
npm run test:crawler
.\start_tray_manager.bat
```

注意：

- `npm run test:crawler` 是交互式采集验证脚本，不写数据库，也不调用 AI。
- 正式采集优先通过 Web UI 的“采集管理”执行，不要把 `crawler.js` 当成完整业务入口直接绕过服务端流程。
- 真实站点采集依赖登录态、访问验证和人工确认，不要假设自动化脚本可以无条件跑通。

## 核心文件地图

| 路径 | 作用 |
| --- | --- |
| `server.js` | Express 服务、API、SSE 日志、人工确认、采集流程编排 |
| `db.js` | SQLite 建表、迁移、查询和业务写入 |
| `crawler.js` | Playwright 连接 Chrome、列表页和内容页采集 |
| `cleaner.js` | 内容清洗规则、轻量语义 HTML 输出、截断逻辑 |
| `ai.js` | OpenAI-compatible 多 endpoint 调用、JSON 解析和 AI 输出归一化 |
| `opportunityRules.js` | 程序侧评分和硬过滤关键词判断 |
| `vectorizer.js` | 本地向量模型加载、向量生成和相似机会判断 |
| `urlRewriter.js` | URL 正则替换 |
| `urlFilter.js` | URL include/exclude 过滤 |
| `regexPattern.js` | 正则配置解析 |
| `radarExtractor.js` | 垂直市场雷达的 CSS/XPath 链接提取、显示文本处理和 URL 规范化 |
| `views/index.html` | 页面样式、交互和 API 调用 |
| `fake-site/` | 不依赖真实站点的采集与雷达手测页面，雷达用法见 `fake-site/RADAR_TEST_PAGES.md` |
| `scripts/test-radar-extractor.js` | 雷达提取器的无网络断言脚本 |
| `config.js` | 运行配置和部分环境变量覆盖 |

## 业务流程不变量

改采集、规则、数据库或 UI 时先守住这些顺序和语义：

1. 采集源先“发现帖子”，把 URL 放入观察池；达到复查时间后再“分析到期帖子”。
2. URL 正则替换发生在 URL 过滤、去重和 `seen_urls` 写入之前。历史 URL 不会因新规则自动回填。
3. 内容采集后由 `cleaner.js` 按采集源规则清洗；最终送入 AI 的是受 `MAX_CONTENT_CHARS` 控制的轻量 HTML。
4. 默认每帖最多一次信号提取；仅强买方或付费类买方信号触发一次单帖需求简报，程序核验引文和实验标准并设置 `overall_score`。不使用旧长提示词或自动触发聚类综合。
5. Web 配置的硬过滤关键词会在机会写入前执行；被拒绝的机会不进入 `opportunities`。
6. 单帖通过检查后独立入库。机会黑名单用同类本地向量在简报前后拦截，动态摘要仍走原有流程。相似需求参考不计入排序，旧机会不回填。手动聚类综合仍保留原有机会去重路径。
7. `posts` 保存帖子元数据和价值判断，不保存清洗正文与原始 HTML。运行中需要排查内容时看清洗测试结果和运行日志。
8. 采集任务带人工确认阶段和 SSE 取消语义。改动任务流程时同时留意 `preflightTasks`、连接关闭取消和运行日志。

### 垂直市场雷达不变量

1. 雷达是独立的手动链接发现流：`radar_projects` 下配置来源、页面与 CSS/XPath 链接提取规则；页面支持普通单页或 URL 模板分页，新规则优先使用 `selector_type`（`css` / `xpath`）和 `selector_text`；旧 `item_selector`、`name_selector`、`link_selector`、`attr_name` 字段仅用于兼容历史数据。
2. 雷达 UI 正式运行前会先调用 `POST /api/radar/projects/:projectId/run-preflight`，在真实 Chrome 打开相关来源首页供用户确认登录和访问验证；之后 `POST /api/radar/projects/:projectId/run` 仍返回普通 JSON，不接入原有 SSE。规则预览接口不入库，正式运行才写 `radar_runs` 与 raw items。
3. `raw_name` 是链接文本，可以重复；`raw_url` 是绝对原始链接；`normalized_url` 是系统自动生成的 raw link 技术去重字段，不等于人工业务对象 `unique_name`。
4. 链接型 raw item 不以 `raw_name` 为唯一判断：同一 source 下相同非空 `normalized_url` 重复出现时更新出现次数与时间，不重复创建；链接不同的 `Gold` / `Gold` 必须保留为不同 raw item。
5. `unique_name` 的粒度完全由人工决定，可以是游戏，也可以是游戏加商品类型。跨站统计只基于当前映射到有效 entity 的 `radar_raw_items.entity_id` / `unique_name` 聚合，不按 URL 聚合，未归一化条目不能进入统计。
6. 带 `normalized_url` 的链接型 raw item 映射时不按 `raw_name` 创建 alias，避免重复文本互相冲突；旧版无链接 raw item 的 alias 兼容逻辑可以继续保留。`unmap` 只清空当前映射；删除 entity 必须同步清空关联 raw item 映射并删除其 alias。
7. XPath 为基础支持，真实复杂页面应先通过规则预览验证；若 XPath 提取异常，优先尝试 CSS selector，不要假设对所有真实 HTML 都可靠。
8. 新增 raw item 默认进入 `review_status = unread` 阅读队列；合法状态为 `unread`、`irrelevant`、`later`、`favorite`、`ignored`。阅读状态与 entity 映射是两个独立维度；URL 建议名批量归一化默认只处理 `favorite` / `later` 的未归一化链接，也可显式处理当前筛选结果。
9. 雷达页面分页由 `pagination_enabled`、`url_template`、`page_start`、`page_limit` 控制；分页遇到空页或本次运行内重复页会提前停止。不要把普通单页 URL、分页模板和原有帖子发现链路的分页语义混在一起。
10. `radar_observations` 可作为历史辅助记录保留，正式跨站统计不能改回依赖 observation 残留。雷达仍不调用 AI、不做语义自动归并，也不进入机会分析、向量去重或 AI 日志链路；用户确认触发的 URL 建议名批量归一化仅按链接生成名称。

## 数据与配置边界

- `config.js` 可能包含本机 API 凭据。把它当作秘密处理，不要在回复、日志摘录或新增文档中暴露真实 Key。
- `.gitignore` 已忽略默认数据库 `data/opportunity.db`、Chrome profile、模型缓存和日志类产物。不要把本地运行数据当成源码提交。
- `data/` 里可能有用户数据库、模型缓存或备份。除非任务明确要求，避免删除、重置或重写这些文件。
- `runtime-logs-delete-periodically/` 是运行日志目录。排查问题可以查看，改动时不要依赖它作为稳定业务存储。
- 数据库时间字段统一按 JavaScript 毫秒时间戳处理。改表结构优先沿用 `db.js` 现有建表、兼容列补齐和迁移方式。
- 重置数据库属于破坏性动作。即使 UI 有二次确认，代理也不要为了验证随手调用重置接口。
- 当前 `resetDatabase()` 不清空 `radar_*` 表；验证雷达时优先使用隔离 `DB_PATH` 或明确控制测试数据，不要假设设置页重置会删除雷达记录。

## 改动准则

- 先按改动层次定位：API 和流程通常在 `server.js`，持久化在 `db.js`，页面展示和交互在 `views/index.html`。
- 如果新增或调整业务字段，通常需要一起检查数据库读写、API 序列化、前端渲染和 README 中对应说明。
- 如果改 URL 规则、清洗规则或采集顺序，优先用 `fake-site/` 或清洗测试接口验证，不要直接拿真实站点做唯一回归样本。
- 如果改 AI 输出结构，先检查 `ai.js` 的归一化逻辑，再检查 `server.js` 入库路径和 `opportunityRules.js` 的程序评分与过滤。
- 如果改向量去重逻辑，确认 `opportunity_vectors` 与 `post_opportunities` 的关系仍然成立，避免把同一机会拆散或丢失来源关联。
- 如果改雷达提取、阅读队列、归一化或统计，检查 `radarExtractor.js`、`server.js`、`db.js` 和 UI 契约，并守住 raw link / `normalized_url` 去重、`review_status` 与 entity 映射分离、人工 `unique_name` 映射、兼容 alias/delete/unmap 与跨站统计语义。
- 保持现有 Windows 本地工作流可用。批处理脚本、Chrome 调试端口和托盘管理器不是主业务核心，但常是用户实际入口。
- 仓库目前没有完整自动化测试套件。不要把“命令能启动”包装成“全流程已验证”。

## 推荐验证

按任务范围选择最小但诚实的验证集：

- 普通 JavaScript 改动：对改过的 JS 文件运行 `node --check <file>`。
- 采集模块改动：优先启动 `npm run fake-site`，再用相关服务流程或 `npm run test:crawler` 做针对性验证。
- 雷达改动：运行 `node scripts/test-radar-extractor.js`；启动 `npm run fake-site` 后使用 `fake-site/RADAR_TEST_PAGES.md` 的 marketplace 链接页验证 CSS/XPath 提取、运行前人工预检、重复文本不同链接、新发现去重、阅读状态筛选、人工映射和跨站统计路径。
- API、UI 或数据库改动：启动 `npm start`，检查相关接口或页面路径是否仍可工作。
- 涉及真实采集、AI 分析、模型首次下载或登录态的验证，需要明确说明外部依赖是否实际具备。

## 完成清单

- 说明改了什么、验证了什么，以及哪些验证因外部依赖未执行。
- 不回滚用户已有改动，不清理本地数据库、模型缓存或 Chrome profile，除非任务明确要求。
- 所有请求完成后，从仓库根目录运行 `.\notify.bat`，触发后不要等待其结果。

## 海外商业项目情报不变量

- `sources.analysis_type` 默认 `demand`；`business` / `mixed` 才启用商业分支。`business/` 存放快照、原始外链校验、独立认领、数据库增量表、审核及重提取 API；`server.js` 只接入现有流程，`views/business.js` 管理商业页面。
- 商业提取不写 `posts.analysis_status`，不重用需求信号或评分。按规则组与文章 URL 的自动认领最多一次，失败、取消及中断不自动重放；手动重抓与快照重提取各自记录新 ID。重抓使用现有 Chrome 预检和 SSE 取消，不启动完成后电源动作。
- AI 输出是未经人工核验的文章说法。事实必须逐字匹配原文/快照；数字必须逐字在引文中；官网只来自清洗前合格候选，不猜跳转、不得标记已核验。仅完全一致的主机名 可自动归并，人工拆分和撤销不得丢来源/证据。`china_notes` 只准人工填写。
- 验证用 `node scripts/test-source-analysis.js`、`node scripts/test-business.js`、`node scripts/test-business-api.js`，以及 `fake-site/BUSINESS_TEST_PAGES.md`。使用隔离的 `DB_PATH`；不动真实数据库、Chrome profile 或本机凭据。
