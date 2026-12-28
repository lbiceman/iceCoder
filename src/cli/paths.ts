/**
 * 统一路径解析模块。
 *
 * 运行时数据根目录规则：
 * - **全局 / tgz 安装**（`node_modules/ice-coder/dist/cli/` 入口）：`~/.iceCoder/`，与启动 cwd 无关
 * - **源码本地开发**（`tsx src/cli/index.ts`、`npm run dev` 等）：`E:/my/iceCoderCache`（可用 `ICE_CACHE_ROOT` 覆盖）
 * - **`NODE_ENV=production`**（如 `npm start`）：`~/.iceCoder/`
 *
 * 仓库 `data/` 只保留 `.example` 与打包模板，不作为运行时数据根。
 * 子目录示例（随 dataDir 切换）：`memory-files/`、`imagesCache/`、`mcpCache/` 等。
 *
 * MCP 配置：开发用项目 `.iceCoder/mcp.json`；生产 / 全局 / Electron 用 `{ICE_DATA_DIR}/mcp.json`（与桌面端一致）。
 *
 * 生产数据目录：先读与 Electron 共用的 `%APPDATA%/iceCoder/data-directory.json`，否则 `~/.iceCoder`。
 * 显式设置 `ICE_DATA_DIR` 等环境变量时始终优先。
 * 模块加载时会调用 `applyRuntimeDataEnvDefaults()`，保证 Web/CLI 子模块读到一致路径。
 */

import { promises as fs, realpathSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import type { IceCoderConfigFile } from '../web/types.js';
import { applyWindowsPathDefaults } from '../tools/shell-spawn-env.js';
import { DataDirPermissionError, ensureDirWritable } from './ensure-dir-writable.js';
import { DEFAULT_SKILL_FILES, managedDataFiles } from './data-permissions.js';
import { prepareDataFile } from '../runtime/windows-data-access.js';
import { seedDataFile } from '../runtime/data-write.js';
import {
  readPersistedDataDirectory,
  resolveSharedShellDir,
  resolveSharedDefaultWorkDir,
} from '../runtime/shell-identity.js';

/** 用户主目录下的 iceCoder 数据目录（生产环境） */
export const USER_DATA_DIR = path.join(os.homedir(), '.iceCoder');

/** 仓库内模板目录（`.example`、默认技能、system-prompt），不存放运行时数据 */
export const REPO_DATA_DIR = path.resolve('data');

/** 源码本地开发默认数据根（可用 `ICE_CACHE_ROOT` 覆盖） */
export const DEFAULT_LOCAL_CACHE_DIR = 'E:/my/iceCoderCache';

export function resolveLocalDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.ICE_CACHE_ROOT?.trim();
  return path.resolve(fromEnv || DEFAULT_LOCAL_CACHE_DIR);
}

/** 源码本地开发运行时数据根 */
export const LOCAL_DATA_DIR = resolveLocalDataDir();

/** 开发环境：项目根 `.iceCoder/`（MCP 等项目级配置） */
export const LOCAL_ICECODER_DIR = path.resolve('.iceCoder');

/** 生产环境：NODE_ENV=production */
export function isProductionRuntime(): boolean {
  return process.env.NODE_ENV === 'production';
}

/** 从 `npm install -g` / tgz 安装的 `iceCoder` CLI 入口（含 npm link 到包目录）。 */
export function isPackagedCliEntry(): boolean {
  const raw = process.argv[1] ?? '';
  if (!raw) return false;
  // 解析 symlink（npm install -g / npm link 的 bin 是 symlink）
  let resolved: string;
  try {
    resolved = realpathSync(raw);
  } catch {
    resolved = raw;
  }
  const entry = resolved.replace(/\\/g, '/');
  return entry.includes('/node_modules/ice-coder/dist/cli/')
    || entry.endsWith('/dist/cli/index.js');
}

/** Electron 打包应用内嵌 server（由主进程设置 ICE_ELECTRON=1）。 */
export function isElectronRuntime(): boolean {
  return process.env.ICE_ELECTRON === '1';
}

