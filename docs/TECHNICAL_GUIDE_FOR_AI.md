# SoloInsight AI 技术说明与功能扩展指南

> 用途：将本项目交给另一个 AI 或开发者研究新增功能时，先提供本文档，再按需要提供相关源码。
> 基准：本文基于当前仓库实现整理，代码事实优先于早期说明或界面文案。
> 安全边界：不要向外部 AI、日志或文档发送 `config.js` 中的实际 API Key、本地数据库、Chrome 登录 profile 或运行日志原文。

## 1. 项目目标

这是一个运行在 Windows 本机的个人创业机会情报系统。用户在 Web UI 管理网页采集源，系统连接已经登录的真实 Chrome 浏览器采集页面，将帖子正文清洗成轻量 HTML 后送给 OpenAI-compatible AI 接口分析，再通过本地规则、评分和向量相似度去重形成可查看、可标记的机会库。系统另有独立的“垂直市场雷达”流程，用于从列表或 marketplace 页面发现新增链接、保留原始链接证据，再由用户人工定义 `unique_name` 并统计跨站分布；该流程当前不调用 AI。

系统解决的不是通用爬虫问题，而是以下闭环：

1. 发现候选帖子 URL，并先进入观察池。
2. 在复查延迟到期后采集正文，避免发现即分析。
3. 让 AI 提炼最多 3 个可能的创业方向。
4. 由程序重新评分、执行硬过滤并合并相似机会。
5. 保存来源关系和人工标签，为后续筛选与迭代提供数据。

当前工作流以人工触发为主，没有定时调度。真实站点访问依赖用户的 Chrome 登录态、访问验证和人工确认。

## 2. 技术栈与运行拓扑

### 2.1 技术栈

| 层次 | 技术 |
| --- | --- |
| 服务端 | Node.js 18+、CommonJS、Express |
| 前端 | 单文件原生 HTML/CSS/JavaScript：`views/index.html` |
| 持久化 | SQLite、`better-sqlite3` |
| 网页采集 | Playwright，通过 CDP 连接外部 Chrome |
| 正文与雷达提取 | `cheerio`；雷达 XPath 路径另使用轻量 `xpath` 与 `@xmldom/xmldom` |
| AI 调用 | `openai` SDK，兼容多 endpoint |
| 相似度去重 | `@xenova/transformers` 本地 embedding 模型 |

### 2.2 进程关系

```text
浏览器访问 Web UI (:4000)
        |
        v
Express 服务 server.js
   |        |                  |
   |        |                  +--> OpenAI-compatible endpoints
   |        |                       (AI 分析/检测)
   |        |
   |        +--> SQLite data/opportunity.db
   |
   +--> Playwright connectOverCDP (:9222)
             |
             v
       用户真实 Chrome
       (已有登录态/人工验证)

可选测试进程：fake-site-server (:3100)
```

### 2.3 常用启动命令

```powershell
npm install
.\start_chrome.bat
npm start

# 无真实网站依赖的采集页面
npm run fake-site

# 交互式采集模块验证，不写数据库、不调用 AI
npm run test:crawler

# 雷达提取器纯函数验证，不写数据库
node scripts/test-radar-extractor.js
```

默认服务端口为 `4000`；Chrome 调试端口地址默认是 `http://localhost:9222`；本地假站点默认是 `http://localhost:3100`。

## 3. 代码地图与责任边界

| 文件 | 核心责任 | 修改时通常需要同步检查 |
| --- | --- | --- |
| `server.js` | Express API、SSE、人工确认、采集/分析编排、手动机会写入 | `db.js`、前端、README |
| `db.js` | 建表、兼容迁移、查询、业务写入和统计 | API 返回字段、UI 渲染 |
| `crawler.js` | CDP 连接 Chrome，列表页/正文页采集与分页识别 | 真实浏览器与 fake-site 验证 |
| `cleaner.js` | 清洗规则执行、轻量 HTML、截断、清洗调试步骤 | AI 输入长度与清洗测试 UI |
| `ai.js` | endpoint 选择、调用、响应解析、结构归一化、格式检测 | 入库字段、统计、评分过滤 |
| `opportunityRules.js` | 程序侧总分计算、硬过滤关键词匹配 | 机会展示与筛选语义 |
| `vectorizer.js` | 本地模型加载、embedding、余弦相似度匹配 | 合并策略和向量表 |
| `urlRewriter.js` | URL 正则替换、有效 URL 校验、替换后去重 | 发现链路和测试链路 |
| `urlFilter.js` | URL include/exclude 规则执行 | 发现链路和规则 UI |
| `regexPattern.js` | 支持普通正则字符串与 `/pattern/flags` 格式 | 所有 URL 规则 |
| `radarExtractor.js` | 雷达 CSS/XPath 链接提取、显示文本处理与 `normalized_url` 规范化 | 雷达页面规则、raw link 去重与 raw item 写入 |
| `views/index.html` | 全部页面 UI、fetch/SSE 客户端逻辑、弹窗与渲染 | API 契约变化 |
| `config.js` | 运行配置与 endpoint 池 | 属于秘密文件，不应对外分享原文 |
| `fake-site/` | 离线回归用列表页、文章页及雷达手测页 | 采集/清洗/雷达改动验证 |
| `scripts/test-radar-extractor.js` | 雷达提取器本地断言脚本 | selector 与规范化逻辑 |
| `tray_manager/` | 可选 Python 本地托盘管理器 | 非主业务流程 |

