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
