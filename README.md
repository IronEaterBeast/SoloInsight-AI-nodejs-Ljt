# 个人创业机会情报系统

这是一个运行在 Windows 本机的个人创业机会情报工具。它通过 Web 界面手动采集网页内容，清洗正文后调用 AI 提炼创业机会，再执行可配置硬过滤、入库和标签管理。另有“垂直市场雷达”功能，用于手动发现页面新增链接、人工映射为业务 `unique_name` 并查看跨站分布。

采集通过 Web 界面手动触发，不使用定时任务。

这个程序很好的补充了创业信息系统，其中这个程序是负责发现，飞书上面的表格是负责决策，gpt评价很多需要个人经验是必须用飞书表格人工处理而不同用这个程序ai判断的，所以一个项目需要过两个系统，这整套系统需要不断调优，gpt判断半年后价值会越来越高。

## 技术栈

- Node.js 24 LTS
- Express
- better-sqlite3
- SQLite 本地数据库
- Playwright 连接本机真实 Chrome
- cheerio HTML 内容清洗
- DeepSeek / OpenAI-compatible API，支持多 endpoint 配置与网页选择单帖分析接口
- 本地向量模型 `Xenova/paraphrase-multilingual-MiniLM-L12-v2`
- 原生 HTML/CSS/JS Web 界面

## 核心流程

1. 在 Web 界面添加采集源，可选择 `source_type`，默认 `auto`。
2. 手动触发单个采集源或全部采集源。
3. 进入人工确认模式：系统先打开每个采集源的第一个待执行页面，用户确认登录、访问验证和内容可见后再继续。
4. Playwright 从真实 Chrome 中采集入口列表页，并按采集源的发现帖子上限加入观察池；到期后再按分析帖子上限处理文章页。
5. 先按采集源配置执行 URL 正则替换，再用 URL 规则过滤链接，cheerio 清洗正文。
6. 每篇到期新帖先提取一次信号；至少有一条买方信号且其强度 ≥ 2 或为付费类，才追加一次需求简报。弱信号、无买方信号和请求失败记录在运行日志中；失败或取消不自动重放 AI 请求。
7. 简报只使用该帖信号。依赖单一且禁止的上游、命中硬过滤关键词、缺少合格实验计划或不符合分级规则的方向不入库。
8. 通过检查的单帖机会独立进入收件箱，不因相似帖子或已有机会而合并、拦截。A 级优先于 B 级，同级按已有评分字段降序；单帖评分根据简报痛点强度计算，旧分数不重算。
9. 新信号自动建立本地向量索引。列表和详情显示已知相似需求的参考统计，不计入评分；详情可展开原帖链接。
10. “帖子对比”保留旧版各 API 的历史记录。拒绝时可附原因标签，供界面查看。
11. 每个机会可启动一次实验（一个假设、一个动作、通过标准和止损条件，最多 3 天、100 元）。历史或手动机会可自行填计划。默认同时进行 2 个，可用 `EXPERIMENT_LIMIT` 调整。首页突出进行中的实验；到期前未提交结论则记录为 `expired`（到期未结论）。已有终止记录不重分类。
12. “统计”按采集源、来源类型和模型显示实验命中率。每组内按机会去重，跨组可重复归因。转实验率以机会为分母，通过和终止率只以 `passed` 和 `stopped` 为分母；到期未结论单列数量，仍计入已启动实验。分母为 0 显示无数据，1 至 4 显示样本不足。

“垂直市场雷达”是独立的轻量流程：配置项目、来源页面和 CSS/XPath 链接提取规则，手动运行前先在真实 Chrome 中检查登录和访问验证，再采集以 URL 区分的 `raw item`。用户可将链接标为未阅、不重要、稍后查看、收藏或忽略，再人工归一化到 `unique_name` 并查看跨站分布。该流程当前不调用 AI，不自动判断别名，也不进入上述帖子观察池和机会入库流程。

## 动态

机会收件箱的标题和整行链接打开独立详情页（`/opportunities/:id`），浏览器返回会恢复原列表的状态分段、高级筛选、页码和滚动位置。详情内可阅读决策简报、来源引文和相似需求参考；“帖子对比”的历史详情仍使用原弹窗。

“动态”与“机会收件箱”分开。默认单帖流程在同一次信号提取响应中读取 `digest`，不会为了动态额外调用 AI。只有 `worth_reading` 为 `true`、摘要不超过 80 字且引文通过与信号相同的正文校验，才会保存动态；缺失或无效的摘要不影响信号、简报或机会入箱。已有关联机会的帖子不会再次出现在动态，即使机会是后来通过手动聚类关联的。不补跑历史帖子，不保存正文。

“动态”默认显示未读，可以在未读、已读、收藏之间切换；每条展示原帖链接、来源、分类、摘要和原文引文。

## 单帖简报与聚类参考

单帖提取和简报默认使用设置页首个勾选的可用端点；`SIGNAL_AI_ENDPOINT_ID` 和 `SIGNAL_SYNTHESIS_ENDPOINT_ID` 可分别覆盖。手动聚类综合仍由 `SIGNAL_SYNTHESIS_ENDPOINT_ID` 指定，未指定则取配置池首个可用端点。单帖和手动聚类复用需求简报格式。A 级付费引文必须匹配买方 `spend` 或 `paid_request`；未核验到付费引文但有强买方信号的单帖可判为 B，B 级的付费证据等级固定为 0，实验通过标准须检验付费意愿。

参考统计默认查全部已索引历史，可用 `SIGNAL_REFERENCE_MAX_DAYS` 设置回看天数（默认 `0`，不限）。使用 `SIGNAL_CLUSTER_SIMILARITY` 作为相似阈值，按不同帖子和来源计数，排除机会自身关联帖及卖方信号；付费篇数只统计有相似买方付费信号的帖。启动后在独立向量索引补算尚无向量的历史信号，不改历史正文、引文、机会或评分。向量模型不可用时不阻塞入库；缺失向量的统计暂时不可用或不完整。

“本周聚类”默认只读查看。按北京时间周一分周，用本周及前三周的已索引信号，仅展示本周出现的聚类。卖方信号只能附作替代品，不影响聚类中心、计数、分级和得分。只有点击“手动综合高分聚类”才调用聚类简报 AI，已有结果和历史评审保留。

手动聚类仍沿用原门槛：A 级默认至少 3 篇买方帖、2 个来源且有买方付费信号；B 级至少 3 篇且平均强度至少 2。每周默认最多综合 5 个达标聚类，每个至多请求一次。`SIGNAL_CLUSTER_MIN_POSTS`、`SIGNAL_CLUSTER_MIN_SOURCES` 和 `SIGNAL_CLUSTER_TOP_N` 只调整手动聚类，不影响单帖入库。重新聚类时，原有评审继承规则不变。

校准命令：`node scripts/calibrate-signal-clusters.js --report clusters.json --signals signals.json`。只读库，用已存向量比较 0.70/0.75/0.80/0.85，缺失或无效向量跳过并计数，不生成或下载向量。报告按本周聚类窗口计算门槛通过数（不扣评审与每周调用额度），信号 JSON 则导出全部引文与出处。可用 `--db`、`--thresholds`、`--asof` 指定样本。输出文件须不存在。确定阈值后设置 `SIGNAL_CLUSTER_SIMILARITY` 并重启；默认仍为 0.82。

`node scripts/extract-post-signals.js --input bodies.jsonl --output report.json` 只读打开现有库、按 `post_id` 或精确 `url` 匹配已有帖子，不写库、不聚类。每行输入一个 JSON 对象，例如 `{"post_id":42,"content":"每周都要手工核对订单。","response":{"signals":[{"type":"pain","role":"店主","task":"核对订单","quote":"每周都要手工核对订单。"}]}}`。正文需来自已留存的清洗内容，`posts` 本身没有正文。未匹配、缺正文和缺模拟响应会单独标记；报告包含有效信号、丢弃数和失败状态。

默认只验证模拟响应，不联网。明确加 `--live` 才会把提供的正文送往模型；可用 `--endpoint ID` 或 `SIGNAL_AI_ENDPOINT_ID` 指定配置池端点。`--db` 可指定副本，`--limit` 默认 100；输出文件须不存在。

## 初次使用

1. 安装依赖：

```bat
npm install
```

2. 配置 AI 接口（可配置多个 endpoint，在设置页选择单帖分析接口）。

最简单的配置方法是直接打开 `config.js`，修改 `configuredAiEndpoints` 数组。至少填写一个接口的 `apiKey`：

