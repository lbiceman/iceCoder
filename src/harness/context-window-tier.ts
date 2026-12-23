/**
 * 根据当前生效的上下文窗口（token）划分 S/M/L/XL，与主 config（`ICE_CONFIG_PATH` /
 * `{dataDir}/config.json`）中默认 provider 的 maxContextTokens 对齐（可被 ICE_CONTEXT_WINDOW 覆盖）。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import * as fs from 'fs';
import { applyRuntimeDataEnvDefaults } from '../cli/paths.js';
import { resolveMainConfigPath } from '../config/main-config.js';
import type { IceCoderConfigFile } from '../web/types.js';
import { parseModelNames } from '../config/parse-model-names.js';

/** 默认上下文窗口（配置文件不可用且无 env 时与压缩器一致） */
export const DEFAULT_EFFECTIVE_CONTEXT_WINDOW = 128_000;

/** MiniMax 等 provider 配置标 200K 但 API 更严；续跑 fork / emergency 用此保守上限 */
export const MINIMAX_COMPACTION_SAFE_CAP = 128_000;

export interface ProviderCompactionHint {
  id?: string;
  modelName?: string;
  activeModelName?: string;
  apiUrl?: string;
}

/** 按 provider 元数据返回续跑压缩用的保守 token 上限；无特殊 cap 则 null */
export function providerCompactionCapForProvider(provider: ProviderCompactionHint): number | null {
  const id = (provider.id ?? '').toLowerCase();
  const names = parseModelNames(provider.modelName ?? '');
  const model = names.join(' ').toLowerCase();
  const url = (provider.apiUrl ?? '').toLowerCase();
  if (id.includes('minimax') || model.includes('minimax') || url.includes('minimax')) {
    return MINIMAX_COMPACTION_SAFE_CAP;
  }
  return null;
}

function resolveEffectiveConfigPath(): string {
  applyRuntimeDataEnvDefaults();
  return resolveMainConfigPath();
}

function readMainConfigSync(): IceCoderConfigFile | null {
  try {
    const raw = fs.readFileSync(resolveEffectiveConfigPath(), 'utf-8');
    return JSON.parse(raw) as IceCoderConfigFile;
  } catch {
    return null;
  }
}

/** 配置文件同步读取的短缓存。环境变量或配置路径变化时立即失效。 */
const CONTEXT_WINDOW_CACHE_TTL_MS = 5_000;

interface CachedContextWindows {
  at: number;
  env: string;
  configPath: string;
  effective: number;
  compaction: number;
}

let cachedContextWindows: CachedContextWindows | null = null;

function computeContextWindows(): { effective: number; compaction: number } {
  const env = parseInt(process.env.ICE_CONTEXT_WINDOW || '', 10);
  if (Number.isFinite(env) && env > 0) {
    return { effective: env, compaction: env };
  }

  const config = readMainConfigSync();
  let effective = DEFAULT_EFFECTIVE_CONTEXT_WINDOW;
  let provider: ProviderCompactionHint | null = null;
  if (config) {
    const defaultProvider = config.providers?.find(p => p.isDefault);
    provider = defaultProvider ?? null;
    if (defaultProvider?.maxContextTokens && defaultProvider.maxContextTokens > 0) {
      effective = defaultProvider.maxContextTokens;
    } else {
      let maxCtx = 0;
      for (const p of config.providers ?? []) {
        if (p.maxContextTokens && p.maxContextTokens > maxCtx) maxCtx = p.maxContextTokens;
      }
      if (maxCtx > 0) effective = maxCtx;
    }
  }

  const cap = provider ? providerCompactionCapForProvider(provider) : null;
  const compaction = cap == null ? effective : Math.min(effective, cap);
  return { effective, compaction };
}

interface ContextWindows {
  effective: number;
  compaction: number;
}

const runWindows = new AsyncLocalStorage<ContextWindows>();

/** Pin the selected model's budget for the entire run, including its asynchronous tool calls. */
export function runWithContextWindow<T>(
  tokens: number | undefined, compactionCap: number | undefined, run: () => T,
): T {
  const override = parseInt(process.env.ICE_CONTEXT_WINDOW || '', 10);
  if (Number.isFinite(override) && override > 0) {
    return runWindows.run({ effective: override, compaction: override }, run);
  }
  if (!tokens || !Number.isFinite(tokens) || tokens < 1) {
    return runWindows.run(readCachedContextWindows(), run);
  }
  const effective = Math.floor(tokens);
  const compaction = compactionCap && compactionCap > 0 ? Math.min(effective, compactionCap) : effective;
  return runWindows.run({ effective, compaction }, run);
}

function readCachedContextWindows(): ContextWindows {
  const scoped = runWindows.getStore();
  if (scoped) return scoped;
  const env = process.env.ICE_CONTEXT_WINDOW || '';
  const configPath = resolveEffectiveConfigPath();
  const now = Date.now();
  if (
    cachedContextWindows
    && now - cachedContextWindows.at < CONTEXT_WINDOW_CACHE_TTL_MS
    && cachedContextWindows.env === env
    && cachedContextWindows.configPath === configPath
  ) {
    return cachedContextWindows;
  }
  const computed = computeContextWindows();
  cachedContextWindows = { at: now, env, configPath, ...computed };
  return cachedContextWindows;
}

/** S：≤128K（含） */
export const CONTEXT_TIER_S_MAX = 128_000;
/** M：(128K, 256K] */
export const CONTEXT_TIER_M_MAX = 256_000;
/** L：(256K, 512K] */
export const CONTEXT_TIER_L_MAX = 512_000;
/** XL：>512K */

export type ContextWindowTier = 'S' | 'M' | 'L' | 'XL';

/**
 * 由单次配置的 maxContextTokens（或任意「上下文上限」数值）得到档位。
 * - invalid / ≤0 → S（保守）
 */
export function tierFromMaxContextTokens(tokens: number): ContextWindowTier {
  const n = Math.floor(Number(tokens));
  if (!Number.isFinite(n) || n <= 0) return 'S';
  if (n <= CONTEXT_TIER_S_MAX) return 'S';
  if (n <= CONTEXT_TIER_M_MAX) return 'M';
  if (n <= CONTEXT_TIER_L_MAX) return 'L';
  return 'XL';
}

/**
 * 与压缩器相同的「生效上下文窗口」解析：
 * 1. ICE_CONTEXT_WINDOW
 * 2. 当前 run 选定的模型窗口
 * 3. 主 config 默认 provider 的 maxContextTokens
 * 4. 所有 provider 中最大的 maxContextTokens
 * 5. DEFAULT_EFFECTIVE_CONTEXT_WINDOW
 */
export function readEffectiveContextWindowTokens(): number {
  return readCachedContextWindows().effective;
}

/**
 * 续跑 fork / emergency compact 用的保守窗口：
 * - ICE_CONTEXT_WINDOW 显式设置时尊重用户值
 * - 否则 min(生效窗口, provider 保守 cap)，如 MiniMax → 128K
 */
export function readCompactionContextWindowTokens(): number {
  return readCachedContextWindows().compaction;
}

/** 当前进程生效窗口对应的 S/M/L/XL（供 Harness / 记忆预算等按档位查表） */
export function getContextWindowTier(): ContextWindowTier {
  return tierFromMaxContextTokens(readEffectiveContextWindowTokens());
}
