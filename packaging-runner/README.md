# packaging-runner — 发行流水线编排层（私有侧）

本目录是发行 runner 编排层的**唯一真源**（CTO 2026-12-09 裁决：编排代码版本化进
yangmao-ops 私有仓，孤儿文件不许再存在）。生产 runner 工作目录
`J:\PigeonYang\release-runner` 是本目录的**部署副本**——每次改动必须先在此提交，
再同步到工作目录，同步后两边逐字节一致。

## 文件

- `release_runner.py` — 单入口轮询器：调和受信 registry → 签发意图 → 恢复各封签批次
- `orchestrate2.py` — WB-20261209-2 批次编排器（build/publish 两相，零人工复验纪律：
  任何补丁/手工补位即失败停机上报）
- `orchestrate.py` — 批次1历史编排器（存档，新批次照 orchestrate2 形状派生）
- `prepare-workspace-inputs.ps1` — 运维输入（seed/runtime/site/redist）拷入暂存布局
- `run-build.ps1` / `run-publish.ps1` — 手动执行入口（代理环境+日志落盘）

## 边界

本层知道内部基础设施（runner 路径、密钥注入目录、代理端口）——**不进公开仓**。
公开仓 yangmao-workbench 只装构建与签名需要的源码（packaging/），两侧通过
`receipt.toolchain` 的 commit SHA 互相锚定。密钥本体永不入库：注入式短时文件保管，
用后覆零删除。

## 部署同步规程

1. 在本仓改动并提交
2. `git rev-parse HEAD` 得编排层 commit SHA
3. 逐字节同步到 `J:\PigeonYang\release-runner\`（同名文件对照 sha256）
4. receipt 里的 `toolchain.packaging_runner_commit` 应与该 SHA 一致

## auto-release.py — 零人工全链编排器（2026-12-14 起唯一使用姿势）

站主 2026-12-14 命令：发版全链零人工——人工只在「提出需求」环节参与，合 PR、验收登记、
签发、构建、装机矩阵、发行、展示、终验全链机器执行。v0.1.5（WB-20261214-2）已端到端
实战首发验证通过。

使用姿势（今后发版就这两步）：

1. 写一个需求 spec JSON（照 `spec-WB-20261214-2.example.json` 抄）：批次号、截止时刻、
   需求列表（每条 = PR 号 + 版本分类 kind + 中文用户说明 note + 需求出处 request_ref）。
   这就是「人工提出需求」的全部内容。
2. `python -X utf8 auto-release.py --spec <spec文件>` 一条命令跑到底。七相位：
   register（自动合 PR+机器验收登记）→ seal（控制钥签发意图）→ prepare（内核续办到
   构建交接）→ build（快照拉取+14 步构建链+签名+回退彩排+回执签发）→ matrix
   （A 静态核验+B 本机隔离静默安装卸载）→ publish（发行+展示推送）→ verify-release
   （发布面终验）。任何一步不过即如实中断不静默；中断后修因重跑同一条命令即断点续办。

硬约束：
- GitHub 一律走代理（默认 127.0.0.1:17890，spec.github_proxy/YANGMAO_GITHUB_PROXY 可覆盖），
  禁直连——直连大资产实测精确卡死 1.5MB（12-14 实证）。
- 机器验收的诚实边界：矩阵 B 态是本机隔离安装非干净虚拟机，无运行时长行为验证；
  验收登记文本逐字标注「非人工审批」。
- 内核两处零人工修复已入公开仓 main（PR#14）：merge 闸未保护分支走 sha 钉死合入、
  coverage 对账豁免钉死形状的展示文档合入。
