# AGENTS.md — Edge Tools v2 AI 维护手册

本文件是面向 AI 维护者与开源贡献者的最高优先级工程指南。开始任何功能开发、重构或排查前，请先阅读本文件与 [docs/architecture.md](docs/architecture.md)。

> 如果仓库根目录存在被 `.gitignore` 忽略的 `AGENTS.local.md`，请一并读取（用于存放本机私有构建机/测试环境说明，绝不提交进 Git）。

---

## 1. 项目定位与目录结构

**Edge Tools v2** 是面向机器人与边缘计算设备调试的跨平台桌面工作台：**纯 Rust（Tauri v2）核心 + React 18 / TypeScript 前端**，无 Python / Node 运行时依赖。

### 仓库目录结构
- `desktop/`（核心位于 `desktop/src-tauri/`）— Tauri v2 桌面壳与 Rust 原生核心（SSH 多路复用、日志流、PTY 终端、SFTP/Tar 传输、本地端口隧道、原生 MQTT 引擎、SQLite 持久化、窗口管理）
- `frontend/` — React + TypeScript + Vite 前端（同时承载主窗口 `App` 与独立窗口 `MqttWorkbench`）
- `.github/workflows/` — 跨平台构建流水线（macOS / Windows / Linux）
- `docs/architecture.md`、`docs/development.md` & `docs/ui-design-system.md` — v2 架构设计、开发构建与 UI/UX 设计系统规范

---

## 2. 系统架构速览

```text
React Frontend (Vite + Zustand + TanStack Virtual + xterm.js + CodeMirror 6)
  ├── Window "main"  (顶栏设备胶囊 / 连接控制卡 / 全画布设备库 FleetHub / 纯净文件侧栏 / 日志画布 / 文件与传输 / 分屏终端 / 设置 / 网页入口)
  ├── Window "mqtt"  (独立 MQTT 调试台，按设备隔离分组与子话题树)
  └── Window "devweb-*" (Tauri v2 Multi-Webview：顶部 42px 受控工具栏 `devweb-bar-*` + 底部外部网页 `devweb-page-*` 严格零 IPC 沙箱隔离)
           │  Tauri IPC (invoke) + Throttled Events (emit_to)
           ▼
Rust Core (desktop/src-tauri/src/)
  ├── runtime/        设备连接生命周期唯一真相源 (Active / WarmIdle / Cool / Reconnecting / Offline + Lease + connEpoch)
  ├── ssh/            russh 异步多跳跳板机 (direct-tcpip 链式转发)
  ├── storage/        SQLite WAL (MIGRATION_001..008) + 按域仓储 (*_repo.rs / bundle.rs) + SecretVault (Fernet) + v1 只读迁移
  ├── logs/           按天归组 + 尾部读取 + 向前分页 + 增量流 (带 connEpoch 栅栏)
  ├── terminal/       远端 SSH PTY + 本机 portable-pty + 滚回缓冲 + 广播
  ├── files/          SFTP 浏览 + 文本编辑/自动 sudo + files/transfer/ 模块化 Tar 流式/直连/中转文件传输队列
  ├── tunnel/         通用 PortForwardService：基于 SSH direct-tcpip 的本机回环 TCP 转发（设备网页 / MQTT SSH 隧道共用）
  ├── mqtt/           rumqttc 0.25 (纯 ring TLS) + 子话题独立环形缓冲 + 150ms 合并推送 + 按需增量拉取
  └── commands/       按域拆分的 Tauri 命令入口 (app/devices/files/logs/mqtt/runtime/settings/terminal/tunnel)、窗口权限校验、TauriEventBridge
```

---

## 3. 不可破坏的核心工程不变量（Hard Invariants）

以下是经过真实踩坑沉淀下来的底线约束，任何改动不得违背：

