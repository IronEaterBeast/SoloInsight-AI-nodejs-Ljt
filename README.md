# 个人创业机会情报系统

这是一个运行在 Windows 本机的个人工具，用于从指定网页手动采集内容，通过 AI 提炼适合个人启动的创业机会，执行可配置硬过滤和程序评分后存入本地 SQLite，并提供 Web 界面用于浏览、筛选、验证和沉淀情报。

系统已从“简单判断是否有价值”升级为“创业机会情报分析系统”。现在 Web 主工作流以 `opportunities` 表为准，“机会情报”取代原来的“待查看方向”。旧版 `directions`、`post_directions`、`vectors` 表已不再使用，程序启动迁移时会删除这些旧表。

采集通过 Web 界面手动触发，不使用定时任务。

## 技术栈

- Node.js 18+
- Express
- better-sqlite3
- Playwright 连接本机真实 Chrome
- cheerio HTML 内容清洗
- DeepSeek API，OpenAI 兼容格式，默认模型 `deepseek-chat`
- 本地向量模型 `Xenova/paraphrase-multilingual-MiniLM-L12-v2`
- SQLite 本地数据库
- 原生 HTML/CSS/JS Web 界面

## 核心流程

1. 在 Web 界面添加采集源，可选择 `source_type`，默认 `auto`。
2. 手动触发单个采集源或全部采集源。
3. Playwright 从真实 Chrome 中采集入口列表页，并按采集源的文章页上限处理文章页。
4. URL 规则过滤链接，cheerio 清洗正文。
5. AI 根据用户画像提炼最多 3 个创业机会。
6. 程序根据 Web 界面配置的硬过滤关键词执行过滤；未配置关键词时不做关键词硬拒绝。
7. 程序重新计算 `overall_score`，不完全相信 AI 返回的分数。
8. 通过过滤的机会写入 `opportunities`，并用 `post_opportunities` 记录来源帖子和机会的对应关系。
9. 在“机会情报”页筛选、分页查看，并把机会打上待查看、重点关注、可以考虑、稍后再看或不适合标签。

## 初次使用

1. 安装依赖：

```bat
npm install
```

2. 设置 DeepSeek API Key。

打开 `config.js`，设置：

```js
DEEPSEEK_API_KEY: '你的key',
```

3. 双击 `start_chrome.bat` 启动独立 Chrome。

4. 在新打开的 Chrome 中完成目标网站登录和 Cloudflare 验证。

5. 可选：先运行采集验证脚本。

```bat
npm run test:crawler
```

6. 启动主服务：

```bat
npm start
```

7. 浏览器访问：

```text
http://localhost:3000
```

8. 在“采集管理”中新增采集源、配置 URL 过滤规则和内容清洗规则，然后手动触发采集。

## Source Type

采集源支持 `source_type`：

| 值 | 含义 |
| --- | --- |
| `auto` | 默认值，按 URL 自动粗略判断 |
| `forum` | 论坛、社区、黑帽/增长讨论 |
| `job` | 招聘网站或企业岗位页 |
| `product` | Product Hunt、Betalist、Indie Hackers 等产品发现来源 |
| `reddit` | Reddit |
| `trend` | Google Trends 等趋势来源 |
| `unknown` | 无法判断或不想指定 |

`auto` 规则目前会粗略识别：

- `reddit.com` -> `reddit`
- `producthunt.com`、`betalist.com`、`indiehackers.com` -> `product`
- `trends.google.com` -> `trend`
- `blackhatworld.com`、包含 `forum` / `bbs.` / `discourse.` 的域名 -> `forum`
- 常见招聘域名，例如 LinkedIn、Indeed、Glassdoor、BOSS 直聘、拉勾、猎聘、51job、智联、Greenhouse、Lever、Workable -> `job`
- 其他 -> `unknown`

## 机会情报分析

新版 AI prompt 不再只判断网页是否“有价值”，而是从内容中提炼：

