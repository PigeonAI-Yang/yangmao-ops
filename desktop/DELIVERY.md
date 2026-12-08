# 羊毛团工作台桌面壳（Tauri）交付说明

## 这是什么

`yangmao-ops-shell` 是一个独立的 Windows 桌面壳：一个无原生边框的 Tauri 窗口，打开后连接本机固定的运营工作台 `http://127.0.0.1:8774`。它只是工作台页面的容器，不内置任何业务逻辑，不复制数据，不接管后台服务。

## 启动入口

日常使用桌面的「羊毛团工作台」，目标为 `state/runtime/workbench/desktop/yangmao-ops-shell.exe --next`，连接本机 8774。正式版不启用远程调试端口。正式版和开发版共用当前 Windows 会话的单例锁；再次启动会返回现有窗口。关闭桌面窗口不影响后台服务。

开发预览使用 `npm run dev:next` 和 `desktop/run-dev.ps1`，默认连接 5184，只读。`-BuildOnly` 只构建，`-Legacy` 显式选择已退役的旧壳。维护时用 `cargo build --locked --offline --release --features workbench-next,custom-protocol --manifest-path desktop/Cargo.toml --target-dir desktop/target-next` 编译正式壳；日常快捷方式不指向构建目录。

## 旧壳归档（2026-11-30）

窗口没有系统原生标题栏，用两个独立 webview 分区组成：

- **顶栏 webview**（36px）：本地页面 `titlebar.html`，颜色与工作台浅色主题一致。左到右是羊头图标、标题「羊毛团 · 运营工作台」、服务在线状态点、最小化 / 最大化（还原）/ 关闭三个按钮。顶栏空白区域支持拖拽移动窗口、双击最大化/还原——这部分由 Tauri 内核自带的 drag region 提供。
- **正文 webview**：占满顶栏以下的全部区域，加载 `127.0.0.1:8774` 工作台。

关键设计：

- **结构上不存在遮挡**：正文 webview 的几何位置从顶栏下边缘开始排，不是靠页面里的 padding 补偿，所以顶栏永远压不到正文内容。窗口缩放、最大化、贴靠屏幕边缘都会重排两个 webview。
- **`shadow(true)` 必须有**：tao 用它在 `WM_NCCALCSIZE` 里内缩客户区，产生一圈非客户区垫层。这层垫层就是 Windows 的可缩放边框：左/右/底三边和四个角的原生缩放命中、光标、拖拽反馈都由它提供。垫层边缘带一点 Windows 玻璃质感，这是无边框窗口保持阴影和原生缩放的标准外观。
- **顶边缩放**由 `src/resize_hittest.rs` 提供：复刻 tauri 官方 undecorated resizing 机制——一个镂空透明子窗覆盖全窗，用 `SetWindowRgn` 把中间掏空只留下顶边一条环带；命中落在环带上时子窗把 `WM_NCLBUTTONDOWN` 连同 HTTOP 转发给父窗口，进入原生缩放模态。最大化时环带缩到零尺寸，不吞掉顶边页面点击。
- 实现过程中的两条否决路径记录在 `resize_hittest.rs` 文件头注释里（取消垫层会导致所有边缘缩放失效；webview 负坐标延伸会遮盖系统边框命中），后续维护不要重走。

## 已验证行为（win32 API 实机鼠标拖拽/点击验证，2026-11-30）

- 右、左、底、顶四边拖拽缩放：窗口矩形精确跟随鼠标。
- 右下角斜拉缩放：宽高同时跟随。
- 顶栏拖拽移动窗口；双击顶栏最大化/还原。
- 最大化后边缘缩放锁死（与原生窗口一致）；最大化下双击还原正常。
- 最小化、最大化/还原、关闭三个按钮全部可用；关闭只退出壳进程，`127.0.0.1:8774` 后台服务不受影响（关闭后端口实测仍在线）。
- 服务在线时顶栏显示绿点；服务离线时顶栏出现红色「服务离线 · 点击重新连接」药丸，点击切回本地启动页，启动页自动探活，服务恢复后自动进入工作台。

## 安全边界（逐条对应要求）

- **只允许可信本机页面在受管窗口加载**：导航白名单只放行 `127.0.0.1:8774`（含 `[::1]:8774`）、Tauri 自身壳页面（`tauri.localhost` 等）和 `about:`；其他一切 URL 不进入窗口。
- **窗口控制命令只在受信任的本地顶栏页**：顶栏是本地页面，内核窗口命令不受远程页面 ACL 影响；正文远程页面没有任何自定义命令桥。
- **不把 shell/FS/命令桥开放给页面**：没有注册任何 Tauri 插件、没有任何 `#[tauri::command]`；capabilities 只包含窗口内核操作所需的最小集合，工作台页面无法通过壳执行命令、读写文件。
- **外链处理**：http/https 外链用 `rundll32 url.dll,FileProtocolHandler` 交系统浏览器；其余 scheme（file、mailto、自定义协议等）一律拒绝。
- 关窗即进程退出，没有托盘驻留、没有后台驻留逻辑、没有自启动注册。

## 源码结构

```
desktop/
  Cargo.toml          独立 crate（不编辑宿主 Cargo.toml/Cargo.lock）
  build.rs            tauri-build
  tauri.conf.json     应用配置（frontendDist 指向 ui/）
  gen/schemas/        capabilities（最小窗口内核权限）
  src/main.rs         双 webview 布局、导航白名单、外链处理、探活线程
  src/resize_hittest.rs  顶边缩放热区子窗（镂空窗口 + 命中转发）
  ui/index.html       壳启动页（连接中/离线/重连）
  ui/titlebar.html    顶栏页面（标题、状态点、三个窗口按钮、拖拽区）
  ui/sheep-128.png    品牌羊头图标
  run-dev.ps1         构建并启动脚本
  target/             独立构建目录（不与后台构建争用 target/）
```

## 验证状态

- 构建结果：`cargo build --offline` 通过，`target/debug/yangmao-ops-shell.exe`（12,428,288 字节，2026-11-30 11:16 构建，SHA256 `69C45F64A2911CBC0D7980125B75D8B75E86866EDB9EBBB9F2384FF820490944`）。
- 构建全程离线（`--offline`），未访问公网；WebView2 运行时本机已存在，运行时不需要额外下载。
- 窗口操作验证使用本机 win32 API 的真实鼠标拖拽/点击完成（四边缩放、角落斜拉、拖拽移动、最大化/还原/最小化/关闭按钮、最大化锁缩放），不是静态推断。
- **注意**：`titlebar.html` 嵌入在 exe 里（tauri generate_context 打包），改完必须重新 `cargo build` 才生效。
- debug 构建开启 WebView2 远程调试端口 9223（`cfg(debug_assertions)` 限定，本机环回），release 构建不含此行为。
- 已知外观边界：窗口四边有约 1px 的 Windows 玻璃质感细边，这是阴影无边框窗口保持原生缩放的标准外观，最大化时不可见。