### 3.1 连接生命周期与 Epoch 栅栏
1. **单一真相源**：严禁业务模块私建 SSH 连接。日志、终端、文件、隧道、MQTT SSH 转发必须统一经 `DeviceRuntimeManager` 申请 `LeaseKind` 并获取复用传输。
2. **诚实新鲜度**：断线重连中或离线状态下的缓存数据**绝不可**伪装成「实时在线」。
3. **Epoch 栅栏**：所有流式事件（如 `LogChunkEvent`）必须携带 `connEpoch`，前端必须丢弃旧 epoch 的迟到包。
4. **静默切换与两级日志瘦身**：切换设备不可阻塞或无意义地反复展示「补齐中」；后台离线/过期日志采用两级瘦身（停止流 + 保留断线前最后 2,000 行快照），确保几小时后切回仍能看到崩溃现场。

### 3.2 多窗口安全隔离
- `capabilities/default.json` **只允许**受信任的内置窗口（目前仅 `"main"` 与 `"mqtt"`）；`capabilities/devweb-bar.json` 仅授予 `devweb-bar-*` 最小权限，且后端 `require_devweb_bar` 将导航动作严格限定在其所属窗口。
- `commands/mod.rs` 必须对所有命令执行窗口来源校验（`require_main`、`require_trusted_window` 或 `require_devweb_bar`）。
- 加载远端设备网页的 `devweb-page-*` 子 Webview 是**不可信外部内容**，严禁授予任何 Tauri IPC 权限。

### 3.3 纯 Rust 跨平台编译约束（零 CMake / 零 OpenSSL）
- 加密与 TLS 栈统一使用 **`ring`**（`russh` 与 `rustls` 共用），**严禁引入 `aws-lc-sys`、OpenSSL 或需要 CMake/NASM 的系统 C++ 依赖**，以保证 macOS、Windows (`msvc` / `cargo-xwin`)、Linux (`ubuntu-22.04`) 三端零坑编译。
- 新增依赖后必须验证：`! cargo tree --manifest-path desktop/src-tauri/Cargo.toml -i aws-lc-sys`。
- `desktop/src-tauri/Cargo.toml` 保留 `[profile.release.build-override] strip = "none"`，防止高版本 macOS Rust release strip 破坏 proc-macro 加载。

### 3.4 高吞吐渲染与 WKWebView 性能红线
1. **后端吞吐与前端隔离**：高频推送（如 100Hz+ MQTT 或狂刷日志）严禁逐条直推 IPC 到 React 状态。必须采用「Rust 端有界环形缓冲 + ~150ms 合并摘要事件 + 前端仅对当前选中视图增量拉取」模式。
2. **按子话题独立环形缓冲**：MQTT 必须按子话题独立维护有界缓冲，禁止用单一全局队列导致高频心跳冲掉低频关键消息。
3. **虚拟滚动稳定性（WKWebView）**：
   - 列表上下留白必须写在 `@tanstack/react-virtual` 的 `paddingStart` / `paddingEnd`（及尾部容器 padding）里，**禁止**依赖滚动容器自身的 CSS `padding-bottom`（WKWebView 下不可靠）。
   - `estimateSize` 必须与 CSS 精确整数行高一致（如 `--log-line-h` / `--log-row-h`）；固定行高模式下**不要**挂 `measureElement`。
   - 虚拟列表行组件必须 `React.memo`，高亮/JSON 解析用 `useMemo`，长 JSON 仅在用户点击展开时格式化。
   - 侧栏横向动画期间，禁止调用 `rowVirtualizer.measure()` 清空缓存；区分垂直布局缩放与横向滚动条显隐（9px）必须比较 `offsetHeight` 而非 `clientHeight`。
4. **按需订阅 Zustand**：高频渲染组件（如 `LogPane`）严禁订阅整个 `s.logBuffers` / `s.runtimes` 对象，必须精准订阅到当前 `tabKey` / `deviceId`。

### 3.5 隐私、安全与配置存储边界
- **零侵入原则**：不得在未经用户明确触发的情况下自动扫描目标设备监听端口、进程或全盘文件。
- **凭据只走加密库**：SSH 密码、私钥口令、MQTT Broker 密码必须经 `SecretVault`（Fernet）存入 `device_secrets` 表，绝不写入 `localStorage`、日志或导出 JSON。
- **开源卫生**：严禁将个人内网 IP、私有 SSH 别名、公司/客户内部代号、凭据或构建产物（`output/`、`.DS_Store`）提交进仓库。