- 显性创业机会
- 隐性需求
- 上下游衍生机会
- 与原内容相关、可独立交付或远程运营的机会
- 适合该用户独立启动的方向

系统不预设优先赛道，不会因为某个方向属于 AI、SEO、SaaS、内容站或其他特定模式就额外加分。判断重点是：是否适合用户画像，以及是否命中排除条件。

排除：

- 重销售
- 重社交
- 重线下
- 重库存
- 重管理
- 纯体力执行
- 强依赖达人/IP/直播的方向

AI 可为每篇内容返回最多 3 个方向，每个方向单独处理和入库。

## 程序评分

AI 返回后，程序会重新计算 `overall_score`：

```js
solo * 0.22 +
automation * 0.20 +
asset * 0.20 +
(10 - sales) * 0.15 +
speed * 0.13 +
(10 - competition) * 0.10
```

使用字段：

- `solo_score`
- `automation_potential`
- `asset_potential`
- `sales_dependency`
- `speed_to_money`
- `competition_risk`

结果保留两位小数。

## 硬过滤

入库 `opportunities` 前会执行 `hardRejectOpportunity`，但规则不再写死在程序里。

硬过滤目前只按 Web 界面中配置的关键词触发：

- 在“采集管理”里的“硬过滤关键词”区域新增关键词。
- 关键词启用后，如果机会的标题、类型、目标用户、痛点、方案、商业模式、流量渠道或风险描述中包含该关键词，就会被硬过滤拒绝。
- 被硬过滤拒绝的机会不会写入 `opportunities`。
- 未配置任何关键词时，硬过滤不会按关键词拒绝机会。

`sales_dependency`、`solo_score`、`required_capital` 等字段仍参与展示和评分，但不再作为硬过滤条件。

## Web 界面

主要 tab：

| Tab | 说明 |
| --- | --- |
| 机会情报 | 机会列表，默认显示待查看机会，支持筛选、分页、标签管理 |
| 采集管理 | 采集源、规则、清空数据、触发采集 |
| 设置 | 数据库重置等全局设置 |
| 统计 | 总体统计和采集源命中率 |

### 机会情报筛选

“机会情报”页支持：

- 最低 `overall_score`
- `source_type`
- `opportunity_type`
- `market_stage`
- `label`
- `sales_dependency <= 某值`
- `automation_potential >= 某值`
- `asset_potential >= 某值`

每张机会卡片只预览最新 3 条来源帖子。点击“查看全部来源帖子”后，可按采集时间从近到远分页查看所有提到该机会的帖子。

默认排序：

```sql
overall_score DESC,
created_at DESC,
id DESC
```

### 机会标签

机会支持以下标签：

| label | 含义 |
| --- | --- |
| `pending` | 待查看 |
| `focus` | 重点关注 |
| `consider` | 可以考虑 |
| `later` | 稍后再看 |
| `rejected` | 不适合 |

点击“不适合”时会弹出输入框填写 reason。reason 会写入 `rejected_patterns` 表。当前版本先保存 `title` 和 `reason`，暂未为 `rejected_patterns` 生成 embedding。

## 数据库表结构

| 表名 | 说明 |
| --- | --- |
| `sources` | 采集源配置，包含 `source_type` |
| `url_rules` | URL 过滤规则 |
| `content_clean_rules` | 内容清洗规则 |
| `seen_urls` | 已见 URL 记录，用于去重 |
| `posts` | 采集并入库的帖子 |
| `opportunities` | 新版创业机会情报表 |
| `post_opportunities` | 帖子和机会的关联表，用于追溯每个机会来自哪些帖子 |
| `rejected_patterns` | 拒绝记录，保存拒绝标题和原因 |
| `hard_reject_rules` | Web 可配置的硬过滤关键词 |

