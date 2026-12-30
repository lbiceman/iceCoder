# iceCoder 轻量命令沙箱

> **历史设计提案**　下文保留早期一次性副本方案和验证记录。当前版本的 Shell 沙箱默认关闭，开启后命令直接修改真实项目，Windows 优先使用独立离线账户、受限令牌和 Job Object，保留 AppContainer 兼容模式。请以[使用文档](../使用文档.md#shell-沙箱)和[进程启动实现](../../src/tools/sandbox/launch.ts)为准。

## 原提案

**建议做。** iceCoder 已有工具权限、HostGuard 和[越界写入确认](./进程沙箱.md)。这些检查发生在执行前。用户允许 Agent 跑 `npm test`，也就允许它执行仓库里的测试脚本。目前 [buildShellChildEnv](../../src/tools/shell-host-guard.ts) 展开了整个 `process.env`，脚本及其子进程仍可能读到宿主的密钥、改掉别的项目，或在任务结束后继续运行。

首版让 **文件工具改真实项目，命令在一次性副本里运行**。只增加一个开关，复用项目已有的 `koffi` 和 Windows 原生能力。无需安装 Docker，也无需改真实仓库的访问权限。

## 用户能做什么

建议在新会话里提供「隔离运行命令」开关，内部字段为 `commandSandbox`，默认关闭以兼容旧会话。开启时显示用户确认的项目根目录和提示「命令离线运行，生成的文件在结束后丢弃。请用文件工具保存修改」。

| 操作 | 开启后的结果 |
| --- | --- |
| 用 `edit_file` 修改 `src/app.ts` | 通过原有权限、先读后改和写入协调检查后，修改保留在真实工作区 |
| 随后执行 `npm test` | 读取含最新修改的副本。测试可以写临时文件、改快照，真实源码保持不变 |
| 执行 `npm run build` 再检查产物 | 同一条命令里可以检查产物。下一条命令从真实项目重新取副本 |
| 脚本读用户凭据、改相邻仓库或连接本机服务 | 不向进程授权这些资源。用户点过普通确认或开启「跳过权限确认」也不增加权限 |
| 请求安装联网依赖、持久运行服务或打开交互终端 | 提示当前模式不支持。需要这些能力时由用户另开普通会话，Agent 无权自行切换 |

## 一条命令怎样运行

1. **固定范围。** 复用会话的 `lockedRoot`，由用户确认真实目录。项目会从对话推断路径，不能自动把推断结果、`defaultWorkDir`、盘根、用户主目录或 iceCoder 数据目录当成授权。切换根时停止旧任务并重新确认。未确认时拒绝访问项目。
2. **保留执行前检查。** 现有[权限处理](../../src/harness/harness-permission-runtime.ts)、[灾难命令和宿主保护](../../src/tools/shell-sandbox.ts)、[工作区写入检查](../../src/harness/harness-tool-preflight.ts) 继续生效。HostGuard 读取脚本内容前也要检查路径。已知越界目标直接拒绝。确认只允许在原边界内执行。脚本内部的操作交给系统限制。
3. **准备副本。** 宿主在工作区外新建随机目录，复制当前磁盘上的普通文件，包括未提交的改动和已有的本地依赖。按下表过滤。只从可信位置准备 Node 和 npm，只授权临时工具目录读和执行。将 `normalizeRunCommand` 提取的工作目录验证后按相对路径映射到副本，拒绝越界或无法映射的路径。
4. **受限启动。** 每次生成独立的 [AppContainer](https://learn.microsoft.com/en-us/windows/win32/secauthz/implementing-an-appcontainer) 身份，不授予网络能力。用 [CreateProcessW 的扩展属性](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-updateprocthreadattribute) 同时指定安全身份和 [Job Object](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects)。只传标准输入输出需要的句柄，禁止继承宿主的其他句柄。任一步失败都拒绝启动，禁止回退到普通 `spawn`。
5. **结束并清理。** 正常退出、用户停止、超时、异常都要关闭 Job，等整组进程退出后清理副本和临时身份。宿主崩溃时由 `KILL_ON_JOB_CLOSE` 回收进程。下次启动只清理宿主登记并核实归属的遗留目录和身份，清理不跟随链接。只返回有长度限制的输出、退出码和原因，不将副本中的文件自动写回。

### 最小权限表

| 资源 | 规则 |
| --- | --- |
| 真实项目 | 宿主仅开放 `read_file`、`write_file`、`edit_file`、`patch_file` 及受限的 `glob`、`grep`。命令只获副本权限。外部 `referenceReads` 首版不导入 |
| 敏感文件 | 工具和复制共用排除规则。按 Windows 大小写规则拒绝任意层级的 `.git`、`.iceCoder`、`.ssh`、`.env` 及 `.env.*`、`.npmrc`、`*.pem`、`*.key`、`*.pfx`、实际数据和记忆目录。搜索只用可信的内置 rg，在读取前排除这些路径 |
| 路径 | 使用 [path-scope.ts](../../src/shared/path-scope.ts) 判断路径归属。在最终读写处复核实际源和目标，拒绝重解析点、软链接、硬链接文件、设备路径及备用数据流。复制只取普通文件的内容，不复制权限或创建链接。遇到不支持的链接、读取失败或超出复制预算时明确报错 |
| 进程环境 | 从空环境构造。只提供系统及可信工具路径，私有的用户、临时及缓存目录和固定的运行参数。禁止透传宿主的 API Key、代理、凭据、`NODE_OPTIONS` 或 SSH Agent |
| 资源上限 | 建议首版每会话同时一条命令，最长 5 分钟，最多 32 个进程，合计提交内存 2 GiB。保留更短的工具超时和现有约 1 MiB 的首尾输出截断。复制前限制输入为 1 GiB、10 万项。以上为初始值，需用实际工程调校 |

**按本仓库取副本。** 本机 `desktop` 约 1.5 GiB，根目录 `node_modules` 约 673 MiB，其中 `.pnpm` 含数千个链接。验收根项目时，先排除 `dist`、`releases`、`desktop/release`、`desktop/server-bundle`、`desktop/_electron_tmp`、缓存、子项目的 `node_modules` 和 `.pnpm`，再计算预算。保留根项目平铺安装的 npm 包及其内部依赖。需要依赖链接或被排除内容的项目，首版提示不支持。不要为加速复制给真实依赖目录授予写权限。

**边界说明。** 普通 AppContainer 仍可访问 Windows 默认向应用开放的资源。副本能读到源码中的硬编码秘密，命令输出也可能进入模型上下文。输入大小限制不等于磁盘配额。首版适合防误操作和限制项目脚本，不能承诺安全执行任意恶意软件，也不能阻止已授权的文件工具改坏项目。

## 最少改哪些地方

| 位置 | 接入方式 |
| --- | --- |
| [session-tool-policy.ts](../../src/session/session-tool-policy.ts) 和 [workspace-run-context.ts](../../src/harness/workspace-run-context.ts) | 从可信会话状态读取开关和已确认根目录。在普通工具和 Shell 协作分流前构造独立的受限注册表。只注册上表中的文件工具和受限版 `run_command`。不向模型提供修改开关的参数 |
| [tools/index.ts](../../src/tools/index.ts) 和 [shell-tool.ts](../../src/tools/builtin/shell-tool.ts) | 为受限命令注入单一入口 `runIsolated(command, root, timeout, signal)`，新模块负责副本、启动和回收。分支必须在原有后台分流之前。拒绝 `background:true` 及旧任务管理动作，关闭自动转后台和 `adopt`。超时即停止 |
| [harness-tool-executor.ts](../../src/harness/harness-tool-executor.ts) 和 [tool-executor.ts](../../src/tools/tool-executor.ts) | 工具执行端也检查受限注册表。未注册的一律拒绝，不能只隐藏工具说明。沙箱不可用、越界、超限均返回明确错误且禁止重试到宿主。日志只记模式、会话、耗时、退出状态和拒绝原因 |
| [工作区变更](../../src/harness/workspace-command-touch.ts) 和 [验收记录](../../src/harness/verified-inputs.ts) | 副本命令不触发宿主的 Git 清单扫描，不计为真实文件变更。自动验收使用同一受限执行器，标明「副本验证」。不复用普通模式的验收记录，不把副本结果当成原机已通过 |

首版不接后台任务、PTY、独立 Git 工具、MCP、桌面控制、联网工具和子 Agent。它们各自有启动或访问宿主的路径。例如[子 Agent 工作树](../../src/harness/agents/agent-spawner.ts)会重新创建完整工具集。受限会话应设置 `enableAgentTask: false`，在注册和分派时都排除这些入口。保留用户主动操作的宿主功能，清楚标注它们在命令沙箱范围外。

## 如何验收

已有一个[独立验证脚本](../../scripts/smoke-windows-sandbox.mjs)。在 Windows x64、随附 npm 的 Node.js 22+ 及已安装项目依赖的环境运行以下命令。脚本只执行临时构造的样例，不读取当前项目作为测试输入。

```sh
node scripts/smoke-windows-sandbox.mjs
```

本机使用 Windows 10 19045、Node 22.23.1、npm 10.9.8，最小离线 `npm test` 退出码为 0。副本内部写入成功。相邻文件的读、写和通过 junction 写入均返回 `EPERM`，原文件未变。测试用的宿主环境变量未被继承。宿主能连接的本地监听端口在沙箱中连接超时。关闭 Job 后，正在运行的命令及 Node 子进程退出。临时目录及身份均已清理。

### 本项目的兼容性实测

- Node 默认解析入口时，本机遇到了盘根目录 `lstat` 权限错误。样例由宿主固定设置 `--preserve-symlinks --preserve-symlinks-main` 后通过。这会改变模块解析行为。
- 另外在临时副本中放入仓库的 TypeScript 源码、Vitest 4.1.4 及所需依赖，选取 `test/tools` 下的 `shell-sandbox`、`shell-command-parser`、`shell-runtime-classifier` 三组测试。默认进程池加 `--maxWorkers=1` 在 20 秒验证窗口内未完成，由 Job 回收。改用 `--pool=threads --maxWorkers=1` 后 110 项全通过。该实验使用最小测试配置，独立验证脚本不自动运行这些项目测试。
- 仍需测试完整工程、打包后的 Electron 环境、外网和局域网隔离、资源上限与异常退出。缺少可信工具链时应报告不支持，避免扩大磁盘授权。

### 接入后的验收条件

- 开启 `skipPermissionChecks` 或用户点击允许后，越界操作仍失败。
- 无确认根目录、隔离初始化失败、切换项目、请求后台或直调禁用工具时，宿主均未直接执行模型命令。
- 修改真实源码后能在下一次副本中看到修改。副本生成物不会回写。停止、超时或宿主退出后没有遗留进程。
- 关闭沙箱后，原有权限、后台和 Shell 协作测试继续通过。