### 3.6 界面交互与苹果级视觉设计偏好（UI/UX Design Invariants）
Edge Tools 定位为面向一线调试工程师的高质感、易拓展桌面工作台，所有界面改动须遵循以下偏好，**完整材质令牌、明暗光学配方、动效曲线与已废弃探索清单见 [docs/ui-design-system.md](docs/ui-design-system.md)**（修改界面前必读）：
1. **常驻栏美观优先级最高（仿苹果克制质感）**：顶栏设备胶囊与日志标签栏全天常驻，视觉美观与通透度优先级最高——去掉多余外层凹槽与老式粘连标签，统一采用 macOS 风格独立悬浮胶囊（Light A 微凹石膏键位 × 瓷白浮雕 / Dark S1 独立暗玻 × 四边液态折射）、克制的层级阴影与 0.5px 镜面高光，兼容全部明暗主题（浅色模式严禁刺眼高饱和荧光色）。
2. **状态语义与设备身份色严格隔离**：
   - **圆形状态点**仅表示连接状态（实心绿在线 / 空心绿环保温 / 琥珀呼吸连接中 / 实心红离线报错 / 空心灰环未连接），**严禁**被设备身份色覆盖。
   - **设备身份色**严格避开红/黄/绿状态色与高饱和荧光洋红，收束在克制的矿石冷色/靛紫系，且仅用于细微棱镜顶光、左竖条等非圆形点缀。
   - 日志标签栏不给同设备正常日志重复铺满绿点，仅在异常状态或跨设备分屏对比时展示差异标识。
3. **单一统一顶栏标签与零误触（S1 独立双行活体胶囊）**：
   - 顶栏采用单一统一工作标签队列（取消置顶/普通区拆分与 `⋮` 分隔），全部支持苹果级物理弹簧跟随的横向拖动排序、中键/右键关闭；**点击任意已显示设备绝不改变其排列顺序**；右侧仅放一颗紧凑 `+` 按钮开关全画布设备库（`⌘K` 直达），顶栏不放冗余搜索框。
   - 设备胶囊内部**严禁**放置易误触的行内操作按钮，整块胶囊 100% 为安全点击区；采用**上下双行布局**（主行设备名 Finder 智能保头尾齐宽静息 + 选中本体连续展宽，次行精简实时遥测），**彻底摒弃 `.尾号` IP 截断**；未选中项悬停通过**景深虚化阻尼翻牌**原地展开完整 IP，当前选中项静息展示 `完整 IP · 延迟`、悬停**二次翻牌**（② 拓扑微标）衔接下方连接控制卡；选中材质必须直接绘制于 `.dpill.is-act` 本体，严禁使用独立外挂镜头层。
   - 顶栏对文件传输保持克制（仅 2px 底缘液态光丝 + `传输中` 简标），速率/百分比/文件大小留给专属传输面板；设置提供 `紧凑 / 标准 / 宽裕` 三档原子联动尺度预设。
4. **单一主入口、物理板卡解耦与纯净侧栏分工**：
   - 机内物理子板通过显式 `host_device_id` + `board_role`（`MIGRATION_005`）与外网跳板彻底解耦，只有机内子板收纳进宿主整机单胶囊；连接操作（原地改 IP、切外网跳板、切多方案、挂接/切换机内子板）统一收口在**顶栏当前胶囊弹出的唯一悬浮连接控制卡**，全部跳板与设备选择器统一走 Portal 浮层 `JumpHostPicker` / `DeviceSelect`（严禁原生 `<select>` 溢出）。
   - **设备与分组管理迁出窄侧栏**：通过顶栏 `+` / `⌘K` 打开全画布 **`FleetHub`**（左侧分组轨道 + 右侧严格等高整机卡与底栏内联子板槽 + 拖拽归组 + 打开即聚焦搜索）。
   - **左侧栏 100% 纯净为方案 A 文件与日志浏览器（`FileExplorer`）**：单行无框位置下拉（`常用目录` 支持物理拖拽排序，首项为默认打开目录，彻底移除无意义的 `~`/`/`）+ 无框可点击面包屑 + 过滤二进制包的纯净按天日志列表；右侧日志画布采用悬浮胶囊标签（无冗余板卡切换，侧栏展开时隐藏 `选日志 ▾`）与提亮「换行/行号」的工具栏。
