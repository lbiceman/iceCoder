import { isLocalWorkbenchRequest } from '../workspace-access.js';
import { setupWindowsSandbox } from '../../tools/sandbox/windows-setup.js';
/**
 * 配置 API 路由。
 * 处理提供者配置的保存和加载（data/config.json）。
 */

import { chatModelMeta } from '../../config/chat-model-meta.js';
import { Router, type Request, type Response } from 'express';
import fs from 'fs/promises';
import path from 'path';
import {
  readMainConfigFile,
  updateMainConfig,
  resolveEnableSubAgents,
  resolveSkipPermissionChecks,
  resolveUseWindows,
  writeEnableSubAgentsToMainConfig,
  writeUseWindowsToMainConfig,
  writeSandboxEnabledToMainConfig,
  writeSkipPermissionChecksToMainConfig,
} from '../../config/main-config.js';
import {
  resolveIceEtlPrefs,
  validateIceEtlPrefsPatch,
  writeIceEtlPrefsToMainConfig,
} from '../../config/main-config-ice-etl-prefs.js';
import { isAppConfigReady } from '../../config/config-readiness.js';
import { resolveProviderApiKey, envKeyCandidatesForProvider } from '../../config/resolve-api-key.js';
import { normalizeProvider } from '../../config/normalize-provider.js';
import { parseProviderHeaders } from '../../llm/provider-request-headers.js';
import { parseReasoningEffortLevelsStrict } from '../../llm/reasoning-effort.js';
import { invalidProviderApiModeError } from '../../llm/provider-protocol.js';
import {
  normalizeProviderActiveModel,
  parseModelNames,
  resolveActiveModelName,
} from '../../config/parse-model-names.js';
import { applyRuntimeDataEnvDefaults } from '../../cli/paths.js';
import { registerDataDirectoryRoutes } from './config-data-directory.js';
import { accessDenied } from '../../runtime/windows-data-access.js';
import {
  DEFAULT_AGENT_MAX_OUTPUT_TOKENS,
  getModelMaxContext,
  getModelMaxOutputTokens,
  resolveOpenAiRequestTimeoutMs,
} from '../../config/model-capabilities.js';
import type { IceCoderConfigFile, IceEtlPrefs, ProviderConfig } from '../types.js';

// 向后兼容：历史上这些助手从本文件导出，保留 re-export 以免破坏既有引用与测试。
export {
  DEFAULT_AGENT_MAX_OUTPUT_TOKENS,
  getModelMaxOutputTokens,
  resolveOpenAiRequestTimeoutMs,
};

/** 与 bootstrap / index 使用同一规则，避免 Web API 读写错误的 config.json */
function resolveConfigPath(explicit?: string): string {
  if (explicit) return path.resolve(explicit);
  applyRuntimeDataEnvDefaults();
  return path.resolve(process.env.ICE_CONFIG_PATH!);
}

/** 恰好一个 isDefault: true，避免前端或旧配置出现全 false 时默默地用「第一条」当默认 */
function normalizeDefaultFlags(providers: ProviderConfig[]): ProviderConfig[] {
  const idx = providers.findIndex(p => p.isDefault === true);
  const keep = idx >= 0 ? idx : 0;
  return providers.map((p, i) => ({ ...p, isDefault: i === keep }));
}

/**
 * 遮蔽 API 密钥，仅显示前 4 位和后 4 位字符。
 */
function maskApiKey(apiKey: string): string {
  if (apiKey.length <= 8) {
    return '****';
  }
  const first = apiKey.slice(0, 4);
  const last = apiKey.slice(-4);
  return `${first}${'*'.repeat(apiKey.length - 8)}${last}`;
}

/**
 * 读取当前默认提供者下冰豆与压缩器共用上下文上限（不向客户端暴露密钥）。
 * 供 WebSocket `connected` 包携带，替代聊天页周期性 GET /api/config。
 */
export async function resolveDefaultChatModelMeta(
  explicitConfigPath?: string,
): Promise<{ modelName: string; maxContextTokens: number; maxOutputTokens: number; compactionCap?: number } | null> {
  const configFile = resolveConfigPath(explicitConfigPath);
  try {
    const raw = await fs.readFile(configFile, 'utf-8');
    const parsed = JSON.parse(raw) as IceCoderConfigFile;
    const providers = normalizeDefaultFlags(parsed.providers ?? []);
    const p = providers.find(pp => pp.isDefault) ?? providers[0];
    if (!p) return null;
    return chatModelMeta(p);
  } catch {
    return null;
  }
}