```js
const configuredAiEndpoints = [
  {
    id: 'deepseek-default',
    provider: 'deepseek',
    apiKey: '你的key',
    baseURL: 'https://api.deepseek.com',
    model: 'deepseek-v4-flash',
    thinkingType: 'disabled',
    supportsThinking: true,
  },
];
```

需要配置多个候选接口时，在数组里继续添加对象，再到设置页勾选单帖分析要用的接口：

```js
const configuredAiEndpoints = [
  {
    id: 'deepseek-default',
    provider: 'deepseek',
    apiKey: '你的DeepSeek key',
    baseURL: 'https://api.deepseek.com',
    model: 'deepseek-v4-flash',
    thinkingType: 'disabled',
    supportsThinking: true,
  },
  {
    id: 'openrouter-default',
    provider: 'openrouter',
    apiKey: '你的OpenRouter key',
    baseURL: 'https://openrouter.ai/api/v1',
    model: 'deepseek/deepseek-chat',
    thinkingType: 'disabled',
    supportsThinking: false,
  },
];
```

每个接口字段的含义：

| 字段 | 说明 |
| --- | --- |
| `id` | 接口稳定标识；用于设置页切换和启动时指定默认接口，每项应保持唯一 |
| `provider` | 用于日志归因的提供方名称，例如 `deepseek`、`openrouter` |
| `apiKey` | API 密钥；为空的对象会被忽略 |
| `baseURL` | OpenAI-compatible API 根地址 |
| `model` | 要调用的模型名称 |
| `supportsJsonMode` | 需求简报是否发送 `response_format: { type: "json_object" }`。`api.deepseek.com` 默认开启，其他端点按实际支持情况显式设为 `true`，可通过 `false` 关闭 |
| `thinkingType` | `enabled` 或 `disabled`，用于记录思考状态 |
| `supportsThinking` | 该接口是否接受 `thinking` 请求参数；不确定时填 `false` |

配置规则：
- 程序实际只读取 `config.js` 导出的 `AI_ENDPOINTS` 配置池。
- `provider`、`apiKey`、`baseURL`、`model` 均不能为空，否则该项不能被选择使用。
- 只有 `supportsThinking: true` 时，程序才向该接口发送 `thinking: { type: thinkingType }`。
- OpenAI 等不接受 `thinking` 字段的接口请配置 `supportsThinking: false`。

可选：不直接修改 `config.js` 时，可在 PowerShell 中用单行 JSON 临时整体覆盖配置池：

```powershell
$env:AI_ENDPOINTS='[{"provider":"deepseek","apiKey":"你的key","baseURL":"https://api.deepseek.com","model":"deepseek-v4-flash","thinkingType":"disabled","supportsThinking":true}]'
npm start
```

`AI_ENDPOINTS` 环境变量必须是 JSON 数组；设置后会整体替代 `config.js` 中的数组。Windows 下建议使用上面的单行写法，避免换行和引号转义问题。

兼容说明：旧版本若已使用 `DEEPSEEK_API_KEY`、`DEEPSEEK_BASE_URL`、`DEEPSEEK_CHAT_MODEL`、`DEEPSEEK_THINKING_TYPE` 环境变量，可以继续使用；它们仅用于生成 `configuredAiEndpoints` 中默认的第一条 DeepSeek 配置。

AI 请求日志状态说明（`ai_request_logs`）：
- `status = success`：拿到有效 `analysis`（包含有价值或无价值判断）。
- `status = empty_response`：接口返回成功但内容为空。
- `status = parse_error`：接口返回内容存在，但无法解析为 JSON。
- `status = format_error`：能解析为 JSON，但不符合系统要求的分析结构。
- `status = config_error`：没有可用 endpoint（例如 key/baseURL/model 缺失导致无可用配置）。
- `status = ai_error`：接口调用错误（鉴权失败、网络异常、provider 报错等）。
- `status = timeout`：服务端等待 AI 分析超时。
- `status = unknown`：未命中以上分类的兜底状态。

日志字段建议解读：
- `request_type`：`analysis`=正式帖子分析，`test`=设置页 endpoint 检测。
- `ai_endpoint_index`：该请求命中的 `configuredAiEndpoints` 数组下标，用于区分同模型的不同接口配置。
- `ai_base_url_host`：接口 host，不包含 key、query 或完整路径。
- `is_valuable`：`1`=有价值，`0`=无价值，`null`=请求失败或没有有效 analysis。
- `duration_ms`：本次 AI 请求总耗时（毫秒）。
- `opportunity_count`：本次产出的机会方向数量；明确无价值为 `0`，失败或检测请求为 `null`。

设置页检测会向指定接口发送 `hello`；收到非空响应即代表连通性通过。检测请求也会记录到 `ai_request_logs` 以观察接口稳定性。

设置页统计口径：
- “请求数、成功率、有价值率、平均耗时、平均机会数”和错误分类只统计 `request_type = analysis` 的正式帖子分析。
- “检测数、检测成功率”只统计 `request_type = test` 的设置页检测。
- 这种分离可以防止人工检测请求影响模型质量与正式分析耗时判断。
- 统计用于比较不同供应商、模型、thinking 配置和 API host 的长期表现。

3. 双击 `start_chrome.bat` 启动独立 Chrome。已经有托盘程序可以在根目录下直接执行管理这一切了。
   托盘管理器在启动 npm 服务前，会尝试清理本机 `4000` 端口上旧的 LISTENING 进程，以处理旧 npm 服务残留导致主服务无法启动的问题。若你在 `4000` 端口运行了其他重要服务，请先确认再启动托盘，避免被关闭。推荐本项目单独使用默认 `4000` 端口。

4. 在新打开的 Chrome 中完成目标网站登录和访问验证。

5. 启动主服务：

```bat
npm start
```

6. 浏览器访问：

```text
http://localhost:4000
```

7. 在“采集管理”中新增采集源。

常用字段：

| 字段 | 说明 |
| --- | --- |
| 名称 | 自己能识别的采集源名称 |
| URL | 入口列表页 URL |
| source_type | 默认 `auto`，也可以手动选 `forum` / `job` / `product` 等 |
| 发现帖子上限 | 发现阶段每次最多把多少个帖子 URL 加入观察池 |
| 分析帖子上限 | 分析阶段每次最多从观察池取出多少个到期帖子进行实际采集和 AI 分析 |
| 复查小时数 | 帖子进入观察池后等待多久再进入分析阶段，默认 `24` |

8. 可选：给采集源配置 URL 正则替换规则。

正则替换会在 URL 过滤、去重和写入 `seen_urls` 前执行，适合把同一篇帖子不同形式的 URL 统一起来，例如删除 `utm` 参数、`#fragment` 或站点附加的跟踪参数。

9. 给采集源配置 URL 过滤规则。

建议至少添加 include 规则，避免把登录页、分类页、用户页、广告页都当文章采集。

10. 点击“发现帖子”把 URL 加入观察池；达到复查时间后，点击“分析到期帖子”进行正文采集、清洗和 AI 分析。

点击“发现帖子”“分析到期帖子”“发现全部”或“分析全部到期帖子”后，系统会先进入人工确认模式并打开待检查页面。请确认每个页面已登录、通过访问验证并能正常看到内容；点击“确认继续”后才会执行后续采集流程，点击“取消任务”会终止本轮任务。

采集过程中可以切换到其他 tab；只要不刷新或关闭页面，采集任务会继续执行，回到“采集管理”后能看到日志继续更新。

“采集管理”的“执行一轮工作流”先发现新帖子，再分析到期帖子，分别保留需要的人工确认。首次点击采集按钮或“启用完成通知”时可授权 Chrome 通知。发现、分析和整轮工作流结束时各显示一条持久通知，包含结果、数量和耗时。权限被拒绝时可在 Chrome 的站点设置中重新授权，任务结果也会显示在采集日志中。

触发按钮旁的“完成后”默认为“不操作”，在本机页面可选择“休眠”或“睡眠”。选项由服务端保存在内存中，刷新页面可恢复，重启服务后恢复默认。本机任务结束时按已保存的选择处理。选择休眠或睡眠后，成功、部分失败和失败都会启动 60 秒倒计时，手动取消任务则跳过。页面和通知显示任务结果及失败数量（包括任务级错误），均可取消倒计时。开始新任务也会取消上一轮尚未执行的倒计时。

规则组支持勾选、全选、反选和清除。选择范围包括折叠网站下的规则组。批量栏可设置发现上限、分析总上限和复查小时，留空的字段保留原值。应用后列表立即刷新，采集进行期间暂停单个和批量设置。

## 后续使用

