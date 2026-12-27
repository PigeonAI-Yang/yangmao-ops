# 羊毛团运营工作台

羊毛团运营工作台是一套运行在本机的 Rust + SQLite + React 内容运营系统。
它把资讯采集、稿件生产、审校交接、发布准备和经营复盘放进同一个可查证的工作台。

<!-- ship-release:latest -->
## 最新版 0.3.1

工作台 0.3.1

修复
• 修复：安装包使用私有主仓更新地址，旧版迁移等待安装完成后再切换。
<!-- /ship-release:latest -->

## 核心能力

- **晨采与素材池**：按业务日整理资讯来源、采集原件、候选选题和事实卡，保留来源与读取证据。
- **选题与多渠道稿件**：围绕同一选题维护网站长文、X 短帖、X 长文、日报等内容，并按渠道分别保存版本。
- **审校与版本管理**：每篇稿件可审核、退回、改版后再审；图片、正文和排版变化都会形成可追踪的新版本。
- **角色交接与工作流**：采集、写作、审校、发布和经营角色通过同一个任务队列领取、交付、签收和回读材料。
- **受管浏览器与发布中心**：为 X、B 站、YouTube、微信视频号等入口保存受管浏览器身份、草稿预填、发布准备和结果核对记录。
- **经营看板与视频时间线**：汇总搜索、社媒、作品指标和实际发布时间，帮助团队复盘内容表现并安排下一步。

## 日常使用

- 桌面入口：双击桌面的「羊毛团工作台」。
- 网页入口：打开 <http://127.0.0.1:8774/>。
- 桌面壳只是工作台页面的容器；关闭窗口不会停止本机后台服务。
- 业务数据默认保存在本机 `state/ops.sqlite3`；`state/` 是运行数据，不应提交进仓库。
- 涉及公开平台的写操作仍受授权、预填、核对或人工确认边界约束；网页预览不代表已经发布。

## 本地开发

### 构建

```powershell
npm ci --no-audit --no-fund
cargo build --locked
npm run build
```

### 启动本机服务

建议使用独立开发库，避免误碰日常库：

```powershell
New-Item -ItemType Directory -Force state | Out-Null
.\target\debug\yangmao-ops.exe serve --db state\dev.sqlite3 --assets dist --port 8774
```

启动后访问 <http://127.0.0.1:8774/>。如需并行调试新版前端，可另开：

```powershell
npm run dev:next
```

Vite 开发入口使用 <http://127.0.0.1:5184/>，并将 `/api` 代理到 8774。

### 桌面壳开发

```powershell
pwsh -File desktop/run-dev.ps1 -BuildOnly
pwsh -File desktop/run-dev.ps1
```

第一条只构建；第二条构建并启动开发壳。日常正式入口仍使用桌面快捷方式连接的 8774 服务。

## 提交前检查

仓库的统一门禁是：

```powershell
pwsh -NoProfile -File scripts/check-all.ps1
```

它会依次检查仓库结构、前后端契约、UI 设计约束、扩展语法与行为、TypeScript、Vite 构建、Rust clippy 和 Rust 单元测试。提交前请保持门禁全绿。

## 仓库结构

| 路径 | 作用 |
| --- | --- |
| `src/` | Rust 服务端、本地 API、任务流、指标、发布准备和数据读写逻辑。 |
| `workbench-next/` | 当前 React 工作台前端。 |
| `ui/` | 共享或历史前端模块、样式与页面零件。 |
| `desktop/` | Windows 桌面壳（Tauri），连接本机 8774 工作台。 |
| `browser-extension*/` | 浏览器扩展及受管浏览器协作能力。 |
| `tools/` | 日报视频、素材处理等本地生产工具。 |
| `scripts/` | 启动、构建、发布、巡检和仓库门禁脚本。 |
| `checks/` | 行为验收、契约检查和仓库护栏。 |
| `tests/` | 小型测试夹具与补充测试数据。 |
| `docs/` | 产品信息架构、运维策略、发布记录和迁移说明。 |

## 关键文档

- [前端信息架构与设计真相源](docs/ui/workbench-ia-20261201.md)
- [工作树治理策略](docs/operations/WORKTREE-POLICY.md)
- [仓库协作规则](AGENTS.md)
- [版本纪律](docs/versioning-discipline.md)
- [更新日志](CHANGELOG.md)
- [旧版 README 运营档案](docs/operations/LEGACY-README-NOTES.md)

## 维护原则

- 先复用现有任务、接口和证据链，再补缺失能力；不为同一件事制造第二套台账。
- 改动前端时同步遵守信息架构文档；改动发布能力时保留授权、停点和核对证据。
- 不提交运行缓存、日志、临时浏览器目录、数据库副本或本机隐私数据。
- 工作树创建、复用和回收按 `docs/operations/WORKTREE-POLICY.md` 执行。
