# iceCoder 打包与分发使用说明

> 日常开发命令（`dev`、测试、Benchmark、`~` 命令）见 [`docs/使用文档.md`](./docs/使用文档.md)。本文只说明 **`npm pack` 产物如何安装与运行**。

## 简介

iceCoder 可通过 `npm pack` 打成 **`ice-coder-<version>.tgz`**，在**无完整源码树**的环境安装 CLI / 生产服务。包内仅包含编译产物与最小配置模板（见 `package.json` 的 `files` 字段）。

## 前置要求

- **Node.js** **22+**（与 `package.json` → `engines.node` 一致）
- **npm**（仓库脚本以 npm 为准；亦可用 pnpm / yarn 安装依赖）

## 构建安装包（维护者）

在仓库根目录安装依赖后，根据目标选择命令。

```bash
npm install
npm run build      # 编译服务端和前端
npm run check      # 类型检查、完整测试、构建
npm run release    # 本地生成安装包
```

`build` 使用 `tsc` 输出到 `dist/`，再用 Vite 将前端静态资源写入 `dist/public/`。`build` 和 `check` 都保留当前版本号，不生成安装包。

`release` 会重新构建，成功后默认将 `package.json` 和 `package-lock.json` 的 patch 版本加一，再运行 `npm pack` 生成 **`ice-coder-<version>.tgz`**，最后复制到 **`releases/npm/ice-coder.tgz`**。此命令仅创建本地文件，不上传 npm。

CI 环境默认不自增（避免流水线改脏版本）；本地可用 `ICE_BUMP_VERSION=0` 关闭。

> 打包包体**不包含**用户 `data/config.json`、会话、记忆文件等运行数据。

### 包内文件（`files` 白名单）

| 路径 | 说明 |
|------|------|
| `dist/` | 编译后的 Node 入口、CLI、Harness、Web 服务，排除 `dist/dev/` 中的开发代码 |
| `data/agents/plan.json` | 默认 Plan Agent |
| `data/config.example.json` | API 配置模板 |
| `data/skills/创建Agent.md` | 创建 Agent 的技能 |
| `data/skills/创建技能.md` | 技能创建指引 |
| `data/system-prompt.md` | 系统提示词模板 |
| `package.json` | 依赖与 `bin` |
| `README.md` | 英文简要说明 |

安装后执行 `iceCoder config` 或复制模板生成真实配置。

## 安装方式（使用者）

### 方式一：从 tgz 全局安装（推荐 CLI）

`npm run release` 在本地默认自增版本，随后执行 `npm install -g` 可替换全局旧版 `iceCoder`。

仓库已发布的包在 [`releases/npm/ice-coder.tgz`](./releases/npm/ice-coder.tgz)（与 Windows exe 并列，固定文件名）。下载后：

```bash
npm install -g ./ice-coder.tgz
iceCoder start
```

源码仓推荐：

```bash
npm run build:install
```

只装已经打好的包：

```bash
npm run install:global
iceCoder --help
iceCoder -v
```

全局命令 **`iceCoder`** 对应 `dist/cli/index.js`（见 `package.json` → `bin`）。

### 方式二：安装到当前项目

```bash
npm install ./ice-coder-<version>.tgz
npx iceCoder web
# 或 package.json scripts 中引用 node_modules/.bin/iceCoder
```

### 方式三：解压 tgz 后本地运行（无 npm 全局）

```bash
mkdir iceCoder-dist && cd iceCoder-dist
tar -xzf ../ice-coder-<version>.tgz
cd package
npm install --omit=dev
cp data/config.example.json data/config.json
# 编辑 data/config.json 填入 API Key
node dist/index.js
# 或 npx iceCoder web
```

Windows 可用 7-Zip 等工具解压 `.tgz`，进入 `package` 目录后步骤相同。

## 配置

首次使用必须提供 API Key：

```bash
cp data/config.example.json data/config.json
```

编辑 `data/config.json`（支持任意 OpenAI 兼容 API）。**勿**将含密钥的文件提交版本库或外传。

```json
{
  "providers": [
    {
      "id": "default",
      "apiUrl": "https://api.example.com/v1",
      "apiKey": "sk-your-api-key-here",
      "modelName": "gpt-4o,deepseek-chat",
      "activeModelName": "gpt-4o",
      "parameters": {
        "temperature": 0.5,
        "maxTokens": 8192
      },
      "supportsVision": true,
      "maxContextTokens": 131072,
      "isDefault": true
    }
  ]
}
```

