import type { UnifiedMessage, LLMAdapterInterface } from '../llm/types.js';
import type { TaskStateSnapshot, RepoContextSnapshot } from '../types/runtime-snapshot.js';
import type { MemoryTelemetry } from '../memory/file-memory/memory-telemetry.js';
import { writeFileAtomic } from '../memory/file-memory/atomic-write.js';
import { shouldUpdateSessionMemory, setupSessionMemoryFile, buildSessionMemoryUpdatePrompt,
  validateSessionMemoryContent, readPackageJsonTestFacts, buildRuntimeEvidenceSection,
  mergeRuntimeEvidenceIntoNotes, buildTestStackContradictionWarning, SESSION_MEMORY_TEMPLATE,
} from '../memory/file-memory/session-memory.js';
import { countToolCallsSince, hasToolCallsInLastAssistantTurn, selectMemoryTextWithCoverage } from './memory-conversation.js';
import { isSessionContextWriteStale } from './session-context-write-gate.js';
import { readNotesVersion, stampNotes } from './notes-coverage.js';
import type { SessionMemoryRuntime } from './session-memory-runtime.js';

/** 会话记忆 LLM 最大输出 token */
const SESSION_MEMORY_LLM_MAX_TOKENS = 4096;
/** 会话记忆净化前缀消息数 */
const SESSION_MEMORY_SANITIZED_PREFIX_LIMIT = 50;
/** 会话记忆 LLM 前：净化前缀总字符下限（非 force） */
const SESSION_MEMORY_PREFIX_MIN_CHARS = 320;
/** 校验失败后重试时附带上一轮草稿的最大字符（避免撑爆上下文） */
const SESSION_MEMORY_RETRY_PREVIEW_CHARS = 8000;
/** 会话记忆校验失败后指数退避基础/上限（毫秒） */
const SESSION_MEMORY_BACKOFF_BASE_MS = 20_000;
const SESSION_MEMORY_BACKOFF_MAX_MS = 300_000;

