# 旧引擎移植实操证据（程序员，2026-12-08 16:47 北京）

## 实操对象
9368 Edge，账号 ymtuanlive，载具标签 71D725A8（CEO 下午实测遗留的草稿编辑页）。

## 闭环 A（复用 CEO 预装草稿，验证核→发→oEmbed→删四步）
- verify-draft PASS：期望段落 9 = 实际块 9，缺失 0，标题逐字一致，封面 ✓
- publish-test 点「发布」→ 确认弹窗出现（受众/回复设置/帖子预览）
- confirm-publish 后 1 秒 URL 变为 https://x.com/ymtuanlive/status/2130218602758566079，页面出现「已发布」
- oEmbed 经代理 17890 解析成功（type=rich，author=羊毛团 | Dibo）
- caret→删除菜单项点击成功，但确认弹窗是 [role=alertdialog] 不是 [role=dialog]，cleanup-test 的 confirm 选择器抓不到（实测缺口①），用 finish-delete.mjs 的 confirmationSheetConfirm testid 补点成功
- 删除后 5 秒 oEmbed 404

## 闭环 B（完整五步，从零开始）
- 开新空白草稿：nav 到 x.com/compose/articles → 点 aria-label="create" → 1.3 秒跳转出 DRAFT_URL /edit/2130219333112754178
- 装稿 runner-v2 test-note.md：24 秒完成，标题/封面（含裁剪对话框「应用」已正确点掉）/2 图 11 段全部落位，cleanup 清掉 3 占位字符
- verify PASS，publish+confirm 后变 https://x.com/ymtuanlive/status/2130219590504546501
- oEmbed rich 解析成功，删除后 404
- 总耗时（装稿到删除完成）约 90 秒

## 实操中发现的三个真实缺口（全部有现场证据，不是假想）
1. 删除确认弹窗 role=alertdialog，cleanup-test 抓 [role=dialog] 落空；finish-delete 的 testid 选择器 confirmationSheetConfirm 稳定可用。
2. SPA 跳转进编辑页（create 后跳转/删除后回跳）编辑器 Draft.js 不挂载（composer 缺失），需一次 location.reload() 才水合；实测两次都复现。壳层在 runner 前置「composer 缺失则 reload 一次再查」即可，这是壳的行为适配不是引擎改动。
3. 删除已发布文章后 X 把文章内容退回草稿（draft 原地复活 11 块），因此每一篇发布都必须从「开新空白草稿」开始，不能复用标签里的旧草稿——这正好就是壳五步的第一步，无额外成本。

## 未验边界（诚实记账）
- cmcp/pocket 真稿的 markdown 还没从工作台冻结稿材质化，格式转换器是实施期的活；
- oEmbed 只验证公开帖可读，不核对正文逐字（公开回执的对账内容等 CTO 设计定）。
