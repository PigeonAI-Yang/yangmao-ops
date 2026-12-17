# 工作台单仓迁移核对（item 373）

## 仓库身份

- 新主仓：`PigeonAI-Yang/yangmao-ops`，基线 `origin/main` = `273be857dd61cbe76e26318661e6fd81ad9b9430`。
- 旧仓：`PigeonAI-Yang/yangmao-workbench`，只读比对本地 `J:/PigeonYang/release-runner/src-checkout`：分支 `fix/zero-human-release-gates` / `c769575092d4d8b5f9fbeb2bcf2df8b4ccafb4b1`；其 `origin/main` 为 `cb4ef2a`（仅比该分支多一次 #14 合并），本地分支未提交工作区改动。
- 新工作区：`J:/PigeonYang/yangmao-ops/booby`，分支 `PigeonAI-Yang/migrate-workbench-to-private`。本文件只记录本次改动，未提交、未推送、未打包、未发版、未删仓。

## 旧仓独有项去向

| 旧仓项 | 新仓落点 | 处理方式 |
| --- | --- | --- |
| `desktop/` 安装壳 | 现有 `desktop/` | 保留 ops 的 8774 UI/窗口代码，接入 `desktop/src/installed.rs`；内部安装宿主改为任意回环端口 |
| `reader/` | `reader/` | 原样迁入，含来源、协议和依赖清单 |
| `plugins/` | `plugins/` | 原样迁入 snapshot coverage 1.0.0/1.1.0 |
| `packaging/` | `desktop-packaging/` | 原样迁入，避免与 ops 的 `packaging-runner/` 编排层重名 |
| `src/installed*.rs`、`plugin_host*`、`rollback.rs`、`update*` | 同名路径 | 与 ops 业务后端合并；新业务代码、池化数据库、写闸门和发后核验保持 ops 版本 |
| `checks/` 发行检查 | `checks/desktop-*`、`checks/github-releases-origin.py` 等 | 与 ops 既有 `checks/bundle-verify.py` 改名隔离，修正夹具路径和 `releases/latest` 端点 |
| `LICENSE`、许可文本 | 根 `LICENSE`、`desktop-packaging/licenses/` | 保留许可，不把密钥或现场材料入包 |
| `docs/operations/windows-build.md`、`release-hardening-pr11.md` | 同名路径 | 迁入并补迁移说明 |
| `workbench-next/` 安装/更新/插件页 | 同名路径 | 仅迁入独有组件，并把入口接入 ops 新版导航；日报制作协作页保留 |
| `.github/workflows/windows.yml` | `.github/workflows/windows-desktop.yml` | 按 ops 的 pinned actions、根目录和双 Rust target 重组 |

## 版本映射与冲突

- 服务端、桌面壳、前端主版本保留 ops 的 `0.2.1`；桌面发行 `desktop-packaging/bundle.json` 仍是旧仓最后实证的 `0.1.2` / Reader `0.1.0`，这是安装包序列，不与 ops 服务版本混用。
- 旧后端是 `0.1.2`，ops 后端是 `0.2.1`；旧 `src/main.rs` 缺少 ops 的日报、写闸门、池化连接、固定观测时钟和众多新模块。冲突按“保留 ops 生产能力、只补安装/更新/插件能力”解决。
- 旧桌面壳固定 8877，ops 固定 8774；安装宿主改由服务返回随机回环端口，用 `YANGMAO_INSTALLED_SHELL` 标识，Shell URL 白名单接受 1024–65535 回环端口。
- 旧 `plugin_host` 用裸 `rusqlite::Connection`，ops 用池化 `pool::Conn`；适配 `ApiError` 转换并检查器签名，不改 ops 的写事务语义。
- 旧 Reader sidecar 引用 `process`、`public_read`、`x_edge`、`browser_routing` 中已消失或改为私有的符号；这些符号按当前 ops 实现补回，不回退新业务代码。
- 包内容排除：仅迁许可、插件和 Reader 源；runner 私钥路径、密钥注入目录、控制签名私钥、发布机用户目录、浏览器 profile/Cookie/登录态均不进 `desktop-packaging/` 载荷。

## 迁移手段与兼容

新服务与桌面壳的更新地址校验同时接受 `PigeonAI-Yang/yangmao-ops` 与 `PigeonAI-Yang/yangmao-workbench` 两个 GitHub Releases 路径，只限 `github.com`、443、精确 `latest.json` 与 `YangmaoWorkbench-Setup-x64.exe` 版本资产形状，CDN 重定向仍限定已签发路径和 `release-assets.githubusercontent.com`。这样新代码能读取旧仓已签清单，旧签名资产无需改写。新发行统一写 `yangmao-ops`。

存量安装版不能只改 `update.json`：v0.1.4/v0.1.5 旧宿主会把新仓地址判成异源并继续先访问清单。离线迁移必须由用户明确选定已签名的 0.3.0 本地包和签名清单，先用固定公钥验签并核对包字节、产品版本和私有仓库资产；再运行该已验签 Setup 安装独立版本目录，由新版宿主读取现有 `active-version`、执行 Reader 校验、保存回退对并原子激活。原数据库、Reader 数据、`active-version` 合同和旧签名资产保持原样。`desktop-packaging/migrate-offline.ps1` 的 `-Stage` 只校验和暂存；`-RunSetup` 才运行用户选定的已验签 Setup 并交给新版宿主激活，绝不调用旧宿主。实施脚本、宿主配置、岗位技能和自动化切换由站长另行统筹；本次不改现网、发布系统或删除旧仓。

## 定向验证

