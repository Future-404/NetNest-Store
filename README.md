# NetNest Store

**NetNest 官方公开应用清单仓库（Official Public App Manifest Repository for NetNest）**

> NetNest 是一款内置 Linux 运行环境的 Android 浏览器，可直接在手机本机运行开源 Web 应用并像原生应用一样统一管理。
>
> NetNest is an Android browser with a built-in Linux runtime environment for running self-hosted open-source Web apps directly on Android.

---

## 仓库定位 / Overview

本仓库托管 NetNest 本地应用商店的公开配方（Manifest）、图标、JSON Schema、离线校验工具、AI Agent 适配 Skill 以及自动化签名发布流水线：

- **解耦发版（OTA Catalog）**：修复现有应用配置或上架新开源应用无需重新安装 APK，合入 `main` 后由 CI 自动打包、进行 Ed25519 签名并推送至官方分发 CDN，NetNest 客户端验签后安全同步。
- **社区与 Agent 友好**：内置 [`skills/netnest-app-dev/SKILL.md`](skills/netnest-app-dev/SKILL.md) 与 3 类起步模板，支持 OpenClaw / DeepSeek Harness (`dsh`) / Codex / Claude Code 等 Agent 快速完成新开源项目的适配、校验与 PR 提交。
- **也支持私有自定义应用**：如果某个配方仅供个人或小圈子使用、不便公开，可直接将通过校验的 `manifest.json`（或打包为含 `manifest.json` + `icon.png` 的 `.nnapp.zip`）在 NetNest 商店右上角选择 **「导入自定义应用」**。

---

## 目录结构 / Directory Layout

```text
NetNest-Store/
├── apps/
│   └── <app-id>/
│       ├── manifest.json           # 应用配方（安装/启动/端口/声明式配置/持久化）
│       ├── icon.png                # 192×192, 8-bit RGB/RGBA, <= 256 KB PNG 图标
│       ├── meta.json               # 商店元信息（revision, min_engine_version, listed）
│       └── README.md               # 可选应用中文/英文说明
├── schema/
│   └── manifest.schema.json        # Manifest JSON Schema 规范
├── skills/
│   └── netnest-app-dev/
│       ├── SKILL.md                # AI Agent 适配指南
│       └── templates/              # Node.js / Python / Binary Release 起步模板
├── scripts/
│   ├── validate.mjs                # 零依赖校验与 PR 风险摘要脚本（Node 18+）
│   └── publish-index.mjs           # 索引构建与 Ed25519 签名发布脚本（Node 18+）
└── .github/workflows/
    ├── pr-check.yml                # PR 自动安检 + 高危命令风险摘要评论
    └── publish.yml                 # 合入 main 后签名并发布至 Cloudflare R2
```

---

## 适合上架的应用类型 / What Belongs Here

NetNest 本地应用商店定位为**手机端自托管开源应用模板库**，重点欢迎以下项目：

1. **隐私敏感或需本机持久化的自托管开源 Web 应用**（如 `sillytavern`、`memos`、`ezbookkeeping`、`yarr`）。
2. **需要一人一 IP、各自自带凭据/Cookie 的本地网关或接口工具**（如 `aistudio2api`、`geminiweb2api`、`cliproxyapi`、`newapi`）。
3. **需要常驻进程、SQLite、Python `.venv`、Node.js 或原生 Go/Rust 二进制的后端服务**（如 `astrbot`、`openclaw`、`picoclaw`、`openlist`）。
4. **依赖本机工作区、文件系统或 CLI 工具链的开发环境与同步工具**（如 `dsh`、`codexmobile`、`syncthing`）。

> 纯前端静态网站或无状态在线工具无需打包为本地应用，直接在 NetNest 浏览器中「添加网址」作为 PWA 使用即可。

---

## 安全红线与规范 / Red Lines & Rules

所有进入官方商店的配方均需遵守以下强制规范（由 `scripts/validate.mjs` 与 CI 自动检查）：