设计新功能时，优先保持现有边界：流程协调放在 `server.js`，数据落库放在 `db.js`，独立业务算法留在独立模块，页面交互集中在 `views/index.html`。

## 4. 核心业务状态机

### 4.1 总体状态

```text
采集源 sources
   |
   | 用户触发“发现帖子”
   v
seen_urls(status='observing', discovered_at=当前毫秒时间戳)
   |
   | discovered_at + observation_delay_hours 到期
   | 用户触发“分析到期帖子”
   v
打开文章页 -> 清洗 -> AI 分析
   |
   +--> 获取失败/AI 失败：保持 observing，写 last_error，允许下次重试
   |
   +--> 无价值：seen_urls -> processed，不创建 post/opportunity
   |
   +--> 机会全被硬过滤：seen_urls -> processed，不创建 post/opportunity
   |
   +--> 至少一个通过过滤的机会：
           posts + post_opportunities + opportunities/复用已有机会
           seen_urls -> processed，并写 post_id
```

### 4.2 发现帖子链路

正式执行入口在 `server.js` 的 `discoverSourcePosts()`：

```text
入口 URL
 -> crawler.crawlListPages(..., listPageLimit=1)
 -> 提取页面链接
 -> rewriteUrls()                  URL 替换并按替换后地址去重
 -> filterUrls()                   include/exclude 过滤
 -> 排除 seen_urls/posts 已存在 URL
 -> 按 discover_page_limit 截取
 -> db.addObservedUrls()
 -> db.updateSourceDiscoveryTime()
```

不变量：

- URL 替换必须先于 URL 过滤和历史去重。
- 写入观察池的是替换后的规范 URL；规则改变不会自动回写历史 URL。
- 当前代码将 `discover_page_limit` 作为“本次最多新增候选 URL 数量”使用，虽然字段名包含 `page`。
- 当前正式发现实现固定只采集入口列表的 `1` 页；`crawler.js` 已具备分页能力，但服务端的正式发现链路没有用配置放开列表分页。

### 4.3 分析到期帖子链路

正式执行入口在 `server.js` 的 `analyzeDueSourcePosts()`：

```text
getDueObservedUrls(source, max_pages, observation_delay_hours)
 -> 打开文章页，失败则保留 observing 并记录 last_error
 -> cleaner.preprocess(rawContent, sourceId, MAX_CONTENT_CHARS)
 -> ai.analyzePost(...)，60 秒服务端超时并支持取消
 -> 写入 ai_request_logs
 -> 无价值 / 失败 / 有价值分流
 -> 对每个方向 calculateOpportunityScore()
 -> hardRejectOpportunity()
 -> 有通过方向时写 posts
 -> saveOpportunityWithVector()
      -> encode()
      -> findSimilarDirection(threshold)
      -> 自动机会：相似则复用已有 opportunity
      -> 新机会：写 opportunities 与 opportunity_vectors
 -> 写 post_opportunities 来源关系
 -> 标记 seen_urls processed
```

语义要点：

- `max_pages` 在当前模型中实际代表“每次分析的到期帖子上限”，不是列表分页数量。
- AI 的 `overall_score` 不可信任为最终结果，服务端会用程序公式覆盖。
- 无价值的帖子不会进入 `posts`；`posts` 因而主要表示产生了已接纳机会来源的帖子。
- AI 或文章采集失败不会把观察项标为完成，目的是允许再次重试。

### 4.4 人工确认与取消

采集相关 SSE 接口在真正执行前调用 `runPreflight()`：

- 发现任务打开采集源入口页。
- 分析任务打开每个源的第一个到期帖子页。
- 服务端发送 `paused_preflight` SSE 消息，UI 通过 `/api/preflight/:id/continue` 或 `/cancel` 恢复或取消任务。
- 在确认前不会写观察池、不会清洗内容、不会调用 AI。
- SSE 请求连接关闭会触发 `AbortController`，取消 AI 请求并关闭当前浏览器会话。

新增后台任务、批量任务或重试功能时，不能绕开这套取消语义，否则页面看似停止而后台仍可能继续入库或调用 AI。

### 4.5 垂直市场雷达链路

雷达不复用“发现帖子 -> 到期分析 -> AI 机会”的状态机。它当前的链路为：

```text
radar_projects
 -> radar_sources + radar_pages
 -> radar_extract_rules                               优先 selector_type + selector_text
 -> POST /api/radar/pages/:pageId/extract-test       预览链接及 normalized_url，不写入
 -> POST /api/radar/projects/:projectId/run-preflight 在真实 Chrome 打开来源首页供人工确认
 -> POST /api/radar/projects/:projectId/run           手动运行启用页面
 -> radar_runs + radar_raw_items                      按 raw link 身份保存/更新出现次数，新条目默认 unread
 -> 人工筛选 review_status，逐条 map 或按 URL 建议名批量 map 到 radar_entities(unique_name)
 -> radar_observations；无链接旧数据可继续使用 radar_entity_aliases
 -> 基于 radar_raw_items 当前 entity_id / unique_name 映射计算跨站分布
```

重要语义：