/** 数据根使用 `~/.iceCoder`（全局安装或 production），否则用本地开发缓存目录。 */
export function usesUserDataRoot(): boolean {
  return isProductionRuntime() || isPackagedCliEntry() || isElectronRuntime();
}

function defaultDataDirForRuntime(): string {
  if (!usesUserDataRoot()) return resolveLocalDataDir();
  return readPersistedDataDirectory() ?? USER_DATA_DIR;
}

/**
 * 在未显式指定时，同步写入 ICE_* 环境变量。
 * 须在依赖 `data/` 硬编码路径的模块 import 之前加载本文件。
 */
export function applyRuntimeDataEnvDefaults(): void {
  if (!process.env.ICE_DATA_DIR?.trim()) {
    process.env.ICE_DATA_DIR = defaultDataDirForRuntime();
  }

  const dataDir = path.resolve(process.env.ICE_DATA_DIR);

  if (!process.env.ICE_CONFIG_PATH?.trim()) {
    process.env.ICE_CONFIG_PATH = path.join(dataDir, 'config.json');
  }
  if (!process.env.ICE_SESSIONS_DIR?.trim()) {
    process.env.ICE_SESSIONS_DIR = path.join(dataDir, 'sessions');
  }
  if (!process.env.ICE_MEMORY_DIR?.trim()) {
    process.env.ICE_MEMORY_DIR = path.join(dataDir, 'memory-files');
  }
  if (!process.env.ICE_OUTPUT_DIR?.trim()) {
    process.env.ICE_OUTPUT_DIR = path.join(dataDir, 'output');
  }
  if (!process.env.ICE_USER_MEMORY_DIR?.trim()) {
    process.env.ICE_USER_MEMORY_DIR = path.join(dataDir, 'user-memory');
  }
  if (!process.env.ICE_SKILLS_DIR?.trim()) {
    process.env.ICE_SKILLS_DIR = path.join(dataDir, 'skills');
  }
  if (!process.env.ICE_AGENTS_DIR?.trim()) {
    process.env.ICE_AGENTS_DIR = path.join(dataDir, 'agents');
  }
  if (!process.env.ICE_MCP_CONFIG_PATH?.trim()) {
    process.env.ICE_MCP_CONFIG_PATH = path.join(
      usesUserDataRoot() ? dataDir : LOCAL_ICECODER_DIR,
      'mcp.json',
    );
  }
  if (!process.env.ICE_DEFAULT_WORK_DIR?.trim() && usesUserDataRoot()) {
    process.env.ICE_DEFAULT_WORK_DIR = resolveSharedDefaultWorkDir(dataDir);
  }
}

export function getRuntimeDataDir(): string {
  applyRuntimeDataEnvDefaults();
  return path.resolve(process.env.ICE_DATA_DIR!);
}

/** 未锁定会话工作区时的默认命令目录；生产 / Electron / 全局 CLI 与桌面端同一套指针。 */
export function getDefaultWorkDir(): string {
  if (process.env.ICE_DEFAULT_WORK_DIR?.trim()) {
    return path.resolve(process.env.ICE_DEFAULT_WORK_DIR.trim());
  }
  return process.cwd();
}

/** 生产环境：OS 用户缓存根（与 ~/.iceCoder 数据目录分离） */
export function getUserCacheDir(): string {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA
      ?? path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'iceCoder', 'cache');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Caches', 'iceCoder');
  }
  const xdg = process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache');
  return path.join(xdg, 'iceCoder');
}

/** 聊天粘贴图落盘根：与 `getRuntimeDataDir()` 一致（`{dataDir}/imagesCache/...`）。 */
export function getImagesCacheStorageRoot(): string {
  applyRuntimeDataEnvDefaults();
  return getRuntimeDataDir();
}

/** `{storageRoot}/imagesCache/{sessionId}` */
export function getImagesCacheSessionDir(sessionId: string): string {
  return path.join(getImagesCacheStorageRoot(), 'imagesCache', sessionId);
}

