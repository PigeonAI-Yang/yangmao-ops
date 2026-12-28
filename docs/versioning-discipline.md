# 版本纪律（v0.1.5 立，v0.1.6 标准化）

2026-12-13 站长裁定后立。背景：12-08 源码归拢后连续五天（至 12-13）生产换装 9 次零标签零日志零版本位次变化，CHANGELOG 空白 84 个提交，系统处于「无名分」状态。v0.1.5 补账，v0.1.6 起按标准化流程执行。

## 流程（每次换装执行，对齐 release-skills 技能全流程）

1. **版本位次**：换装批次递增补丁版本，结构性能力变化升中版本，破坏性变更升大版本。同步更新 `.releaserc.yml` 登记的全部版本文件（根 Cargo.toml/package.json/desktop Cargo.toml）。
2. **变更归并**：自上一标签起的提交按 conventional commit 类型归类（feat/fix/docs/refactor/perf，chore/test 不入日志），写入 CHANGELOG.md 顶部新段，节标题用中文（新功能/修复/文档/重构/性能优化），只写有内容的节。条目写清什么修复、为什么、对应在产证据（exe sha256 前缀、扩展 BUILD_ID 戳、验证结论）。
3. **文档同步**：行为变化涉及 README.md 已有描述的，同一发布 commit 内修正；新增章节归「版本与发布」体例。
4. **发布提交与标签**：`chore: release v{X.Y.Z}` 独立 commit（不含 Co-Authored-By），annotated tag 打在该 commit 上（`v` 前缀），随 main 一起推私服 origin。标签对象必须是在产字节逐字节对应的 commit。
5. **浏览器扩展**：源码 manifest.json 版本走独立 0.3.x 序列；`deploy-runtime.ps1` 每次部署在 runtime-only manifest 上单调递增版本，迫使 Chrome 于浏览器装载时重注册 MV3 service worker。BUILD_ID 戳随扩展换装批次更新，扩展换装批次记入同一 CHANGELOG 段落。

## 与发行流水线的关系

对外发行流水线（packaging-runner 安装包体系）当前冻结搁置。若恢复，其公开版本号独立演进，与本体系不复用名分；是否恢复由站长裁定。

## 现状基线

- v0.1.6 = 版本体系标准化批次（2026-12-13），首个全流程执行版本。
- v0.1.5 = 9c1a5da，补打标签指 12-13 凌晨在产字节（exe sha256 前缀 C1313222、扩展 r34），记账 commit e8f550f 在其后一位（补账形态，下不为例）。
- 下一次换装打 v0.1.7。