日常使用一般按这个节奏：

1. 双击 `start_chrome.bat`，确认目标网站仍处于登录状态。
2. 运行 `npm start`。
3. 打开 `http://localhost:4000`。
4. 在“采集管理”里触发采集。
5. 在“机会情报”里查看待查看机会。
6. 用筛选条件缩小范围，例如来源类型、机会类型和标签。
7. 对机会打标签：待查看、重点关注、可以考虑、稍后再看、不适合。
8. 对“不适合”的机会记录原因和标签，也可以同时拉黑此类需求。

如果需要反复测试原有机会采集链路，可以到“设置”tab 使用“重置数据库”。该操作需要输入 `RESET DATABASE` 二次确认，会清空机会采集相关业务数据但保留表结构；当前实现不会清空 `radar_*` 雷达表，雷达测试数据不要依赖该按钮清理。

## 使用本地假网站测试

项目内置了一个本地假网站，用来在不访问真实网站、不处理登录和访问验证的情况下测试采集流程。

买方需求可以配置为 `demand` 来源类型。假站点 `/demand.html` 用 `nav a` 发现三条链接、用 `article` 提取正文；预算、付费外包、免费求助分别用于验证 2、1、0 级付费证据。

1. 启动假网站：

```bat
npm run fake-site
```

2. 访问：

```text
http://localhost:3100
```

3. 可选：先运行采集验证脚本。

```bat
npm run test:crawler
```

4. 如果要测试完整主系统，再启动：

```bat
npm start
```

5. 在“采集管理”中添加采集源：

| 字段 | 值 |
| --- | --- |
| 名称 | 假网站 |
| URL | `http://localhost:3100` |
| source_type | `auto` 或 `unknown` |
| 发现帖子上限 | `1` |
| 分析帖子上限 | `1` / `2` / `3` 均可测试 |
| 复查小时数 | 测试时可设为 `0`，正式使用建议设为 `24` |

6. 建议添加 URL include 规则：

| 字段 | 值 |
| --- | --- |
| 类型 | `include` |
| 内容 | `article-`（URL 正则表达式） |
| 说明 | 只采集假网站文章页 |

假网站页面：

| 页面 | 说明 |
| --- | --- |
| `fake-site/index.html` | 列表页，包含文章链接 |
| `fake-site/article-ai-shop.html` | AI 商品图与详情页优化服务 |
| `fake-site/article-local-service.html` | 本地服务方向，通常不适合 |
| `fake-site/article-niche-monitor.html` | 垂直行业价格监控与线索提醒工具 |

### 测试垂直市场雷达

假网站还提供一组稳定的列表页，用于“垂直市场雷达”tab 的手动闭环测试。完整说明见 `fake-site/RADAR_TEST_PAGES.md`。

推荐配置（链接规则）：

| 字段 | 值 |
| --- | --- |
| `selector_type` | `css` |
| `selector_text` | `.game-name[href]` |

| 页面 URL | 用途 |
| --- | --- |
| `http://localhost:3100/radar-game-list-a.html` | 首次采集、重复采集和新发现 |
| `http://localhost:3100/radar-game-list-b.html` | 第二来源和跨站分布 |
| `http://localhost:3100/radar-game-list-empty.html` | selector 无匹配时的错误处理 |
| `http://localhost:3100/radar-login-like.html` | 登录/验证页启发式检测 |
| `http://localhost:3100/radar-short-valid-list.html` | 短文本但有效列表不被误杀 |
| `http://localhost:3100/radar-marketplace-links.html` | 重复显示文本但不同链接的 marketplace 样例 |

也可直接运行提取器的纯函数验证：

```bat
node scripts/test-radar-extractor.js
```

## Web 界面

主要 tab：

| Tab | 说明 |
| --- | --- |
| 机会情报 | 机会列表，默认显示待查看机会，支持筛选、分页、手动新增和标签管理 |
| 采集管理 | 采集源、URL 规则、内容清洗规则、硬过滤关键词、人工确认和触发采集 |
| 垂直市场雷达 | 项目/页面/提取规则配置、手动采集、人工归一化、新发现与跨站分布 |
| 设置 | 查看安全的 AI 接口配置、单独/全部检测 AI 连通性与格式、查看历史统计，以及数据库重置 |
| 统计 | 总体统计和采集源命中率 |

### 机会情报

机会列表默认排序：

```sql
created_at DESC,
id DESC
```

筛选条件包括：

- 标题关键词（最多 10 字，按标题包含匹配）
- `source_type`
- `opportunity_type`
- `label`

每张机会卡片只预览最新 3 条来源帖子。点击“查看全部来源帖子”后，可按采集时间从近到远分页查看所有提到该机会的帖子。

机会标签：

| label | 含义 |
| --- | --- |
| `pending` | 待查看 |
| `focus` | 重点关注 |
| `consider` | 可以考虑 |
| `later` | 稍后再看 |
| `ai_rejected` | AI筛选后不合适 |
| `rejected` | 不适合 |

点击“不适合”或“AI筛选后不合适”可填写原因并选择原因标签。两者保存在机会的 `rejection_reason` 和 `rejection_tag` 字段中，供界面查看。单帖简报和聚类综合的提示词均只使用当前证据。

### 拉黑此类机会

- 在机会列表行或详情的操作中选择“拉黑此类”，也可以在“不适合”弹窗勾选“同时拉黑此类”。保存后，机会标记为“不适合”，并保留原因及标签。在“黑名单”页查看拦截次数、最近拦截时间和撤销记录。撤销立即停止后续拦截，原机会保留“不适合”标签。
- 单帖先提取信号和动态摘要。达到简报触发条件后，只用触发简报的核心买方信号（优先付费信号，其次为强买方信号），向量输入仅为该信号的任务／痛点文本。手动聚类综合以聚类锚点为准。任务匹配命中会跳过简报 AI，已提取的动态摘要按原规则保留。
- 已有黑名单条目在首次匹配时从保存的关联信号生成任务向量。缺少信号或生成失败的条目会标注“沿用旧版匹配”，继续使用原买方信号向量和简报后的机会全文向量，服务重启后可重试。新版条目只做任务匹配。补充向量只写入黑名单，不回填历史帖子、机会或信号，也不调用 AI 接口。
- 用环境变量 `OPPORTUNITY_BLACKLIST_SIMILARITY` 调整余弦相似度阈值，修改后重启，等于阈值也命中。任务匹配默认 **0.85**，任务文本已经去掉独立的角色字段，再采用偏保守的起始阈值以降低无关任务被拦截的风险。沿用旧版匹配的条目默认仍为 **0.80**。两个默认值均可被上述变量覆盖。0.85 尚未在真实向量样本上校准。
- 采集汇总的“黑名单拦截 N 条”可打开黑名单页最近 20 条拦截明细。每个条目可展开查看自己的最近 20 条明细，并直接撤销。每次拦截只记录最佳命中，明细包含帖子 ID、标题和链接、命中条目、阶段、相似度和时间。手动聚类综合记录锚点帖子。数据库全局保留最近 1000 条明细，累计拦截次数继续保留。

在「机会收件箱」任意列表或机会详情点击「备注」，可记录想法、关键点和下一步。每条机会可保存一份多行备注，列表展示前两行，详情展示全文。清空后保存可移除备注。手动新增时填写的备注也可以继续编辑。

也可以手动新增机会。手动机会使用 `origin_type = manual` 并可保存较长的 `manual_notes`。保存后清空筛选并返回「待查看」，也可从保存提示直接打开详情。手动机会按标签出现在对应列表，例如标记为重点关注后可在「重点关注」查看。系统仍会生成向量并提示相似项，但不会自动与历史机会合并，避免覆盖人工判断。

### 采集管理

采集触发区显示最近结束的信号分析批次。处理帖子数为成功提取的帖子数（包含零信号），保留和丢弃数汇总该批次的提取记录，失败数为提取失败次数。仅发现帖子不产生信号批次；早期版本的提取记录可能没有批次归属。

采集源支持：

- 添加 / 恢复采集源
- 启用 / 禁用采集源
- 设置发现帖子上限、分析帖子上限和复查小时数
- 查看采集 URL
- 测试发现帖子，预览指定列表页会有哪些 URL 加入观察池
- 清空某个采集源已采集的数据
- 软删除采集源
- 配置 URL 正则替换规则
- 配置 URL 过滤规则
- 配置内容清洗规则
- 输入 URL 测试当前内容清洗规则，查看采集原始 HTML、`content_root` 后、`css_selector` 后、`keyword` 后和最终轻量 HTML
- 配置硬过滤关键词