- 雷达监控的是页面链接新增，不是文本名称新增。`raw_name` 是链接显示文本，可以重复；`raw_url` 是绝对链接；`normalized_url` 是自动生成的技术去重字段，不是业务归一化名称。
- 页面支持普通单页或 URL 模板分页。分页配置由 `pagination_enabled`、`url_template`、`page_start`、`page_limit` 控制；测试和正式运行遇到空页，或当前分页链接全部已在本次前序分页出现时，会提前停止。
- 新规则优先使用 `selector_type = css | xpath` 与 `selector_text`。旧字段 `item_selector`、`name_selector`、`link_selector`、`attr_name` 仍保留，仅用于兼容历史规则。
- `radarExtractor.js` 对新规则提取选择器命中的链接并返回 `raw_name`、`raw_url`、`normalized_url`；同一次提取按 `normalized_url` 去重。基础 XPath 支持应通过“测试规则”先验证，复杂真实页面结果异常时优先改用 CSS selector。
- 正式运行只写入有可用 `normalized_url` 的链接项。同一 source 下相同 `normalized_url` 重复出现会更新 `last_seen_at`、`seen_count` 和本次 `run_id`，不会因所在 page 不同而新建 raw item；同名但链接不同的条目必须分别保留。
- 新 raw item 默认进入 `review_status = unread` 阅读队列；用户可改为 `irrelevant`、`later`、`favorite` 或 `ignored`。阅读状态与 entity 映射相互独立，默认批量 URL 建议名归一化仅处理 `favorite` / `later` 的未归一化链接，也支持对当前筛选结果显式执行。
- `unique_name` 完全由人工决定，可以按游戏或“游戏 + 商品类型”粒度建立，例如 `World of Warcraft`、`World of Warcraft Gold`、`World of Warcraft Accounts`、`Albion Online Silver` 或 `Path of Exile Boosting`。
- 带 `normalized_url` 的链接型 raw item 在 map 时不再按 `raw_name` 创建 alias，使多个 `Gold` 可以映射到不同 `unique_name`；旧版无链接 raw item 的 alias 兼容逻辑仍保留。
- URL 建议名批量归一化同样不读取或写入 alias，只按每条链接生成的建议名复用或新建 entity，避免相同显示文本将不同链接串并。
- 正式运行没有提取到可用链接时不写 raw item；选择器命中节点但没有 href 时会给出明确提示，并仍可区分普通无匹配与疑似登录/验证页面。
- 雷达 UI 在正式运行前调用独立 `run-preflight` 接口，通过真实 Chrome 打开相关来源首页并复用 `/api/preflight/:id/continue` 与 `/cancel` 完成人工确认。正式 `run` 接口仍是普通 JSON 请求，不接入采集管理的 SSE；取消只在正式请求真正中止或响应连接提前关闭时停止后续页面。
- `unmap` 将 `radar_raw_items.entity_id` 设为 `NULL`；旧版无链接条目的已有 alias 兼容记录可保留。删除 entity 会在同一操作中清空关联 raw item 映射并删除其 aliases。
- `radar_observations` 是可保留的历史辅助记录；正式跨站分布依赖 `radar_raw_items.entity_id` 与未删除 entity 的 `unique_name`，不是 URL，也不是 observation。
- 项目级清空采集数据会事务删除该项目的 runs、raw items、entities、aliases 与 observations，同时保留项目、来源、页面和提取规则配置。
- 雷达不调用 AI、不进行语义归并，也不进入机会分析、评分或向量去重流程。

## 5. 内容清洗契约

### 5.1 输入与输出

`crawler.crawlPostPage()` 从页面 `body` 取 `innerHTML`。`cleaner.preprocess()` 输出送给 AI 的轻量语义 HTML，而不是纯文本：

1. 读取当前采集源启用的清洗规则。
2. 如配置 `content_root`，只保留匹配到的正文区域；启用但无匹配将返回空内容。
3. 执行 `css_selector` 和 `keyword` 删除规则。
4. 删除脚本、样式、表单、导航、媒体等高噪音标签。
5. 删除元素属性，简化空壳结构与空白。
6. 依据 `MAX_CONTENT_CHARS` 截断，同时尽量保持 HTML 结构。

### 5.2 规则类型

| `rule_type` | 行为 |
| --- | --- |
| `content_root` | 包含规则，可配置多条 CSS selector，拼接所有命中的正文区域 |
| `css_selector` | 删除匹配元素 |
| `keyword` | 删除文本包含关键词的元素 |

`debugCleanHtml()` 用于测试接口，会返回原始内容、`content_root` 后、`css_selector` 后、`keyword` 后和最终截断结果。对清洗功能做改动时，应同时维持正式输出与调试步骤含义一致。

## 6. AI 分析、评分与相似度去重

### 6.1 Endpoint 路由

`ai.js` 只消费 `config.AI_ENDPOINTS` 配置池。每次正式分析随机选择一个有效 endpoint，并将下列归因信息写入日志和自动生成的机会：

| 字段 | 含义 |
| --- | --- |
| `ai_endpoint_index` | endpoint 在配置池中的下标 |
| `ai_base_url_host` | 只保留 host 的接口来源 |
| `ai_provider` | 提供方标签 |
| `ai_model` | 模型名称 |
| `ai_thinking_type` | `enabled` / `disabled` |

设置页可返回脱敏后的 endpoint 配置并做格式检测；检测请求以 `request_type='test'` 写入日志，不混入正式分析质量指标。

### 6.2 AI 输出合同

AI 应返回 JSON：