5. **小步精修协作节奏**：涉及交互与视觉优化时，先给明确设计建议并敲定方向，按模块逐点小步打磨与真机确认，避免一次性堆砌大量未验证改动。

---

## 4. 状态归属原则（保持清晰分层）

开发任何新功能前，先按以下四层归属决定状态放哪里：

| 状态类型 | 应存放位置 | 示例 |
| :--- | :--- | :--- |
| **用户配置与业务实体**（跨会话、跨机器备份、含凭据关联） | **Rust SQLite**（`storage/` + `MIGRATION_00X`） | 设备、路由、分组、偏好、书签、高亮规则、网页收藏、MQTT Broker & 订阅 |
| **高吞吐运行态与连接池**（跨窗口共享、生命周期独立于 UI） | **Rust 内存 Service** | `DeviceRuntimeManager`、SSH/PTY 会话、传输队列、`MqttService` 环形缓冲 |
| **主窗口跨模块协作态** | **Zustand Slice**（按领域拆 slice，不继续塞大文件） | 当前选中设备、运行态镜像、当前打开的日志/终端标签 |
| **纯界面布局/草稿偏好**（非核心、丢了无伤大雅） | **统一 `clientStorage` 封装**（`localStorage`） | 侧栏宽、面板折叠态、上次选中子话题、隐藏文件开关 |

---

## 5. 防腐化与小分支开发规范（一分支一功能）

### 5.1 文件体积与模块拆分红线
仓库按领域做了清晰的模块化拆分（详见 [docs/architecture.md §6](docs/architecture.md)）。**新功能严禁把模块重新堆成巨型单文件**：
- **CSS 样式**：`frontend/src/styles/workbench.css` 仅作为 `@import` 总入口（保留精确级联顺序）；通用样式放 `styles/base.css` / `styles/overlays.css`，领域样式放 `frontend/src/features/<mod>/<mod>.css`。
- **前端状态**：`frontend/src/store/useWorkbenchStore.ts` 仅做 Zustand slice 组装，新领域状态必须建独立 Slice（`store/slices/<domain>Slice.ts`）或独立 Store；零散 UI 偏好必须统一走 `frontend/src/core/clientStorage.ts`（并维护设备删除清理）。
- **Tauri 命令**：`desktop/src-tauri/src/commands/mod.rs` 仅保留状态定义与窗口守卫，新增命令按域放入 `commands/<domain>.rs` 并在 `mod.rs` 转发导出。
- **SQLite 存储**：`desktop/src-tauri/src/storage/db.rs` 仅保留连接与初始化，新表 CRUD 建独立仓库文件 `storage/<domain>_repo.rs`（同模块 `impl Storage`）。
- **传输引擎与组件**：`files/transfer/` 已按模型、队列调度、下载/上传/中转执行器、tar 编解码与测试拆分为独立子模块；单个 UI 组件目标控制在 350 行以内，超过 500 行应拆分视图、弹窗与纯函数 helper，并将纯逻辑写入 `frontend/src/core/__tests__/<domain>.test.ts`。