旧版方向模型相关表 `directions`、`post_directions`、`vectors` 已废弃。新版关联表是 `post_opportunities`。兼容迁移会把旧 `posts.direction_id` 列移除，并删除这些旧表；后续不要再基于它们开发功能。

### opportunities 主要字段

- `title`
- `source_type`
- `opportunity_type`
- `target_user`
- `pain_point`
- `solution`
- `why_now`
- `evidence`
- `business_model`
- `traffic_channel`
- `required_skills`
- `required_capital`
- `market_stage`
- `china_advantage`
- `solo_score`
- `sales_dependency`
- `automation_potential`
- `asset_potential`
- `competition_risk`
- `speed_to_money`
- `overall_score`
- `risk_points`
- `next_validation_steps`
- `label`
- `created_at`

`required_skills` 和 `next_validation_steps` 使用 JSON 字符串存储。

## API 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` | Web 界面 |
| GET | `/api/sources` | 获取所有采集源 |
| POST | `/api/sources` | 新增采集源，支持 `sourceType` |
| DELETE | `/api/sources/:id` | 软删除采集源，隐藏配置但保留全部数据 |
| POST | `/api/sources/:id/toggle` | 启用/禁用采集源 |
| POST | `/api/sources/:id/max-pages` | 更新采集源文章页采集上限 |
| DELETE | `/api/sources/:id/collected-data` | 清空某个采集源已采集的数据 |
| DELETE | `/api/database/reset` | 重置数据库，需传 `confirm: true` 和 `phrase: "RESET DATABASE"` |
| GET | `/api/sources/:id/collected-urls` | 分页查看某个采集源采集到的 URL |
| GET | `/api/sources/:sid/url-rules` | 获取 URL 过滤规则 |
| POST | `/api/sources/:sid/url-rules` | 新增 URL 过滤规则 |
| POST | `/api/url-rules/:id/toggle` | 启用/禁用 URL 规则 |
| DELETE | `/api/url-rules/:id` | 删除 URL 规则 |
| POST | `/api/sources/:sid/url-rules/test` | 测试 URL 规则 |
| GET | `/api/sources/:sid/clean-rules` | 获取内容清洗规则 |
| POST | `/api/sources/:sid/clean-rules` | 新增内容清洗规则 |
| POST | `/api/clean-rules/:id/toggle` | 启用/禁用清洗规则 |
| DELETE | `/api/clean-rules/:id` | 删除清洗规则 |
| GET | `/api/hard-reject-rules` | 获取硬过滤关键词 |
| POST | `/api/hard-reject-rules` | 新增硬过滤关键词 |
| POST | `/api/hard-reject-rules/:id/toggle` | 启用/禁用硬过滤关键词 |
| DELETE | `/api/hard-reject-rules/:id` | 删除硬过滤关键词 |
| POST | `/api/crawl/source/:sourceId` | 采集指定源，SSE 实时日志 |
| POST | `/api/crawl/all` | 采集所有源，SSE 实时日志 |
| GET | `/api/opportunities` | 分页获取机会情报，支持筛选 |
| GET | `/api/opportunities/:id/posts` | 分页获取某个机会关联的来源帖子 |
| POST | `/api/opportunities/:id/label` | 更新机会标签；标记为 `rejected` 时可传 `reason` |
| GET | `/api/stats` | 获取统计数据 |

## 使用本地假网站测试

项目内置了一个本地假网站，用来在不访问真实网站、不处理登录和 Cloudflare 的情况下测试采集流程。

启动假网站：

```bat
npm run fake-site
```

访问：

```text
http://localhost:3100
```

假网站页面：

| 页面 | 说明 |
| --- | --- |
| `fake-site/index.html` | 列表页，包含文章链接 |
| `fake-site/article-ai-shop.html` | AI 商品图与详情页优化服务 |
| `fake-site/article-local-service.html` | 本地服务方向，通常不适合 |
| `fake-site/article-niche-monitor.html` | 垂直行业价格监控与线索提醒工具 |