```json
{
  "is_valuable": true,
  "source_type": "forum",
  "directions": [
    {
      "title": "机会标题",
      "opportunity_type": "SaaS",
      "target_user": "付费用户",
      "pain_point": "痛点",
      "solution": "方案",
      "business_model": "收费方式",
      "traffic_channel": "线上获客路径",
      "required_skills": ["技能"],
      "market_stage": "early",
      "solo_score": 8,
      "sales_dependency": 2,
      "automation_potential": 8,
      "asset_potential": 8,
      "competition_risk": 4,
      "speed_to_money": 6,
      "risk_points": "风险",
      "next_validation_steps": ["验证动作"]
    }
  ]
}
```

无价值返回：

```json
{"is_valuable": false}
```

`parseJsonResponse()` 可容忍 markdown JSON 外壳和 JSON 前后的说明文字；`normalizeAnalysis()` 会限制数值范围、裁剪数组、过滤无标题方向。扩展 AI 字段时应同时修改：

1. `ai.js` 的请求格式与归一化。
2. `server.js` 的构造/传递逻辑。
3. `db.js` 建表、兼容列补齐、插入、查询和解析。
4. `views/index.html` 展示、录入或筛选。
5. `README.md` 和本文档的合同描述。

### 6.3 程序评分

`opportunityRules.js` 用以下公式生成最终 `overall_score`：

```text
solo_score              * 0.22
+ automation_potential  * 0.20
+ asset_potential       * 0.20
+ (10-sales_dependency) * 0.15
+ speed_to_money        * 0.13
+ (10-competition_risk) * 0.10
```

结果保留两位小数。新增评分维度或调整权重时，需决定旧数据是否重算；当前系统不会自动批量重算历史机会。

### 6.4 硬过滤

硬过滤规则来自 `hard_reject_rules`。启用的关键词按小写包含匹配下列机会文本字段：

```text
title, opportunity_type, target_user, pain_point, solution,
business_model, traffic_channel, risk_points
```

命中规则的 AI 方向不会写入 `opportunities`。硬过滤不是对帖子状态的失败处理：若一个帖子返回的全部方向均被拒绝，URL 仍会标记为 `processed`。

### 6.5 相似机会合并

`vectorizer.js` 首次需要下载并加载模型 `Xenova/paraphrase-multilingual-MiniLM-L12-v2`，缓存目录为 `data/models`。

向量文本由机会标题、摘要、类型、用户、痛点、方案、时机、商业模式和部分手动备注拼接后截到 8000 字符。自动生成机会在相似度大于等于 `SIMILARITY_THRESHOLD` 时复用已有 `opportunities.id`，但仍写新的 `post_opportunities` 关联。

手动新增机会是例外：

- 仍然计算向量并检测相似项。
- API 返回 `similarOpportunityId` 供 UI 提示。
- `allowMerge=false`，始终保存独立机会，避免用户长备注被自动合并丢失。

## 7. 数据库模型

所有业务时间字段采用 JavaScript 毫秒时间戳。`db.initDb()` 在服务启动时创建表并为旧数据库补列/迁移，不使用独立迁移框架。

### 7.1 主要表

| 表 | 作用 | 关键关系/约束 |
| --- | --- | --- |
| `app_metadata` | 迁移或应用元数据 | `key` 主键 |
| `sources` | 采集源和执行配置 | `url` 唯一；软删除字段 `deleted_at` |
| `url_rules` | URL include/exclude 规则 | 归属 `source_id` |
| `url_replace_rules` | URL 规范化替换规则 | 按创建顺序执行 |
| `content_clean_rules` | 内容清洗规则 | 归属 `source_id` |
| `seen_urls` | 观察池和历史 URL 状态 | `url` 主键；状态 `observing/processed` |
| `posts` | 已接纳来源帖子的元数据 | `url` 唯一；不保存正文 |
| `opportunities` | 机会主体与人工标记 | 支持 `system/manual` 来源 |
| `post_opportunities` | 来源帖子与机会的多对多关系 | 复合主键 |
| `opportunity_vectors` | 每个机会的 embedding | `opportunity_id` 唯一 |
| `hard_reject_rules` | 可配置硬过滤关键词 | 可启停 |
| `ai_request_logs` | AI 分析/检测追踪与统计 | `request_type` 区分正式与检测 |
| `radar_projects` | 雷达项目及对象类型 | 软删除字段 `deleted_at` |
| `radar_sources` | 项目内雷达来源 | 归属 `project_id`，可启停/软删除 |
| `radar_pages` | 来源内页面 URL 或分页模板 | 归属项目和来源，可启停/软删除；分页由 `pagination_enabled`、`url_template`、`page_start`、`page_limit` 控制 |
| `radar_extract_rules` | CSS/XPath 链接提取规则 | 优先使用 `selector_type`/`selector_text`；旧 item/name/link/attr 字段仅兼容历史数据 |
| `radar_runs` | 手动采集运行结果 | 记录运行状态及 raw item 数量 |
| `radar_raw_items` | 原始链接证据、阅读队列和当前人工映射 | `raw_name` 可重复；同一 source 下按非空 `normalized_url` 去重；可选 `entity_id`；含 `review_status` |
| `radar_entities` | 人工规范对象 `unique_name` | 项目内活动名称唯一，可软删除 |
| `radar_entity_aliases` | 旧版无链接 raw item 的 alias 兼容映射 | 链接型 raw item 不按重复 `raw_name` 自动建立 alias |
| `radar_observations` | 已映射观察历史 | 仅作辅助历史，不作为正式分布统计依据 |