/** 默认聊天 provider 是否支持 vision；未显式配置时默认为 `true`。 */
export async function resolveDefaultSupportsVision(
  explicitConfigPath?: string,
): Promise<boolean> {
  const configFile = resolveConfigPath(explicitConfigPath);
  try {
    const raw = await fs.readFile(configFile, 'utf-8');
    const parsed = JSON.parse(raw) as IceCoderConfigFile;
    const providers = normalizeDefaultFlags(parsed.providers ?? []);
    const p = providers.find(pp => pp.isDefault) ?? providers[0];
    if (!p) return false;
    if (p.supportsVision !== undefined) return p.supportsVision;
    return true;
  } catch {
    return false;
  }
}

/** 去掉旧版 providerName 并保证 id 存在 */
function sanitizeProvider(provider: ProviderConfig & { providerName?: unknown }, index: number): ProviderConfig {
  const normalized = normalizeProvider(provider, index);
  return normalizeProviderActiveModel({
    ...normalized,
    supportsVision: normalized.supportsVision ?? true,
  });
}

/** 验证单个提供者配置：无效返回错误文案，合法返回 null（apiKey 允许来自环境变量） */
function validateProvider(provider: ProviderConfig): string | null {
  if (!provider.apiUrl || provider.apiUrl.trim() === '') {
    return 'API 地址不能为空';
  }
  const resolved = resolveProviderApiKey(provider);
  if (!resolved.apiKey) {
    const candidates = envKeyCandidatesForProvider(provider);
    const hint = candidates.length > 0 ? `，或设置环境变量 ${candidates.join(' / ')}` : '';
    return `API 密钥不能为空（可在配置中填写${hint}）`;
  }
  if (parseModelNames(provider.modelName).length === 0) {
    return '模型名称不能为空';
  }
  const apiModeError = invalidProviderApiModeError(provider.apiMode ?? provider.parameters?.apiMode);
  if (apiModeError) return apiModeError;
  const headers = parseProviderHeaders(provider.headers);
  if (!headers.ok) return headers.error;
  const effort = parseReasoningEffortLevelsStrict(provider.reasoningEffort);
  if (!effort.ok) return effort.error;
  return null;
}

/**
 * 创建配置 API 路由。
 */
export interface ConfigRouterOptions {
  /** 配置保存成功后的回调（用于触发 LLM adapter 热重载） */
  onConfigSaved?: (ready: boolean) => void;
  /** 配置文件路径（须与 LLM bootstrap 的 configPath 一致，例如 CLI 下的 ~/.iceCoder/config.json） */
  configPath?: string;
  /** 配置保存后同步进程内 setup 门闩（HTTP 503 / WebSocket 拒绝） */
  setSetupRequired?: (required: boolean) => void;
}