可以先运行：

```bat
npm run test:crawler
```

如果要测试完整主系统，再启动：

```bat
npm start
```

在“采集管理”中添加：

| 字段 | 值 |
| --- | --- |
| 名称 | 假网站 |
| URL | `http://localhost:3100` |
| source_type | `auto` 或 `unknown` |

建议添加 URL include 规则：

| 字段 | 值 |
| --- | --- |
| 类型 | `include` |
| 匹配方式 | `contains` |
| 内容 | `article-` |
| 说明 | 只采集假网站文章页 |

## 配置文件

主要配置在 `config.js` 中。除 `DEEPSEEK_API_KEY` 外，其他配置也支持用系统环境变量临时覆盖。

| 配置项 | 说明 |
| --- | --- |
| `DEEPSEEK_API_KEY` | DeepSeek API Key |
| `DEEPSEEK_BASE_URL` | DeepSeek API 地址，默认 `https://api.deepseek.com` |
| `DEEPSEEK_CHAT_MODEL` | 模型名称，默认 `deepseek-chat` |
| `SIMILARITY_THRESHOLD` | 历史兼容配置，默认 `0.85` |
| `DB_PATH` | 数据库路径，默认 `./data/opportunity.db` |
| `CHROME_DEBUG_URL` | Chrome 调试端口地址，默认 `http://localhost:9222` |
| `PLAYWRIGHT_HEADLESS` | Playwright 是否无头运行，默认 `false` |
| `CRAWL_DELAY_MIN` | 采集最小延迟，毫秒，默认 `2000` |
| `CRAWL_DELAY_MAX` | 采集最大延迟，毫秒，默认 `5000` |
| `MAX_CONTENT_CHARS` | 正文最大字符数，默认 `3000` |
| `PORT` | Web 服务端口，默认 `3000` |

## 注意事项

- 向量模型首次运行会自动下载，缓存保存在项目目录 `data/models`。
- `start_chrome.bat` 使用独立 `data/chrome-profile`，不影响日常 Chrome。
- `data/chrome-profile` 会保存登录状态，但网站仍可能要求重新登录或重新通过 Cloudflare。
- `test.js` 只用于验证采集模块，不写入数据库，也不会调用 AI。
- 正式采集请使用 Web 界面中的“采集管理”，不要直接运行爬虫模块。
- 如果页面抓取或 AI 分析失败，URL 不会被写入 `seen_urls`，下次采集仍会重试。
- 正文超过 `MAX_CONTENT_CHARS` 会自动截断，以控制 token 消耗。
- 采集日志通过 SSE 实时推送，也会增量写入 `runtime-logs-delete-periodically`。
- 默认数据库路径为 `data/opportunity.db`。
- 如果需要重新开始一个全新数据库，可以先停止服务，再备份或删除 `data/opportunity.db`。
- Web 界面的“设置”tab 提供“重置数据库”按钮，点击后还需要输入 `RESET DATABASE` 二次确认；该操作会清空所有业务数据，但保留表结构。

## 主要文件

| 文件 | 说明 |
| --- | --- |
| `server.js` | Express 服务与采集流程编排 |
| `crawler.js` | Playwright 采集核心模块 |
| `ai.js` | DeepSeek 分析模块 |
| `opportunityRules.js` | 机会评分和硬过滤规则 |
| `vectorizer.js` | 本地向量模型模块 |
| `db.js` | SQLite 数据库模块 |
| `cleaner.js` | HTML 正文清洗模块 |
| `urlFilter.js` | URL 过滤规则模块 |
| `config.js` | 项目配置文件 |
| `views/index.html` | Web 单页界面 |
| `start_chrome.bat` | 启动带调试端口的独立 Chrome |
| `test.js` | 采集模块验证脚本 |
| `fake-site-server.js` | 本地假网站服务 |
| `fake-site/` | 假网站静态页面 |