### 7.2 关键实体字段

`sources`：

| 字段 | 说明 |
| --- | --- |
| `source_type` | `auto/forum/job/product/reddit/trend/unknown` |
| `discover_page_limit` | 当前实现中为一次发现最多新增的 URL 数 |
| `max_pages` | 当前实现中为一次分析最多处理的到期 URL 数 |
| `observation_delay_hours` | 观察项到期所需小时数，修改后立即影响未处理 URL |
| `last_discovered_at`, `last_analyzed_at` | 最近执行时间 |
| `hit_rate` | 最近有实际处理结果时，以有价值帖子数/处理帖子数更新 |

`seen_urls`：

| 字段 | 说明 |
| --- | --- |
| `status` | `observing` 等待分析；`processed` 已完成业务判断 |
| `discovered_at` | 用于动态计算到期时间 |
| `post_id` | 产生入库来源帖子时填写 |
| `last_error` | 采集或 AI 失败后记录，观察项保持可重试 |

`opportunities`：

| 字段群 | 说明 |
| --- | --- |
| 内容字段 | 标题、用户、痛点、方案、证据、商业模式、获客、风险、验证步骤等 |
| 评分字段 | 6 个维度分与程序生成的 `overall_score` |
| 来源字段 | `origin_type` 为 `system` 或 `manual`；`source_type` 表示信息来源类型 |
| AI 归因 | endpoint index、host、provider、model、thinking type |
| 人工处置 | `label`、`rejection_reason`、手动录入专用 `manual_notes` |

`ai_request_logs.status` 常见值：

| 状态 | 含义 |
| --- | --- |
| `success` | 已得到符合格式的业务结果，包括明确无价值 |
| `config_error` | 没有可使用 endpoint |
| `empty_response` | 模型无内容返回 |
| `parse_error` | 无法从返回内容解析 JSON |
| `format_error` | JSON 可解析但不符合分析结构 |
| `ai_error` | 接口或 SDK 调用异常 |
| `timeout` | 服务端 60 秒超时 |

雷达映射约束：

- `normalized_url` 由系统根据 `raw_url` 自动规范化生成，只负责 raw link 技术去重；它不等于用户定义的 `unique_name`。
- `review_status` 是人工阅读队列状态，合法值为 `unread`、`irrelevant`、`later`、`favorite`、`ignored`；它不替代 `entity_id` 映射。
- 文本相同不代表 raw item 相同。例如多个 `Gold` 只要 `normalized_url` 不同，就应保留为独立 raw item 并允许映射到不同 entity。
- `radar_raw_items` 不因 entity 删除而删除；entity 被删除时其 `entity_id` 会清空，使条目重新进入未归一化列表。
- 查询 raw items 时只连接未删除的 `radar_entities`；即使旧数据仍残留已删除 `entity_id`，也不会显示已删除的 `unique_name`，且会被视为未归一化。
- 删除 entity 不删除 `radar_runs` 或 `radar_observations`；两者可用于历史辅助查看。

## 8. HTTP API 概览

### 8.1 采集源与规则

| Method | Path | 用途 |
| --- | --- | --- |
| `GET` | `/api/sources` | 获取采集源及观察/统计信息 |
| `POST` | `/api/sources` | 新增或恢复采集源 |
| `POST` | `/api/sources/:id/toggle` | 启停采集源 |
| `POST` | `/api/sources/:id/crawl-settings` | 保存发现上限、分析上限、复查小时数 |
| `DELETE` | `/api/sources/:id` | 软删除采集源 |
| `DELETE` | `/api/sources/:id/collected-data` | 清空该源采集数据，要求 `confirm: true` |
| `GET` | `/api/sources/:id/collected-urls` | 分页查看该源 URL |
| `DELETE` | `/api/sources/:id/observed-url` | 删除未处理观察 URL |
| `GET/POST` | `/api/sources/:sid/url-rules` | 读取/新增 URL 过滤规则 |
| `POST/DELETE` | `/api/url-rules/:id/toggle` / `/api/url-rules/:id` | 启停/删除过滤规则 |
| `GET/POST` | `/api/sources/:sid/url-replace-rules` | 读取/新增 URL 替换规则 |
| `POST/DELETE` | `/api/url-replace-rules/:id/toggle` / `/api/url-replace-rules/:id` | 启停/删除替换规则 |
| `GET/POST` | `/api/sources/:sid/clean-rules` | 读取/新增正文清洗规则 |
| `POST/DELETE` | `/api/clean-rules/:id/toggle` / `/api/clean-rules/:id` | 启停/删除清洗规则 |
| `GET/POST` | `/api/hard-reject-rules` | 读取/新增硬过滤关键词 |
| `POST/DELETE` | `/api/hard-reject-rules/:id/toggle` / `/api/hard-reject-rules/:id` | 启停/删除硬过滤关键词 |

测试接口：