采集分两步执行：

1. 发现帖子：从种子页提取帖子 URL，先经过 URL 正则替换和去重，再经过 URL 规则过滤，最后按“发现帖子上限”加入观察池。
2. 分析到期帖子：按“分析帖子上限”从观察池取出达到复查时间的帖子，再执行打开文章页、内容清洗、发送给 AI、机会入库等原有流程。

URL 正则替换规则按采集源单独配置，可设置多条，按创建顺序依次执行。替换使用 JavaScript 正则表达式并默认全局替换，`replacement` 可以留空，用来删除匹配内容。替换后的 URL 必须仍是有效的 `http://` 或 `https://` 地址，否则会被丢弃；如果多个原始 URL 被替换成同一个 URL，只保留一个。后续的 URL 过滤、`seen_urls` 去重、`posts` 比较和入库都使用替换后的 URL。已有历史 URL 不会被追溯修改。

URL 过滤规则和 URL 正则替换规则都支持两种正则写法：可以只填写 `blackhatworld\.com/seo/`，也可以填写 JavaScript 字面量格式 `/blackhatworld\.com\/seo\//` 或带 flags 的 `/pattern/i`。

每个采集源都可以在 Web 的“采集源管理”里单独设置复查小时数，默认 24 小时。`seen_urls.status = 'observing'` 表示 URL 已进入观察池、等待到期分析；`seen_urls.status = 'processed'` 表示已经分析或确认处理。到期时间不单独存储，而是用 `seen_urls.discovered_at + 当前采集源复查小时数` 实时计算，所以修改复查小时数会立即影响观察池里的 URL。

多 API 分析时，每个 endpoint 独立记录结果。帖子只有在至少一个 endpoint 返回 `success` 后才会标记为 `completed` 并把 URL 置为 `processed`；如果全部失败，帖子会保留为 `failed_retryable`，URL 继续保持 `observing`，后续只重试尚未成功的 endpoint。

分析到期帖子时，只会从已经到期的 URL 中取数，并优先分析 `discovered_at` 最新的帖子，避免先处理过老内容。

人工确认模式会在正式执行采集前打开待检查页面：发现任务打开采集源入口 URL；分析任务打开该采集源第一个到期观察 URL；全量任务会为每个相关采集源各打开一个页面。该阶段不会写入 `seen_urls`，也不会清洗正文或调用 AI，直到用户在 Web UI 点击“确认继续”。

内容清洗规则类型：

| 类型 | 作用 |
| --- | --- |
| `content_root` | 正文区域选择器。配置后只提取匹配区域内的文本，例如 `article`、`.message-content`、`.post-body` |
| `css_selector` | 删除选择器。用于删除正文区域内或整页中的广告、导航、签名、按钮等元素 |
| `keyword` | 删除包含关键词的元素。用于清理固定文案、广告块或无关提示 |

如果没有启用 `content_root` 规则，系统会继续从整页 `body` 提取文本。论坛类网站建议优先配置正文区域规则，再用删除规则清理签名、引用和广告。

“测试清洗”会展示分步结果：前几步显示用于规则匹配的 HTML，最后一步显示送入 AI 前的轻量 HTML。这样可以判断是页面采集、正文区域选择、CSS 删除、关键词删除还是最终截断出了问题。

内容页清洗最终不再输出纯文本，而是输出轻量语义 HTML：删除高噪音标签及其内容，保留其它内容标签，移除所有属性并压缩空白。这样能保留标题、段落、列表和容器边界，避免多段内容粘连，同时减少样式和行为噪音。

### 垂直市场雷达

雷达面向 marketplace 等页面上的新增链接人工观察，不等同于 AI 机会分析：

1. 创建项目，设置对象类型；在项目内新增采集源和一个或多个列表页面。页面可以是普通单页，也可以使用 URL 模板配置分页起点与最多页数。
2. 为页面保存 CSS 或 XPath 链接提取规则；可先点击“测试规则”预览，不写入数据库。分页预览会按页展示诊断信息。
3. 点击“运行一次采集”，系统先通过真实 Chrome 打开相关采集源首页。确认登录、Cloudflare / 真人验证和页面内容正常后，再继续正式采集。
4. 系统提取 `raw_name`、`raw_url` 与 `normalized_url` 并写入 `radar_raw_items`；原始去重依据链接而不是文本。
5. 在“链接发现 / 阅读队列”中把条目标为未阅、不重要、稍后查看、收藏或忽略，再逐条映射；也可预览后批量将 URL 路径建议名映射到 entity。
6. 在“新发现”和“跨站分布”中查看结果；跨站分布只统计已人工归一化条目。

当前版本的边界：

- 仅支持手动触发，不支持定时任务；UI 会先调用独立的 `run-preflight` 打开各来源首页供人工确认，再调用返回 JSON 的正式运行接口。雷达尚未接入“采集管理”的 SSE 任务流。
- 雷达采集不调用 AI，不使用机会评分、硬过滤或向量去重。
- `normalized_url` 是由链接自动生成的原始去重字段，不是 `unique_name`；跨站统计仍按人工映射后的 entity 聚合，不按 URL 聚合。
- 新 raw item 默认进入 `review_status = unread` 阅读队列；可改为 `irrelevant`、`later`、`favorite` 或 `ignored`。批量 URL 建议名归一化默认只处理收藏和稍后查看的未归一化链接，也可显式处理当前筛选结果。
- 页面支持普通单页与 URL 模板分页两种模式；分页采集遇到空页或本次运行中全部链接已在前序分页出现时会提前停止，避免无意义地继续翻页。运行时也可以只选择一个采集源。
- URL 建议名批量归一化只按每条链接生成的 `unique_name` 映射，不读取或写入 `radar_entity_aliases`；alias 仅用于无链接旧数据兼容。
- XPath 为基础选择器支持，复杂真实页面建议先运行“测试规则”；结果异常时优先改用 CSS selector。
- `radar_raw_items` 保留采集历史及首次/最近出现时间；同一来源下相同 `normalized_url` 重复采集会更新出现次数。
- “取消映射”仅将 raw item 设为未归一化；旧版无链接条目已有的 alias 兼容记录会保留。
- 删除 entity 是更强操作：会将指向它的 raw item 重新设为未归一化，并删除其 alias；历史运行和 observation 可以保留。
- 项目详情中的“清空本项目已采集数据”会删除该项目的运行、raw item、entity、alias 与 observation 结果，但保留来源、页面和提取规则，供重新采集。
- 页面没有提取到任何 item 时不会写入垃圾 raw item；登录/验证提示页会作为失败结果呈现。

### Google Trends 飙升词

打开「Google Trends 飙升词」，编辑、启停或删除种子词。首次初始化预置 `buy`。勾选已启用的种子词、一个或多个类别（例如 `Games`）和时间窗，再选择一个地区或全球。类别与地区由 DataForSEO 接口加载，在进程内缓存 24 小时。

点击「预览并提交」会显示组合数、去重后的任务数和预估美元费用。确认后，每个任务只提交一个关键词。时间窗为截至北京时间昨天的 7、30、90 或 365 个完整自然日。任务按规范化种子文本、类别、地区和实际起止日期去重，修改或删除种子词后，任务和词表仍显示提交时的文本。同一组合每天可形成新的日期窗口。

任务结果经独立回调端口入库。点击「刷新记录」查看结果，或点击「手动补取结果」，先查 `tasks_ready`，再通过 `task_get` 补取本地已有的任务；就绪列表暂时不可用时，也会尝试已知任务 ID。提交超时按已预留费用计算，保留记录等待回调或补取。成功提交返回的实际费用为准，`task_get` 报告的零元取回费不会覆盖该费用；如果提交响应丢失且结果未提供收费，表中显示未知，预算继续计入预留金额。每日上限按北京时间计数，并包含当日已预留的提交尝试。

选择一个类别查看词表和候选。词表保留 `rising` 的原始增长值，`Breakout` 计 100 分，数值按 `min(99, round(25 × log10(1 + 增长值)))` 转成排序分，其他字符串保留原值并计 0 分。候选排除硬过滤关键词，将同一类别中的相同词合并，并按内容词重合程度分组。点击「带入手动机会」会预填证据，保存后可使用现有机会实验流程。

#### 趋势数据与 AI 预筛选指令

