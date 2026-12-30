# iceCoder

**自托管 AI 编程助手，桌面端 + 移动端。** 模型主导的单循环 Agent + Plan 模式、可派子 Agent、定时任务、文件记忆与 MCP。Windows 安装包开箱即用，也可以用 Node.js 22+ 从源码或 CLI 运行。

[English README](./README.md) · [**使用说明与命令**](./docs/使用文档.md) · [项目介绍](./docs/项目介绍.md) · [Project guide](./docs/PROJECT-GUIDE.md)

## 界面预览

### 桌面端

左侧导航是 **工作 / 任务 / 知识库 / 统计**，底栏是头像、昵称和 **设置**。会话按时间排成一列，置顶在最上；任务会话用小标记标出。

**工作 / 聊天** — 中间是聊天区，右侧是 **iceCoder 工作台**，底部是 `#` / `@` 输入区，可切换模型和推理强度。工作台无 Tab：上半「检查点」按用户句切章（旧上新下；点章看下边执行流；标题右侧 ↩ 回滚），下半「执行流」是该章的 Harness 轮次与工具短预览。底栏：上下文、工具、文件。

![桌面端 — 工作聊天页：检查点目录与选中章执行流](./docs/assets/desktop-work-chat.png)

![桌面端 — 工作聊天页（浅色主题）](./docs/assets/desktop-work-chat-light.png)

**任务** — `#/tasks`。定时任务把提示词连同引用的技能、图片和文件发到各自的专属会话。支持按间隔、每天、每周、每月，以及只执行一次；可立即执行、启停、编辑、打开会话。

**知识库** — `#/skills`、`#/memory`、`#/rules` 三个页签：技能（新建、查看、编辑、删除）、记忆图谱、全局用户规则。

**统计** — Token 消耗按每次 LLM 调用记入独立账本（会话 / 记忆分开），另有记忆读写；日 / 当周 / 当月是滚动的 24 小时 / 7 天 / 30 天：

![桌面端 — 统计：Token 与记忆趋势（深色）](./docs/assets/desktop-stats.png)

![桌面端 — 统计（浅色主题）](./docs/assets/desktop-stats-light.png)

