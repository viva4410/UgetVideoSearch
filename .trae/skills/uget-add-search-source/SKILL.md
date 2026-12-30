---
name: uget-add-search-source
description: 为 uget 影视检索工具新增搜索引擎或资源站采集源。当用户要求添加搜索源、搜索引擎、采集站 API（如新增 Google/Bing/360 或新的苹果CMS资源站）时使用。不用于改 UI 样式、修播放器或排查单个直链失效。

---

# uget 新增搜索源

本项目是 Windows 本地影视资源检索工具（Node 原生 http，无大模型、不下载文件、不内置播放器，只给可复制直链）。新增搜索源分两类：**搜索引擎**（Bing/Google/360，走 `search.mjs` 的发现→抓取→验证链路）和**资源站采集 API**（苹果CMS，走 `sources.mjs`，一次请求返回多线路全集）。动手前先判断属于哪一类。

## 0. 先实测，再写代码

- 用一次性 `node --input-type=module -e "..."` 短脚本直接请求候选源，设置 `AbortSignal.timeout`（8~15 秒）和 Chrome UA，记录 HTTP 状态、耗时、返回结构。
- 本机网络**无系统代理、无环境变量代理**，但可能有代理客户端以 TUN 模式接管（如 fc-core.exe 监听 1080）。排查“浏览器能开、Node 失败”时先跑 `netsh winhttp show proxy`、WinINET 注册表、`Get-NetTCPConnection -LocalPort 1080`，再用 Node 与 `curl.exe` 分别直连对比。以下引擎已实测不可用，不要重复试：DuckDuckGo、Brave、Mojeek、Startpage、Yahoo、百度、Yandex、搜狗、头条、神马。
- Google 曾长期 ECONNRESET；代理 TUN 生效后 Node/curl 可直连 `generate_204`，但**网页搜索对纯 HTTP 只返回 enablejs 重试页（无 h3/结果链接）**，必须用 Playwright + 系统 Chrome 渲染，不能再写 HTML 正则提取。
- 已验证可用：Bing RSS（`https://www.bing.com/search?q=...&format=rss&setlang=zh-CN`）、360（`https://www.so.com/s?q=...`，结果是 `so.com/link` JS 跳转页，需抓 `window.location.replace`）。
- 资源站已验证：`https://www.jisuzy.com/api.php/provide/vod/`、`https://www.hongniuzy2.com/api.php/provide/vod/`；`cj.ffzyapi.com` 超时、`cj.zuidazy.com` DNS 不存在。
- 网络环境事实：Node 直连部分 CDN 证书链不规范，`search.mjs` 顶部已设 `process.env.NODE_TLS_REJECT_UNAUTHORIZED='0'`，新模块若独立运行需自行设置。

## 1. 契约（必须三处一致）

用户勾选的引擎/来源集合是硬契约，**后端不得隐式追加或回退**；只有参数缺省（旧链接）时才注入默认集合。前端复选框 `value`、后端白名单 key、日志/摘要展示名必须一一对应。

## 2. 新增搜索引擎（如 Google、新引擎）

按顺序改 4 个文件，缺一不可：

1. `search.mjs`
   - 在 `so360()` 附近新增 `xxxSearch(query)`：返回 `{ status, links }`。优先找 RSS/JSON 等干净接口；HTML 解析要兼容多种链接形态（如 360 的 JS 跳转、Google 的 `/url?q=` 编码参数），并过滤自身域名。
   - 若目标引擎只对浏览器渲染页返回结果（如 Google），实现为 `xxxSearch(queries, log)` 启动一个 Playwright 浏览器批量处理：结果锚点可能是加密跳转（Google 为 `/goto?url=<token>`），在浏览器上下文用 `context.request.get(href,{maxRedirects:5})` 取 `response.url()` 解析真实地址，解析失败再用 `cite` 文本兜底；检测到 captcha/consent 只记日志跳过，不绕过验证。
   - `runWebSearch(name, genre, emit, log, engines)`：加 `const useXxx = engines.includes('xxx')`；空选判断、查询数组、`log('引擎：...')` 拼接、独立 `if (useXxx)` 请求循环都要加。
   - 受限或需渲染的引擎要控制成本：查询数取 `bingQueries.slice(0,2)` 之类的少量集合，页面等待 3~5 秒，每条查询后保留 `sleep`。
   - 入口 `search()` 的 engines 白名单 filter 与缺省数组都要加新 key；返回 stats 的 `engines` 透传。
   - 失败只记 `Xxx 失败: <message>` 并继续，不得抛出中断整次搜索。