/**
 * MCP 工具返回的图片落盘目录（如 Puppeteer 截图）。
 * 与 memory-files / imagesCache 相同，随 `getRuntimeDataDir()` 分环境：
 * - 开发：`{ICE_CACHE_ROOT|E:/my/iceCoderCache}/mcpCache/`
 * - 生产 / 全局安装：用户目录 `~/.iceCoder/mcpCache/`
 */
export function getMcpCacheDir(): string {
  applyRuntimeDataEnvDefaults();
  if (process.env.ICE_MCP_CACHE_DIR?.trim()) {
    return path.resolve(process.env.ICE_MCP_CACHE_DIR.trim());
  }
  return path.join(getRuntimeDataDir(), 'mcpCache');
}

/** `{dataDir}/memory` 下的子路径（telemetry、dream-state 等） */
export function getRuntimeMemoryAuxPath(...segments: string[]): string {
  return path.join(getRuntimeDataDir(), 'memory', ...segments);
}

/** Token 用量账本：`{dataDir}/runtime/token-usage.jsonl`，可用 `ICE_TOKEN_USAGE_LOG` 覆盖 */
export function getTokenUsageLogPath(): string {
  applyRuntimeDataEnvDefaults();
  if (process.env.ICE_TOKEN_USAGE_LOG?.trim()) {
    return path.resolve(process.env.ICE_TOKEN_USAGE_LOG.trim());
  }
  return path.join(getRuntimeDataDir(), 'runtime', 'token-usage.jsonl');
}

/**
 * 所有数据路径。
 */
export interface DataPaths {
  dataDir: string;
  configPath: string;
  systemPromptPath: string;
  sessionsDir: string;
  memoryDir: string;
  memoryFilesDir: string;
  outputDir: string;
  userMemoryDir: string;
  skillsDir: string;
  agentsDir: string;
  mcpConfigPath: string;
}

/** npm pack / 全局安装包内 `data/` 示例文件（相对 dist/cli/paths.js → ../../data/） */
export function resolvePackagedDataExamplePath(filename: string): string {
  return resolvePackagedDataDir(filename);
}

/** npm pack / 全局安装包内 `data/` 下的文件或子目录 */
export function resolvePackagedDataDir(relativePath: string): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(moduleDir, '../../data', relativePath);
}

/**
 * 解析所有数据路径。
 */
export async function resolveDataPaths(): Promise<DataPaths> {
  applyRuntimeDataEnvDefaults();
  const dataDir = getRuntimeDataDir();

  return {
    dataDir,
    configPath: path.resolve(process.env.ICE_CONFIG_PATH!),
    systemPromptPath: process.env.ICE_SYSTEM_PROMPT_PATH
      ? path.resolve(process.env.ICE_SYSTEM_PROMPT_PATH)
      : path.join(dataDir, 'system-prompt.md'),
    sessionsDir: path.resolve(process.env.ICE_SESSIONS_DIR!),
    memoryDir: path.join(dataDir, 'memory'),
    memoryFilesDir: path.resolve(process.env.ICE_MEMORY_DIR!),
    outputDir: path.resolve(process.env.ICE_OUTPUT_DIR!),
    userMemoryDir: path.resolve(process.env.ICE_USER_MEMORY_DIR!),
    skillsDir: path.resolve(process.env.ICE_SKILLS_DIR!),
    agentsDir: path.resolve(process.env.ICE_AGENTS_DIR!),
    mcpConfigPath: resolveMcpConfigPath(),
  };
}

// ── 默认配置文件内容 ──

/** 与 data/config.example.json 一致的 MCP 占位（默认全部 disabled，避免误连网/误启进程） */
export const MCP_SERVERS_TEMPLATE: Record<string, Record<string, unknown>> = {
  memory: {
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-memory'],
    env: { MEMORY_FILE_PATH: 'data/mcp-memory.jsonl' },
    disabled: true,
  },
  filesystem: {
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
    disabled: true,
  },
  fetch: {
    command: 'uvx',
    args: ['mcp-server-fetch'],
    disabled: true,
  },
};