在「Google Trends 飙升词」内切到「趋势数据」，可按类别、种子词、地区、时间窗长度、关键词、最低得分和状态筛选。点击「筛选」后，SQLite 将匹配的记录按规范化关键词合并并按每页 50 条返回；次数是匹配的任务数，来源栏汇总匹配的种子、类别、地区和日期。最高分记录提供关键词原文、增长值和对比日期；同分取增长值更高的一条。默认按得分、增长值降序，也可按增长值（`Breakout` 在数值之前，非数值在数值之后）或最近出现（匹配任务中最新的创建时间）排序。

收藏、忽略和恢复按词保存，重新采集不会改变标记，默认隐藏已忽略的词。任务、原始结果和费用不会被删除。每行的「全球」「美国」在新窗口打开 Google Trends，以该行最高分记录的起止日期与基准词对比；基准词默认为 `osrs gold`，可保存为本机偏好。

「AI 预筛选指令」使用已应用的筛选和排序，从第一页起取前 N 个不含已忽略的词（默认 50，最多 500）。开头语可直接编辑、保存为默认或恢复初始值，可选附带增长值和类别。生成文本可再编辑并复制。此操作只读取本地数据、生成文本，不调用 AI 或 DataForSEO，不产生费用。

#### 本机配置与回调隧道

在已被 Git 忽略的 `.env` 或系统环境变量中配置下表。`npm start` 会加载 `.env`。

Windows 托盘在仓库根目录执行 `npm start`（即 `node --env-file-if-exists=.env server.js`）。配置了回调密钥时，回调监听随主服务启动和停止，没有独立开关；托盘也不控制作为 Windows 服务运行的 `cloudflared`。

- 「打开 Trends 页面」直达 `http://localhost:4000/#trends`。
- 「Trends 回调状态」打开独立控制台窗口，显示 `127.0.0.1:4010` 能否连接、`.env` 中配置的公网域名根路径 GET 结果（超时 3 秒，HTTP 2xx 或 404 视为正常），以及四项 `.env` 配置的有无。窗口不显示配置值，不依赖 Windows 托盘通知，按回车关闭。该检查只读取 `.env` 中的配置，不验证 DataForSEO 凭据或实际回调投递。
- 「采集等待期间阻止睡眠」默认关闭；手动勾选后，在取消勾选或退出托盘之前阻止系统自动睡眠，不阻止关屏，也不会随采集任务自动切换。

| 环境变量 | 用途与默认值 |
| --- | --- |
| `DATAFORSEO_LOGIN`、`DATAFORSEO_PASSWORD` | DataForSEO API 登录名和 API 密码 |
| `TRENDS_CALLBACK_SECRET` | 24–128 字符的随机回调密钥，允许字母、数字、`_`、`-` |
| `TRENDS_CALLBACK_BASE_URL` | Cloudflare 命名隧道的固定 HTTPS 域名，例如 `https://trends.example.com` |
| `TRENDS_CALLBACK_PORT` | 本机回调端口，默认 `4010` |
| `TRENDS_DAILY_TASK_LIMIT` | 北京时间每日任务数上限，默认 `100` |
| `TRENDS_TOTAL_BUDGET_USD` | 此本地数据库的累计 Trends 预算，默认 `5` 美元 |
| `TRENDS_TASK_ESTIMATE_USD` | 单任务预算预留，默认按 Google Trends Standard 价 `0.0027` 美元，可按账户实际价格调整 |

将 Cloudflare 命名隧道的固定公开域名指向 `http://127.0.0.1:4010`（使用自定义端口时同步修改）。配置后重启服务。DataForSEO 通过 `POST /cb/:secret?id=$id&ref=<本地任务引用>` 交付结果；回调监听仅绑定本机回环地址，主端口仅提供 UI 和管理 API。回调接受普通或 gzip 内容，先保存解压后的原始响应，再按任务 ID 解析入库。数据库可能含有服务商原样回传的回调 URL，应保持为 Git 忽略的本地文件。

离线验证命令为 `node scripts/test-trends.js`。`scripts/fixtures/trends-sandbox.json` 是一次 Sandbox 提交后取回的固定响应，任务 ID 已替换；它只含 graph。`trends-sandbox-features.json` 是 Sandbox 的固定样本，包含真实的 `data.rising` 容器，列表为空。测试在该结构内注入数字、字符串和 `Breakout` 条目，并用本机回环连接验证端口隔离、gzip 和补取。正式账户的付费任务及隧道回调需在本机部署后验证。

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

## AI 分析逻辑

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

## 历史评分兼容

新 AI 输出不再要求评分字段。旧数据或兼容调用方只有在以下六个字段都存在且为 `0` 到 `10` 的有效数字时，程序才会计算 `overall_score`：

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

结果保留两位小数。评分字段缺失时 `overall_score` 保存为 `NULL`，不会阻止机会入库，也不参与默认排序。

## 硬过滤

入库 `opportunities` 前会执行 `hardRejectOpportunity`，但规则不再写死在程序里。

硬过滤目前只按 Web 界面中配置的关键词触发：

- 在“采集管理”里的“硬过滤关键词”区域新增关键词。
- 关键词启用后，如果机会的标题、类型、目标用户、痛点、方案、商业模式、流量渠道或风险描述中包含该关键词，就会被硬过滤拒绝。
- 被硬过滤拒绝的机会不会写入 `opportunities`。
- 未配置任何关键词时，硬过滤不会按关键词拒绝机会。

历史评分和扩展字段仍保留在数据库中，但不再要求 AI 返回，也不再作为新机会卡片的展示重点。

## 配置文件

主要配置在 `config.js` 中。AI 从 `AI_ENDPOINTS` 配置池读取接口，单帖分析默认使用设置页首个勾选的可用项，不并发调用。勾选集合保存在本地 SQLite，服务重启后仍然保持。首次启动默认勾选当时全部可用接口，之后新增接口默认未勾选。最常用的做法是直接修改文件中的 `configuredAiEndpoints` 数组。`DEEPSEEK_*` 仅为旧环境变量启动方式保留兼容，不需要与数组重复配置。

| 配置项 | 说明 |
| --- | --- |
| `configuredAiEndpoints` | 直接写在 `config.js` 中的接口数组，推荐从这里开始配置 |
| `AI_ENDPOINTS` 环境变量 | 可选的 JSON 数组；设置后整体覆盖 `configuredAiEndpoints` |
| `DEEPSEEK_*` 环境变量 | 兼容旧启动方式，仅填充默认 DeepSeek 接口 |
| `DB_PATH` | 数据库路径，默认 `./data/opportunity.db` |
| `CHROME_DEBUG_URL` | Chrome 调试端口地址，默认 `http://localhost:9222` |
| `PLAYWRIGHT_HEADLESS` | Playwright 是否无头运行，默认 `false` |
| `CRAWL_DELAY_MIN` | 采集最小延迟，毫秒，默认 `2000` |
| `CRAWL_DELAY_MAX` | 采集最大延迟，毫秒，默认 `5000` |
| `MAX_CONTENT_CHARS` | 正文最大字符数，默认 `3500` |
| `PORT` | Web 服务端口，默认 `4000` |

## 数据库表结构

数据库中的时间字段统一保存为 JavaScript 毫秒时间戳，例如 `created_at`、`seen_at`、`discovered_at`、`processed_at`、`crawled_at`、`last_discovered_at`、`last_analyzed_at`。Web 显示时间时按浏览器所在 Windows 当前时区格式化。