`modelName` 支持英文逗号分隔多个模型；聊天页切换会更新 `activeModelName`。`supportsVision` 控制是否先发多模态图片（默认 `true`，API 拒绝时自动去图重试）。厂商额外 HTTP 头写在 provider 的 `headers`（字面量或 `{{sessionId}}` / `{{providerId}}` / `{{model}}`）。详见 [`docs/使用文档.md`](./docs/使用文档.md#配置)。

环境变量（`ICE_DATA_DIR`、`ICE_SKILLS_DIR` 等）见 [`docs/环境变量.md`](./docs/环境变量.md)。

## 运行方式

### 生产模式（已 build 的 `dist/`）

```bash
npm start
# 等价：cross-env NODE_ENV=production node dist/index.js
```

默认提供 API + 内置静态 Web，监听 **1024**（与 `npm run dev` 的 API 一致）。

| 场景 | API 端口 | 前端端口 |
|------|----------|----------|
| **全局安装** `iceCoder web` / `start` | **1024**（`PORT` / `-p` 可改） | 生产模式静态资源与 API 同端口，无需 1025 |
| **`npm start`**（`NODE_ENV=production`） | **1024** | 同上 |
| **源码开发** `npm run dev` | **1024**（`PORT` 可改） | Vite **1025**（`VITE_PORT` 可改，代理到 API） |
| **源码 CLI** `tsx src/cli/index.ts web` | 默认 **3784**（不锁死，`-p` / `PORT` 任意） | — |

### CLI 子命令（`iceCoder` 入口）

与源码仓库 `package.json` 的 **`npm run dev`**（本地开发）不同；打包环境用全局 **`iceCoder`** 或 `npx iceCoder`：

| 命令 | 说明 |
|------|------|
| `iceCoder` / `iceCoder start` | 启动 Web，**自动用系统浏览器打开**聊天页（首次配置则打开设置页）；终端同时进入交互式对话。可用 `--no-open` 关闭自动打开 |
| `iceCoder cli` | 仅终端对话（不启动 Web） |
| `iceCoder web` | 仅启动 Web 服务器（不自动打开浏览器） |
| `iceCoder run "<任务>"` | 一次性任务（Harness） |
| `iceCoder tools` | 列出可用工具 |
| `iceCoder mcp` | MCP 服务状态 |
| `iceCoder config` | 查看 / 切换默认模型 |
| `iceCoder help` | 帮助 |

一次性任务示例：

```bash
iceCoder run "修复失败测试并跑通 npm test" --max-rounds 100
```

有源码时亦可：`npx tsx src/cli/index.ts <子命令>`（开发期，无需先 pack）。

## 数据目录

| 环境 | 数据根 | 说明 |
|------|--------|------|
| **`npm install -g` / tgz 的 `iceCoder` 与 Electron 桌面端** | 同一套：默认 `~/.iceCoder/` | 设置页改过的位置写在 `%APPDATA%/iceCoder/data-directory.json`；配置、会话、记忆、MCP 两边共用 |
| **`npm start` / `NODE_ENV=production`** | 同上 | |
| **源码开发**（`npm run dev`、`tsx src/cli/index.ts`） | 项目内 `./data/` | 仅仓库内开发，不与桌面端混用 |

可用 **`ICE_DATA_DIR`** 覆盖数据根路径（优先级高于设置页指针）。

> 若曾在用户主目录下生成过 `~/data/sessions`（旧行为），请手动迁移到 `~/.iceCoder/sessions`。

打包分发时**不要**把使用者的 `data/` 打进 tgz；首次运行会在数据根下自动创建 `memory-files/`、`sessions/` 等子目录。

## 验证安装

**维护者**在打包容器前建议在源码仓执行：

```bash
npm test
# 约 2,000 条 Vitest 用例，详见 docs/使用文档.md
```

**使用者**安装 tgz 后快速自检：

```bash
iceCoder tools
iceCoder config
```

若 `iceCoder web` 报 `Provider adapter "undefined" is not registered`，可能是全局 `ice-coder` 仍按 `providerName` 注册，而 `data/config.json` 已改为 `id` 字段。在源码仓重新打包安装。

```bash
npm run build:install
```

能列出工具且无配置报错即说明 `dist/` 与依赖正常；完整能力需配置有效 API Key 后执行 `iceCoder web` 或 `iceCoder run`。

## 与《使用文档》的分工

| 文档 | 适用场景 |
|------|----------|
| **本文 `PACKAGE_USAGE.md`** | `npm pack`、tgz 安装、生产 `npm start`、全局 `iceCoder` |
| [`docs/使用文档.md`](./docs/使用文档.md) | 克隆仓库开发、`npm run dev`、测试、Benchmark、Web `~` 命令 |
| [`docs/PROJECT-GUIDE.md`](./docs/PROJECT-GUIDE.md) | 架构与模块说明 |

## 注意事项

1. **API Key**：仅保存在使用者本机 `data/config.json` 或 `~/.iceCoder/` 对应配置路径，勿泄露。
2. **包版本**　`package.json` 中 `name` 为 `ice-coder`，`bin` 为 `iceCoder`。`npm run release` 在本地默认自增 patch，文件名形如 `ice-coder-1.0.1.tgz`。
3. **依赖**：安装 tgz 时会解析 `package.json` 的 `dependencies`；开发依赖（Vitest、Vite 等）不会装入生产安装。
4. **旧配置**：三档监管已于 2026-10-16 移除；旧 `config.json` 里残留的 `supervisorMode` 会被忽略，`~/.iceCoder/supervisor-config.json` 不再读取，可自行删除。

## 相关链接

- [README.zh-CN.md](./README.zh-CN.md) — 能力概览与 Benchmark
- [docs/使用文档.md](./docs/使用文档.md) — 开发期命令大全
- [docs/环境变量.md](./docs/环境变量.md) — 环境变量说明