2. `server.mjs`：`ALL_ENGINES` 数组加入 key（顺序即前端展示顺序）。参数解析已做去重与白名单过滤，不要另写解析分支。
3. `public/index.html`
   - 在 `#engineSub` 内加 `<label class="engine-option"><input type="checkbox" class="engine-cb" value="xxx" checked />展示名</label>`；`value` 必须等于后端 key。
   - `finish()` 的 `engineNames` 映射加展示名；空选提示文案同步更新。
4. 默认勾选状态要与既有引擎保持一致（新引擎默认勾选）；若该引擎在本机必然不可用，仍按用户要求加入，但在交付说明中如实告知网络限制，不替用户决定默认关闭。

## 3. 新增资源站采集 API

1. `sources.mjs`：`SOURCES` 数组加 `{ name: '展示名', api: 'https://域名/api.php/provide/vod/' }`。
2. 若返回结构与现有苹果CMS一致（`code/list[].vod_name/vod_year/vod_play_from/vod_play_url`，`$$$` 分线路、`#` 分集、`$` 分 `集名$地址`），复用 `parsePlaySources` 即可；若不同，先打印一条完整样本再写解析，不要凭字段名猜测。
3. 播放地址若为 `/play/短码` 形式，`toDirectUrl()` 会补 `/index.m3u8`；新站若直接给完整 m3u8 则原样保留。先实测短码响应是网页还是 m3u8 再决定转换规则。
4. 匹配逻辑（片名归一化、年份、季数后缀）集中在 `matchScore`，新增站点默认复用，不要为单站写特判。
5. 资源站结果只抽验首选线路首集（`verifyResourceItems`，5 并发），不要全集验证；新站若首集验证失败，日志与卡片状态会如实体现。

## 4. 验证（每次必做）

1. 语法：`node --check search.mjs; node --check server.mjs`；前端用 `node --input-type=module` 读 `public/index.html` 内嵌 `<script>` 并 `new vm.Script(...)` 检查。
2. 命令行直测后端：`node --input-type=module -e "import {search} from './search.mjs'; ..."`，覆盖三种情形——新源单独勾选、与其他源组合、非法/空参数（应被白名单剔除或提示）。
3. 界面用真实浏览器验证（browser_use 子代理）：默认勾选状态、展开/收起、请求 URL 中的参数（`performance.getEntriesByType('resource')` 或网络面板）、日志文案、摘要、控制台无错误。
4. 端口纪律：用户常自己开着 `start.bat`（7717），**不要杀该进程**。需要联调时用临时端口：`$env:NO_OPEN='1'; $env:PORT='7718'; node server.mjs`（PowerShell），测完用 StopCommand 停掉并确认端口释放；7717 上旧进程不会热加载新后端，交付时提醒用户关窗后重新双击 `start.bat`（静态 HTML 实时读取，会出现“新复选框可见但后端不识别”的假象，需用接口实测确认）。
5. 实测样例片名：韩剧《泪之女王》、动漫《进击的巨人》；记录命中条目数、集数、首集时长与总耗时。

## 5. 结果契约

- SSE 事件只有 `stage` / `done` / `error`；`done` 载荷含 `mode`（api/web/mixed）、`items[].kind`（api/web）、`stats.api` / `stats.web`（含 `engines` 数组）。
- 资源站卡片渲染走 `renderResourceCard`（线路 tab + 集数网格 + 复制），搜索引擎卡片走 `renderCard`（单条直链）；mixed 模式前端按 `kind` 分组，不要混用。
- 不做片长校验、不下载、不内置播放器；新增来源若返回 mp4，`verifyStream` 已用 Range 头验证。
