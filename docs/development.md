# Edge Tools v2 开发、构建与发布指南

本文档面向参与 Edge Tools v2 开发与打包的贡献者与 AI 维护者。架构与工程约束请同时阅读 [AGENTS.md](../AGENTS.md) 与 [docs/architecture.md](architecture.md)。

---

## 1. 环境要求

Edge Tools v2 为**纯 Rust + React/TypeScript** 架构，运行与构建均无需 Python 运行时。

| 工具 | 推荐版本 | 说明 |
| :--- | :--- | :--- |
| **Node.js** | 24.x (≥ 20) | 前端 Vite 构建与 Tauri CLI |
| **Rust** | stable (≥ 1.89) | 桌面端后端与原生 SSH / SFTP / PTY / MQTT 核心 |
| **macOS 依赖** | Xcode Command Line Tools | 支持 macOS 14+ |
| **Windows 依赖** | Visual Studio C++ Build Tools + WebView2 | 生成 NSIS 安装包 / 便携版 |
| **Linux 依赖** | Ubuntu 22.04 基线（兼容更广 glibc） | 见下方系统依赖清单 |

Linux (Ubuntu/Debian) 系统依赖：

```bash
sudo apt-get update
sudo apt-get install -y \
  build-essential curl file \
  libayatana-appindicator3-dev librsvg2-dev libssl-dev \
  libwebkit2gtk-4.1-dev libxdo-dev patchelf wget
```

---

## 2. 安装依赖与日常开发

```bash
# 安装前端与 Tauri CLI 依赖
npm ci --prefix frontend
npm ci --prefix desktop

# 启动桌面热更新开发模式（前端 Vite 5173 + Rust Tauri 壳）
npm --prefix desktop run dev
```

---

## 3. 测试与静态检查（提交前必跑）

```bash
# 1. Rust 核心单元测试（存储、迁移、运行时状态机、传输、MQTT 等）
cargo test --manifest-path desktop/src-tauri/Cargo.toml

# 2. 确认 TLS 仅走纯 ring，未意外引入 aws-lc-sys / CMake
! cargo tree --manifest-path desktop/src-tauri/Cargo.toml -i aws-lc-sys 2>/dev/null

# 3. 前端 Vitest 单元测试
npm --prefix frontend test

# 4. TypeScript 严格类型检查与生产构建
npm --prefix frontend run build
```

---

## 4. 三端打包方式

### 4.1 原生平台打包

```bash
# macOS：同时生成 .app 与 .dmg（推荐分发）
npm --prefix desktop run build:mac
# 仅快速生成本地调试用 .app：
npm --prefix desktop run build

# Windows x64：生成 NSIS *-setup.exe 安装器
npm --prefix desktop run build:win
# 便携单文件 .exe：
npm --prefix desktop run build:portable

# Linux x64（建议在 Ubuntu 22.04 环境下构建以兼容旧版 glibc）：生成 .AppImage 与 .deb
npm --prefix desktop run build:linux
# 仅生成 .deb：
npm --prefix desktop run build:linux-deb
```

产物默认位于 `desktop/src-tauri/target/release/bundle/`。

### 4.2 GitHub Actions 三端自动构建

仓库已内置三端并行工作流 [.github/workflows/release-desktop.yml](../.github/workflows/release-desktop.yml)：
- 推送 `v*` 标签或手动触发 `workflow_dispatch` 即可并行产出 macOS arm64 (`.dmg` + `.app.zip`)、Windows x64 (`*-setup.exe`)、Linux x64 (`.AppImage` + `.deb`)；
- 发布说明与软件内 `latest.json` 更新文案由 [scripts/extract_release_notes.py](../scripts/extract_release_notes.py) 优先从根目录 [CHANGELOG.md](../CHANGELOG.md) 中对应版本段落提取（缺失时自动按模块归类过滤 `git log` 兜底）；
- 如需自动创建 GitHub Release 并同步 Gitee 镜像，可推送 `v*` tag 或在 `workflow_dispatch` 中勾选 `publish_release`。

### 4.3 自托管 Docker + `cargo-xwin` 增量交叉构建（可选加速）

若维护者手头有 Linux 构建机，可使用 Ubuntu 22.04 容器挂载 Cargo 缓存目录：
- 在容器内原生编出 Ubuntu 22.04 兼容的 `.deb` 与通用二进制；
- 同容器内借助 `cargo-xwin`（`x86_64-pc-windows-msvc`）+ `makensis` 交叉编出 Windows 便携版 `.exe` 与 NSIS 安装器。
- 因为工程已强制采用纯 `ring` 的 `rustls` 配置（零 `aws-lc-sys` / 零 CMake），Windows 交叉编译可稳定在 1–2 分钟内完成增量出包。
- *私有构建机的地址、SSH 别名和本地路径请仅记录在被 `.gitignore` 忽略的 `AGENTS.local.md` 中，勿提交到仓库。*

---

## 5. 本地数据库位置与旧版数据迁移

v2 使用全新的 `edge_tools_v2.db`（SQLite WAL）与加密密钥文件 `.vault_key`，与旧版 Python v1 共用应用数据目录（`identifier = "com.qht.edge-tools"`）：

| 平台 | 应用数据目录（`app_data_dir`） | 旧版数据库路径 |
| :--- | :--- | :--- |
| **macOS** | `~/Library/Application Support/com.qht.edge-tools/` | `.../edge_tools.db` |
| **Windows** | `%APPDATA%\com.qht.edge-tools\` | `...\edge_tools.db` |
| **Linux** | `~/.local/share/com.qht.edge-tools/` | `.../edge_tools.db` |

- **同机覆盖升级**：v2 首次启动检测到 `edge_tools.db` 时自动以**只读方式**迁移设备、跳板链路、密码与工作区，不会改写旧库。
- **换机 / 手动迁移**：可在空设备欢迎页点击「导入旧版数据库…」或在 **设置 → 备份与迁移 → 选择旧版数据库…** 手动指定旧版 `edge_tools.db`。

---

## 6. 新增功能的推荐开发动线（一小分支一功能）

以新增一个独立功能模块为例：
1. **切小分支**：`git checkout -b feat/<short-name>`
2. **后端核心**：在 `desktop/src-tauri/src/<domain>/` 实现独立服务与单测；如需建表，在 `storage/migrations.rs` 追加不可变迁移脚本 `MIGRATION_00X`（禁止修改已发布的旧迁移）。
3. **IPC 契约**：在 `commands/<domain>.rs` 注册命令并显式校验窗口权限（`require_main` / `require_trusted_window`），同步在 `lib.rs` 注册并在 `frontend/src/core/types.ts` + `ipc.ts` 声明类型。
4. **前端模块**：在 `frontend/src/features/<domain>/` 下独立组织组件、helper、样式 CSS 与 `*.test.ts`，不向巨型单体文件继续堆砌。
5. **验证收尾**：跑完 §3 全部检查后再提交 PR / 合并。