function createDefaultConfig(): IceCoderConfigFile {
  return {
    sandboxEnabled: false,
    providers: [
      {
        id: 'default',
        apiUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-your-api-key-here',
        modelName: 'gpt-4o',
        parameters: {
          temperature: 0.7,
          maxTokens: 16384,
        },
        isDefault: true,
      },
    ],
  };
}

export const DEFAULT_SYSTEM_PROMPT = `你是 iceCoder，一个智能编程助手，具备读写文件、执行命令、搜索代码等工具能力。

核心原则：根据任务自主选用工具；修改代码前先看相关文件；完成后按需验证。

自然语言由你与用户共同选择，无强制回复语种。`;

/**
 * MCP 配置目录。
 * - 开发：项目 `.iceCoder/`
 * - 生产 / 全局安装 / Electron：`{ICE_DATA_DIR}`（默认 ~/.iceCoder，可被设置页改掉）
 */
export function resolveMcpConfigDir(): string {
  if (!usesUserDataRoot()) return LOCAL_ICECODER_DIR;
  applyRuntimeDataEnvDefaults();
  return path.resolve(process.env.ICE_DATA_DIR!);
}

/**
 * MCP 独立配置文件路径（`{mcpConfigDir}/mcp.json`）。
 * 可用 ICE_MCP_CONFIG_PATH 覆盖。
 */
export function resolveMcpConfigPath(): string {
  applyRuntimeDataEnvDefaults();
  if (process.env.ICE_MCP_CONFIG_PATH?.trim()) {
    return path.resolve(process.env.ICE_MCP_CONFIG_PATH.trim());
  }
  return path.join(resolveMcpConfigDir(), 'mcp.json');
}

/**
 * 判断文件是否存在。
 */
async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * 若不存在则创建 `mcp.json`。
 * 首次创建时：优先从旧版 `data/mcp.json` 或主配置中的 `mcpServers` 迁移；否则写入占位模板。
 */
export async function ensureMcpConfigFile(mainConfigPath?: string, mcpPath = resolveMcpConfigPath()): Promise<void> {
  const dir = path.dirname(mcpPath);
  await fs.mkdir(dir, { recursive: true });
  if (await exists(mcpPath)) return;

  const legacyDevMcp = path.join(REPO_DATA_DIR, 'mcp.json');
  if (path.relative(legacyDevMcp, mcpPath) && await exists(legacyDevMcp)) {
    const raw = await fs.readFile(legacyDevMcp, 'utf-8');
    let valid = true;
    try {
      JSON.parse(raw);
    } catch { valid = false; }
    if (valid) {
      await seedDataFile(mcpPath, raw.endsWith('\n') ? raw : `${raw}\n`);
      console.log(`[iceCoder] 已从 ${legacyDevMcp} 迁移 MCP 配置至 ${mcpPath}`);
      return;
    }
  }

  if (mainConfigPath && (await exists(mainConfigPath))) {
    const raw = await fs.readFile(mainConfigPath, 'utf-8');
    let servers;
    try {
      servers = JSON.parse(raw)?.mcpServers;
    } catch { /* Invalid JSON cannot supply a legacy MCP configuration. */ }
    if (servers && typeof servers === 'object' && Object.keys(servers).length > 0) {
      await seedDataFile(mcpPath, `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`);
      console.log(`[iceCoder] 已从主配置迁移 mcpServers 至 ${mcpPath}`);
      return;
    }
  }

  const initial = { mcpServers: { ...MCP_SERVERS_TEMPLATE } };
  await seedDataFile(mcpPath, `${JSON.stringify(initial, null, 2)}\n`);
}

/**
 * 首次运行初始化：创建数据目录及默认配置。
 * 返回 true 表示是首次初始化（需要提示用户配置 API Key）。
 */
