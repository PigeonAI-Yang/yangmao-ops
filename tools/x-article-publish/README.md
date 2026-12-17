# X 长文薄壳发布链（tools/x-article-publish）

移植自 J:\PigeonYang\yangmaofabu 的 X Articles 发布引擎（lib/engine.js + lib/md.js 逐行照抄），
外加薄壳五步直线执行器。需求书：yangmao-web/docs/operations/2026-12-08-x-article-publish-rebuild-requirements.md。
站长拍板 2026-12-08：粘贴核对核心逐行照抄旧代码，只允许两处已实测的最小修补
（中文界面文案映射、文字粘贴确认判据改文本实核），其他一个字不加。

## 五步薄壳（publish-article.mjs）

开新空白草稿 → 装稿 → 逐字核对（失败即整篇放弃重来，不修中途状态）→ 点发布 → oEmbed 核验。
核对失败 = 本篇作废落账，不存在续办/形状/快照/次数授权概念。

## 运行依赖

- Use only the live workbench-selected Chrome instance. Do not start a dedicated browser or supply a debugging port. Without a verified binding the CLI refuses to operate.
- node ≥ 20（用了 WebSocket 全局、import），实测 node 24
- python ≥ 3.10（materialize-from-db.py / record-ledger.py；sqlite3 标准库）
- curl.exe（oEmbed 走代理 127.0.0.1:17890，国内直连超时是已知事实）
- ops.sqlite3 路径 J:/PigeonYang/yangmao-ops/state/ops.sqlite3（落账+签发库，可用 --db 覆盖）

## 用法

```
# 1) 签发库提取 material（blocks/cover/images，复刻服务端 article_delivery.rs 语义，带权威自检）
python materialize-from-db.py J:/PigeonYang/yangmao-ops/state/ops.sqlite3 2026-12-08 D-20261208-0002 1 material.json

# 2) material → Obsidian 笔记 md + 图片写盘（round-trip 自检不过即拒输出）
node materialize.mjs material.json outdir/

# 3) 发布（production=真稿留网并自动落账 x_local_dispatch，carrier=x-article-publish-shell）
node publish-article.mjs outdir/note.md --mode production --fact D-20261208-0002 \
  --day 2026-12-08 --rev 1 --digest <current_fingerprint> --task <publish单task>
```

落账形状照 x_local_dispatch 的 1764/AutoClip 行：state=published、payload.editor_readback、
outcome(oEmbed rich+img 计数)。发布后不做公开逐字回读——编辑器只读核对是正文完整性最高证据
（CTO 裁决 msg_076c8cacdd29），oEmbed type=rich+author 正确即公开判据终态。

## 封面核验规矩（B-014，2026-12-14 起强制执行）

事故：外挂大合集装版 verify 报 cover_ok=true，发布后文章在网无封面——前端编辑器
「移除照片」按钮只证明客户端本地选中过图片，服务端保存失败时它照样存在。
规矩两条，都在 publish-article.mjs 里硬执行（cover-verify.mjs）：

1. 装期：cover_ok 只认服务端持久化证据。装稿完成后整页 reload 编辑器再读 state，
   reload 抹掉全部前端本地态，还能看到的封面只可能来自服务端草稿。读不到 =
   cover_not_persisted_server_side，整篇放弃、非零退出，绝不带病发布。
2. 发布后：必须实读在网文章页首图——twitterArticleReadView 内
   pbs.twimg.com/media/ 图片出现在 twitter-article-title 之前即封面在网。
   读不到封面（missing_live）或页面核验不了（unverifiable）：台账照写保幂等闸、
   钩帖停发、退出码 7 交人工走「编辑文章」补封面（URL 不变，12-14 实证通道）。
   绝不许拿真稿实跑去试故障路径——故障场景用 harness-cover/ 离线仿真验证。

## 验收 harness（harness10.mjs）

连续 10 篇测试草稿全自动发布零人工：发布+oEmbed rich+删除清理全绿才算通过。
任何「发布成功但 oEmbed 失败」或「删稿失败」立即中止剩余篇目（硬止损）。
证据逐篇落账 harness-runs/。

## 封面故障离线仿真（harness-cover/）

B-014 验收专用，全程零真实 X 请求：node 模块加载钩子把 cdp9368.mjs 换成
前端/服务端双状态机的 mock（服务端保存失败时前端按钮照样在，复刻事故机制），
curl/oEmbed 走 child_process shim。三个场景：
persist_fail（服务端封面保存失败 → 必须 verify 阶段非零退出、且绝不发布）、
persist_ok（持久化成功 → 发布+在网实读+清理全链 exit 0）、
live_drop（草稿有封面但发布出去掉了 → 发布后实读必须抓住、非零退出）。
跑法：`node harness-cover/run.mjs`，证据落 harness-cover/evidence/。

## 壳层适配清单（非引擎改动，实操证据驱动）

1. hydrate：SPA 跳转后 Draft.js 不挂载，reload 一次为限，第二次缺 composer 即 FAIL
2. 装稿期间 Page.bringToFront：后台标签 setTimeout 节流会吞粘贴事件（实例2实证）
3. 文本/图片粘贴缺席补发一次（缺席核验防重复，镜像 runner-v2 图片既有重试形状）
4. 发布点击轮询式（同窗口幂等重点至弹窗出现，实操 probe 第一次点击常被吞）