export async function updateSessionNotes(
  runtime: SessionMemoryRuntime, adapter: LLMAdapterInterface | null, workspaceRoot: string, telemetry: MemoryTelemetry,
  messages: UnifiedMessage[], currentTokenCount: number, force: boolean,
  runtimeSnapshots?: { task: TaskStateSnapshot; repo: RepoContextSnapshot },
): Promise<void> {
  if (!adapter) return;
  const epoch = runtime.epoch;
  if (isSessionContextWriteStale(runtime.id, epoch)) return;
  if (currentTokenCount < runtime.notes.tokensAtLastExtraction) {
    runtime.notes.tokensAtLastExtraction = 0;
    runtime.notes.lastProcessedIndex = 0;
  }

  const toolCallsSince = countToolCallsSince(messages, runtime.notes.lastProcessedIndex);
  const hasToolCalls = hasToolCallsInLastAssistantTurn(messages);

  if (!shouldUpdateSessionMemory(
    runtime.notes,
    currentTokenCount,
    toolCallsSince,
    hasToolCalls,
    force,
  )) {
    return;
  }

  if (Date.now() < runtime.retryAfter) {
    console.debug('[harness-memory] 会话记忆退避中，跳过 LLM 更新');
    return;
  }

  const prePrefix = selectMemoryTextWithCoverage(messages, 18_000);
  const preChars = prePrefix.messages.reduce(
    (acc, m) => acc + (typeof m.content === 'string' ? m.content.length : 0),
    0,
  );
  if (!force && preChars < SESSION_MEMORY_PREFIX_MIN_CHARS) {
    console.debug(
      `[harness-memory] 会话记忆预检：净化前缀过短 (${preChars} < ${SESSION_MEMORY_PREFIX_MIN_CHARS})，跳过`,
    );
    return;
  }

  runtime.notes.extractionInProgress = true;
  try {
    const raw = await setupSessionMemoryFile(runtime.notes);
    const version = readNotesVersion(raw, workspaceRoot, messages);
    const currentNotes = version?.body ?? SESSION_MEMORY_TEMPLATE;
    const prompt = buildSessionMemoryUpdatePrompt(currentNotes, runtime.notes.notesPath);

    // 使用 LLM 更新会话笔记（清理 toolCalls；reasoningContent 由 finalizeMessagesForApi 剥离）
    const delta = version?.covered ? selectMemoryTextWithCoverage(messages.slice(version.covered), 18_000) : prePrefix;
    const sanitizedPrefix = delta.messages.slice(-SESSION_MEMORY_SANITIZED_PREFIX_LIMIT);
    // Selected excerpts are useful notes, but cannot stand in for an unseen part of the transcript.
    const covered = delta.complete && sanitizedPrefix.length === delta.messages.length
      ? messages : messages.slice(0, version?.covered ?? 0);
    if (!sanitizedPrefix.length && !force) return;
    const baseChatMessages: UnifiedMessage[] = [
      ...sanitizedPrefix,
      { role: 'user', content: prompt },
    ];

    let response = await adapter.chat(baseChatMessages, {
      maxTokens: SESSION_MEMORY_LLM_MAX_TOKENS,
      temperature: 0,
      usageSource: 'memory_extract',
    });

    let sessionRetried = false;
    let validation = response.content
      ? validateSessionMemoryContent(response.content)
      : { valid: false as const, reason: 'empty LLM response' };

    if (!validation.valid && response.content) {
      const preview =
        response.content.length > SESSION_MEMORY_RETRY_PREVIEW_CHARS
          ? `${response.content.slice(0, SESSION_MEMORY_RETRY_PREVIEW_CHARS)}\n\n…(truncated)`
          : response.content;
      const missingHint = validation.missingSections?.length
        ? `Include EVERY missing section header exactly as in the template. Missing or incomplete: ${validation.missingSections.slice(0, 12).join('; ')}. `
        : '';
      const retryUser = `${missingHint}Your previous draft failed: ${validation.reason}. Output the COMPLETE session notes markdown again with all 11 section headers (# Session Title … # Worklog) plus # Runtime Evidence (auto).`;
      response = await adapter.chat(
        [
          ...baseChatMessages,
          { role: 'assistant', content: preview },
          { role: 'user', content: retryUser },
        ],
        { maxTokens: SESSION_MEMORY_LLM_MAX_TOKENS, temperature: 0, usageSource: 'memory_extract' },
      );
      sessionRetried = true;
      validation = response.content
        ? validateSessionMemoryContent(response.content)
        : { valid: false as const, reason: 'empty LLM response' };
    }

    // v3 改进：写入前验证响应格式
    if (response.content) {
      if (validation.valid) {
        const pkg = await readPackageJsonTestFacts(workspaceRoot);
        const runtimeInput = runtimeSnapshots
          ? { task: runtimeSnapshots.task, repo: runtimeSnapshots.repo }
          : {
              task: {
                goal: '',
                intent: 'question',
                phase: 'intent',
                filesRead: [],
                filesChanged: [],
                commandsRun: [],
              },
              repo: {
                filesRead: [],
                filesChanged: [],
                commandsRun: [],
                testCommands: [],
                recentDiagnostics: [],
              },
            };
        let evidenceMd = buildRuntimeEvidenceSection(runtimeInput, pkg);
        const warn = buildTestStackContradictionWarning(response.content, pkg);
        if (warn) {
          evidenceMd += `\n\n${warn}`;
        }
        const finalNotes = stampNotes(mergeRuntimeEvidenceIntoNotes(response.content, evidenceMd), workspaceRoot, covered);
        if (isSessionContextWriteStale(runtime.id, epoch)) {
          console.debug('[harness-memory] 会话记忆更新已作废 — 消息已删除');
          return;
        }
        await writeFileAtomic(runtime.notes.notesPath, finalNotes, 'utf-8',
          () => !isSessionContextWriteStale(runtime.id, epoch));
        // 只有写盘成功才推进游标；失败时靠 backoff 节流，之后仍会重新覆盖这段消息。
        runtime.notes.tokensAtLastExtraction = currentTokenCount;
        runtime.notes.lastProcessedIndex = messages.length;
        await telemetry.logSessionMemory({
          wrote: true,
          evidenceAnchored: !!pkg,
          contradictionWarning: !!warn,
          retried: sessionRetried,
        }).catch((e) => console.debug('[harness-memory] 记忆后台副作用失败:', e instanceof Error ? e.message : e));
        runtime.notesFailures = 0;
        runtime.retryAfter = 0;
        console.debug('[harness-memory] 会话记忆已更新');
      } else {
        runtime.notesFailures = Math.min(runtime.notesFailures + 1, 8);
        const backoff = Math.min(
          SESSION_MEMORY_BACKOFF_MAX_MS,
          SESSION_MEMORY_BACKOFF_BASE_MS * 2 ** (runtime.notesFailures - 1),
        );
        runtime.retryAfter = Date.now() + backoff;
        await telemetry.logSessionMemory({
          wrote: false,
          rejectReason: validation.reason,
          evidenceAnchored: false,
          contradictionWarning: false,
          retried: sessionRetried,
        }).catch((e) => console.debug('[harness-memory] 记忆后台副作用失败:', e instanceof Error ? e.message : e));
        console.debug(
          `[harness-memory] 会话记忆更新被拒绝 — ${validation.reason}` +
          (validation.missingSections ? ` (缺失: ${validation.missingSections.join(', ')})` : ''),
        );
      }
    } else {
      runtime.notesFailures = Math.min(runtime.notesFailures + 1, 8);
      const backoff = Math.min(
        SESSION_MEMORY_BACKOFF_MAX_MS,
        SESSION_MEMORY_BACKOFF_BASE_MS * 2 ** (runtime.notesFailures - 1),
      );
      runtime.retryAfter = Date.now() + backoff;
      await telemetry.logSessionMemory({
        wrote: false,
        rejectReason: 'empty LLM response',
        evidenceAnchored: false,
        contradictionWarning: false,
        retried: sessionRetried,
      }).catch((e) => console.debug('[harness-memory] 记忆后台副作用失败:', e instanceof Error ? e.message : e));
    }
  } catch (err) {
    console.debug('[harness-memory] session memory update failed:', err instanceof Error ? err.message : err);
  } finally {
    runtime.notes.extractionInProgress = false;
  }
}
