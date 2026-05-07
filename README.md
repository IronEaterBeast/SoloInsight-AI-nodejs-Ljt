# 个人创业机会情报系统

这是一个运行在 Windows 本机的个人工具，用于从指定网页手动采集帖子，通过 AI 分析提取创业方向，去重后存入本地 SQLite 数据库，并提供 Web 界面用于浏览、打标签和触发采集。

采集通过 Web 界面手动触发，不使用定时任务。

## 技术栈

- Node.js 18+
- Playwright 连接本机真实 Chrome
- DeepSeek API，OpenAI 兼容格式，默认模型 `deepseek-chat`
- 本地向量模型 `Xenova/paraphrase-multilingual-MiniLM-L12-v2`
- better-sqlite3
- Express + 原生 HTML/CSS/JS
- cheerio（HTML 内容清洗）

## 初次使用

1. 安装依赖：

```bat
npm install
```

2. 设置 DeepSeek API Key。

打开 `config.js`，把 `DEEPSEEK_API_KEY` 改成你的 DeepSeek API Key：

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

## 使用假网站测试

项目内置了一个本地假网站，用来在不访问真实网站、不处理登录和 Cloudflare 的情况下测试采集流程。

假网站包含三个静态页面：

| 页面 | 说明 |
| --- | --- |
| `fake-site/index.html` | 列表页，包含两个文章链接 |
| `fake-site/article-ai-shop.html` | 文章页：AI 商品图与详情页优化服务 |
| `fake-site/article-local-service.html` | 文章页：社区家政预约聚合小站 |
| `fake-site/article-niche-monitor.html` | 文章页：垂直行业价格监控与线索提醒工具 |

1. 启动假网站服务：

```bat
npm run fake-site
```

启动后访问：

```text
http://localhost:3100
```

2. 双击 `start_chrome.bat` 启动独立 Chrome。

3. 可选：先用采集验证脚本测试列表页和文章页采集。

```bat
npm run test:crawler
```

当脚本提示输入列表页 URL 时，输入：

```text
http://localhost:3100
```

4. 如果要测试完整主系统，再打开一个命令行窗口启动主服务。

```bat
npm start
```

5. 打开 Web 界面：

```text
http://localhost:3000
```

6. 在“采集管理”中新增采集源。

| 字段 | 填写 |
| --- | --- |
| 名称 | 假网站 |
| URL | `http://localhost:3100` |

7. 选中“假网站”采集源，添加一条 URL include 规则。

| 字段 | 填写 |
| --- | --- |
| 类型 | `include` |
| 匹配方式 | `contains` |
| 内容 | `article-` |
| 说明 | 只采集假网站文章页 |

8. 点击该采集源的“立即采集”，观察下方 SSE 日志。

## 后续使用

1. 确认 `config.js` 中已设置 `DEEPSEEK_API_KEY`。
2. 双击 `start_chrome.bat` 启动独立 Chrome。
3. 确认目标网站仍处于登录状态；如失效，在该 Chrome 中重新登录或完成验证。
4. 启动主服务：

```bat
npm start
```

5. 打开 Web 界面：

```text
http://localhost:3000
```

6. 在“采集管理”中点击“采集全部”或单个采集源的“立即采集”。

## 方向标签系统

AI 分析提取的创业方向支持以下标签，可在 Web 界面中为每个方向设置标签：

| 标签 | 含义 |
| --- | --- |
| `pending` | 待处理（默认） |
| `focus` | 重点关注 |
| `consider` | 可考虑 |
| `later` | 以后再说 |
| `rejected` | 已排除 |

被标记为 `rejected` 的方向会在后续 AI 分析中作为参考，避免重复推荐相似方向。

## 数据库表结构

| 表名 | 说明 |
| --- | --- |
| `sources` | 采集源配置 |
| `url_rules` | URL 过滤规则 |
| `content_clean_rules` | 内容清洗规则 |
| `seen_urls` | 已见 URL 记录（用于去重） |
| `directions` | AI 提取的创业方向 |
| `posts` | 采集的帖子 |
| `post_directions` | 帖子与方向的多对多关联 |
| `vectors` | 方向向量（用于相似度匹配） |

## API 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` | Web 界面 |
| GET | `/api/sources` | 获取所有采集源 |
| POST | `/api/sources` | 新增采集源 |
| DELETE | `/api/sources/:id` | 软删除采集源，隐藏配置但保留全部数据 |
| POST | `/api/sources/:id/toggle` | 启用/禁用采集源 |
| POST | `/api/sources/:id/max-pages` | 更新采集源列表页采集上限 |
| DELETE | `/api/sources/:id/collected-data` | 清空某个采集源已采集的数据 |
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
| POST | `/api/crawl/source/:sourceId` | 采集指定源（SSE 实时日志） |
| POST | `/api/crawl/all` | 采集所有源（SSE 实时日志） |
| GET | `/api/directions/:label` | 按标签获取方向列表 |
| GET | `/api/directions/:label/page` | 分页获取某个标签的方向列表 |
| GET | `/api/directions/:id/posts` | 分页查看某个方向关联的 URL |
| POST | `/api/directions/:id/label` | 更新方向标签 |
| GET | `/api/stats` | 获取统计数据 |