| Method | Path | 副作用 |
| --- | --- | --- |
| `POST` | `/api/sources/:sid/url-rules/test` | 仅测试传入 URL，不采集/不入库 |
| `POST` | `/api/sources/:sid/url-replace-rules/test` | 仅测试传入 URL，不入库 |
| `POST` | `/api/sources/:sid/url-pipeline-test` | 打开列表页测试链路，不入库；见第 11 节差异说明 |
| `POST` | `/api/sources/:sid/discover-test` | 预览正式发现结果，不入库 |
| `POST` | `/api/sources/:sid/clean-rules/test` | 打开文章并返回清洗步骤，不入库、不调用 AI |

### 8.2 采集任务与 SSE

| Method | Path | 用途 |
| --- | --- | --- |
| `POST` | `/api/crawl/source/:sourceId/discover` | 单源发现帖子 |
| `POST` | `/api/crawl/source/:sourceId/analyze` | 单源分析到期帖子 |
| `POST` | `/api/crawl/source/:sourceId` | 单源连续发现与分析 |
| `POST` | `/api/crawl/all/discover` | 所有启用源发现帖子 |
| `POST` | `/api/crawl/all/analyze` | 所有启用源分析到期帖子 |
| `POST` | `/api/crawl/all` | 所有启用源连续发现与分析 |
| `POST` | `/api/preflight/:id/continue` | 人工确认后继续 |
| `POST` | `/api/preflight/:id/cancel` | 人工确认时取消 |

这些采集接口返回 `text/event-stream`，常见消息类型：

| `type` | 内容 |
| --- | --- |
| `log` | 运行进度文本 |
| `ai_content` | 发送给 AI 的清洗后内容，可能含敏感网页内容 |
| `paused_preflight` | 要求用户确认，包含任务 ID 和打开页面 |
| `done` | 结束统计或取消/错误结果 |

### 8.3 垂直市场雷达

| Method | Path | 用途 |
| --- | --- | --- |
| `GET/POST` | `/api/radar/projects` | 列出/创建雷达项目 |
| `GET/PUT/DELETE` | `/api/radar/projects/:id` | 获取、修改或软删除项目 |
| `GET/POST` | `/api/radar/projects/:projectId/sources` | 列出/创建项目来源 |
| `PUT/DELETE` | `/api/radar/sources/:id` | 修改或软删除来源 |
| `GET/POST` | `/api/radar/projects/:projectId/pages` | 列出/创建采集页面 |
| `PUT/DELETE` | `/api/radar/pages/:id` | 修改或软删除页面 |
| `GET/POST` | `/api/radar/pages/:pageId/extract-rules` | 列出/创建规则；新规则传 `selector_type` 与 `selector_text`，旧 selector 字段仅兼容 |
| `PUT/DELETE` | `/api/radar/extract-rules/:id` | 修改或删除链接提取规则 |
| `POST` | `/api/radar/pages/:pageId/extract-test` | 预览 `raw_name`/`raw_url`/`normalized_url`；不写库；无可用 href 会提示 |
| `POST` | `/api/radar/projects/:projectId/run-preflight` | 打开相关来源首页供人工检查登录和访问验证；使用通用 preflight continue/cancel |
| `POST` | `/api/radar/projects/:projectId/run` | 手动运行启用页面，可传 `source_id` 只运行单一来源；仅写有规范 URL 的 raw links 并返回 JSON 统计 |
| `DELETE` | `/api/radar/projects/:projectId/collected-data` | 清空项目结果数据并保留采集配置；要求 `confirm: true` |
| `GET` | `/api/radar/projects/:projectId/raw-items` | 分页读取 raw links，可按阅读状态、映射状态、页面和关键词过滤 |
| `POST` | `/api/radar/raw-items/:rawItemId/review-status` | 更新单条阅读状态，可附带 `review_note` |
| `POST` | `/api/radar/projects/:projectId/raw-items/bulk-review-status` | 按筛选条件批量更新阅读状态 |
| `POST` | `/api/radar/projects/:projectId/auto-normalize-preview` | 预览按 URL 建议名批量归一化；不写库 |
| `POST` | `/api/radar/projects/:projectId/auto-normalize-apply` | 事务执行按 URL 建议名批量归一化；链接条目不使用 alias |
| `GET/POST` | `/api/radar/projects/:projectId/entities` | 列出/创建规范实体 |
| `PUT/DELETE` | `/api/radar/entities/:id` | 修改/删除实体；删除同步解除映射和删除 alias |
| `POST` | `/api/radar/raw-items/:rawItemId/map` | 映射到已有或新建 entity；链接型条目不按 `raw_name` 建 alias |
| `POST` | `/api/radar/raw-items/:rawItemId/unmap` | 取消当前映射；旧版无链接条目的兼容 alias 可保留 |
| `GET` | `/api/radar/projects/:projectId/entities/distribution` | 按当前 `entity_id` / `unique_name` 映射读取分布，不按 URL 聚合 |
| `GET` | `/api/radar/projects/:projectId/summary` | 获取项目汇总计数 |

### 8.4 机会、统计与设置

| Method | Path | 用途 |
| --- | --- | --- |
| `GET` | `/api/opportunities` | 分页、筛选机会 |
| `POST` | `/api/opportunities` | 手动新增机会，始终保留独立记录 |
| `GET` | `/api/opportunities/:id` | 获取机会详情 |
| `GET` | `/api/opportunities/:id/posts` | 分页查看来源帖子 |
| `POST` | `/api/opportunities/:id/label` | 修改标签/拒绝原因 |
| `GET` | `/api/stats` | 总体统计 |
| `GET` | `/api/settings/ai-endpoints` | 获取脱敏 endpoint 配置 |
| `POST` | `/api/settings/ai-endpoints/:index/test` | 检测单一 endpoint |
| `POST` | `/api/settings/ai-endpoints/test-all` | 检测全部 endpoint |
| `GET` | `/api/ai-endpoint-stats` | endpoint 日志统计 |
| `DELETE` | `/api/database/reset` | 重置业务数据，需要确认短语；属于破坏性操作 |