### 5.2 分支命名、中文提交规范与提交前必检清单
- 分支：`feat/<name>`、`fix/<name>`、`refactor/<name>`、`docs/<name>`，保持「一小分支、一件事、可独立测试与回滚」。
- **中文提交信息规范（硬约束）**：所有 commit 主题必须采用 **Conventional Commits 英文前缀 + 清晰直观的中文描述**（如 `feat(updater): 顶栏新增更新胶囊与右下角更新提示`、`fix(logs): 修复虚拟列表向上滚动偶发白屏`、`chore(release): 发布 v0.2.5 版本`），以保持提交历史清晰并作为未手写 `CHANGELOG.md` 时的兜底数据源；面向用户的正式发版说明统一维护在根目录 [CHANGELOG.md](CHANGELOG.md)。
  - 仓库已提供 [`.githooks/commit-msg`](.githooks/commit-msg) 自动拦截纯英文提交，首次克隆后启用：`git config core.hooksPath .githooks`。
- **提交前必须全部通过**：
  ```bash
  cargo test --manifest-path desktop/src-tauri/Cargo.toml
  ! cargo tree --manifest-path desktop/src-tauri/Cargo.toml -i aws-lc-sys 2>/dev/null
  npm --prefix frontend test
  npm --prefix frontend run build
  ```
- 涉及 Tauri 命令、权限或依赖变更时，至少完成一次本机 `npm --prefix desktop run build` 验证。

### 5.3 发版流程与 CHANGELOG 规范（用户说「发版」时按此执行）
当用户提出发版需求（例如直接说「发版」「发一个新版本」）时，AI 必须严格按以下两阶段执行，**绝不跳过用户确认环节**：

1. **阶段一：盘点改动并起草用户版更新说明（等待用户确认）**
   - 检查工作区状态与上一个 tag 至今的提交（`git log <prev_tag>..HEAD --no-merges`），必要时查看关键 commit diff 理解真实改动。
   - 推断目标版本号（常规递增补丁号，如 `v0.2.4` → `v0.2.5`；若包含里程碑级大功能可同时给出小版本建议）。
   - 按 [CHANGELOG.md](CHANGELOG.md) 格式起草面向**最终用户**的中文说明：
     - 仅保留 `### 新功能` / `### 优化与修复`（有内容才列），每条采用 `- **模块名**：一句话说清新增能力或解决的问题`；
     - 合并针对同一功能的多次零散提交，**剥离内部实现术语**（如底层库名、内部结构重构细节）与 commit hash；
     - **过滤用户无感知的内部提交**（`ci`、`chore`、`docs`、`test`、`style`、`build`、`refactor`）。
   - 将 **拟发布版本号 + 更新说明草稿** 完整展示给用户审阅；**在用户明确确认前，不修改版本号、不写 `CHANGELOG.md`、不打 tag、不推送**。
2. **阶段二：用户确认后自动完成发版**
   - 将确认后的更新说明写入 [CHANGELOG.md](CHANGELOG.md) 顶部（`## [vX.Y.Z] - YYYY-MM-DD`）。
   - 同步更新 4 处版本号：`desktop/package.json`、`desktop/src-tauri/Cargo.toml`、`desktop/src-tauri/Cargo.lock`、`desktop/src-tauri/tauri.conf.json`。
   - 执行验证：`python3 scripts/extract_release_notes.py --tag vX.Y.Z --check` 确认 CI 可准确提取该版本说明，并跑完 §5.2 全部提交前检查。
   - 提交 `chore(release): 发布 vX.Y.Z 版本`，创建标签 `vX.Y.Z`，推送分支与标签触发 `.github/workflows/release-desktop.yml` 自动构建三端安装包、生成 `latest.json` 并同步 Gitee Release。

---

## 6. 快速构建与测试参考

详细环境准备、三端打包、数据库路径和自托管交叉编译见 [docs/development.md](docs/development.md)。

```bash
# 开发模式（热更新前端 + Rust 桌面壳）
npm --prefix desktop run dev

# 单元测试
cargo test --manifest-path desktop/src-tauri/Cargo.toml
npm --prefix frontend test

# 分平台打包
npm --prefix desktop run build:mac     # macOS .app + .dmg
npm --prefix desktop run build:win     # Windows x64 NSIS setup.exe
npm --prefix desktop run build:linux   # Linux x64 .AppImage + .deb
```