## 配置文件

主要配置在 `config.js` 中。除 `DEEPSEEK_API_KEY` 外，其他配置也支持用系统环境变量临时覆盖。

| 配置项 | 说明 |
| --- | --- |
| `DEEPSEEK_API_KEY` | DeepSeek API Key |
| `DEEPSEEK_BASE_URL` | DeepSeek API 地址，默认 `https://api.deepseek.com` |
| `DEEPSEEK_CHAT_MODEL` | 模型名称，默认 `deepseek-chat` |
| `SIMILARITY_THRESHOLD` | 方向相似度阈值，默认 `0.85` |
| `DB_PATH` | 数据库路径，默认 `./data/opportunity.db` |
| `CHROME_DEBUG_URL` | Chrome 调试端口地址，默认 `http://localhost:9222` |
| `PLAYWRIGHT_HEADLESS` | Playwright 是否无头运行，默认 `false` 表示有头模式 |
| `CRAWL_DELAY_MIN` | 采集最小延迟（毫秒），默认 `2000` |
| `CRAWL_DELAY_MAX` | 采集最大延迟（毫秒），默认 `5000` |
| `MAX_CONTENT_CHARS` | 正文最大字符数，默认 `3000` |
| `PORT` | Web 服务端口，默认 `3000` |

## 注意事项

- 向量模型首次运行会自动下载约 100MB，需要网络。
- 向量模型缓存保存在项目目录 `data/models`，不会使用默认 C 盘缓存目录。
- 采集日志会提示本地向量模型加载和方向向量生成状态；首次加载较慢时可在“采集管理”的日志框中看到进度提示。
- `start_chrome.bat` 使用独立 `data/chrome-profile`，不影响日常 Chrome。
- `data/chrome-profile` 会保存登录状态，但网站仍可能要求重新登录或重新通过 Cloudflare。
- 如果已经通过 `start_chrome.bat` 启动真实 Chrome，采集模块会优先连接这个 Chrome；如果连接不上，才会按 `PLAYWRIGHT_HEADLESS` 启动 Playwright 浏览器。
- `test.js` 只用于验证采集模块，不写入数据库，也不会调用 AI。
- 假网站运行在 `http://localhost:3100`，主系统运行在 `http://localhost:3000`，两个服务需要分别启动。
- 用假网站测试完整主系统时仍会调用 DeepSeek API 和本地向量模型；如果只想验证抓取链接和正文，请运行 `npm run test:crawler`。
- 正式采集请使用 Web 界面中的“采集管理”，不要直接运行爬虫模块。
- “采集管理”的每个采集源卡片会显示已采集 URL、入库帖子和有价值帖子数量，方便判断是否需要重新采集。
- 每个采集源可以设置列表页采集上限，默认 3 页；设置为 `0` 时该采集源不会执行采集，用于临时停采但保留配置。
- 每个采集源卡片可以点击“查看采集URL”，按采集时间从近到远分页查看 URL、标题、价值判断和关联方向。
- 每个方向卡片可以点击“查看相关URL”，按采集时间从近到远分页查看提到该方向的 URL、标题和采集源信息。
- 一篇帖子可以关联多个创业方向，关联关系保存在 `post_directions` 表中。
- Web 界面包含“不适合”tab，位于“稍后再看”后面，用于分页查看已标记为 `rejected` 的方向。
- 每个方向卡片都可以重新打标签，在各个状态之间互相转换。
- 在“采集管理”中可以清空某个采集源已采集的数据；点击清空后会弹出确认框，需要勾选复选框才能最终删除。该操作会删除该源的帖子和已见 URL，并更新相关方向的帖子计数；不会删除采集源本身、规则配置或方向。
- 在“采集管理”中可以软删除某个采集源；软删除不会删除任何真实内容，只会把采集源从列表隐藏。再次添加相同 URL 时会恢复原采集源、规则和历史数据。
- `seen_urls` 只在帖子已入库或确认已处理后写入；如果页面抓取或 AI 分析失败，下次采集仍会重试。
- 正文超过 `MAX_CONTENT_CHARS` 会自动截断，以控制 token 消耗。
- 采集日志通过 SSE 实时推送，无需轮询；同一份日志也会增量写入项目根目录下的 `runtime-logs-delete-periodically` 目录，文件按日期命名，例如 `2026-05-06.log`。
- `runtime-logs-delete-periodically` 目录名用于提醒这些运行日志需要定时清理；`.gitignore` 已忽略 `*.log` 文件。
- 数据库默认路径为 `data/opportunity.db`。
- 如果需要重新开始一个全新数据库，可以先停止服务，再备份或删除 `data/opportunity.db`。
- 如果需要重新登录目标网站，可以删除 `data/chrome-profile` 后重新双击 `start_chrome.bat`。

## 主要文件

| 文件 | 说明 |
| --- | --- |
| `server.js` | Express 服务与采集流程编排 |
| `crawler.js` | Playwright 采集核心模块 |
| `ai.js` | DeepSeek 分析模块 |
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