| 表名 | 说明 |
| --- | --- |
| `app_metadata` | 数据库迁移元数据与轻量应用设置，例如正式分析参与 endpoint id 集合 |
| `sources` | 采集源配置，包含 `source_type`、复查小时数、最后发现时间和最后分析时间 |
| `url_rules` | URL 过滤规则；`pattern` 按 JavaScript 正则表达式匹配 |
| `url_replace_rules` | URL 正则替换规则，用于在过滤和去重前规范化采集到的 URL |
| `content_clean_rules` | 内容清洗规则 |
| `seen_urls` | 已见 URL 记录，用于去重；通过 `status` 区分观察中和已处理，通过 `post_id` 表示是否已入库到 `posts` |
| `posts` | 采集并入库的帖子元数据；不保存清洗正文和原始 HTML |
| `opportunities` | 创业机会情报表，支持系统/手动来源、拒绝原因，并保存生成系统机会的 AI endpoint index、host、provider、model 和 thinking 信息 |
| `post_digests` | 动态摘要；每帖最多一条，保存分类、摘要、引文、阅读状态与创建时间 |
| `post_opportunities` | 帖子和机会的关联表，用于追溯每个机会来自哪些帖子 |
| `post_ai_analyses` | 每个帖子在每个参与 endpoint 下的独立分析结论、状态和耗时 |
| `post_ai_opportunity_results` | 每个 endpoint 返回的方向快照、统一机会关联和硬过滤原因 |
| `opportunity_blacklist` | 拉黑来源机会、标题、启用状态、时间、拦截计数及任务和兼容向量 |
| `opportunity_blacklist_hits` | 最近 1000 条黑名单拦截明细 |
| `opportunity_vectors` | 机会向量表，单独保存向量及其所属 `opportunity_id`，用于避免相似机会重复入库 |
| `hard_reject_rules` | Web 可配置的硬过滤关键词 |
| `ai_request_logs` | 每次 AI 分析或设置页检测的 `request_type`、endpoint、状态、耗时与结果统计日志 |
| `radar_projects` | 垂直市场雷达项目及对象类型配置 |
| `radar_sources` | 雷达项目内的采集来源配置 |
| `radar_pages` | 雷达待采集页面配置，支持普通单页或 URL 模板分页 |
| `radar_extract_rules` | 页面 CSS/XPath 链接提取规则；保留旧 item/name/link selector 字段以兼容历史数据 |
| `radar_runs` | 每次手动雷达运行的状态和提取数量 |
| `radar_raw_items` | 提取出的原始链接证据、规范 URL、出现次数、阅读状态与当前 entity 映射 |
| `radar_entities` | 人工维护的规范对象 `unique_name`，支持软删除 |
| `radar_entity_aliases` | 旧版无链接 raw item 的人工 alias 兼容映射 |
| `radar_observations` | 映射后的历史辅助 observation；正式跨站分布以当前 raw item 映射为准 |
| `trends_seeds` | 手动配置的种子词及启停状态 |
| `trends_settings` | 默认种子词的一次性初始化标记 |
| `trends_tasks` | 种子、类别、地区和日期快照，提交状态、预算预留与实际费用（整数微美元） |
| `trends_raw_results` | 按任务 ID 与内容哈希保存的原始响应 |
| `trends_queries` | 按任务 ID 和规范化词文本去重的飙升词、增长值与排序分 |
| `trends_word_status` | 按规范化关键词保存收藏和忽略状态 |
| `trends_data_preferences` | 保存趋势对比基准词和 AI 预筛选开头语 |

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
- `risk_points`
- `existing_alternatives`：只记录原文提及的现有替代产品或服务及明确给出的价格，无则为 `未提及`。
- `where_to_find`：只记录原文支持的目标人群社区或渠道，无法确定则为 `未知`。
- `next_validation_steps`
- `label`
- `created_at`

`next_validation_steps` 使用 JSON 字符串存储。历史扩展列和评分列继续保留，避免破坏已有数据库。

机会详情采用决策简报：单帖和聚类简报展示需求、痛点强度和引文、难点、现有办法及结论，待验证问题默认折叠；证据区增加相似需求统计。首页「待筛选机会」与收件箱「待查看」均包含所有待查看机会，覆盖当前评分记录和历史记录。收件箱的「全部」「重点关注」「可以考虑」「稍后再看」「已拒绝」涵盖手动机会与当前评分范围内的系统机会（A/B 级单帖与聚类简报，以及有 1 或 2 级付费证据的 V2 机会），其余系统机会可从「历史」查看。

## API 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` | Web 界面 |
| GET | `/api/sources` | 获取所有采集源 |
| POST | `/api/sources` | 新增采集源，支持 `sourceType`、`discoverPageLimit`、`analyzeLimit` 和 `observationDelayHours` |
| DELETE | `/api/sources/:id` | 软删除采集源，隐藏配置但保留全部数据 |
| POST | `/api/sources/:id/toggle` | 启用/禁用采集源 |
| POST | `/api/sources/:id/max-pages` | 更新采集源分析帖子上限（兼容旧接口） |
| POST | `/api/sources/:id/crawl-settings` | 更新采集源发现帖子上限、分析帖子上限和复查小时数 |
| POST | `/api/crawl-profiles/crawl-settings/batch` | 按 `ids` 批量更新选填的 `discoverPageLimit`、`analyzeLimit` 和 `observationDelayHours`，返回 `count` |
| DELETE | `/api/sources/:id/collected-data` | 清空某个采集源已采集的数据 |
| DELETE | `/api/database/reset` | 重置数据库，需传 `confirm: true` 和 `phrase: "RESET DATABASE"` |
| GET | `/api/sources/:id/collected-urls` | 分页查看某个采集源采集到的 URL |
| DELETE | `/api/sources/:id/observed-url` | 删除某个未处理观察 URL |
| GET | `/api/sources/:sid/url-rules` | 获取 URL 过滤规则 |
| POST | `/api/sources/:sid/url-rules` | 新增 URL 过滤规则，`pattern` 使用 JavaScript 正则表达式 |
| POST | `/api/url-rules/:id/toggle` | 启用/禁用 URL 规则 |
| DELETE | `/api/url-rules/:id` | 删除 URL 规则 |
| POST | `/api/sources/:sid/url-rules/test` | 测试 URL 规则 |
| POST | `/api/sources/:sid/url-pipeline-test` | 打开列表页测试 URL 过滤与替换链路，不入库 |
| GET | `/api/sources/:sid/url-replace-rules` | 获取 URL 正则替换规则 |
| POST | `/api/sources/:sid/url-replace-rules` | 新增 URL 正则替换规则 |
| POST | `/api/url-replace-rules/:id/toggle` | 启用/禁用 URL 正则替换规则 |
| DELETE | `/api/url-replace-rules/:id` | 删除 URL 正则替换规则 |
| POST | `/api/sources/:sid/url-replace-rules/test` | 测试 URL 正则替换规则 |
| GET | `/api/sources/:sid/clean-rules` | 获取内容清洗规则 |
| POST | `/api/sources/:sid/clean-rules` | 新增内容清洗规则 |
| POST | `/api/clean-rules/:id/toggle` | 启用/禁用清洗规则 |
| DELETE | `/api/clean-rules/:id` | 删除清洗规则 |
| POST | `/api/sources/:sid/clean-rules/test` | 测试内容页采集和清洗规则，返回采集 HTML、各清洗步骤和最终轻量 HTML |
| POST | `/api/sources/:sid/discover-test` | 测试发现帖子流程，预览指定列表页会有哪些 URL 加入观察池，不写入数据 |
| POST | `/api/preflight/:id/continue` | 人工确认模式下确认继续当前采集任务 |
| POST | `/api/preflight/:id/cancel` | 人工确认模式下取消当前采集任务 |
| GET | `/api/hard-reject-rules` | 获取硬过滤关键词 |
| POST | `/api/hard-reject-rules` | 新增硬过滤关键词 |
| POST | `/api/hard-reject-rules/:id/toggle` | 启用/禁用硬过滤关键词 |
| DELETE | `/api/hard-reject-rules/:id` | 删除硬过滤关键词 |
| POST | `/api/crawl/source/:sourceId` | 对指定源连续执行发现帖子和分析到期帖子，SSE 实时日志 |
| POST | `/api/crawl/source/:sourceId/discover` | 对指定源执行发现帖子，写入观察池 |
| POST | `/api/crawl/source/:sourceId/analyze` | 对指定源执行分析到期帖子 |
| POST | `/api/crawl/all` | 对所有启用源连续执行发现帖子和分析到期帖子，SSE 实时日志 |
| POST | `/api/crawl/all/cycle` | 先发现全部，再分析到期帖子，整轮返回一次 SSE 完成摘要 |
| GET / PUT | `/api/crawl/completion` | 读取完成后设置和倒计时，或更新 `action`（`none` / `hibernate` / `sleep`） |
| POST | `/api/crawl/completion/:id/cancel` | 取消指定的电源倒计时 |
| POST | `/api/crawl/tasks/:id/cancel` | 手动停止由采集事件流返回任务 ID 的当前任务 |
| POST | `/api/crawl/all/discover` | 对所有启用源执行发现帖子 |
| POST | `/api/crawl/all/analyze` | 对所有启用源执行分析到期帖子 |
| GET | `/api/opportunities` | 分页获取机会情报及 `similar_post_count`；`scoreScope=current` 包含手动机会、A/B 级单帖与聚类简报及有付费证据的 V2 机会，`scoreScope=history` 为其他记录，不传则不限制 |
| GET | `/api/post-digests` | 按 `status`（`unread` / `read` / `favorite`，默认 `unread`）和 `page` 分页查看动态 |
| PATCH | `/api/post-digests/:postId` | 传入 `status` 更新动态状态 |
| GET | `/api/posts/comparison` | 分页获取帖子多 API 对比列表 |
| GET | `/api/posts/:id/comparison` | 获取单个帖子的 endpoint 分析与方向详情 |
| POST | `/api/opportunities` | 手动新增机会，始终保留独立记录 |
| GET | `/api/opportunities/:id` | 获取机会详情，含关联帖子、来源和 `similar_demand`（相似帖与来源数、最早和最近时间、付费篇数及原帖链接） |
| GET | `/api/opportunities/:id/posts` | 分页获取关联帖子，含全量 `total`、`source_count` 及每帖最多两条 `evidence_quotes` |
| PATCH | `/api/opportunities/:id/notes` | 保存或清空机会备注，传入 `manual_notes` 字符串（最多 20000 字符） |
| POST | `/api/opportunities/:id/label` | 更新机会标签。标为 `rejected` 时可传 `reason`、`reasonTag` 和 `blacklist: true` |
| GET | `/api/opportunity-blacklist` | 查看黑名单状态和拦截统计 |
| GET | `/api/opportunity-blacklist/hits` | 查看全局最近 20 条拦截明细 |
| GET | `/api/opportunity-blacklist/:id/hits` | 查看指定条目最近 20 条拦截明细 |
| POST | `/api/opportunity-blacklist/:id/revoke` | 按来源机会 ID 撤销拦截 |
| GET | `/api/stats` | 获取统计数据 |
| GET | `/api/settings/ai-endpoints` | 获取脱敏后的 AI endpoint 配置 |
| POST | `/api/settings/ai-endpoints/:index/test` | 检测单个 AI endpoint |
| POST | `/api/settings/ai-endpoints/selection` | 保存正式分析参与 endpoint id 集合 |
| POST | `/api/settings/ai-endpoints/test-all` | 依次检测全部 AI endpoint |
| GET | `/api/ai-endpoint-stats` | 获取 AI endpoint 日志统计 |