## 9. 前端结构

`views/index.html` 是没有构建步骤的单文件应用，包含五个主要 tab：

| Tab | 功能 |
| --- | --- |
| 机会情报 | 筛选/分页机会、查看来源、标签与拒绝原因、手动新增机会 |
| 采集管理 | 采集源、规则、人工确认、发现/分析触发、SSE 日志 |
| 垂直市场雷达 | 雷达项目、来源/页面、CSS/XPath 链接 selector、raw link 手动映射与 `unique_name` 跨站分布 |
| 设置 | endpoint 脱敏展示和检测、数据库重置 |
| 统计 | 总体与采集源统计 |

前端通过统一 `api()` 封装普通 JSON 请求，通过 `postSse()` 读取采集任务事件流。新增 API 字段时应检查：

- `state` 中是否需要保存状态。
- 卡片/表格/弹窗是否需要展示或提交字段。
- SSE 日志是否会暴露不应显示或长期写日志的内容。
- 删除、清空、重置等破坏性动作是否仍需确认。

雷达页面通过普通 `api()` 请求处理，不使用 `postSse()`。新规则表单提交 `selector_type` / `selector_text`，提取预览和阅读队列展示链接及 `normalized_url`；后者只是原始去重证据，跨站视图仍展示人工 `unique_name` 聚合。运行前 UI 会先调用独立 `run-preflight`，再调用正式 JSON `run`。不要将正式运行中的客户端连接判定写成 `req.close` 即取消：普通 POST 请求读取结束即可触发请求关闭事件；当前实现以请求 `aborted` 或未完成响应的 `res.close` 判断真正中断。

## 10. 配置与秘密处理

可配置项包括：

| 配置 | 默认意义 |
| --- | --- |
| `AI_ENDPOINTS` | AI endpoint 池，可通过环境变量 JSON 整体覆盖 |
| `SIMILARITY_THRESHOLD` | 相似机会合并阈值，默认 `0.85` |
| `DB_PATH` | SQLite 路径，默认 `./data/opportunity.db` |
| `CHROME_DEBUG_URL` | Chrome CDP 地址，默认 `http://localhost:9222` |
| `CRAWL_DELAY_MIN/MAX` | 采集随机延迟范围 |
| `MAX_CONTENT_CHARS` | AI 输入正文最大字符数，默认 `3500` |
| `PORT` | 服务端监听端口，默认 `4000` |

安全要求：

- `config.js` 可能含本机明文 API Key。发送仓库给第三方 AI 研究前，必须先移除或轮换任何明文凭据，最好改用环境变量。
- `runtime-logs-delete-periodically/` 可能记录完整清洗后网页内容和访问 URL，不适合作为可公开测试材料。
- `data/opportunity.db`、`data/models` 与 `data/chrome-profile` 属于本地数据或缓存，不要随功能代码一并提供给外部系统。
- 设置页只返回 endpoint 脱敏视图；新增设置 API 时保持这一原则。

## 11. 当前实现中需要先知的差异与风险

下面事项适合在新功能研究前先确认或作为单独修复任务处理：

1. URL 流程测试与正式发现顺序不一致。正式发现及 `discover-test` 为“替换 -> 过滤”；`/api/sources/:sid/url-pipeline-test` 和对应 UI 当前为“过滤 -> 替换”。依赖该测试页面评估新 URL 规则时可能得到错误预期。
2. `db.initDb()` 会删除旧的 `rejected_patterns` 表。拒绝原因和标签实际存于 `opportunities.rejection_reason` 和 `opportunities.rejection_tag`。`opportunity_blacklist` 保存用户主动拉黑的条目及本地向量。
3. 字段命名有历史负担。`max_pages` 目前是分析帖子条数上限，`discover_page_limit` 目前是发现 URL 新增条数上限；不要仅凭字段名增加分页功能。
4. `posts` 不保存失败、无价值或仅被硬过滤的帖子，也不保存原始/清洗正文。研究审计、回放、重新分析或训练数据功能时，需先决定新的持久化模型和隐私边界。
5. AI 内容会通过 SSE 展示并写入运行日志。研究隐私、脱敏、多用户或外部部署功能时，应优先重新评估日志策略。
6. 向量失败时系统会继续按新机会入库，不带向量的机会以后不会参与相似度匹配。研究去重质量或离线补向量功能时要处理这种历史数据。
7. 手动机会故意不与自动机会合并。任何自动聚合/编辑能力都必须避免覆盖 `manual_notes` 或用户人工判断。
8. 雷达当前是开发版手动链接发现流程：UI 已有独立 `run-preflight` 人工确认，但正式 `run` 仍是同步 JSON 而非 SSE，也未支持定时任务；用户可按 URL 路径建议名批量归一化，但系统不进行语义归并。扩展无人值守或长任务前需重新设计任务状态与取消语义。
9. 设置页数据库重置的当前清理表集合不含 `radar_*`。进行雷达回归时不要把重置按钮当作雷达数据清理工具，优先使用隔离数据库。
10. 雷达 XPath 为基础支持。应先用 `extract-test` 验证具体页面；复杂真实 HTML 若提取结果异常，优先采用 CSS selector，不应假定 XPath 对所有站点 DOM 都稳定兼容。

