# Edge Tools v2 架构设计基线

> 本文档描述 Edge Tools v2（纯 Rust 多路复用核心 + Tauri v2 + React/TypeScript）的系统架构、核心设计取舍、状态边界与安全隔离模型。

---

## 1. 产品边界与设计哲学

Edge Tools 是一台面向边缘计算、机器人及嵌入式现场调试的**按设备隔离（Device-Centric）桌面工作台**，将一线高频调试动线收拢在同一工作台内：

- **日志优先（Log-First）**：连接设备后第一时间看按天归组的实时日志、搜索过滤、JSON 展开、双窗格跨设备/跨天对比。
- **单连接多路复用**：每台设备只维护一条底层 SSH 长连接（含多跳跳板链），日志、终端、SFTP/Tar 传输、设备网页穿透与 MQTT SSH 隧道全部复用同一传输通道。
- **按设备严格隔离**：切换设备时，日志标签、目录路径、终端分屏、MQTT 订阅分组与消息视图均按设备独立保存，互不干扰。
- **零外部运行时**：打包后仅单个原生桌面应用（macOS ~9.5 MB / Windows ~7 MB / Linux ~12 MB），无需安装 Python、Node.js 或外部 SSH 客户端。

---

## 2. 系统总体架构

```mermaid
flowchart TB
    subgraph UI["Frontend (React 18 + TypeScript + Vite)"]
        MainWin["Main Window (main)\nDeviceDock / FleetHub / FileExplorer / LogCanvas\nTerminalDrawer / FileStudio / Editor / Settings"]
        MqttWin["MQTT Window (mqtt)\nMqttWorkbench / MqttLogPane / Modals"]
        DevWeb["Device Web Window (devweb-*)\ndevweb-bar-* 最小权限工具栏 + devweb-page-* 零 IPC 沙箱隔离"]
    end

    subgraph IPC["Tauri v2 Boundary"]
        Cmds["commands/ (窗口白名单校验 + invoke)"]
        Bridge["TauriEventBridge (定向 emit_to)"]
    end

    subgraph Core["Rust Core (desktop/src-tauri/src/)"]
        Runtime["runtime/ DeviceRuntimeManager\nActive · WarmIdle · Cool · Reconnecting · Offline\nLeaseKind + connEpoch 栅栏"]
        SSH["ssh/ SshTransport (russh)\n直连 / 多跳跳板 direct-tcpip"]
        Storage["storage/ SQLite WAL + SecretVault (Fernet)\nMIGRATION_001..008 · 按域仓储 · v1 只读迁移"]
        Logs["logs/ LogService\n按天扫描 · 尾部读 · 前翻 · 增量流"]
        Term["terminal/ TerminalService\nSSH PTY · portable-pty · 滚回 · 广播"]
        Files["files/ FileService + files/transfer/\nSFTP · Tar 流式 · 远端直传/中转 · 解压 · 指纹 · auto-sudo"]
        Tunnel["tunnel/ PortForward + SOCKS5 + WebRTC Relay\n单端口回环转发 · 窗口级全代理 · 媒体中继"]
        Mqtt["mqtt/ MqttService (rumqttc + ring)\n子话题独立环形缓冲 · 150ms 合并推送"]
    end

    MainWin <--> Cmds
    MqttWin <--> Cmds
    Bridge --> MainWin
    Bridge --> MqttWin
    DevWeb -. "仅 HTTP(S)/WS/SOCKS5/WebRTC 代理访问" .-> Tunnel

    Cmds --> Runtime
    Cmds --> Storage
    Cmds --> Logs
    Cmds --> Term
    Cmds --> Files
    Cmds --> Tunnel
    Cmds --> Mqtt

    Logs --> Runtime
    Term --> Runtime
    Files --> Runtime
    Tunnel --> Runtime
    Mqtt --> Tunnel
    Mqtt --> Storage
    Runtime --> SSH
    Runtime --> Storage
    Runtime --> Bridge
    Logs --> Bridge
    Term --> Bridge
    Files --> Bridge
    Mqtt --> Bridge
```

---

## 3. 核心子系统设计

### 3.1 设备运行时与连接池 (`runtime/` + `ssh/`)
- **状态机**：`Cool`（无连接）→ `Connecting` → `Active`（当前焦点或持有活跃租约）⇄ `WarmIdle`（后台温保活，无日志轮询但复用已握手 SSH，LRU 上限 `max_warm_devices`，超时 `warm_idle_timeout_secs` 自动降级回 `Cool`）→ `Reconnecting` / `Offline`。
- **租约机制 (`LeaseKind`)**：`Foreground`、`ComparePane`、`ActiveTerminal`、`ActiveTransfer`、`PortForward`。只要存在任一活跃硬租约，清扫协程（sweeper）不会回收连接。
- **Epoch 栅栏 (`conn_epoch`)**：每次重建底层连接单调递增 `conn_epoch`，所有日志块携带该编号，前端丢弃旧 epoch 数据，杜绝重连错乱。
- **多路由、多跳跳板与机内子板解耦**：`DeviceRecord` 支持多条 `DeviceRoute`（直连 / 经跳板机切换），并通过显式 `host_device_id` + `board_role` 将机内物理子板与外部跳板彻底解耦；`ssh/transport.rs` 递归构建多跳 `direct-tcpip` 隧道并在保存阶段做有向无环图校验（`ensure_no_jump_cycle`）。