export function createConfigRouter(options?: ConfigRouterOptions): Router {
  const configFile = resolveConfigPath(options?.configPath);
  const router = Router();

  // Read the latest provider list under the file claim. A model selection is
  // not a replacement of the provider configuration from another open tab.
  router.patch('/active-model', async (req, res): Promise<void> => {
    const {providerId, activeModelName} = req.body ?? {};
    if (typeof providerId !== 'string' || !providerId.trim() ||
        typeof activeModelName !== 'string' || !activeModelName.trim()) {
      res.status(400).json({error:'请选择有效的提供者和模型。'});
      return;
    }
    try {
      let ready = false;
      const saved = await updateMainConfig(configFile, config => {
        const providers = config.providers.map(sanitizeProvider);
        const index = providers.findIndex(p => p.id === providerId);
        if (index < 0 || providers.some((p,i) => i !== index && p.id === providerId) ||
            !parseModelNames(providers[index].modelName).includes(activeModelName)) return false;
        const invalid = validateProvider({...providers[index], activeModelName});
        if (invalid) {
          res.status(400).json({error:invalid});
          return false;
        }
        config.providers.forEach((p,i) => { p.isDefault = i === index; });
        config.providers[index].activeModelName = activeModelName;
        ready = isAppConfigReady(config);
      });
      if (!saved) {
        if (!res.headersSent) res.status(409).json({error:'模型配置已变更，请刷新后重新选择。'});
        return;
      }
      options?.setSetupRequired?.(!ready);
      try { options?.onConfigSaved?.(ready); } catch { /* configuration was saved */ }
      res.json({success:true, providerId, activeModelName});
    } catch (error) {
      res.status(500).json({error:accessDenied(error) ? '配置无法保存，请修复数据目录权限。' : '切换模型失败，请重试。'});
    }
  });

  /**
   * POST /api/config - 保存提供者配置。
   * 如果前端发来的 apiKey 是脱敏值（包含 *），保留原文件中的真实 key。
   */
  router.post('/', async (req: Request, res: Response): Promise<void> => {
    try {
      const { providers } = req.body as { providers: ProviderConfig[] };

      if (!providers || !Array.isArray(providers)) {
        res.status(400).json({ error: '请求体须包含 providers 数组' });
        return;
      }

      let normalizedProviders: ProviderConfig[] = [];
      const saved = await updateMainConfig(configFile, config => {
        const existingProviders = config.providers;
        // 构建 id → 原始 apiKey 的映射
        const originalKeys = new Map<string, string>();
        for (const p of existingProviders) {
          if (p.id && p.apiKey) {
            originalKeys.set(p.id, p.apiKey);
          }
        }

        // 处理每个 provider：如果 apiKey 是脱敏值，恢复原始 key
        const resolvedProviders = providers.map((provider) => {
          let apiKey = provider.apiKey;
          if (apiKey && apiKey.includes('*') && provider.id && originalKeys.has(provider.id)) {
            // 脱敏值，恢复原始 key
            apiKey = originalKeys.get(provider.id)!;
          }
          return { ...provider, apiKey };
        });

        // 先校验原始 headers（sanitize 会丢掉非法项，不能放在校验之后）
        for (let i = 0; i < resolvedProviders.length; i++) {
          const error = validateProvider(resolvedProviders[i]);
          if (error) {
            res.status(400).json({ error: `提供者 ${i + 1}：${error}` });
            return false;
          }
        }

        normalizedProviders = normalizeDefaultFlags(
          resolvedProviders.map((provider, index) => sanitizeProvider(provider, index)),
        );
        config.providers = normalizedProviders;
        config.skipPermissionChecks = resolveSkipPermissionChecks(config.skipPermissionChecks);
        config.sandboxEnabled ??= false;
      });
      if (!saved) return;

      const setupComplete = isAppConfigReady({ providers: normalizedProviders });
      options?.setSetupRequired?.(!setupComplete);

      // 触发热重载回调
      if (options?.onConfigSaved) {
        try { options.onConfigSaved(setupComplete); } catch { /* 不阻塞响应 */ }
      }

      res.json({ success: true, message: '配置已保存', setupComplete, setupRequired: !setupComplete });
    } catch (err) {
      const message = err instanceof Error ? err.message : '未知错误';
      const busy = (err as NodeJS.ErrnoException).code === 'EBUSY';
      if (busy || accessDenied(err)) {
        res.status(500).json({
          code: busy ? 'config_busy' : 'config_denied',
          error: busy ? '配置文件被占用，请关闭占用它的程序后重试。' : '配置无法保存，请在设置的通用页面修复数据目录权限。',
        });
        return;
      }
      res.status(500).json({ error: `保存配置失败：${message}` });
    }
  });

  /**
   * GET /api/config - 加载已保存的配置（API 密钥已遮蔽）。
   */
  router.get('/', async (_req: Request, res: Response): Promise<void> => {
    try {
      const config = await readMainConfigFile(configFile);

      // 返回前遮蔽 API 密钥；标注 Key 是否来自环境变量（env 时不回传密钥内容）
      const maskedProviders = config.providers.map((provider: ProviderConfig, index: number) => {
        const sanitized = sanitizeProvider(provider, index);
        const resolved = resolveProviderApiKey(sanitized);
        const fromEnv = resolved.source === 'env';
        return {
          ...sanitized,
          apiKey: fromEnv ? '' : maskApiKey(provider.apiKey),
          apiKeySource: resolved.source,
          ...(fromEnv && resolved.envVar ? { apiKeyEnvVar: resolved.envVar } : {}),
          // 优先用配置文件中的 maxContextTokens，没有才根据模型名推断
          maxContextTokens: provider.maxContextTokens || getModelMaxContext(resolveActiveModelName(sanitized)),
        };
      });

      res.json({
        providers: maskedProviders,
        skipPermissionChecks: resolveSkipPermissionChecks(config.skipPermissionChecks),
        enableSubAgents: resolveEnableSubAgents(config.enableSubAgents),
        useWindows: resolveUseWindows(config.useWindows),
        useWindowsSupported: process.platform === 'win32',
        sandboxEnabled: config.sandboxEnabled === true,
        iceEtlPrefs: resolveIceEtlPrefs(config),
        iceEtlPrefsIsDefault: config.iceEtlPrefs === undefined,
        setupRequired: !isAppConfigReady(config),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : '未知错误';
      res.status(500).json({ error: `加载配置失败：${message}` });
    }
  });

  /**
   * PATCH /api/config/skip-permission-checks — 切换是否跳过工具权限确认。
   */
  router.patch('/skip-permission-checks', async (req: Request, res: Response): Promise<void> => {
    try {
      const raw = (req.body as { skipPermissionChecks?: unknown })?.skipPermissionChecks;
      if (typeof raw !== 'boolean') {
        res.status(400).json({ error: 'skipPermissionChecks 须为 boolean' });
        return;
      }
      const saved = await writeSkipPermissionChecksToMainConfig(configFile, raw);
      res.json({ success: true, skipPermissionChecks: saved });
    } catch (err) {
      const message = err instanceof Error ? err.message : '未知错误';
      res.status(500).json({ error: `更新权限确认设置失败：${message}` });
    }
  });

  /**
   * PATCH /api/config/sub-agents — 是否启用子 Agent（工具与提示词一起开关）。
   */
  router.patch('/sub-agents', async (req: Request, res: Response): Promise<void> => {
    try {
      const raw = (req.body as { enableSubAgents?: unknown })?.enableSubAgents;
      if (typeof raw !== 'boolean') {
        res.status(400).json({ error: 'enableSubAgents 须为 boolean' });
        return;
      }
      const saved = await writeEnableSubAgentsToMainConfig(configFile, raw);
      res.json({ success: true, enableSubAgents: saved });
    } catch (err) {
      const message = err instanceof Error ? err.message : '未知错误';
      res.status(500).json({ error: `更新子 Agent 设置失败：${message}` });
    }
  });

  /**
   * PATCH /api/config/use-windows — 是否把 Windows 键鼠工具和说明发给模型。
   */
  router.patch('/use-windows', async (req: Request, res: Response): Promise<void> => {
    try {
      const raw = (req.body as { useWindows?: unknown })?.useWindows;
      if (typeof raw !== 'boolean') {
        res.status(400).json({ error: 'useWindows 须为 boolean' });
        return;
      }
      const saved = await writeUseWindowsToMainConfig(configFile, raw);
      res.json({
        success: true,
        useWindows: saved,
        useWindowsSupported: process.platform === 'win32',
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : '未知错误';
      res.status(500).json({ error: `更新 Windows 操作设置失败：${message}` });
    }
  });

  router.patch('/sandbox', async (req: Request, res: Response): Promise<void> => {
    const enabled = req.body?.sandboxEnabled;
    if (typeof enabled !== 'boolean') {
      res.status(400).json({error:'sandboxEnabled 必须为布尔值'});
      return;
    }
    try {
      await writeSandboxEnabledToMainConfig(configFile,enabled);
      const local = enabled && process.platform === 'win32' && isLocalWorkbenchRequest(req);
      const fallback = local && !(await setupWindowsSandbox().catch(() => false));
      res.json({success:true,sandboxEnabled:enabled,...(fallback ? {compatibilitySandbox:true} : {})});
    } catch {
      res.status(500).json({error:'更新沙箱设置失败，请检查配置文件。'});
    }
  });

  /**
   * PATCH /api/config/ice-etl-prefs — 更新执行透明层 UI 偏好。
   */
  router.patch('/ice-etl-prefs', async (req: Request, res: Response): Promise<void> => {
    try {
      const raw = (req.body as { iceEtlPrefs?: unknown })?.iceEtlPrefs;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        res.status(400).json({ error: 'iceEtlPrefs 须为对象' });
        return;
      }
      const patch = raw as Record<string, unknown>;
      // 允许字段 + 类型校验均由 DEFAULT_ICE_ETL_PREFS 派生（validateIceEtlPrefsPatch），
      // 新增字段只需同步 DEFAULT + sanitize + types.ts + 前端，路由自动覆盖
      const validationError = validateIceEtlPrefsPatch(patch);
      if (validationError) {
        res.status(400).json({ error: validationError });
        return;
      }
      const saved = await writeIceEtlPrefsToMainConfig(configFile, patch as Partial<IceEtlPrefs>);
      res.json({ success: true, iceEtlPrefs: saved });
    } catch (err) {
      const message = err instanceof Error ? err.message : '未知错误';
      res.status(500).json({ error: `更新执行透明层偏好失败：${message}` });
    }
  });

  registerDataDirectoryRoutes(router);

  return router;
}