### 垂直市场雷达 API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET/POST | `/api/radar/projects` | 列出/创建雷达项目 |
| GET/PUT/DELETE | `/api/radar/projects/:id` | 获取、更新或软删除雷达项目 |
| GET/POST | `/api/radar/projects/:projectId/sources` | 列出/创建项目采集源 |
| PUT/DELETE | `/api/radar/sources/:id` | 更新或软删除雷达采集源 |
| GET/POST | `/api/radar/projects/:projectId/pages` | 列出/创建项目页面 |
| PUT/DELETE | `/api/radar/pages/:id` | 更新或软删除雷达页面 |
| GET/POST | `/api/radar/pages/:pageId/extract-rules` | 列出/创建页面提取规则 |
| PUT/DELETE | `/api/radar/extract-rules/:id` | 更新或删除提取规则 |
| POST | `/api/radar/pages/:pageId/extract-test` | 使用已保存或临时链接规则预览 `raw_name`、`raw_url`、`normalized_url`，不入库 |
| POST | `/api/radar/projects/:projectId/run-preflight` | 在真实 Chrome 打开相关来源首页，供人工确认登录和访问验证 |
| POST | `/api/radar/projects/:projectId/run` | 手动运行启用页面采集；可传 `source_id` 只运行单一来源；按规范链接写入/更新 raw items，返回 JSON |
| DELETE | `/api/radar/projects/:projectId/collected-data` | 清空当前项目的雷达结果数据，保留采集配置；要求 `confirm: true` |
| GET | `/api/radar/projects/:projectId/raw-items` | 分页查询 raw items，支持阅读状态、归一化状态、页面与关键词筛选 |
| POST | `/api/radar/raw-items/:rawItemId/review-status` | 更新 raw item 阅读状态，可附带 `review_note` |
| POST | `/api/radar/projects/:projectId/raw-items/bulk-review-status` | 按当前筛选条件批量更新 raw item 阅读状态 |
| POST | `/api/radar/projects/:projectId/auto-normalize-preview` | 预览按 URL 建议名批量归一化统计和样例，不写库 |
| POST | `/api/radar/projects/:projectId/auto-normalize-apply` | 事务执行按 URL 建议名批量归一化，不使用名称 alias |
| GET/POST | `/api/radar/projects/:projectId/entities` | 列出/创建规范 entity |
| PUT/DELETE | `/api/radar/entities/:id` | 更新或删除 entity；删除会解除 raw item 映射并清理 alias |
| POST | `/api/radar/raw-items/:rawItemId/map` | 将 raw item 映射到已有或新建 entity；链接型条目不按重复文本建 alias |
| POST | `/api/radar/raw-items/:rawItemId/unmap` | 取消当前映射；旧版无链接条目的兼容 alias 可保留 |
| GET | `/api/radar/projects/:projectId/entities/distribution` | 按当前 `entity_id` / `unique_name` 映射查询跨站分布 |
| GET | `/api/radar/projects/:projectId/summary` | 查询项目汇总计数 |

