/**
 * 循环控制器 — 负责"什么时候停"。
 *
 * 职责：
 * - 模型说 done → 停
 * - token 预算耗尽 → 停
 * - max rounds → 强制停
 * - 用户中断 → 停
 * - 超时 → 停
 */

import type { LoopControlConfig, LoopState, StopReason } from './types.js';
import { TokenBudgetTracker } from './token-budget.js';

/** 连续这么多次循环都没拿到模型响应，判定为停滞（压缩 / 重试空转）。 */
export const MAX_LOOP_ITERATIONS_WITHOUT_LLM = 20;

/**
 * LoopController 管理 Harness 核心循环的生命周期。
 * 对应 Harness 文档中的"什么时候停（循环控制）"。
 */
export class LoopController {
  budget?: TokenBudgetTracker;
  private deadlineTimer?: ReturnType<typeof setTimeout>;
  private runSignal?: AbortSignal;
  private config: LoopControlConfig;
  private state: LoopState;
  /** 本地改写过历史后，lastInputTokens 不再代表当前上下文，直到下一次真实响应。 */
  private promptTokensStale = false;
  private iterationsWithoutLlm = 0;

  constructor(config: LoopControlConfig) {
    this.config = config;
    this.state = {
      currentRound: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      lastInputTokens: 0,
      lastOutputTokens: 0,
      totalToolCalls: 0,
      startTime: Date.now(),
    };
  }

  /**
   * 新一次 harness.run()：轮次与累计 token/工具计数归零（maxRounds / tokenBudget / timeout 按本次 run 计量）。
   */
  resetForNewRun(): void {
    this.finishRun();
    this.budget = this.config.sharedBudget ?? (this.config.tokenBudget
      ? new TokenBudgetTracker({totalBudget:this.config.tokenBudget}) : undefined);
    const timeout = this.config.timeout;
    if (timeout && timeout > 0 && Number.isFinite(timeout)) {
      const deadline = new AbortController();
      this.runSignal = this.config.signal
        ? AbortSignal.any([this.config.signal, deadline.signal]) : deadline.signal;
      const expires = Date.now() + timeout;
      const schedule = () => {
        const remaining = expires - Date.now();
        if (remaining <= 0) deadline.abort(new DOMException('Harness deadline expired', 'TimeoutError'));
        else this.deadlineTimer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
      };
      schedule();
    }
    this.state = {
      currentRound: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      lastInputTokens: 0,
      lastOutputTokens: 0,
      totalToolCalls: 0,
      startTime: Date.now(),
    };
    this.promptTokensStale = false;
    this.iterationsWithoutLlm = 0;
  }

  finishRun(): void {
    clearTimeout(this.deadlineTimer);
    this.deadlineTimer = undefined;
    this.runSignal = undefined;
  }

  abortReason(): 'timeout' | 'user_abort' {
    return this.runSignal?.aborted && !this.config.signal?.aborted ? 'timeout' : 'user_abort';
  }

  /**
   * 检查是否应该继续循环。
   * 返回 null 表示继续，返回 StopReason 表示应该停止。
   */
  shouldContinue(): StopReason | null {
    // 用户中断
    if (this.isAborted()) return this.abortReason();

    // 最大轮次
    if (this.state.currentRound >= this.config.maxRounds) {
      return 'max_rounds';
    }

    // Token 预算
    if (this.getRemainingTokenBudget() === 0) return 'token_budget';

    // 超时
    if (this.config.timeout) {
      const elapsed = Date.now() - this.state.startTime;
      if (elapsed >= this.config.timeout) {
        return 'timeout';
      }
    }

    return null;
  }

  /**
   * 推进一轮循环。
   */
  advanceRound(): void {
    this.state.currentRound++;
  }

  /**
   * 回退一轮（用于 LLM 重试时不计入轮次）。
   */
  rewindRound(): void {
    if (this.state.currentRound > 0) {
      this.state.currentRound--;
    }
  }

  /**
   * 记录 token 使用。
   */
  recordTokenUsage(inputTokens: number, outputTokens: number): void {
    this.state.totalInputTokens += inputTokens;
    this.state.totalOutputTokens += outputTokens;
    // 记录最后一轮的值（= 当前上下文窗口实际占用）
    this.state.lastInputTokens = inputTokens;
    this.state.lastOutputTokens = outputTokens;
    this.promptTokensStale = false;
    this.iterationsWithoutLlm = 0;
  }

  /** 压缩 / fork 改写了历史：上一次 API 的 prompt_tokens 已过期。 */
  markPromptTokensStale(): void {
    this.promptTokensStale = true;
  }

  /** 压缩判定用的 API prompt；历史刚被本地改写时返回 0，只看本地估算。 */
  getLiveApiPromptTokens(): number {
    return this.promptTokensStale ? 0 : this.state.lastInputTokens;
  }

  noteLoopIteration(): void {
    this.iterationsWithoutLlm++;
  }

  isStalled(): boolean {
    return this.iterationsWithoutLlm >= MAX_LOOP_ITERATIONS_WITHOUT_LLM;
  }

  /**
   * 记录工具调用。
   */
  recordToolCalls(count: number): void {
    this.state.totalToolCalls += count;
  }

  /**
   * 标记循环结束。
   */
  stop(reason: StopReason): void {
    this.state.stopReason = reason;
  }

  /**
   * 获取当前循环状态。
   */
  getState(): LoopState {
    // A child reports only its own calls. Keep lastInputTokens local for calibration.
    if (this.budget && !this.config.sharedBudget && this.budget.getTotalUsed() > 0) {
      return { ...this.state, ...this.budget.totals() };
    }
    return { ...this.state };
  }

  /**
   * 获取剩余 token 预算（如果设置了的话）。
   */
  getRemainingTokenBudget(): number | undefined {
    if (!this.config.tokenBudget) return this.budget?.getRemaining();
    const used = this.state.totalInputTokens + this.state.totalOutputTokens;
    return Math.max(0, Math.min(this.config.tokenBudget - used, this.budget?.getRemaining() ?? Infinity));
  }

  /**
   * 获取剩余轮次。
   */
  getRemainingRounds(): number {
    return Math.max(0, this.config.maxRounds - this.state.currentRound);
  }

  /**
   * 检查用户是否已中断（AbortSignal）。
   * 用于在工具执行期间实时检查中断状态。
   */
  isAborted(): boolean {
    return this.getAbortSignal()?.aborted ?? false;
  }

  getAbortSignal(): AbortSignal | undefined {
    return this.runSignal ?? this.config.signal;
  }
}
