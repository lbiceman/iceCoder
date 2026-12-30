/**
 * Token 预算追踪器。
 *
 * 同一轮主请求、压缩、记忆与子任务共享额度。实际用量由供应商报告，
 * 未返回用量时使用估算。默认值只供未指定预算的独立调用方使用。
 * 50 万只在调用方没传入 totalBudget 时，给本追踪器的剩余比例和摘要用。
 */

import { estimateMessagesTokens, estimateStringTokens, estimateToolsTokens } from '../llm/token-estimator.js';
import type { LLMResponse, UnifiedMessage } from '../llm/types.js';
import type { ChatFunction } from './types.js';

export class TokenBudgetExhausted extends Error {
  constructor() { super('Insufficient remaining run token budget'); }
}

/** 未传入 totalBudget 时的追踪器本地默认。不是单次 run 的成本护栏。 */
export const DEFAULT_TOKEN_TRACKER_BUDGET = 500_000;

/**
 * Token 预算配置。
 */
export interface TokenBudgetConfig {
  /** 总 token 预算（输入 + 输出） */
  totalBudget: number;
  /** 当剩余预算低于此比例时，不允许继续（0-1） */
  continuationThreshold: number;
  /** 最大继续次数（防止无限循环） */
  maxContinuations: number;
}

const DEFAULT_CONFIG: TokenBudgetConfig = {
  totalBudget: DEFAULT_TOKEN_TRACKER_BUDGET,
  continuationThreshold: 0.3,
  maxContinuations: 5,
};

/**
 * Token 预算追踪器。
 */
export class TokenBudgetTracker {
  private ledger = { input: 0, output: 0, pending: 0 };
  private parentReserve = 0;
  // Reuse the calibrated estimate for this exact, already normalized wire view.
  readonly estimates = new WeakMap<UnifiedMessage[], number>();
  private config: TokenBudgetConfig;
  /** Workers compete for the same balance. Keep room for a parent check
   * and reply, bounded to a third of the run. This is a floor, not a
   * separate charge per sibling. Only the parent can spend the floor. */
  forWorker(parentPrompt: number): TokenBudgetTracker {
    const child = new TokenBudgetTracker(this.config);
    child.ledger = this.ledger;
    const input = Number.isFinite(parentPrompt) ? Math.max(0, parentPrompt) : 0;
    child.parentReserve = Math.max(this.parentReserve,
      Math.floor(Math.min(this.config.totalBudget / 3, 2 * (input + 512))));
    return child;
  }
  private continuationCount: number = 0;

  constructor(config?: Partial<TokenBudgetConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * 记录 token 使用。
   */
  recordUsage(inputTokens: number, outputTokens: number): void {
    this.ledger.input += inputTokens;
    this.ledger.output += outputTokens;
  }

  /**
   * 获取已使用的总 token 数。
   */
  getTotalUsed(): number {
    return this.ledger.input + this.ledger.output;
  }

  /**
   * 获取剩余 token 预算。
   */
  getRemaining(): number {
    return Math.max(0, this.config.totalBudget - this.getTotalUsed() - this.ledger.pending - this.parentReserve);
  }

  totals() {
    return {totalInputTokens:this.ledger.input, totalOutputTokens:this.ledger.output};
  }

  /** Reserve synchronously before yielding to any parallel child or memory call. */
  async request(messages: UnifiedMessage[], options: Parameters<ChatFunction>[1],
    send: (maxTokens:number) => Promise<LLMResponse>): Promise<LLMResponse> {
    const input = this.estimates.get(messages) ?? (estimateMessagesTokens(messages) + estimateToolsTokens(options.tools));
    const maxTokens = Math.floor(Math.min(options.maxTokens ?? 2048, this.getRemaining() - input));
    if (!(maxTokens > 0)) throw new TokenBudgetExhausted();
    this.ledger.pending += input + maxTokens;
    try {
      const response = await send(maxTokens);
      const usage = response.usage;
      const reported = (n?:number): n is number => Number.isFinite(n) && n! > 0;
      const prompt = reported(usage?.inputTokens) ? usage.inputTokens : input;
      const output = reported(usage?.outputTokens) ? usage.outputTokens : estimateStringTokens(
        (response.content || '') + (response.reasoningContent ?? '') +
        (response.toolCalls?.length ? JSON.stringify(response.toolCalls) : ''));
      this.recordUsage(prompt, output);
      return response;
    } finally {
      this.ledger.pending -= input + maxTokens;
    }
  }

  /**
   * 返回当前 tracker 的上限。
   * Harness 传入的是 run 成本护栏；没传时才是 {@link DEFAULT_TOKEN_TRACKER_BUDGET}。
   */
  getTotalBudget(): number {
    return this.config.totalBudget;
  }

  /**
   * 检查预算是否允许继续。
   *
   * 条件：
   * 1. 剩余预算超过阈值
   * 2. 继续次数未超过上限
   */
  shouldContinue(): boolean {
    if (this.continuationCount >= this.config.maxContinuations) {
      return false;
    }

    const remainingRatio = this.getRemaining() / this.config.totalBudget;
    return remainingRatio > this.config.continuationThreshold;
  }

  /**
   * 记录一次继续（由 harness 在确认继续后调用）。
   */
  recordContinuation(): void {
    this.continuationCount++;
  }

  /**
   * 获取当前状态摘要。
   */
  getSummary(): string {
    return `token 预算: ${this.getTotalUsed()}/${this.config.totalBudget} (继续次数: ${this.continuationCount}/${this.config.maxContinuations})`;
  }
}