### 3.2 持久化与凭据加密 (`storage/`)
- **数据库**：SQLite WAL 模式（`<app_data_dir>/edge_tools_v2.db`），外键开启，版本化迁移位于 `storage/migrations.rs`（当前至 `005_v2_device_board_topology`）。
- **凭据库 (`SecretVault`)**：使用 Fernet 对称加密（密钥存 `<app_data_dir>/.vault_key`，Unix 下 `0600` 权限），所有密码集中存于 `device_secrets` 表：
  - `device:<id>:password` / `passphrase`
  - `route:<id>:password`
  - `mqtt_broker:<id>:password`
- **团队配置导入导出 (`bundle.rs`)**：支持将设备、分组、多跳路由、日志高亮、命令片段及 MQTT 模板导出为 JSON 分享，默认剥离全部敏感凭据。
- **旧版只读迁移 (`legacy_import.rs`)**：首次启动若在同目录检测到旧版 `edge_tools.db`，自动以 `SQLITE_OPEN_READ_ONLY` 导入设备、路由、工作区与凭据，绝不修改原库；也支持用户随时手动选择历史数据库导入。

### 3.3 日志引擎与前端渲染 (`logs/` + `LogPane.tsx`)
- **后端**：按目录/文件名自动按天归组（支持 `.gz` 只读归档与通用文本预览）；初始读末尾窗口，向上滚动按需 `read_log_before` 加载更早内容；实时流按偏移增量读取并防截断回卷。
- **两级内存瘦身 (`store/slices/logSlice.ts`)**：当前活跃标签保持全量缓冲；离线超 5 分钟或后台闲置超 20 分钟的标签自动停流并裁剪为**断线前最后 2,000 行快照**，兼顾极低内存与事故现场回溯。
- **WKWebView 60fps 虚拟滚动**：
  - `@tanstack/react-virtual` 使用内置 `paddingStart: 8 / paddingEnd: 28`；
  - 精确整数行高 `--log-line-h / --log-row-h` 对齐 `estimateSize`，非换行且未展开 JSON 时跳过 `measureElement`；
  - `React.memo(LogRow)` + `hasJsonFragments` 快速检测（展开时才 `JSON.stringify`）+ `offsetHeight` 垂直缩放判定。

### 3.4 分屏终端与高速文件传输 (`terminal/` + `files/`)
- **终端**：前端以不可变递归二叉树（`core/splitTree.ts`）管理任意横纵分屏；`TerminalDrawer` 位于 `.work-shell` 外层，可在日志页或文件传输页无缝滑出并保留 PTY 会话。
- **文件与传输**：双窗格自由组合（本机 ↔ 远端、远端 A ↔ 远端 B）；目录与大批量传输自动走远端 `tar` 流式管道 + 原子落盘，远端互传优先尝试直连并在不可达时无缝降级为本机流式中转，遇到权限不足支持自动 `sudo` 提权；支持单源向多台设备批量分发广播、远程解压与文件指纹校验。

### 3.5 设备网页穿透与全代理中继 (`tunnel/`)
- **双 Webview 独立浏览窗口（Tauri v2 Multi-Webview）**：顶部 `42px` 受控工具栏（`devweb-bar-*`，提供后退/前进/原生刷新/可编辑地址栏/缩放/复制/系统浏览器打开，权限收口在 `capabilities/devweb-bar.json` 并按窗口隔离）；底部内容页（`devweb-page-*`）零 Tauri IPC 权限，加载外部设备页面，使用独立 DataStore 隔离登录态。
- **窗口级全代理 (`socks5.rs` + `webrtc_relay.rs`)**：按设备建立复用 SSH 通道的本机 SOCKS5 代理与 WebRTC 媒体中继，透明打通目标设备本机及后方内网相机/传感器的多端口 HTTP(S)、WebSocket 与实时视频流；关窗自动按引用计数释放。
- **单端口回环转发 (`PortForwardService`)**：兼容系统浏览器（Chrome / Safari）调试与 MQTT SSH 隧道复用，统一经 `LeaseKind::PortForward` 管理生命周期；网页收藏（支持设备专属 / 全局）持久化在 SQLite `web_shortcuts` 并纳入团队配置包导出/导入。

