/**
 * LLM 适配器 - LLM 提供者交互的统一接口。
 * 实现提供者注册、委托、带指数退避的重试逻辑以及 token 使用跟踪。
 *
 * Requirements: 19.1, 19.2, 19.3, 19.4, 19.5, 19.6, 19.7, 19.8, 19.9, 19.10
 */

import type { TurnModel } from '../config/chat-model-meta.js';
import type {
  LLMAdapterInterface,
  LLMOptions,
  LLMResponse,
  ProviderAdapter,
  RetryConfig,
  StreamCallback,
  TokenUsage,
  UnifiedMessage,
} from './types.js';
import { TokenCounter } from './token-counter.js';
import { recordTokenUsageFromCall } from './token-usage-log.js';
import { estimateStringTokens } from './token-estimator.js';
import { isAbortError } from './abort-error.js';
import {
  isImagePayloadRejectedError,
  messagesContainImages,
  stripImagesFromMessages,
} from './vision-fallback.js';

/**
 * 默认重试配置。
 */
const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  baseDelay: 1000,
  maxDelay: 30000,
};

/**
 * 触发重试的网络错误代码。
 */
const RETRYABLE_ERROR_CODES = ['ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'EPIPE', 'EAI_AGAIN', 'INCOMPLETE_TOOL_STREAM'];

/**
 * 触发重试的 HTTP 状态码（服务器错误 + 速率限制）。
 */
const RETRYABLE_STATUS_CODES = [429, 500, 502, 503, 504, 408, 520, 529];

/**
 * 表示可重试错误的错误消息模式。
 */
const RETRYABLE_MESSAGE_PATTERNS = [
  'rate limit',
  'too many requests',
  'overloaded',
  'capacity',
  'temporarily unavailable',
  'service unavailable',
  'internal server error',
  'bad gateway',
  'gateway timeout',
  'request timeout',
  'timed out',
  '高峰时段',
  '短暂繁忙',
  'connection reset',
  'socket hang up',
  'ECONNABORTED',
  'network error',
  'fetch failed',
];

/**
 * 判断错误是否可重试（网络错误、服务器错误、速率限制）。
 */
function isRetryableError(error: unknown): boolean {
  if (isAbortError(error)) return false;
  if (error instanceof Error) {
    // 检查错误代码（Node.js 网络错误）
    const code = (error as NodeJS.ErrnoException).code;
    if (code && RETRYABLE_ERROR_CODES.includes(code)) {
      return true;
    }

    // 检查 HTTP 状态码
    const anyError = error as any;
    const status = anyError.status || anyError.statusCode;
    if (status && RETRYABLE_STATUS_CODES.includes(status)) {
      return true;
    }

    // 检查错误消息模式
    const lowerMessage = error.message.toLowerCase();
    for (const pattern of RETRYABLE_MESSAGE_PATTERNS) {
      if (lowerMessage.includes(pattern)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * LLMAdapter 类，实现 LLMAdapterInterface。
 * 管理提供者适配器、委托调用、处理重试并跟踪 token 使用。
 */
export class LLMAdapter implements LLMAdapterInterface {
  private models = new Map<string, TurnModel>();
  private providers: Map<string, ProviderAdapter> = new Map();
  private defaultProvider: string = '';
  private tokenCounter: TokenCounter = new TokenCounter();
  private retryConfig: RetryConfig;
  /** 外部可设置的中断信号（用于用户中断重试等待） */
  private _abortSignal: AbortSignal | null = null;

  constructor(retryConfig?: Partial<RetryConfig>) {
    this.retryConfig = { ...DEFAULT_RETRY_CONFIG, ...retryConfig };
  }

  /**
   * 设置中断信号（用于用户中断重试等待）。
   */
  setAbortSignal(signal: AbortSignal | null): void {
    this._abortSignal = signal;
  }

  /**
   * 注册提供者适配器。适配器按其名称存储。
   */
  registerProvider(adapter: ProviderAdapter): void {
    this.providers.set(adapter.name, adapter);
    this.models.delete(adapter.name);
  }

  replaceProviders(entries: { adapter: ProviderAdapter; model: TurnModel }[], defaultName: string) {
    const next = new Map<string, ProviderAdapter>();
    const models = new Map<string, TurnModel>();
    for (const {adapter, model} of entries) {
      if (!adapter.name || next.has(adapter.name)) throw Error('提供者名称为空或重复');
      next.set(adapter.name, adapter);
      models.set(adapter.name, Object.freeze({...model}));
    }
    if ((next.size || defaultName) && !next.has(defaultName)) throw Error('找不到默认提供者');
    this.providers = next;
    this.models = models;
    this.defaultProvider = defaultName;
  }

  /** A reload must not change an ongoing tool loop, even when IDs are reused. */
  snapshotForTurn() {
    const turn = new LLMAdapter(this.retryConfig);
    turn.providers = new Map(this.providers);
    turn.models = new Map(this.models);
    turn.defaultProvider = this.defaultProvider;
    turn.tokenCounter = this.tokenCounter;
    turn._abortSignal = this._abortSignal;
    return turn;
  }

  getTurnModel() {
    return this.models.get(this.defaultProvider);
  }

  /**
   * 热重载后清理陈旧 provider：仅保留 keepNames 中的提供者，移除其余（已删除/改名的）。
   * 若被移除的恰为当前默认提供者，则清空默认指向（由调用方随后重新设置）。
   */
  pruneProviders(keepNames: string[]): void {
    const keep = new Set(keepNames);
    for (const name of Array.from(this.providers.keys())) {
      if (!keep.has(name)) {
        this.providers.delete(name);
        this.models.delete(name);
        if (this.defaultProvider === name) {
          this.defaultProvider = '';
        }
      }
    }
  }

  /**
   * 返回当前已注册的提供者名称列表（用于诊断/测试）。
   */
  getProviderNames(): string[] {
    return Array.from(this.providers.keys());
  }

  /**
   * 按名称设置默认提供者。如果提供者未注册则抛出错误。
   */
  setDefaultProvider(name: string): void {
    if (!this.providers.has(name)) {
      throw new Error(`Provider adapter "${name}" is not registered`);
    }
    this.defaultProvider = name;
  }

  /**
   * 向配置的提供者发送聊天请求。
   * 从 options.provider 或 defaultProvider 解析提供者。
   * 成功调用后记录 token 使用。
   * 在网络/速率限制错误时使用指数退避重试。
   */
  async chat(messages: UnifiedMessage[], options?: LLMOptions): Promise<LLMResponse> {
    const provider = this.resolveProvider(options);
    const merged = this.mergeAbortSignal(options);

    try {
      const response = merged.skipRetry
        ? await provider.chat(messages, merged)
        : await this.withRetry(() => provider.chat(messages, merged), undefined, merged.signal);
      this.persistUsage(response.usage, provider, merged);
      return response;
    } catch (error) {
      if (
        merged.skipVisionFallback
        || !messagesContainImages(messages)
        || isAbortError(error)
        || !isImagePayloadRejectedError(error)
      ) {
        throw error;
      }
      const stripped = stripImagesFromMessages(messages);
      console.warn(
        '[LLM] API 拒绝图片 payload，已从本次请求移除图片并重试（会话文件未修改）',
      );
      const response = await provider.chat(stripped, { ...merged, skipRetry: true, skipVisionFallback: true });
      this.persistUsage(response.usage, provider, merged);
      return response;
    }
  }

  /**
   * 向配置的提供者发送流式聊天请求。
   * 从 options.provider 或 defaultProvider 解析提供者。
   * 成功调用后记录 token 使用。
   * 在网络/速率限制错误时使用指数退避重试。
   */
  async stream(
    messages: UnifiedMessage[],
    callback: StreamCallback,
    options?: LLMOptions,
  ): Promise<LLMResponse> {
    const provider = this.resolveProvider(options);
    const merged = this.mergeAbortSignal(options);

    let emittedAny = false;
    const trackingCallback: StreamCallback = (chunk, done) => {
      if (chunk) emittedAny = true;
      callback(chunk, done);
    };

    try {
      const response = merged.skipRetry
        ? await provider.stream(messages, trackingCallback, merged)
        : await this.withRetry(
          () => provider.stream(messages, trackingCallback, merged),
          () => !emittedAny,
          merged.signal,
        );
      this.persistUsage(response.usage, provider, merged);
      return response;
    } catch (error) {
      if (
        merged.skipVisionFallback
        || !messagesContainImages(messages)
        || isAbortError(error)
        || emittedAny
        || !isImagePayloadRejectedError(error)
      ) {
        throw error;
      }
      const stripped = stripImagesFromMessages(messages);
      console.warn(
        '[LLM] API 拒绝图片 payload，已从本次请求移除图片并重试（会话文件未修改）',
      );
      const response = await provider.stream(stripped, callback, { ...merged, skipRetry: true, skipVisionFallback: true });
      this.persistUsage(response.usage, provider, merged);
      return response;
    }
  }

  /**
   * 把本次调用的 options.signal 与（兼容）setAbortSignal() 槽合并。
   * 调用方显式传了 options.signal 时优先使用调用方的。
   */
  private mergeAbortSignal(options?: LLMOptions): LLMOptions {
    const next: LLMOptions = { ...(options ?? {}) };
    if (next.signal === undefined && this._abortSignal) {
      next.signal = this._abortSignal;
    }
    return next;
  }

  /**
   * 计算给定文本的 token 数。
   * 如果可用则委托给默认提供者的 countTokens，
   * 否则使用简单估算（字符数 / 4）。
   */
  async countTokens(text: string): Promise<number> {
    if (this.defaultProvider && this.providers.has(this.defaultProvider)) {
      const provider = this.providers.get(this.defaultProvider)!;
      return provider.countTokens(text);
    }
    // 简单估算回退：区分中英文字符
    return estimateStringTokens(text);
  }

  /**
   * 获取所有记录的 token 使用统计。
   */
  getTokenUsageStats(): TokenUsage[] {
    return this.tokenCounter.getStats();
  }

  /** 进程内累计 + 独立 JSONL 账本（不阻塞调用）。 */
  private persistUsage(usage: TokenUsage, provider: ProviderAdapter, options?: LLMOptions): void {
    this.tokenCounter.record(usage);
    recordTokenUsageFromCall(usage, provider, options);
  }

  /**
   * 从选项或默认值解析提供者适配器。
   * 如果提供者未注册则抛出描述性错误。
   */
  private resolveProvider(options?: LLMOptions): ProviderAdapter {
    const providerName = options?.provider as string | undefined;
    const name = providerName || this.defaultProvider;

    if (!name) {
      throw new Error('No provider specified and no default provider is set');
    }

    const provider = this.providers.get(name);
    if (!provider) {
      throw new Error(`Provider adapter "${name}" is not registered`);
    }

    return provider;
  }

  /**
   * 使用重试逻辑执行异步操作。
   * 使用带抖动的指数退避：delay = min(baseDelay * 2^attempt + jitter, maxDelay)。
   * 在网络错误、服务器错误 (5xx) 和速率限制 (429) 时重试。
   */
  private async withRetry<T>(
    operation: () => Promise<T>,
    canRetry?: () => boolean,
    signal?: AbortSignal | null,
  ): Promise<T> {
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.retryConfig.maxRetries; attempt++) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;

        if (
          attempt >= this.retryConfig.maxRetries ||
          !isRetryableError(error) ||
          (canRetry !== undefined && !canRetry())
        ) {
          throw error;
        }

        const baseDelay = this.retryConfig.baseDelay * Math.pow(2, attempt);
        const jitter = Math.random() * this.retryConfig.baseDelay;
        const delay = Math.min(baseDelay + jitter, this.retryConfig.maxDelay);

        const errorMsg = error instanceof Error ? error.message : String(error);
        console.warn(
          `LLM 调用失败 (尝试 ${attempt + 1}/${this.retryConfig.maxRetries + 1}): ${errorMsg}. ` +
          `${delay.toFixed(0)}ms 后重试...`,
        );

        await this.sleep(delay, signal);
      }
    }

    throw lastError;
  }

  /**
   * 休眠指定的毫秒数（支持中断信号）。
   */
  private sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
    return new Promise((resolve, reject) => {
      const abortSignal = signal ?? this._abortSignal;
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        abortSignal?.removeEventListener('abort', onAbort);
      };
      const onDone = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('Interrupted by user'));
      };
      const timer = setTimeout(onDone, ms);
      if (abortSignal) {
        if (abortSignal.aborted) {
          onAbort();
          return;
        }
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }
}
