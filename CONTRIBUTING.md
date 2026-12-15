# 参与 yangmao-ops 贡献

本仓库包含本地工作台服务、前端、桌面壳和浏览器扩展。改动要能复现当前问题，并在隔离环境里完成验证。提交、推送、建 PR、合并、发布、部署和修改分支保护都需要当前任务的明确授权；没有授权时留在本地并如实报告。

生产数据库、密钥、Cookie、浏览器配置、带个人信息的日志和来源不明的文件不进提交。需要证据时先脱敏，只保留复现必需的最小内容。

## 分支和提交

- 从最新 `main` 新建干净分支，一个分支只做一个任务。
- 分支名前缀只用 `fix/`、`feat/`、`docs/`；内部修复用 `fix/`，新能力用 `feat/`，只改文档或流程说明用 `docs/`。
- 开工前确认工作区状态。既有的未提交或未跟踪内容属于别人或尚未确认，不要借新任务覆盖、暂存、清理或夹带提交。
- 本地提交先做；推送、建 PR 和合并另需授权。

## 必须通过的四个检查

`.github/workflows/ci.yml` 在 `pull_request` 和推送到 `main` 时运行下面四个检查：

| 检查名 | 平台 | 实际内容 |
|---|---|---|
| `Server bin tests and build (Windows)` | Windows | 运行 `yangmao-ops` server bin 测试，然后做 debug profile 构建；不是整个 Cargo workspace，也不是 release 构建 |
| `Frontend production build` | Ubuntu | 检查已提交前端输入，执行 `npm ci` 后运行 `npm run build:next` |
| `Browser extension syntax` | Ubuntu | 用 `node --check` 解析活跃的扩展脚本 |
| `Extension isolated behavior tests` | Ubuntu | 运行 `checks/tab-pileup-recovery-20261215.cjs` 的隔离行为模拟，并上传报告 |

检查通过只表示上述命令和配置通过。它不代表 release 构建、桌面壳、Firefox 扩展、真实 Chrome API 行为或发布流程已经验证。

## 本地复现检查

GitHub 检查固定使用 Rust 1.93.1、Node 22.x；在别的版本上先记录实际环境。

```powershell
cargo test --locked --bin yangmao-ops -- --skip x_source::tests::november_28_first_list_boundaries --skip external_task_results::tests::github_stars_replays_real_start_append_and_completion_when_requested --skip video_metrics::automatic_bili_target::original_receipt_serves_late_and_following_day
cargo build --locked --bin yangmao-ops
npm ci --ignore-scripts --no-audit --no-fund
npm run build:next
node checks/tab-pileup-recovery-20261215.cjs
```

扩展语法检查可在仓库根目录执行：

```bash
shopt -s nullglob
files=(browser-extension/*.js)
for file in "${files[@]}"; do node --check "$file"; done
```

CI 会对三条依赖仓库外材料的测试使用 `--skip`：`x_source::tests::november_28_first_list_boundaries` 依赖 `../yangmao-web` 的固定语料；`external_task_results::tests::github_stars_replays_real_start_append_and_completion_when_requested` 需要 `YANGMAO_GITHUB_REPLAY_OUTPUT` 和外部交接、备份、站点产物；`video_metrics::automatic_bili_target::original_receipt_serves_late_and_following_day` 读取本机 `G:/Yangmao-Media/video` 下的发布记录。本机有这些材料时可以运行完整套件；后者没有环境变量时会自行早退，检查结果时应按“未运行”记录，不能当成已通过。PR 里要写明它们是没有运行、还是在本机实际运行并通过。

本机与 GitHub 的差异要写进 PR：本机可能使用 Windows、Node 24 或已有缓存，GitHub 使用对应 runner 和全新环境。

## PR、合并和作者确认

1. 分支只含本任务改动且本地验证完成后即可推送并建 PR。PR 可以先处于“检查待跑或失败、未验证”状态，创建 PR 本身不要求先拿到四项绿色检查。
2. PR 使用仓库模板，写清改动、实际验证、未验证内容和检查清单；未确认项不勾。
3. 合并前必须四项 CI 检查全部通过，并取得站长确认；两项条件同时满足才可合并。待跑、失败或未验证状态只能保留 PR，不能合并。
4. 不直接推送 `main`，不自行合并，不为合并绕过失败的检查。
5. 当前分支保护尚未启用，GitHub 不会替你拦住直推或未通过的 PR；合并门槛是团队纪律，不能当成已强制执行的保护。
6. 本站长的合并确认与 GitHub 审批分开：本仓库不要求额外的 GitHub 批准；站长的确认是必要人工确认，不因 GitHub 没有额外审批而省略。
7. 检查失败或无法运行时，先修正或在 PR 里写明原因和影响范围，不把失败伪装成通过。

## 版本、标签和更新日志

- 用户能看到的行为变化写进 [CHANGELOG.md](CHANGELOG.md)，写清实际观察结果，不写未实际运行的“全部通过”。
- 常规 PR 不手动改版本号或打版本标签。正式版本按 [发布流程](docs/operations/2026-12-07-request-to-release.md)的规则处理，配置在 [.releaserc.yml](.releaserc.yml)。
- 现行版本标签格式是 `vX.Y.Z`，例如 `v0.1.22`；正式 release 提交沿用 `chore: release v{version}`，版本写入 `Cargo.toml`、`package.json` 和 `desktop/Cargo.toml`。
- 提交前缀与版本位次：`feat` 表示兼容的新能力，`fix` 表示兼容修复，`docs` 只表示文档或流程说明。正式发布按实际包含的改动计算补丁、次版本或主版本，只有文档或内部记录变动默认不生成发行包。
- 标签和版本发布是单独动作，不由 CI 自动生成；CI 通过不等于版本已发布。

## CI 和发版分开

CI 只验证仓库里的检查、构建和测试，不打包、不签名、不上传、不部署，也不修改分支保护。发版、包装、签名、发布源和客户端更新提示走单独授权和流程，不能把 CI 成功当成可以发布。

## 代码和文件清理

发现孤儿代码、废弃文件或来源不明的工作区内容时，先把路径、来源、引用和影响列出来交给负责人确认。未经确认不得删除、移动、覆盖或清理；本任务以外的既有改动保持原样。

## 提交前确认

- 分支名是 `fix/`、`feat/` 或 `docs/`；
- 只提交本任务必要改动；
- 四条检查的运行结果和未覆盖项已写进 PR；
- 文档里的路径、命令和检查名与实际仓库一致；
- 没有混入生产数据、密钥或未确认的清理。