### 3.6 原生 MQTT 独立工作台 (`mqtt/` + `features/mqtt/`)
- **独立窗口**：通过 `mqtt_open_window` 创建/聚焦 `label = "mqtt"` 原生 `WebviewWindow`（加载 `index.html?view=mqtt`），与主窗口共享主题与字体偏好（`prefs:updated` 事件实时同步），关闭窗口自动断开活跃 MQTT 套接字释放带宽。
- **引擎设计**：基于 `rumqttc 0.25` + `rustls`（`ring` provider，零 CMake/OpenSSL），最大包长 `10 MB`，支持 MQTT 3.1.1 / 5.0、TCP / TLS / WebSocket（`ws` / `wss`）、账号密码认证以及经设备 SSH 隧道转发。
- **性能与防刷屏**：
  - 按 `device_id -> group_id -> subtopic` 建立**子话题独立有界环形缓冲**（每子话题 500 条，分组时间线 1,200 条，`Arc<MqttMessageRecord>` 共享零拷贝），高频心跳绝不冲掉低频消息；
  - 后端每 `150ms` 合并发送一次轻量 `mqtt:summary` 摘要事件，前端仅在当前查看目标有新 `seq` 且未暂停时增量拉取消息；
  - 前端虚拟滚动卡片 + 长 Payload 自动折叠 + 实时最新快照 + JSON 行级 Diff + 日志选中话题一键提取 `/#` 前缀。

---

## 4. 状态管理边界矩阵

| 领域 | SQLite (权威持久) | Rust 内存 (运行态) | Zustand (主窗内存) | `localStorage` (UI 记忆) |
| :--- | :---: | :---: | :---: | :---: |
| 设备 / 路由 / 分组 / 书签 / 高亮 / 片段 | ✅ | 缓存镜像 | ✅ | — |
| 密码 / 私钥口令 / MQTT 密码 | ✅ (加密) | 按需解密 | ❌ 永不下发 | ❌ 严禁 |
| SSH 传输 / 租约 / 连接池统计 | — | ✅ 唯一真相 | 只读镜像 | — |
| 日志实时流与偏移 | — | ✅ 流任务 | ✅ 缓冲+两级瘦身 | 行号/字体偏好 |
| 终端 PTY 会话 | — | ✅ PTY + 滚回 | ✅ 分屏树结构 | — |
| MQTT Broker & 设备订阅分组 | ✅ | ✅ 活跃客户端+缓冲 | 独立窗口状态 | 折叠/静音/选中项/栏宽 |
| 设备网页收藏与最近访问 | ✅ (`web_shortcuts`) | ✅ 活跃隧道/代理表 | 弹窗/活跃数 | 按设备最近访问 |

---

## 5. 多窗口与安全模型

| 窗口 Label | 加载来源 | Tauri Capabilities | 可调用命令范围 |
| :--- | :--- | :--- | :--- |
| `main` | 内置 `index.html` | `default.json` | 全部应用命令 (`require_main` + `require_trusted_window`) |
| `mqtt` | 内置 `index.html?view=mqtt` | `default.json` | MQTT 命令、设备/偏好只读引导 (`require_trusted_window`) |
| `devweb-bar-*` | 内置 `index.html?view=devweb-bar` | `devweb-bar.json` | 仅限自身窗口导航/缩放/打开外部浏览器 (`require_devweb_bar`) |
| `devweb-page-*` | 外部设备网页 URL（经全代理或回环端口） | **无（完全隔离）** | **零命令权限** |

---

## 6. 代码模块化布局与演进方向

代码库按领域做了严格解耦，贡献者新增能力时应沿用以下模块边界：

- **样式层**：`frontend/src/styles/workbench.css` 仅作为 `@import` 总入口；通用样式归属 `styles/{base,overlays,tokens,fonts}.css`，领域样式归属 `frontend/src/features/<domain>/<domain>.css`。
- **前端状态与存储**：`frontend/src/store/useWorkbenchStore.ts` 仅负责组装 `store/slices/{device,log,terminal,transfer,ui}Slice.ts`；零散 UI 偏好统一收口在 `frontend/src/core/clientStorage.ts`（删除设备时通过 `purgeDeviceClientStorage` 级联清理）。
- **Tauri 命令入口**：`desktop/src-tauri/src/commands/mod.rs` 仅保留状态与窗口守卫，命令按域分布在 `commands/{app,clipboard,devices,files,logs,mqtt,runtime,settings,terminal,tunnel}.rs`。
- **SQLite 仓储层**：`desktop/src-tauri/src/storage/db.rs` 仅负责连接与迁移，按域分布在 `storage/{devices_repo,prefs_repo,mqtt_repo,web_shortcuts_repo,bundle,legacy_import}.rs`。
- **文件传输子系统**：`desktop/src-tauri/src/files/transfer/` 按 `model`、`queue`、`download`、`upload`、`direct`、`relay`、`extract`、`local_ops`、`remote_ops`、`tar_codec`、`tar_stream` 独立拆分。

### 后续演进方向
- Release 自动签名与桌面端更新检查（支持公网 Release 与局域网离线更新源）。