## 12. 新功能设计落点

### 12.1 增加机会字段或筛选维度

需要联动：

1. `db.js`：建表定义、旧库补列、`addOpportunity()`、查询和筛选。
2. `ai.js`：若由 AI 生成，更新输出要求和 `normalizeDirection()`。
3. `server.js`：手动录入校验、API 参数和必要业务规则。
4. `views/index.html`：录入、展示、过滤条件。
5. 文档与最小回归验证。

### 12.2 增加新的采集源适配或内容提取策略

需要联动：

1. 判断能否继续复用 `crawler.js` 通用页面采集。
2. 如增加 `source_type`，同步服务端枚举、AI 来源提示、前端选项与数据兼容。
3. 对站点专用清洗优先考虑配置规则，而不是把站点逻辑硬编码进通用清洗模块。
4. 用 `fake-site/` 新增稳定样例进行回归，真实网站只作为补充验证。

### 12.3 增加 AI 策略、模型评估或提示词迭代

应保持：

- AI 错误与“无价值”严格区分。
- 每次请求可归因到 endpoint/model/thinking。
- 程序评分和硬过滤仍在 AI 之后执行。
- 新响应合同具备归一化和格式检测路径。

可优先利用 `ai_request_logs` 建立离线对比指标，而不要直接修改业务机会表代表实验结果。

### 12.4 增加定时任务或无人值守执行

这是高影响变更，必须先设计：

- 人工确认是否保留、何时跳过、失败如何挂起。
- Chrome 登录态/访问验证失败的处置。
- 重复任务互斥和重入保护。
- SSE 之外的任务状态持久化和取消机制。
- API 花费、模型下载、日志与内容保留策略。

### 12.5 增加重新分析、审计或训练数据导出

当前数据库没有保存正文，运行日志也不是稳定数据源。该类功能需要显式新增正文快照或分析输入快照表，并明确：

- 是否保存原始 HTML、清洗 HTML 或仅保存摘要。
- 内容保留期限和删除方式。
- 敏感页面内容是否允许导出给外部模型。
- 旧机会重新分析后是新建版本、覆盖字段还是保存评估对比。

## 13. 推荐验证边界

仓库没有完整自动化测试套件。对功能研究得出的实现方案，建议至少给出对应验证范围：

| 改动范围 | 最小验证 |
| --- | --- |
| 普通 JS 逻辑 | 对改动 JS 文件运行 `node --check <file>` |
| URL 规则/采集/清洗 | 启动 `npm run fake-site`，调用相关测试接口或执行 `npm run test:crawler` |
| 垂直市场雷达 | 运行 `node scripts/test-radar-extractor.js`；使用 fake-site 验证 CSS/XPath 与分页预览、运行前人工预检、单来源运行、重复 `Gold` 链接分离、重复运行 URL 去重、阅读状态筛选、分别映射到 `World of Warcraft Gold` / `World of Warcraft Accounts` 后仍按 `unique_name` 分布 |
| API/UI/数据库 | 启动 `npm start`，手工检查相关 API 与页面操作 |
| AI 输出或 endpoint | 明确是否具备有效 API 配置；检查检测接口与一条正式分析日志 |
| 向量逻辑 | 明确模型是否已缓存或允许下载；测试新建与相似复用两条路径 |
| 真实站点采集 | 明确 Chrome、登录态和访问验证是否实际具备，不应宣称自动通过 |

禁止为验证随意调用数据库重置接口，禁止清空用户数据、模型缓存或 Chrome profile。

## 14. 交给 AI 的研究任务模板

可将以下提示与本文档一起提供给研究新功能的 AI：

```text
你正在研究 SoloInsight AI 项目的新功能。先阅读 docs/TECHNICAL_GUIDE_FOR_AI.md，
然后只读取与目标功能直接相关的模块。请遵守这些不变量：

1. 正式发现 URL 的顺序是替换、过滤、去重、写观察池。
2. 分析必须保留人工确认、SSE 取消和失败可重试语义。
3. AI 分数不能直接作为最终 overall_score；程序会重算。
4. 自动机会通过向量相似度复用来源关系；手动机会不自动合并。
5. 时间字段为 JavaScript 毫秒时间戳。
6. 不输出或修改 config.js 中的真实凭据，不清空本地数据。

请输出：
- 功能目标与用户价值
- 涉及模块和数据库/API/UI 合同变更
- 对现有不变量的影响与兼容方案
- 实施步骤
- 最小但可信的验证计划
- 数据隐私、API 成本或迁移风险
```

## 15. 进一步阅读顺序

研究具体改动时建议按以下顺序读取源码：

1. `README.md`：使用入口、API 表和业务词汇。
2. `server.js`：目标请求或任务的实际编排。
3. `db.js`：相关数据模型及迁移兼容方式。
4. 对应算法模块：`ai.js`、`cleaner.js`、`crawler.js`、`vectorizer.js` 或 URL 规则模块。
5. `views/index.html`：只有在功能涉及用户交互或展示时深入读取。

以实际代码为最终依据；第 11 节列出的差异在修改功能前应特别留意。
