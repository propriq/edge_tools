# Edge Tools

> **面向机器人、边缘计算与多板卡嵌入式现场调试的跨平台桌面工作台**
>
> 纯 Rust（Tauri v2）原生核心 + React 18 / TypeScript · 单连接复用全工作台 · 零 Python / Node 运行时依赖

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Stack: Rust + Tauri v2](https://img.shields.io/badge/Core-Rust%20%2B%20Tauri%20v2-orange.svg)](desktop/src-tauri/Cargo.toml)
[![Platform: macOS | Windows | Linux](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey.svg)](docs/development.md)

**Edge Tools** 诞生于一线机器人与边缘设备运维现场。当你每天需要在多台包含「主控工控机 + 机内运动板/算力板 + 相机/雷达」的机器人之间来回切换，同时还要穿过多级跳板机看实时日志、敲终端、批量发包、开内网 Web 后台和盯 100Hz MQTT 心跳时，传统通用 SSH 客户端往往力不从心。

Edge Tools 将**整机拓扑、日志追踪、递归分屏终端、高速文件分发、内网网页穿透、抗洪峰 MQTT 调试台**收拢进同一条复用的原生 SSH 通道中，兼顾高吞吐性能与克制的桌面交互质感。

<!-- 如需展示界面截图，可将脱敏后的截图放到 docs/images/ 并取消下方注释：
![Edge Tools Workbench](docs/images/workbench-overview.png)
-->

---

## 为什么选择 Edge Tools？

### 1. 专为多板卡机器人设计的「整机单胶囊」与原地拓扑控制
- **物理子板与外网跳板彻底解耦**：机器人常见「外网跳板 → 整机主控（如工控机 / ERC）→ 机内子板（如 Unitree / Orin）」多层结构。Edge Tools 显式区分外部跳板与机内子板归属，将同一台机器的主控与机内子板收纳为顶栏的**单颗整机胶囊**，多台机器人并行调试时顶栏依然清爽不爆炸。
- **点击即原地控制**：点击当前胶囊即可浮出精简的**物理链路拓扑卡**——点 IP 原地修改并重连、点连线切换外网跳板、一键切换多套网络路由方案（如办公网直连 ↔ 现场跳板）、单点切换机内子板或并排裂开主控与子板终端。
- **全画布设备库（`⌘K` / `Ctrl+K`）**：按分组管理上百台设备，支持拖放整机卡归组（机内子板自动级联同步）、实时搜索与批量管理。

### 2. 单条 SSH 隧道复用全工作台 & 诚实生命周期
- **零冗余连接**：实时日志流、多窗格 SSH 终端、SFTP/Tar 传输、本地端口隧道、MQTT 代理全部复用 `russh` 单连接异步多路复用，支持任意级 `direct-tcpip` 链式跳板。
- **活跃 / 温保活 / 自动重连池**：切走设备自动进入温保活，秒切不重连；网络闪断自动指数退避重连，并以 `connEpoch` 栅栏严格丢弃旧连接迟到数据包。
- **两级日志瘦身与事故现场留存**：设备断线或后台挂起后自动保留最后 2,000 行内存快照并诚实标注「离线缓存」，数小时后切回依然能完整复盘崩溃现场。

### 3. 日志优先的高吞吐阅读与对比体验
- **自动跟随最新日期**：打开日志目录直接按天归组，跨天切回、重连或窗口重新聚焦时自动追到最新日志，并支持一键翻阅历史日期与 `.gz` 归档。
- **双窗格分屏对比**：支持左右/上下分屏，可跨天或跨设备并排排查差异，支持基于时间戳的大致对齐联动。
- **为工程师打磨的细节**：虚拟滚动百万行不卡顿、正则/通配多关键字高亮、嵌入式 JSON 一键展开格式化、全文件分布搜索 Minimap、三端一致内置离线可变等宽字体（JetBrains Mono / Fira Code / Source Code Pro 等），以及在日志里**划选 MQTT 话题右键一键添加通配订阅**。

### 4. 为大目录与多机部署而生的文件传输引擎
- **大批量 `tar` 流式管道 + 原子落盘**：单文件直传，大目录/多文件自动切换远端 `tar` 流式传输并原子替换，大幅突破传统 SFTP 逐文件往返的吞吐瓶颈；目录权限不足时自动回退 `sudo`。
- **设备 ↔ 设备直传与自动中转**：支持两台远端设备间直连互传，若两端内网不可达自动无缝降级为本机流式中转。
- **一键批量分发与校验**：支持单源向多台设备同时分发升级包、远程一键解压、文件指纹校验与冲突处理；内置 CodeMirror 6 远端配置编辑器，保存前提供 Diff 预览。

### 5. 设备网页全代理、视频流穿透与内置导航窗
- **统一浏览器地址栏与一键穿透**：单栏智能输入目标地址（默认省略 `80`/`443`，支持粘贴完整 URL、同机物理子板快选、SQLite 持久化网页收藏与团队包共享）；独立窗口按设备建立窗口级 SOCKS5 全代理 + WebRTC 媒体中继，透明打通多端口 API、WebSocket 与实时视频流，关窗自动释放。
- **内置轻量导航栏 + 严格沙箱隔离**：独立浏览窗口顶部提供后退/前进/原生刷新/可编辑地址栏/缩放与一键切系统浏览器；外部设备页面运行在零 Tauri IPC 权限的独立沙箱子 Webview（`devweb-page-*`）中，彻底隔离不可信内容。

### 6. 抗 100Hz+ 洪峰的独立 MQTT 调试台
- **按子话题独立环形缓冲**：纯 Rust `rumqttc` 引擎在后端按子话题隔离有界缓冲，高频心跳绝不会冲掉低频关键告警或算法状态。
- **150ms 合并推送 + 双通道关联**：前端零 IPC 洪峰压力；支持实时最新快照、连续消息 JSON 字段变化 Diff 高亮、一键静音噪音子话题、多设备后台采集，以及 JSONL / 可读日志导出。

### 7. 纯 Rust 零依赖 & 隐私安全边界
- **纯 `ring` 加密栈**：全栈零 OpenSSL / 零 CMake / 零 Python / 零 Node 运行时，macOS / Windows / Linux 独立安装包开箱即用。
- **本地加密凭据库**：SSH 密码、私钥口令与 MQTT 密码均经 Fernet 加密存入本地 SQLite；团队配置包导出默认剥离所有凭据，放心在团队内分享设备拓扑与高亮规则。

---

## 安装与快速上手

安装包完全自包含，无需配置任何运行环境。

| 平台 | 分发形式 | 安装方式 |
| :--- | :--- | :--- |
| **macOS (Apple Silicon)** | `.dmg` / `.app` | 打开镜像将 `Edge Tools.app` 拖入「应用程序」即可 |
| **Windows x64** | `*-setup.exe` / 便携 `.exe` | 运行安装器安装，或直接双击便携版 |
| **Linux x64** | `.deb` / `.AppImage` / 通用二进制 | `sudo apt install ./包名.deb`，或赋予可执行权限运行 |

### 3 步开始使用
1. **添加设备或导入团队包**：按 `⌘K`（Windows/Linux：`Ctrl+K`）打开设备库，点击「新建设备」录入跳板机与目标设备（修改用户名时，日志目录与工作目录会自动联动适配 `/home/<user>/...`），或在 **设置 → 备份与迁移** 直接导入团队共享的 JSON 配置包。
2. **挂接机内子板（可选）**：选中整机主控后，点击顶栏当前设备胶囊展开拓扑控制卡，点击底部 `+ 挂接内网子板` 即可将同机内的运动板/算力板收进同一颗整机胶囊。
3. **开始全能调试**：左侧纯净侧栏直达日志与目录（支持拖拽常用目录置顶设为默认），按 `` ⌘` `` 随时呼出/收起后台常驻分屏终端，`⌘T` 打开双窗格文件与批量分发工作台，顶栏工具按钮一键开启设备网页穿透与独立 MQTT 窗口。

> 更多实用技巧（多路由切网、双窗格日志对比、多机终端广播、快捷键速查、团队配置同步等）请阅读 **[完整使用指南 (docs/user-guide.md)](docs/user-guide.md)**。

---

## 开发与源码构建

环境要求：Node.js 24（≥ 20）与 Rust stable（≥ 1.89）。

```bash
# 1. 安装前端与 Tauri CLI 依赖
npm ci --prefix frontend
npm ci --prefix desktop

# 2. 启动桌面开发模式（前端热更新 + Rust 核心）
npm --prefix desktop run dev

# 3. 运行全套验证（Rust 单测 + 纯 ring 检查 + 前端测试与构建）
cargo test --manifest-path desktop/src-tauri/Cargo.toml
! cargo tree --manifest-path desktop/src-tauri/Cargo.toml -i aws-lc-sys 2>/dev/null
npm --prefix frontend test
npm --prefix frontend run build

# 4. 打包当前平台
npm --prefix desktop run build:mac    # macOS .app + .dmg
npm --prefix desktop run build:win    # Windows x64 NSIS
npm --prefix desktop run build:linux  # Linux x64 .AppImage + .deb
```

---

## 文档导航

- **[使用指南 (docs/user-guide.md)](docs/user-guide.md)** — 面向一线调试工程师的完整功能教程、隐藏提效技巧与快捷键速查
- **[架构设计 (docs/architecture.md)](docs/architecture.md)** — Rust 核心与 React 前端的分层架构、安全模型与模块边界
- **[开发与构建指南 (docs/development.md)](docs/development.md)** — 环境准备、三端交叉编译、CI 流水线与数据目录说明
- **[UI/UX 设计规范 (docs/ui-design-system.md)](docs/ui-design-system.md)** — Light A / Dark S1 材质令牌、顶栏活体胶囊与交互规范
- **[维护手册 (AGENTS.md)](AGENTS.md)** — 面向 AI 与开源贡献者的核心工程不变量、状态归属与模块化规范

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。按“现状（AS-IS）”提供，欢迎提交 Issue 与 Pull Request。
