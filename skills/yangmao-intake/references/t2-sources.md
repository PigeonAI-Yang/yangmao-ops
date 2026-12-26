# T2 信息差信源采集规程（HN / Product Hunt / NodeSeek）

> 对接 X 渠道运营升级方案 v1.0 工作流 A3。T2 的目标是提前中文区 12–48 小时发现海外免费工具、早鸟兑换码、开源平替与新出免费 API。公开源不耗 X 请求预算，节奏独立于 T1。

## 1. Hacker News（代理直读，已验证可行）

- 入口：`https://news.ycombinator.com/`（首页 30 条）与 `https://news.ycombinator.com/show`（Show HN 30 条），经代理 `http://127.0.0.1:17890` urllib 直读，UA 用普通 Chrome 串。
- 解析：故事行是 `<tr class="athing submission">`，标题链接在 `class="titleline"` 的 `<a>` 里；积分/评论数从后续 subtext 行提取。原 HTML 归档 `docs/operations/sources/official/raw/YYYY-MM-DD/hn-front-HHMM-<sha8>.html`、`hn-show-HHMM-<sha8>.html`。
- 2026-12-02 验证：两页均 HTTP 200、30/30 行可解析。晨采既有 `hn-black-friday.json`（Algolia API 关键词扫描）保留作补充，但**首页/Show HN 整版扫描是本规程的正式入口**，两路不互替。
- 筛选重点：免费/开源工具、新模型与 API 发布、价格变动、Show HN 里的 AI 工作流产品。政治、硬件、纯 CS 论文跳过。命中后按池子正常流程建候选，72 小时语义去重。
- 频率：晨采一批；日间补采（A5）时重扫，标题比对去重。

## 2. Product Hunt（当前被 403 拒绝，停点待恢复）

- 2026-12-02 实测：`https://www.producthunt.com/` 与 `/leaderboard/daily` 经代理均返回 **HTTP 403**。
- 按「唯一四类合法停止」规则：这是访问拒绝，**不自动重试、不换 UA/通道绕过**。状态记为停点，恢复条件与负责人写明交 CTO；若日后受管 Chrome 通道覆盖该站，按论坛线同一方式恢复。
- 恢复前 T2 的英文新品缺口由 HN Show HN 与 Reddit（等基建）承担，不得把 PH 未采说成已覆盖。

## 3. NodeSeek（代理直读，T1 中文社区矿）

- 脚本：`scripts/yangmao-nodeseek-scan.py`，支持 `--cats` 选择板块；正文抓取 `scripts/yangmao-nodeseek-thread.py`。
- 板块分工：**情报版**为主矿（3 页扫标题+高价值正文）、**tech/review/promotion** 扫标题、**拼车版**只扫标题做市场价格观察。
- 纪律：拼车版内容**只作价格观察，永不写成推荐**；灰产（代认证、批量养号、公开 key 中转、tg 不明额度、jailbreak、代购开卡）一律 rejected 不入池。
- 回执存 `docs/operations/runs/YYYY-MM-DD/first-pass/morning/nodeseek-*`，窗界判定与 X 晨窗一致。

## 4. 入库要求

T2/T1 社区线索按 `source_type=community_feedback` 进池（除非原文就是官方发布本身，则 `official_claim`）；`real_constraints` 从原帖与评论提取，没有吐槽时写客观硬门槛。首批真实入库记录是 A3 验收证据，样本与测试不算。

## 5. free-for-dev（T3 基线目录，代理直读，已入首批）

- 入口：`https://raw.githubusercontent.com/ripienaar/free-for-dev/master/README.md`，经代理直读，归档 `docs/operations/sources/official/raw/YYYY-MM-DD/free-for-dev-readme-HHMM-<sha8>.md`。
- 分工（按 rollout A4）：**free-LLM 的产出直接复用权益岗 `scripts/free-ai-intake.py` 每日扫描结果**（已验证：本仓 `data/free-ai/catalog.sqlite3` 的 changes 表即增量来源，`--report` 给优先级队列），不重复造爬虫；采集岗负责的是 free-for-dev 的增量比对与官方 Changelog 补充。
- 2026-12-02 首批基线入库：C-20261202-77～80 / P-20261202-74～77（Gonka 百万 token、Brave Search $5/月、免费接口四件套、Supermaven 无限补全）。**首批之后不再整页入库**——同日两次抓取做条目级 diff，只有新增/变动条目才建候选。
- 筛选重点：Generative AI、APIs 里的 AI/LLM 条目、Code Generation。VPN/IP 查询、PDF 生成等与 AI 省钱主线无关的条目跳过。目录条目一律 `community_feedback` + 未实测标注。

## 6. 官方 Changelog / 定价页盯梢（T3 补充，手工基线期）

- 范围：与省钱叙事直接相关的官方变动——免费档额度调整、限免开/关、价格变动、模型退役、缓存/计费规则变化。
- 当前已实跑的盯梢项（勿重复建设）：Qoder 定价页 `limitedTimeDiscountEnabled` 开关（直连，每日多次采样）、ElevenLabs 黑五横幅与首月 $1（代理，活动期每日）、Topaz Deal 轮换（CST 06:00 换场点）、InVideo 黑五滚动顺延（到期点复查）。
- 新增入口按「先验证可达性再纳入」执行；大厂 Changelog（OpenAI/Anthropic/Google 定价与退役页）的自动化 diff 是 E5 工程项，未上线前以事件驱动的人工核查补位（X 监控到传闻→当场核官方页→入库）。