1. **仅本机回环监听**：`ui.web_entry` 与 `process.health_check.url` 必须指向 `127.0.0.1` 或 `localhost`。
2. **禁止代理与局域网配置字段**：不得在声明式 `config` 中添加网络代理（Proxy）、局域网暴露（LAN / `0.0.0.0` / `allow_remote`）、IP 白名单（Whitelist）或 HTTP Basic Auth 开关字段（代理请直接使用 Android 分应用代理）。
3. **路径安全**：`config` 目标文件与 `reset_files` 必须为相对路径且不得包含 `..` 或前导 `/`。
4. **图标规范**：`icon.png` 必须是合法 PNG，`192×192` 像素，8-bit RGB 或 RGBA，体积不超过 `256 KB`。
5. **修订号递增**：修改已有应用的 `manifest.json` 或 `icon.png` 时，必须将 `meta.json` 中的 `revision` 严格加 1（如 `1` → `2`）。
6. **数据持久化与重置安全**：有状态应用必须声明 `persistence.paths`，并建议提供 `reset` 预设（仅重置配置，不删除用户数据）。

---

## 贡献新应用或修改配方 / Contributing

### 方式一：使用 AI Agent 辅助适配（推荐）

让你的 Agent（OpenClaw / DeepSeek Harness / Codex / Claude Code 等）阅读本仓库中的 [`skills/netnest-app-dev/SKILL.md`](skills/netnest-app-dev/SKILL.md) 并告知目标开源项目的 GitHub 地址，即可自动生成配方与配置项。

### 方式二：手动新增或修改

1. Fork 本仓库并创建新分支。
2. 在 `apps/<app-id>/` 下创建或编辑：
   - `manifest.json`（参考 [`schema/manifest.schema.json`](schema/manifest.schema.json) 与 [`skills/netnest-app-dev/templates/`](skills/netnest-app-dev/templates/)）
   - `icon.png`（`192×192`，8-bit RGB/RGBA PNG，`<= 256 KB`）
   - `meta.json`：
     ```json
     {
       "revision": 1,
       "min_engine_version": "1.0.0",
       "listed": true
     }
     ```
     > 若修改已有应用，请将 `revision` 递增。
3. 在本地运行零依赖校验脚本（需要 Node.js 18+）：
   ```bash
   # 校验单个应用
   node scripts/validate.mjs apps/<app-id>

   # 校验仓库内全部应用
   node scripts/validate.mjs

   # 模拟 PR 检查（对比 origin/main 校验 revision 递增并生成风险摘要）
   node scripts/validate.mjs --base-ref origin/main --risk-summary risk-summary.md
   ```
4. 在 NetNest 客户端中通过 **「商店 → 右上角菜单 → 导入自定义应用」** 导入本地 `manifest.json`（或打包 `manifest.json` + `icon.png` 为 `.nnapp.zip`）进行真机实测，确认安装、启动、WebUI 打开、配置修改和重启均正常。
5. 提交 Pull Request。CI 会自动运行校验并在 PR 评论区贴出所有生命周期命令、Hook、CLI Wrapper、可执行动作及外部下载域名摘要，方便维护者快速审核并合入。

---

## 安全与签名验证 / Security & Signing

- 每次合入 `main` 且涉及 `apps/**` 变更时，GitHub Actions 会构建不可变版本化资产（`apps/<id>/r<revision>/manifest.json` 与 `icon.png`）及索引 `index.json`，并使用仓库 Secret 中的 Ed25519 私钥对 `index.json` 原始字节流签名生成 `index.json.sig`。
- NetNest 客户端内置对应 Ed25519 公钥，同步时严格执行：**Ed25519 验签 → `sequence` 单调防回滚检查 → 每个清单和图标的 SHA-256 核对 → 原子落盘**。任何校验失败都会保留原有本地缓存与离线基线。

---

## 交流与反馈 / Community

- 作者 / Maintainer：**Future404**
- 官方交流 QQ 群：**733012645**
- 如遇配方过期、上游 Release 命名变更或新应用适配需求，欢迎直接在本仓库提交 Issue 或 PR。