**设置** — `#/settings`（`#/config` 同页）。三个页签：通用、模型配置、MCP 配置。通用里有四套主题（深色 / 浅色 / 现代蓝 / 森绿）、数据目录、子 Agent 开关、执行透明层、任务完成通知，以及 [Shell 沙箱开关](docs/使用文档.md#shell-沙箱)。

### 移动端 H5

与桌面共用同一 bundle，路由 `#/m/*`。底栏四个 Tab：工作 / 任务 / 知识库 / 设置。窄屏打开 `/` 会进移动壳；桌面和移动的主题分开保存。

**工作** — 聊天详情、底部模型与推理强度、冰豆：

![移动端 — 工作聊天页（深色主题）](./docs/assets/mobile-work-chat.png)

**工作（浅色主题）** — 相同聊天布局下的浅色外观：

![移动端 — 工作聊天页（浅色主题）](./docs/assets/mobile-work-chat-light.png)

**知识库 · 技能** — 技能卡片，支持新建、编辑、删除与「使用技能」：

![移动端 — 知识库 · 技能](./docs/assets/mobile-skills.png)

**设置** — 主题、数据目录与执行选项：

![移动端 — 设置页（深色主题）](./docs/assets/mobile-config-general.png)

**设置（浅色主题）** — 相同设置页的浅色外观：

![移动端 — 设置页（浅色主题）](./docs/assets/mobile-config-light.png)

---

## 快速上手

二选一：Windows 安装包（无需 Node.js），或 CLI tgz（需 Node.js 22+）。

| 下载 | 环境 | 用法 |
|------|------|------|
| **[Windows x64 安装包](./releases/windows/iceCoder-windows.exe)** | — | 安装后启动 iceCoder |
| **[CLI tgz](./releases/npm/ice-coder.tgz)** | Node.js 22+ | `npm install -g ./ice-coder.tgz`，然后 `iceCoder start` |

当前版本见 `package.json`（**1.0.8**）。

### Windows 桌面版

安装包内置服务端 + Electron 壳 + 悬浮冰豆。首次启动请在「设置」页填写 API Key；数据目录默认 `~/.iceCoder/`，可在设置里改到其他磁盘（重启后生效，需自行搬迁旧目录）。

**从源码打包桌面版（开发者）**：执行 `npm run build:desktop`。Windows 上 `/shell` 依赖 `node-pty` 原生重编译，需 **VS 2022「使用 C++ 的桌面开发」+ Windows SDK**；Spectre 库由打包脚本**默认绕过**。无 C++ 工具链时会跳过 rebuild、打包仍可成功，但桌面包内 `/shell` 不可用。详见 [`docs/使用文档.md` §桌面打包（Electron）](./docs/使用文档.md#桌面打包electron)。

### 源码 / Web / CLI

安装、配置 API Key、启动开发/Web/CLI、一次性任务、测试与覆盖率 — **全部命令见** [`docs/使用文档.md`](./docs/使用文档.md)（README 不重复罗列）。

Node.js **22+**（必需，与 `engines.node >=22` 一致）。仓库 `data/` 只放模板；运行时数据不在这里。`npm run dev` 用 `ICE_CACHE_ROOT`（未设置时代码默认 `E:/my/iceCoderCache`）。安装包、`npm start` 和 Electron 用 `~/.iceCoder/`，设置页可改，并与 `%APPDATA%/iceCoder/data-directory.json` 共用。环境变量见 [`docs/环境变量.md`](./docs/环境变量.md)。

`npm run dev` 同时起 API **1024** 和 Vite **1025**（浏览器开 1025）。未设置 `PORT` 时，源码 CLI 默认 API **3784**；安装包 / `npm start` / Electron 默认 **1024**。`VITE_PORT` 可改前端端口。

---

## 核心能力

### Harness 主循环（模型主导）

和 Codex、Claude Code、OpenCode 一样，**Harness** 只有一个循环：读文件、改代码、跑命令都由模型自己决定。运行时不切换执行档位、不按步骤拦工具，也不因为同一文件反复修改、同一条命令反复失败而停手。「先想清楚再动手」只交给 **Plan 模式**（`/plan`）。

> 自由 / 自适应 / 严格三档监管、L1 `free` ↔ `forced` 执行档、TaskGraph 任务步骤表和分支预算已于 2026-10-16 移除，见 [`docs/requirement/监管收束-愿景.md`](./docs/requirement/监管收束-愿景.md)。旧 `config.json` 里残留的 `supervisorMode` 会被忽略。更早的 **L2** 已于 2026-08-31 删除。

循环里仍然生效的：

- **权限规则**（allow / confirm / deny），`skipPermissionChecks` 也不能跳过显式 deny；Shell 沙箱、宿主进程保护（HostGuard）、工作区写边界、missing-file 预检。
- **连续工具全失败阶梯**：第 1 轮只保留工具结果；2~6 轮失败证据包、7~9 轮强警告、≥10 轮熔断（`circuit_breaker`）；「同参数重复失败」会给提示。
- **D′ 停时验收**：工程改动可跑一次有界验收计划，验收命令走与普通工具轮相同的权限与执行链。
- 验收会考虑命令行改动、删除的源码和依赖清单。多包工程按受影响目录寻找测试命令。遇到长日志，修复轮会同时收到关键报错和输出末尾。
- 无工具早停兜底、上下文微/硬压缩与恢复重注入。
- **TaskState + RepoContext**：跟踪 intent、阶段、改动文件、验证状态与读过的仓库面。
- **CheckpointEngine v2**：在同一份 `{sessionId}.checkpoint.json` 上叠加 `runtimeV2`（最近工具、失败、验收状态），在 `tool_failed` / `verification_failed` / 压缩 / 最终草稿时单独落盘，每轮收尾再落一次，长会话可续跑。带分支预算、执行档字段的旧 checkpoint 仍能打开，读取时丢弃这些字段。
- **意图检查点**在每轮开始前记录跟踪文件。界面会预览文件操作，回滚时核对工具最后写入的内容，保留后续手改和无法核验的文件。该轮及之后的对话和子 Agent 记录会被移除。

### 子 Agent

默认模式下，主 Agent 用 **`task`** 派出完整的子 Harness（压缩、恢复、权限、停时验收都在），同一条回复里的多个 `task` 并行。设置页可关闭；关闭后不再下发工具和说明。规划模式和 Shell 协作不暴露 `task`。

| 类型 | 能做什么 |
|------|----------|
| `general` | 读、改、跑命令、自己验证一块边界清楚的实现或修复 |
| `explore` | 只读搜索和梳理，不改文件、不跑会改工作区的命令 |
| `review` | 只读审查本地 Git 差异，核对调用方、回归风险和测试缺口，报告文件行号 |
| `plan` | 只读梳理实施顺序、文件范围、步骤依赖、验收和回滚，不写计划文件 |

- **`run_in_background: true`**：立刻返回 agentId，主 Agent 继续干活；用 **`check_agent`** 查询，或等结束后自动注入报告。
- **写租约**：并行的子 Agent 不能写同一个文件。子 Agent 不能再派子 Agent，也不能 `git commit` / `push` / `reset` / `checkout` 等改历史的命令。
- 使用 `agent_team` 发任务时，可设 `require_review: true`。子 Agent 交付后，主 Agent 核对证据并执行 `accept`，下游才能领取任务并收到前置成果摘要。执行 `reopen` 会同步重开依赖任务。
- 设置 `isolation: "worktree"` 和 `write_paths` 可让子 Agent 独立修改文件。若同一文本文件有未暂存的改动，合并前会在临时索引里尝试三方合并。遇到冲突或目标文件已有暂存改动时，保留独立工作树供复核。
- **委派卡片**：和本轮的工具列表分开。收起时是标题、状态和当前一句；展开后才是过程、报告和改动。可打开只读子会话。确认弹窗会标明是哪个子 Agent 发起的。
- 子 Agent 的完整对话不进入主上下文，主 Agent 只看到 `[Agent Result]`。

### 三种会话模式

| 模式 | 怎么进 | 行为 |
|------|--------|------|
| **默认** | 普通发消息 | 读写代码、派子 Agent、创建定时任务 |
| **规划** | `/plan` | 只完善计划文档，不能改代码；不暴露 `task` |
| **Shell 协作** | `/shell` | 整段会话绑定一块持久 PTY；AI 读终端，你在聊天里决策。无内嵌黑窗口。详见 [Shell 协作模式](./docs/shell协作模式.md) |

一次 `/plan` 或 `/shell` 固定当前会话，直到退出。Shell 协作优先于规划模式。

输入 `/` 还有：`/also`（运行中追加备注）、`/next`（静默排下一条）、`/open`（确定性列出磁盘和目录，也接受 `~open`）。`+` 打开 `~` 面板：`~scan`、`~tokens`、`~telemetry`。

### 项目工作台

在首页选择**打开项目**，为一个目录创建独立会话。**审查改动**展示整个 Git 仓库的修改，包括手动编辑。可引用代码行、按块暂存和取消暂存、确认撤销已跟踪文件中的文本修改，并在本地提交全部暂存内容。**工作树**支持选择起点、复制已跟踪改动、在新会话打开已有工作树、按共同祖先比较本地分支和复制 PR 草稿。使用这些操作时请打开仓库根目录。

在文件预览中点击标识符，按 **F12** 跳转定义，按 **Shift+F12** 查引用、调用方和调用目标。结果较多时可以按文件或符号筛选。使用 **↑ / ↓** 选择，按 **Enter** 跳到对应行列，按 **Esc** 返回源码。

Agent 用 ripgrep 搜索文本，可直接按名称查 JS/TS 符号，也可通过 `ICE_LSP_SERVERS` 接入本机语言服务。审查面板可检查工作区文件并将诊断带入修复请求。详见[项目工作台](./docs/使用文档.md#项目工作台)。

**上下文**展示已保存消息的 token 估算、最近一次可用的压缩记录和记忆来源。每次 Harness 运行固定当次模型的窗口，记忆召回和压缩后补回共用预算。详见[工作台与回滚说明](docs/使用文档.md#项目工作台)。

**预览**会在右侧打开对话、终端、PR 和 CI 里的网页链接。地址栏可输入网址、本机端口或必应搜索词。桌面版使用 Electron 内置浏览器，支持多标签、前进后退、刷新、窄屏和控制台。点 ↗ 可在系统浏览器中打开。网页版和移动端采用受限的嵌入预览，部分网站可能拒绝显示。

桌面版可以直接对 AI 说“打开本机 5173 端口，检查页面和控制台报错”。内置 `browser` 工具能读取当前会话可见标签页的文字、控件和最近日志，支持滚动、点击、填表和提交。交互操作沿用现有权限确认策略。页面文字和控制台内容可能进入对话，请避开含敏感信息的页面。浏览器存储按会话隔离，退出应用后清除。

可以让 Agent 检查最近的网络请求。诊断结果仅含请求来源、方法、资源类型和状态。使用截图分析时，请先检查页面是否含有隐私信息。确认后，当前可见的网页区域会发给配置的视觉模型，聊天记录只保留分析文字。

点击或提交后，Agent 需要重新查看原标签页并核对实际结果。若页面没有可见变化、标签页已关闭或提交回执丢失，应用会等待核验。请在原网站确认结果，再选择“已核实全部完成”，以免重复提交。

### 定时任务

**任务**页和 **`scheduled_task`** 工具都能创建。调度可以是间隔、每天、每周、每月，或只跑一次。每个任务有专属会话，出现在侧栏「任务会话」里。

**升级提示**　新旧任务默认拒绝需要确认的操作，无需确认的工具仍可执行。发生拒绝时本次任务记为失败。可信任务可在编辑页单独开启自动批准。Agent 通过工具改写提示词或绑定技能后，自动批准会关闭。显式拒绝规则仍然生效。上一次还在运行时，本次定时触发会跳过。

### 冰豆（Web 会话指示器）

仅 **Web 聊天页** 的 Canvas 宠物「冰豆」，把后端 Harness 事件映射成可见反馈，**不参与**运行时决策。

- **表情与 token 环**：约 20 种表情（运行中、等待工具、成功、失败、压缩等）+ 外圈 token 用量。
- 桌面端最小化主窗口时，可在桌面显示同一只宠物；任务结束可发系统通知。两者都在设置里开关。

### 文件记忆（Memory v2）

长期事实以 **Markdown 文件** 落在 `data/memory-files/`（及用户记忆目录），无需外置向量库。知识库「记忆」页用图谱浏览。

- **结构化分级**：`hard_rule` / `project_fact` / `preference` / `observation` / `session_state`，配合 `evidenceStrength` 参与排序与淘汰。
- **意图感知召回**：按 execute / inspect / question 过滤；同主题冲突记忆**同轮只注入一侧**。
- **粗召回（pre-LLM）**：按关键词从文件记忆拉最多 3 条注入提示。
- **提取与维护（post-tool）**：工具执行后写入/更新片段；**Dream** 与淘汰策略控制体积与冲突。
- **会话笔记**：`session-notes` 与 `icecoder-runtime` 块保存压缩前快照。
- 可导出 ZIP。导入需要自行把 Markdown 放回记忆目录。

### Agent Skills 与用户规则

目录型技能可把指南和模板放在 `references/`、`examples/` 或 `assets/` 下。使用 `read_skill` 按需读取列出的文本资源，支持两层子目录，最多列出 40 个文件。

可复用的 **Markdown 技能** 在 `data/skills/`（`ICE_SKILLS_DIR`）。

- **技能页**：列表、预览、新建简单技能、编辑、删除。带脚本的技能在聊天里用「创建技能」来写。
- **聊天 `#` 选择器**：输入 `#` 挂上技能 chip，发送时把正文注入提示词。
- **用户规则**（`#/rules`）：对所有工作区生效的全局提示，每次对话都会带上，有总字数上限。
- **API**：`GET/POST/PUT/DELETE /api/skills`。Agent 创建或修改技能只能写在 `ICE_SKILLS_DIR`。

### 多模型、推理强度与图片

同一 Provider 可在 **`modelName`** 里写多个模型（英文逗号分隔）。聊天页底部切换，选中值写入 `activeModelName`。

- **推理强度**：`reasoningEffort` 同样用逗号列出档位（如 `low,high,max`），输入区旁边切换。OpenAI 兼容发 `reasoning_effort`，Anthropic 发 `thinking`。留空则不发。
- **接口**：OpenAI 兼容，默认 `/v1/chat/completions`，也可选 `/v1/responses`。
- **`supportsVision`**（默认 `true`）：先发多模态；API 拒绝图片时去图重试一次，并说明当前模型不支持识图。
- **`supportsVision: false`**：图片落到 `imagesCache`，提示模型用 **`image_read`** 读绝对路径。`image_read` 本身不会走这次去图重试。

字段说明见 [`docs/使用文档.md` §配置](./docs/使用文档.md#配置)。

### 多会话、移动端 H5 与跨端同步

侧栏对会话增删改查。每条会话有自己的历史、`session-notes`、checkpoint 和 **工作区根目录**。

- **移动端 H5**：`#/m/work`、`#/m/work/:sessionId`、`#/m/tasks`、`#/m/skills`、`#/m/memory`、`#/m/rules`、`#/m/config`。
- **`~scan`**：二维码把手机和电脑绑到 **同一个会话 id**。
- 刷新或断线后，**runningTurn** 会把进行中的流式输出和子 Agent 卡片接回来。

### 文件引用与系统浏览

- **`@` 工作区引用**：级联选择器浏览会话工作区（`/api/workspace/browse`），选中路径以 chip 留在输入框上方。
- **系统文件工具**：`list_drives`、`browse_directory`、`open_file`。
- **`/open`**：服务端直接列目录，避免模型编造磁盘列表。

### Checkpoint、压缩与断点恢复

磁盘 checkpoint 带上任务态和 `runtimeV2`（最近工具、失败、验收状态、后台任务）。写盘在 Harness 里串行，避免文件写坏。

- **硬压缩后**重新注入 TaskState + RepoContext。
- 恢复快照优先记录中断时的写入目标和最近改动，最多核对 256 个路径。快照不完整或验收输入变化时会要求复验。
- **F5 / WebSocket 重连**靠 `runningTurn` 和 checkpoint 重放。
- 没有 `runtimeV2` 的旧 checkpoint 仍能读。

### 工具（内置 + MCP）

MCP 搜索支持组合参数和指向本地 `$defs`、`definitions` 的引用。检索时只使用参数名、标题、描述和短枚举等提示，不下载外部定义。

默认模式大约 **30** 个内置工具：文件读写与补丁、`glob` / `grep`、Git、`run_command`、搜索与 URL、Office / XMind / notebook 解析、系统文件浏览、`image_read`、`undo_edit`、`env_info`，以及 `task`、`check_agent`、`scheduled_task`。

Shell 协作会话另外使用 `interactive_shell`、`shell_exec`、`shell_wait`、`shell_send_keys`。**MCP** 把外部服务提供的工具注册进同一个 `ToolRegistry`。

现代 MCP 工具调用支持最多 3 轮[表单确认](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation)。每轮只支持用户明确同意向当前服务发送一个值为 `true` 的布尔字段。拒绝、取消、无人值守、连接更换或工具被撤销时都会停止。需要文本、网址跳转或其他类型输入的请求暂不支持。

- **Shell 双轨**：长命令进后台，短命令在前台；软超时后可以升级为后台，避免 `npm test` 堵住聊天。
- **Diff**：编辑类工具在聊天里嵌 Git 风格 diff。
- **权限**：需要确认但没有 UI 回调时默认拒绝。可以跳过普通确认。已开启的 Shell 沙箱、灾难性命令拦截和宿主进程保护仍然生效。
- **Shell 沙箱**参考了 OpenAI Codex 的设计思路。开启后，默认限制工作区外写入，Agent 可以为单次跨目录操作向用户申请授权。iceCoder 独立实现了沙箱，无需安装 Codex。
- **文档工具按需携带**：解析类工具不必每次都塞进提示词。

### 遥测与可观测性

Harness 轮次、记忆操作写入 `data/*/telemetry.jsonl`。Token 用量是独立 JSONL。统计页按当前时间范围拆成会话、子 Agent 和记忆。

- Web：`~tokens`、`~telemetry`。
- 命令与路径详见 [`docs/使用文档.md`](./docs/使用文档.md)。

### 测试与质量基线

`test/**/*.test.ts` 覆盖 Harness、记忆、检查点、Git 审查、定时任务、Web 路由和部分前端页面。用例数以本地运行结果为准。

- `npm test` · `npm run test:coverage` · `npm run lint`
- **`npm run eval:runtime`** 离线验证 Harness、上下文、压缩和记忆。使用 `npm run eval:runtime -- --seed=42` 更换工具历史样本。JSON 报告按各组通过率乘以 10 计分，列出失败场景，任何失败都会返回非零退出码。详见[用例与评分说明](./docs/harness/runtime-eval.md)。
- **`npm run eval:agent`**：Agent 行为回归。`--mode=local` 跑带 `scriptedTurns` 的本地改文件用例；`--mode=mock` 不给这些用例发假通过分。`--category=model-led` 只跑「模型主导」类用例（同一文件连改 5 次、同一条失败命令重跑、长时间只读探索，另有两条真实模型用例）；`--case` 支持逗号分隔多个 id。所有用例都会额外检查不得出现任何监管文案和 `execution_mode_*` / `task_graph_*` 事件，报告附行为统计表（轮次、工具次数、写入次数、token、停止原因等）。详见 [`docs/harness/收尾策略-模型停手与验收门控-finish.md`](./docs/harness/收尾策略-模型停手与验收门控-finish.md)。
- **`npm run telemetry:runtime`**：汇总 runtime 遥测 JSONL。

### 本地 Benchmark

与 **Claude Code** 等同模型、同 prompt、同沙箱的历史对比；看 **验收通过率（SR）** 和 **Composite（Gate 40 + Judge 60）**。下面的表是已归档跑分，不是当前 `HEAD` 的自动结果。

- 任务分层 **L1–L8**（billing L4+：97 文件 19 BUG；L7 融合 33 探针；**L8 SaaS 融合**：多租户订单 × 供应链 × 审批 × 计费）。
- 跑法：[`docs/使用文档.md` §本地 Benchmark](./docs/使用文档.md#本地-benchmark) · 体系 [`benchMark/md/三平台同模对比评测与裁判评分体系.md`](./benchMark/md/三平台同模对比评测与裁判评分体系.md)。

**深入阅读：** 记忆 → [`docs/记忆系统详解.md`](./docs/记忆系统详解.md) · 压缩 → [`docs/压缩机制详解.md`](./docs/压缩机制详解.md) · 全貌 → [`docs/项目介绍.md`](./docs/项目介绍.md) · 移动端 → [`docs/requirement/移动端H5-Shell方案-finish.md`](./docs/requirement/移动端H5-Shell方案-finish.md) · 子 Agent 设计 → [`docs/requirement/多agent协同.md`](./docs/requirement/多agent协同.md)

---

## 本地 Benchmark 跑分

裁判：**Cursor Composer 2.5** · 体系：[`benchMark/md/三平台同模对比评测与裁判评分体系.md`](./benchMark/md/三平台同模对比评测与裁判评分体系.md)  
报告：[`benchMark/reports/`](./benchMark/reports/) · 任务：[`benchMark/tasks/`](./benchMark/tasks/) · **如何跑：** [`docs/使用文档.md` §本地 Benchmark](./docs/使用文档.md#本地-benchmark)

> 跨平台对比须 **同模型批次**（`m2.7` / `m2.5-pro` / `MiniMax-M3` 勿混比）。

| 任务 | 平台 | 模型 | SR | Composite | 相对 CC | 耗时 |
|------|------|------|-----|-----------|---------|------|
| [订单流水线](./benchMark/reports/multi-file-order-pipeline.md) | iceCoder | m2.7 | ✅ | **86** | +3 | — |
| [Saga 对账](./benchMark/reports/saga-warehouse-reconciliation-basic.md) | iceCoder | m2.7 | ✅ | **88** | +3 | — |
| [Spell Brigade](./benchMark/reports/implement-spellbrigade-survivor.md) | iceCoder / CC | m2.5-pro | 1 / 1 | **81** / **80** | +1 | ~120分 / 87分 |
| [计费 19 BUG](./benchMark/reports/debug-billing-settlement.md) **01** | iceCoder | **MiniMax-M3** | ✅ 19/19 | **93** | 比 02 +1 | **≈3.6 分** · 23 轮 |
| [计费 19 BUG](./benchMark/reports/debug-billing-settlement.md) **02** | CC | **MiniMax-M3** | ✅ 19/19 | **92** | — | **5 分 45 秒** |
| [融合 L7 33 探针](./benchMark/reports/debug-fusion-supply-fintech.md) **01** | iceCoder | **MiniMax-M3** | ✅ 33/33 | **91** | — | **≈5.3 分** |
| [融合 L7 33 探针](./benchMark/reports/debug-fusion-supply-fintech.md) **02** | CC | **MiniMax-M3** | ✅ 33/33 | **92** | +1 | **6m 17s** |
| [SaaS L8 融合](./benchMark/reports/debug-saas-order-supply-approval-fusion-05.md) **01** | iceCoder | GPT-5.5 裁判 | ✅ 7/7 Gate | **71** | 比 02 +2 | **≈16 分** · 122 轮 |
| [SaaS L8 融合](./benchMark/reports/debug-saas-order-supply-approval-fusion-05.md) **02** | CC | GPT-5.5 裁判 | ✅ 7/7 Gate | **69** | — | **≈5 分** |

**结论：** 同模同仓 — iceCoder 在验收通过、综合分或 L4+ 墙钟上更稳；CC 在个别模块实现或纯速度上可更优。L8 双方公开 Gate 均为 **38/40**，实现相对 160–220 文件设计口径偏薄；iceCoder **+2** Composite（71 vs 69）主要来自发货超量修复。

---

## 架构（简图）

```text
CLI / Web / WS / 移动端 H5
  → 记忆 + 技能 + 用户规则
  → Harness（模型主导单循环：工具、权限、停时验收、压缩）
       → 子 Harness（task：general / explore / review / plan，可后台）
  → Checkpoint + 写租约
  → 内置工具 + MCP
```

| 模块 | 作用 |
|------|------|
| **Harness** | 主循环、D′ 停时验收、压缩、遥测 |
| **子 Agent** | `task` / `check_agent`；子 Harness 写同一工作区，文件租约防冲突 |
| **文件记忆** | Memory v2：分级 / 证据强度 / 冲突裁决 + 会话笔记 |
| **Skills / 规则** | 技能 Markdown 与全局用户规则 |
| **定时任务** | 间隔或日历调度，专属会话 |
| **Web / 移动端** | 冰豆、多会话、H5、`@`/`#`、Diff、`/` 与 `~` 命令 |

---

## 文档索引

| 文档 | 内容 |
|------|------|
| [**使用文档**](./docs/使用文档.md) | **命令大全** — 安装、dev、CLI、测试、Benchmark、命令 |
| [**Shell 协作（/shell）**](./docs/shell协作模式.md) | SSH / 交互终端：进入方式、安全、与 `run_command` 的区别 |
| [**使用文档 · 桌面打包**](./docs/使用文档.md#桌面打包electron) | Electron 打包、`node-pty`、VS 2022 / Windows SDK |
| [**多 Agent 协同**](./docs/requirement/多agent协同.md) | `task` 子 Harness 的设计与工作树隔离 |
| [PROJECT-GUIDE](./docs/PROJECT-GUIDE.md) | 架构与模块（部分段落仍写旧的 `request_analysis`） |
| [项目介绍](./docs/项目介绍.md) | 中文架构说明（同上，以本 README 和源码为准） |
| [记忆系统详解](./docs/记忆系统详解.md) | Memory v2 |
| [压缩机制详解](./docs/压缩机制详解.md) | 分层压缩 + 结构化恢复 |
| [双模机制详解](./docs/双模机制详解.md) | 历史文档：L0 / L1 / L3 监管（已于 2026-10-16 移除） |
| [L2监管层详解](./docs/L2监管层详解.md) | 历史文档：L2 退役说明 |
| [PACKAGE_USAGE](./PACKAGE_USAGE.md) | 打包安装 |
| [Benchmark 体系](./benchMark/md/三平台同模对比评测与裁判评分体系.md) | 评分方法 |

---

## 许可证

MIT — 见 [LICENSE](./LICENSE)