| 验证 | 命令 / 证据 | 结果 |
| --- | --- | --- |
| 服务端编译 | `cargo check --locked --bin yangmao-ops` | 通过 |
| 桌面壳编译 | `cargo check --locked --manifest-path desktop/Cargo.toml` | 通过 |
| 更新/签名/版本定向测试 | `cargo test --locked --bin yangmao-ops update::tests::` | 8/8 通过 |
| 新仓地址、旧仓兼容、异仓拒绝 | `update::tests::github_redirects_stay_in_public_workbench_release`、`legacy_repo_address_is_not_used_for_new_public_release` | 通过 |
| 错误版本、错误签名、网络失败、篡改安装包、版本回退保护 | `signed_versions_and_invalid_origin`、`installation_failure_and_tampered_setup_leave_old_version`、`refused_https_does_not_change_active_version`、`api_keeps_current_on_no_update_and_network_error` | 通过 |
| 发行夹具 | `python -X utf8 checks/github-releases-origin.py` | 43/43 通过；旧夹具原先在 `origin.index()` 因 fake `gh` 不实现 `releases/latest` 崩溃，已修 |
| 前端构建 | `npm run build:next` | 通过 |
| 桌面包检查 | `python -X utf8 checks/desktop-bundle-verify.py --next --assets dist-next` | 通过 |
| 前端模块加载 | `node checks/ui-module-load-check.cjs` | 9/9 通过 |
| Python 语法 | `python -m py_compile` 覆盖迁入脚本及 runner 编排层 | 通过 |
| 旧远端依赖 | `git grep` 查找 `PigeonAI-Yang/yangmao-workbench`、`yangmao-workbench/releases`、`src-checkout` | 除显式兼容地址外无结果；发行配置统一指向 yangmao-ops |
| 迁移激活宿主逻辑 | `cargo test --locked --bin yangmao-ops update::tests::installed_migration` | 2/2 通过；覆盖签名验收、Reader 校验、回退对、原子切换与过旧/错源/坏签/异 Reader/缺登记/缺暂存拒绝 |
| 离线迁移脚本夹具 | `python -X utf8 checks/migrate-offline-fixture.py`（stub 与 `--mode real --host-exe` 真宿主两种模式） | 全部通过；覆盖同包再入、异包冲突、替换失败、读回激活记录、过旧/错仓资产/坏签名/错 update 源拒绝，不触真实安装与正式密钥 |
| 更新定向测试合计 | `cargo test --locked --bin yangmao-ops update::tests::` | 11/11 通过 |

以上均为隔离工作区内的编译、夹具和静态检查；未进行打包、签名、安装、远端发版或实机更新验收。

## 删除前备份与独立验证（补充）

离线备份目录：J:/PigeonYang/yangmao-workbench-delete-backup-20261216。全量 Git bundle 27 refs，镜像还原后 refs 差异 0；GitHub 4 个 Release、15 件资产、发布说明、14 个 PR、workflow 与 32 次 Action runs 元数据已保存，15 件资产的大小与 SHA-256 与 API 记录逐件一致。未复制密钥或凭据。详细清单见备份目录 vidence/refactor-plan.md。

隔离复核：候选目录在旧路径不作为依赖的情况下 server/desktop cargo check 均为 0；update 定向测试 8/8，发行夹具 43/43，前端构建与桌面包检查通过。旧 runner、计划任务、技能与自动化的有效引用和切换方案见备份目录 vidence/refactor-plan.md；本任务没有切换宿主或现网。

## 老客户端迁移纠正与安全切换（2026-12-17）

核对 v0.1.5 旧码后确认：旧版 `Address::parse` 接受任意 HTTPS 主机，但 `public_manifest()`、`public_asset()` 与 CDN 重定向判断写死 `/PigeonAI-Yang/yangmao-workbench/releases/`。因此老程序只把 `update.json` 改成新仓地址会失败：清单源不再被认定为公开源，签名清单中的新仓 `setup_url` 也不会通过同源/资产校验；同时 `PigeonAI-Yang/yangmao-ops` 当前 latest 是 `v0.1.0` 且无资产，不能靠匿名下载。候选中的双路径只让新程序兼容旧地址，不能证明老程序可迁移。

正式路线是在私有仓发布高于旧客户端、由同一更新公钥签名且 `setup_url` 指向 `PigeonAI-Yang/yangmao-ops` 的版本，然后由新版宿主完成更新。旧宿主不能靠改 `update.json` 迁移：它在检查本地暂存包前会先联网旧仓。离线路线使用用户明确选定的新版已签 Setup 与签名清单，脚本只做验签、字节核对、暂存和独立安装，再由新版宿主沿用同一数据合同、Reader 校验、回退对和原子激活；失败时不改 `active-version`。备份 v0.1.5 Setup 的 SHA-256 与旧签名清单一致，Authenticode 状态 Valid，签名者 `CN=Yangmao Workbench Local Pilot Code Signing`，有效期至 2027-03-07；它是回退来源，不能冒充 ops 新版本。离线迁移只运行本地已签 Setup，不向客户端复制凭据。

此前 Host mutex 改名 `Global\yangmao-ops-host-` 已撤销，恢复为 `Global\yangmao-workbench-host-`；它与原计划任务的单实例语义一致，避免新旧同名配置切换时被当作两个实例。远端复核发现原 bundle 只对应本机 stale refs：旧仓远端有 15 heads、5 tags，其中 10 个 heads 未入旧 bundle，远端 main 已是 `cb4ef2a`。已补拉缺失对象并重做 `git/yangmao-workbench-full.bundle.v2`，20/20 refs 与 GitHub 当前远端一致，镜像还原差异 0。