### Google Trends 飙升词 API

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/trends/catalog` | 从 DataForSEO 查询类别和地区 |
| GET/POST | `/api/trends/seeds` | 列出或新增种子词，新增接收 `keyword`、`enabled` |
| PUT/DELETE | `/api/trends/seeds/:id` | 修改、启停或删除种子词 |
| POST | `/api/trends/preview` | 接收 `seedIds`、`categories`、`windows` 和 `location`（全球为 null），返回去重数、预估费、限制信息和预览凭证 |
| POST | `/api/trends/submit` | 用同一组选项、`quote` 及 `confirm: true` 确认提交，重新检查限额 |
| POST | `/api/trends/recover` | 从 `tasks_ready`、`task_get` 手动补取结果 |
| GET | `/api/trends/tasks` | 分页查询历史与费用，可按类别筛选 |
| GET | `/api/trends/results?category=...` | 查询单一类别的飙升词及候选聚类 |
| GET | `/api/trends/data/options` | 从本地采集记录读取筛选选项，同时返回已保存的偏好 |
| GET | `/api/trends/data` | 查询合并后的词表；支持 `category`、`seed`（规范化种子词）、`location`、`days`、`search`、`minScore`、`status`、`sort`、`page` |
| PUT | `/api/trends/data/status` | 接收 `key`（规范化关键词）和 `status`（`favorite`、`ignored` 或 `normal`） |
| PUT | `/api/trends/data/preferences` | 保存 `baseline`、`opening`，传 `null` 恢复对应默认值 |
| POST | `/api/trends/data/prompt` | 接收与词表相同的筛选和排序以及 `limit`、`opening`、`includeDetails`，返回 `count` 和 `text` |
| POST | `/cb/:secret?id=...&ref=...` | DataForSEO 原始结果回调，仅本机独立端口 |

## 注意事项

- 向量模型首次运行会自动下载，缓存保存在项目目录 `data/models`；机会向量单独保存在 `opportunity_vectors` 表，用于相似机会合并。
- `start_chrome.bat` 使用独立 `data/chrome-profile`，不影响日常 Chrome。
- `data/chrome-profile` 会保存登录状态，但网站仍可能要求重新登录或重新通过访问验证。
- `test.js` 只用于验证采集模块，不写入数据库，也不会调用 AI。
- 正式采集请使用 Web 界面中的“采集管理”，不要直接运行爬虫模块。
- 垂直市场雷达目前使用独立的手动预检和 JSON 运行接口；它不调用 AI，也没有接入原有 SSE 任务流。
- 列表页和内容页采集不再等待网络完全空闲，而是等待 DOM 可读和链接/正文内容短暂稳定，以兼容持续发起网络请求的现代网页。
- 正文超过 `MAX_CONTENT_CHARS` 会自动截断，以控制 token 消耗。
- AI 分析耗时会受正文长度、网络和 DeepSeek 服务端负载影响，几十秒并不罕见。
- AI 响应解析或结构校验失败时，脱敏后的前 2000 个字符只保存到 `runtime-logs-delete-periodically/ai-response-diagnostics/`，最多保留 20 份。采集日志只引用诊断文件路径，目录已加入 Git 忽略规则。
- 采集日志通过 SSE 实时推送，同一条日志也会增量写入 `runtime-logs-delete-periodically`。采集管理页可筛选信息、警告和错误，按关键词搜索，逐篇展开或折叠。日志每行最多 800 个字符，每篇最多 8000 个字符。仅记录正文长度、检查结果和脱敏后的错误摘要。
- 每轮日志汇总记录实际进入处理的帖子、各结果数量、耗时、各模型调用次数及接口报告的 token。动态入库可与黑名单拦截、弱信号、硬过滤或分析失败同时计数。未报告 token 的调用单独计数，采集汇总条和信号提取批次仍使用各自原有统计。
- 默认数据库路径为 `data/opportunity.db`。

## 主要文件

| 文件 | 说明 |
| --- | --- |
| `server.js` | Express 服务与采集流程编排 |
| `crawler.js` | Playwright 采集核心模块 |
| `ai.js` | OpenAI-compatible 多 endpoint 分析模块 |
| `opportunityRules.js` | 机会评分和硬过滤规则 |
| `vectorizer.js` | 本地向量模型模块 |
| `db.js` | SQLite 数据库模块 |
| `cleaner.js` | HTML 正文清洗模块 |
| `radarExtractor.js` | 垂直市场雷达 CSS/XPath 链接提取与 URL 规范化模块 |
| `urlFilter.js` | URL 过滤规则模块 |
| `urlRewriter.js` | URL 正则替换规则模块 |
| `config.js` | 项目配置文件 |
| `views/index.html` | Web 单页界面 |
| `start_chrome.bat` | 启动带调试端口的独立 Chrome |
| `test.js` | 采集模块验证脚本 |
| `fake-site-server.js` | 本地假网站服务 |
| `fake-site/` | 假网站静态页面，包含普通采集样例与雷达手测页面 |
| `fake-site/RADAR_TEST_PAGES.md` | 垂直市场雷达 fake-site 手测说明 |
| `scripts/test-radar-extractor.js` | 雷达提取器的本地断言脚本 |
| `trends.js` | Trends 管理 API、独立回调监听、预览提交与补取 |
| `trendsClient.js` | DataForSEO Explore 客户端与目录缓存 |
| `trendsStore.js` | Trends 专用 SQLite 表、任务预算和结果写入 |
| `trendsData.js` | 本地词表聚合分页、标记、对比链接及指令生成 |
| `trendsResults.js` | 飙升词解析、打分和候选分组 |
| `scripts/test-trends.js` | 使用 Sandbox fixture 的离线测试 |
| `scripts/test-trends-data.js` | 趋势数据页查询、标记、链接和指令的离线测试 |

## 海外商业项目情报

「采集管理」按规则组配置 `analysis_type`：`demand`（默认，与旧版需求挖掘相同）、`business`（只提取商业项目，不写需求帖子）、`mixed`（同一篇正文供两个独立分支使用）。既有规则组默认仍为 `demand`，没有替 Reddit 或 BlackHatWorld 开启 `mixed`。切换配置不回填已经离开观察池的文章；若此前只跑商业分支，仍在观察池中的文章切换到需求/混合后可以首次运行需求分析。按 URL 手动重抓可抽查历史页面。

- 商业分支在抓取前按规则组与 URL 独立认领。失败、已认领后取消、服务中断均不会自动重放；预检取消尚未认领。`mixed` 中商业失败不阻断需求分析，且需求失败不会重放已经认领的商业提取。
- 只收录页面的单个主体项目。清洗前排除常见侧栏、导航、页脚、赞助和推荐区域；程序要求项目名匹配 Product Hunt 项目路径，其他站点要求主标题（旧快照或缺少主标题时看网页标题）支持该名称。正文出现但无归属依据、明显对比或主体不明确时宁可不入库。路径别名、非常规标题等可能漏收。快照重提取也执行同一规则。
- 旧记录不删除、不重跑。列表可筛选「疑似非主体」，详情按来源提及查看系统判断、确认是主体或人工标记疑似非主体，也可恢复系统判断。提示不改变项目的收藏/忽略状态或原始证据。
- 列表简述优先使用未标错的原文 `description`，其次是身份引文、来源标题；同时展示相应的来源站点及标题、官网候选域名、未标错的定价/收入/用户数证据标记、提及数和审核状态。没有新 AI 调用。
- 界面中文，项目英文原文用 `lang="en"` 标注；不翻译、不存译文。Chrome 可能把混排页识别为中文而跳过英文，可选中英文后右键翻译所选文字；也可点击来源标题，在来源页用 Chrome 整页翻译。浏览器翻译与本系统的提取、存储无关。
- 仅保存能在清洗快照及抓取原文文本中逐字找到的引文与值。收入、定价、用户数还需有原文数字；它们是文章中的**说法**，不代表财务或真实性核验。
- 官网候选从清洗前 HTML 的原始外链提取，不跟随跳转去猜目的地。只有保守规则判为候选、原文明确标示且 AI 原样选中的链接才参与归并；Product Hunt 等平台的通用 CTA、应用商店和 GitHub 链接不能当官网。界面一律标记「未核验」。自动归并只匹配完全一致的主机名（含子域名，如 `www` 不折叠），不按项目名称归并。
- 「商业情报」默认打开「未审核」，可切换到「收藏」或「忽略」；保留搜索、疑似非主体筛选和独立的「疑似重复」入口。点击项目行可原地展开或收起详情，同一时间只展开一项；详情在首次展开时加载。旧详情 URL 仍可打开。
- 未审核的项目可在行内直接收藏或忽略；已处理的项目可移回未审核。项目移出当前页后会自动补位，约 6 秒内可用列表上方的「撤销」恢复原状态。详情保留项目名、`china_notes`、来源提及、引文和提取记录，以及标记证据错误、手动合并、撤销合并和拆分。拆分或标错官网候选后，相关主机不再自动归并，避免重新合回；项目备注永远人工填写。
- 新表：`business_projects`（项目与审核状态）、`business_mentions`（规则组、文章 URL、项目关系）、`business_evidence`（带引文和快照偏移的事实、官网候选及复核记录）、`business_extractions`（认领、结果、模型、时间、候选、清洗快照与抓取原文文本）、`business_merges` / `business_merge_mentions`（人工合并日志）、`business_blocked_hosts`（暂停自动归并的主机）。所有时间戳均为毫秒，提取快照与需求 `posts` 独立保存；勿把含私有内容的 SQLite 库提交到 Git。

| 方法与路径 | 说明 |
| --- | --- |
| `POST /api/sources`、`POST /api/crawl-sites/:siteId/profiles`、`PUT /api/crawl-profiles/:id` | 可传 `analysis_type`，读接口返回 `analysis_type` |
| `GET /api/business/projects` / `GET /api/business/projects/:id` | 分页列表（`q`、`status`、`subject=suspected`、`page`）/ 详情 |
| `PATCH /api/business/projects/:id` / `PATCH /api/business/evidence/:id` | `{name,status,china_notes}` / `{wrong,note}` |
| `PATCH /api/business/mentions/:id/subject` | `{state}`：`auto` 系统判断 / `primary` 确认主体 / `suspected` 标记疑似非主体 |
| `GET /api/business/duplicates` | 同名或 `www` 差异等疑似重复，只作人工提示 |
| `POST /api/business/projects/:id/merge` | 将 `{fromId}` 合入目标项目 |
| `POST /api/business/projects/:id/merges/:mergeId/undo` | 恢复被合并项目与原来源 |
| `POST /api/business/projects/:id/split` | `{mentionIds,name}`；有未撤销人工合并时先撤销 |
| `GET /api/business/extractions` / `GET /api/business/extractions/:id` | 尝试历史（`sourceId`、`url`、`page`）/ 快照与候选 |
| `POST /api/business/extractions/:id/reextract` | 快照重提取；不打开浏览器，不覆盖旧记录 |
| `POST /api/business/recrawl` | 本机逐条 `{sourceId,url}`，同源且限商业/混合规则组；SSE 人工预检后抓取，结果不改变需求状态 |

手动抽查：逐条重抓 30 个有权限访问的实际页面，记录提取 ID、证据是否逐字、数字是否一致、官网是否明确标注、是否需要人工调整。第一终端保持 SSE 连接（`curl.exe -N`）；第二终端拿 `paused_preflight` 的 `taskId`，到 Chrome 检查页面后 `POST /api/preflight/:id/continue` 或 `/cancel`，最终查看 `done` 的 `status` 与提取 ID。任何时候关闭第一终端会取消尚未完成的任务。两个重提取接口只接受本机请求，需 `X-Business-Action: local`。

```powershell
$payload = @{ sourceId = 1; url = 'http://localhost:3100/business/launch.html' } | ConvertTo-Json -Compress
$payload | curl.exe -N -H 'X-Business-Action: local' -H 'Content-Type: application/json' --data-binary '@-' http://localhost:4000/api/business/recrawl
# 在第二终端，以实际 taskId 替换占位符：
Invoke-RestMethod -Method Post "http://localhost:4000/api/preflight/<taskId>/continue"
```

本地页面与操作步骤见 [商业情报 fake-site 验收](fake-site/BUSINESS_TEST_PAGES.md)。