export async function ensureDataDir(paths: DataPaths): Promise<boolean> {
  await ensureDirWritable(paths.dataDir);
  const runtime = path.join(paths.dataDir, 'runtime');
  const dirs = new Set([paths.sessionsDir, paths.memoryDir, paths.memoryFilesDir, paths.userMemoryDir,
    paths.skillsDir, paths.agentsDir, paths.outputDir, path.join(paths.dataDir, 'imagesCache'),
    getMcpCacheDir(), runtime, path.dirname(paths.configPath), path.dirname(paths.mcpConfigPath),
    path.dirname(paths.systemPromptPath)]);
  dirs.delete(paths.dataDir);
  await Promise.all([...dirs].map(async dir => {
    if (process.platform !== 'win32') {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      return;
    }
    try { await ensureDirWritable(dir); }
    catch (error) {
      // A locked optional cache must not prevent opening the settings page.
      if (!(error instanceof DataDirPermissionError) || !await exists(dir)) throw error;
      console.warn('[iceCoder]', error.message);
    }
  }));

  if (process.platform === 'win32') {
    const files = managedDataFiles(paths.dataDir, paths);
    if (usesUserDataRoot() && (!process.env.VITEST || process.env.ICE_SHELL_IDENTITY_DIR)) {
      const shell = resolveSharedShellDir();
      await ensureDirWritable(shell).catch(error => console.warn('[iceCoder]', error.message));
      for (const name of ['data-directory.json', 'workspace.json', 'screen-ping.json']) {
        files.push(path.join(shell, name));
      }
    }
    // Do not walk arbitrary session histories or projects on every launch.
    await Promise.all(files.map(file => prepareDataFile(file).catch(error => {
      console.warn('[iceCoder] 无法确认文件可写，保留原文件：', file, (error as NodeJS.ErrnoException).code);
    })));
  }

  const isFirstRun = !(await exists(paths.configPath)) &&
    await seedDataFile(paths.configPath, JSON.stringify(createDefaultConfig(), null, 2));
  await ensureMcpConfigFile(paths.configPath, paths.mcpConfigPath);
  if (!(await exists(paths.systemPromptPath))) await seedDataFile(paths.systemPromptPath, DEFAULT_SYSTEM_PROMPT);
  await ensureDefaultSkillFiles(paths.skillsDir);
  const { ensureDefaultPlanAgent } = await import('../agents/agent-store.js');
  await ensureDefaultPlanAgent(paths.agentsDir);

  return isFirstRun;
}

const BUNDLED_SKILLS_DIR = 'skills';

/**
 * 若不存在则从包内写入默认技能（全局安装 → ~/.iceCoder/skills/）。
 * 已有同名文件不覆盖。
 */
export async function ensureDefaultSkillFiles(skillsDir: string): Promise<void> {
  await fs.mkdir(skillsDir, { recursive: true });
  for (const filename of DEFAULT_SKILL_FILES) {
    await ensureOneDefaultSkill(skillsDir, filename);
  }
}

async function ensureOneDefaultSkill(skillsDir: string, filename: string): Promise<void> {
  const target = path.join(skillsDir, filename);
  if (await exists(target)) return;

  const bundled = resolvePackagedDataDir(path.join(BUNDLED_SKILLS_DIR, filename));
  const localBundled = path.join(REPO_DATA_DIR, BUNDLED_SKILLS_DIR, filename);
  let content: string | null = null;
  if (await exists(bundled)) {
    content = await fs.readFile(bundled, 'utf-8');
  } else if (await exists(localBundled)) {
    content = await fs.readFile(localBundled, 'utf-8');
  } else {
    console.warn(`[iceCoder] 未找到 ${filename}，跳过默认技能初始化`);
    return;
  }

  const normalized = content.endsWith('\n') ? content : `${content}\n`;
  await seedDataFile(target, normalized);
  console.log(`[iceCoder] 已初始化技能 ${target}`);
}

applyRuntimeDataEnvDefaults();
applyWindowsPathDefaults();
