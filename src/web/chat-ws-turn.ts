/**
 * chat-ws 一轮对话：拼 Harness、跑循环、推 step、落盘。
 * 本文件是 chat-ws 目录里唯一允许 `new Harness` 的模块。
 */

import { promises as fsPromises } from 'node:fs';
import path from 'path';
import { randomUUID } from 'node:crypto';
import { isSafeIntentMessageId } from '../harness/intent-checkpoint-store.js';
import type { WebSocket } from 'ws';
import { Harness } from '../harness/harness.js';
import { runWithContextWindow } from '../harness/context-window-tier.js';
import { buildTotalTokenUsageWithContext } from '../harness/context-usage-display.js';
import { evaluateIncompleteTaskStopHook } from '../harness/incomplete-task-stop-hook.js';
import { describeTaskStopNotice, joinStopNotice } from '../harness/task-stop-notice.js';
import type { HarnessConfig, StopReason } from '../harness/types.js';
import type { Orchestrator } from '../core/orchestrator.js';
import type { ToolExecutor } from '../tools/tool-executor.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import type { MCPManager } from '../mcp/mcp-manager.js';
import { resolveSessionHarnessToolContext } from '../session/session-tool-policy.js';
import {
  selectToolsForOffering,
  lazyToolOfferingLogEnabled,
  DEFERRED_TOOLS,
  buildAvailableDocToolsContext,
  isLazyOfferedTool,
} from '../tools/tool-offering-selector.js';
import { addSessionReferenceReads } from '../harness/session-workspace-store.js';
import { loadMemoryPrompt } from '../memory/file-memory/index.js';
import { resolveFileReferences } from './routes/upload.js';
import { shouldDisableRuntimeTools } from '../prompts/load-chat-prompt.js';
import { applyRuntimeModePrompt } from '../prompts/runtime-mode-prompt.js';
import { annotateContextForActiveAgent, applyAgentPrompt } from '../prompts/agent-prompt.js';
import { fenceSkillsUnderAgent, filterToolsByNames } from '../agents/agent-profile.js';
import { resolveActiveAgentForTurn } from './chat-ws-agent.js';
import {
  alignPromptWithAvailableTools,
  harnessOverlayToContextFields,
} from '../prompts/prompt-assembler.js';
import {
  getHarnessMaxRoundsFromEnv,
  getHarnessTimeoutMsFromEnv,
  getHarnessTokenBudget,
} from '../harness/token-budget-config.js';
import {
  readEnableSubAgentsFromMainConfig,
  readSkipPermissionChecksFromMainConfig,
} from '../config/main-config.js';
import { isSessionUnattended } from './chat-ws-confirm.js';
import {
  applyUseWindowsToolOffering,
  windowsDesktopUnattendedDenyRule,
} from '../tools/windows/windows-actions.js';
import { readVerificationExemptDirsFromMainConfig } from '../harness/verification-exempt-config.js';
import { resolveDefaultChatModelMeta, resolveDefaultSupportsVision } from './routes/config.js';
import { parseReasoningEffort, type ReasoningEffort } from '../llm/reasoning-effort.js';
import {
  buildUserMessageWithImages,
  persistInlineImages,
  persistUploadedImageFiles,
  buildSessionImageApiUrl,
  resolveSessionImageFile,
} from './images-cache.js';
import {
  detectFileBrowserOpen,
  looksLikeFileAnalysisIntent,
  tryDirectFileBrowserTurn,
} from './file-browser-direct.js';
import { getDefaultWorkDir } from '../cli/paths.js';
import { getSkillRegistry } from '../core/skill-registry.js';
import { setActiveAlsoRun, clearPendingNoteForRun } from '../session/pending-note.js';
import { resolveShellCollabActive } from '../session/shell-collab-store.js';
import { stopForegroundShellWorkForSession } from '../tools/session-shell-control.js';
import { extractDiffSource } from './tool-display-extract.js';
import { resolveToolCallInitialStatus } from './tool-trace-format.js';
import { capToolTraceDiffSource, resolveToolDiffForSession } from './session-tool-trace-diffs.js';
import { applyFirstPromptSessionTitle } from './session-title.js';
import { buildUserMessageDisplayFields } from './user-message-display.js';
import {
  captureIntentCheckpoint,
  readUiSessionMessages,
  trackIntentCheckpointCapture,
  waitForIntentCheckpointCapture,
} from '../harness/intent-checkpoint-capture.js';
import {
  beginIntentCheckpointTurn,
  finalizeIntentCheckpointTurn,
} from '../harness/intent-checkpoint-turn-snapshot.js';
import { flushStructuredSessionToDisk } from './session-structured-io.js';
import { isSessionImageApiUrl, stripReferencePathLinesForWorkspaceLock } from './chat-ws-helpers.js';
import {
  broadcastSessionUpdated,
  broadcastToSession,
  isWsSubscribedTo,
} from './chat-ws-broadcast.js';
import { createShellMandatoryConfirmHandler, createToolConfirmHandler } from './chat-ws-confirm.js';
import { broadcastAgentStep, createWebAgentSpawner } from './chat-ws-agents.js';
import { CHECK_AGENT_TOOL_NAME, TASK_TOOL_NAME } from '../harness/agents/task-tool.js';
import { rebindBgTaskPusher } from './chat-ws-bg-tasks.js';
import {
  appendMessages,
  broadcastHarnessState,
  ensureMemoryInitialized,
  getGlobalFileMemoryManager,
  getOrLoadCachedMessages,
  getPriorTrackedPaths,
  loadAssembledPrompt,
  saveStructuredMessages,
} from './chat-ws-persist.js';
import {
  clearRunningTurn,
  ensureRunningTurn,
  foldStepIntoRunningTurn,
  getRunningTurn,
  recordPersistedToolTraceDiff,
  toolArgsDetailPreview,
  toolResultStatusPreview,
} from './chat-ws-running-turn.js';
import {
  DEFAULT_WORK_DIR,
  MAIN_CONFIG_PATH,
  MEMORY_DIR,
  SESSIONS_DIR,
  getFileBrowserState,
  getSessionDeferredToolCalls,
  isSessionTombstoned,
  recordSessionDeferredToolCall,
  sessionAbortControllers,
  sessionAgentSpawners,
  setCachedMessages,
} from './chat-ws-runtime.js';

export interface ToolTraceBatchEntry {
  toolName: string;
  detail: string;
  status: string;
  toolCallId?: string;
  /** Harness 轮次。执行流按此切步，不能只挂在一条 agent 气泡上。 */
  iteration?: number;
  /** 供刷新后 UI 还原 diff 面板（不依赖 .structured.json 对齐） */
  diffSource?: string | null;
  /** 子 Agent 的工具轨迹 */
  agentId?: string;
  parentToolCallId?: string;
}

export function toSessionToolTrace(
  t: ToolTraceBatchEntry,
  agentMsgId: string,
): Parameters<typeof appendMessages>[0][number] {
  const entry: Parameters<typeof appendMessages>[0][number] = {
    role: 'tool_trace',
    parentId: agentMsgId,
    toolName: t.toolName,
    detail: t.detail,
    status: t.status,
    toolCallId: t.toolCallId,
  };
  if (typeof t.iteration === 'number' && Number.isFinite(t.iteration) && t.iteration > 0) {
    entry.iteration = Math.floor(t.iteration);
  }
  if (t.diffSource) entry.diffSource = t.diffSource;
  if (t.agentId) entry.agentId = t.agentId;
  if (t.parentToolCallId) entry.parentToolCallId = t.parentToolCallId;
  return entry;
}

export interface HandleChatMessageInput {
  ws: WebSocket;
  message: string;
  runSessionId: string;
  orchestrator: Orchestrator;
  toolRegistry: ToolRegistry;
  toolExecutor: ToolExecutor;
  mcpManager?: MCPManager;
  images?: string[];
  referencePaths?: string[];
  clientMessageId?: string | null;
  skipUserMessageAppend?: boolean;
  source?: 'implicit' | 'explicit';
  reasoningEffort?: ReasoningEffort;
  /** Harness 本轮的最终文本（出错时即错误描述），供定时任务回写失败原因。 */
  onFinalContent?: (content: string) => void;
  /** 循环停因和收尾原因，供会话状态和失败通知使用。 */
  onStopped?: (info: {
    stopReason?: StopReason;
    completionStatus?: string;
    completionReason?: string;
  }) => void;
  /** 定时任务：跳过收尾硬状态门禁。 */
  skipCompletionGate?: boolean;
}

/** 目录列举确定性回合结束：更新结构化缓存、持久化、推送 WS（无 LLM） */
async function finalizeDirectBrowserTurn(
  ws: WebSocket,
  opts: {
    userStructuredContent: string;
    assistantContent: string;
    toolTraceBatch: ToolTraceBatchEntry[];
    syntheticTool?: { toolName: string; toolDetail: string; success: boolean };
    sessionId: string;
  },
): Promise<void> {
  const sid = opts.sessionId;
  const cached = await getOrLoadCachedMessages(sid);
  const base = cached ? [...cached] : [];
  base.push({ role: 'user', content: opts.userStructuredContent });
  base.push({ role: 'assistant', content: opts.assistantContent });
  setCachedMessages(sid, base);
  saveStructuredMessages(base, sid);

  const agentMsgId = randomUUID();
  const entries: Parameters<typeof appendMessages>[0] = [];
  for (const t of opts.toolTraceBatch) {
    entries.push(toSessionToolTrace(t, agentMsgId));
  }
  entries.push({ role: 'agent', content: opts.assistantContent, id: agentMsgId });
  await appendMessages(entries, sid);
  broadcastSessionUpdated(
    'turn_complete',
    { sessionId: sid },
    isWsSubscribedTo(ws, sid) ? ws : undefined,
  );

  if (opts.syntheticTool) {
    broadcastToSession(sid, {
      type: 'step',
      step: {
        type: 'tool_call',
        toolName: opts.syntheticTool.toolName,
        toolArgs: opts.syntheticTool.toolDetail ? { path: opts.syntheticTool.toolDetail } : {},
      },
    });
    broadcastToSession(sid, {
      type: 'step',
      step: {
        type: 'tool_result',
        toolName: opts.syntheticTool.toolName,
        toolSuccess: opts.syntheticTool.success,
        toolOutput: opts.assistantContent.substring(0, 800),
      },
    });
  }

  broadcastToSession(sid, { type: 'stream_end' });
  broadcastToSession(sid, { type: 'response', content: opts.assistantContent });
  broadcastToSession(sid, {
    type: 'tokenUsage',
    inputTokens: 0,
    outputTokens: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
  });
  clearRunningTurn(sid);
}

/**
 * 处理聊天消息，执行 AI 对话并实时推送进度。
 * PC 端和移动端共用此函数。
 */
export async function handleChatMessage(input: HandleChatMessageInput): Promise<StopReason | undefined> {
  const {
    ws,
    message,
    orchestrator,
    toolRegistry,
    toolExecutor,
    mcpManager,
    runSessionId,
  } = input;
  const inlineImages = input.images ?? [];
  const referencePaths = input.referencePaths ?? [];
  const clientMessageId = input.clientMessageId ?? null;
  const reasoningEffort = parseReasoningEffort(input.reasoningEffort);
  const options = {
    skipUserMessageAppend: input.skipUserMessageAppend,
    source: input.source,
  };

  await rebindBgTaskPusher(runSessionId);
  const liveAdapter = orchestrator.getLLMAdapter();
  const llmAdapter = liveAdapter.snapshotForTurn?.() ?? liveAdapter;
  const pinnedModel = llmAdapter.getTurnModel?.();
  let toolDefs = toolRegistry.getDefinitions();

  const { text: resolvedMessage, filePaths, imageUrls } = resolveFileReferences(message);

  let harnessMessageText = resolvedMessage;
  const skillRegistry = getSkillRegistry();
  const skillResolved = await skillRegistry.resolveMessage(resolvedMessage);
  if (skillResolved) {
    harnessMessageText = skillResolved.augmentedText;
  }
  harnessMessageText = skillRegistry.applyCreationGuideIfNeeded(harnessMessageText, resolvedMessage);

  const supportsVision = pinnedModel?.supportsVision ?? await resolveDefaultSupportsVision(MAIN_CONFIG_PATH);

  const apiImageUrls = inlineImages.filter(isSessionImageApiUrl);
  const rawDataUrls = inlineImages.filter((img) => !isSessionImageApiUrl(img));
  const persistedInline = await persistInlineImages(rawDataUrls, runSessionId);
  const persistedFromApi = apiImageUrls.flatMap((apiUrl) => {
    const tail = apiUrl.split('/images/')[1];
    if (!tail) return [];
    const fileName = decodeURIComponent(tail);
    const abs = resolveSessionImageFile(runSessionId, fileName);
    if (!abs) return [];
    const ext = path.extname(abs).toLowerCase();
    return [{
      absolutePath: abs,
      mimeType: ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.png' ? 'image/png' : 'image/png',
    }];
  });
  const persistedUploads = await persistUploadedImageFiles(imageUrls, runSessionId);
  const allPersistedImages = [...persistedFromApi, ...persistedInline, ...persistedUploads];
  const imageAbsolutePaths = allPersistedImages.map((p) => p.absolutePath);
  const explicitReferencePaths = referencePaths
    .map((p) => p.trim())
    .filter(Boolean);
  const referenceReadPaths = [...explicitReferencePaths, ...imageAbsolutePaths];

  if (referenceReadPaths.length > 0) {
    await addSessionReferenceReads({
      sessionDir: SESSIONS_DIR,
      sessionId: runSessionId,
      paths: referenceReadPaths,
    });
  }

  const uiImageUrls = [
    ...apiImageUrls,
    ...persistedInline.map((p) => buildSessionImageApiUrl(runSessionId, p.absolutePath)),
    ...persistedUploads.map((p) => buildSessionImageApiUrl(runSessionId, p.absolutePath)),
  ];

  const visionDataUrls: string[] = [...rawDataUrls];
  if (supportsVision) {
    for (const img of [...persistedFromApi, ...persistedUploads]) {
      try {
        const imgData = await fsPromises.readFile(img.absolutePath);
        const ext = path.extname(img.absolutePath).toLowerCase().replace('.', '');
        const mimeType = ext === 'jpg' ? 'jpeg' : ext;
        visionDataUrls.push(`data:image/${mimeType};base64,${imgData.toString('base64')}`);
      } catch (err) {
        console.error('[chat-ws] 读取图片失败:', err);
      }
    }
  }

  const { content: userMessageContent, harnessUserMessage: builtHarnessUserMessage } =
    buildUserMessageWithImages({
      userText: harnessMessageText,
      filePaths,
      imageAbsolutePaths,
      imageDataUrls: supportsVision ? visionDataUrls : [],
      supportsVision,
    });

  let harnessUserMessage = builtHarnessUserMessage;

  const fbs = getFileBrowserState(runSessionId);
  const opensBrowser = detectFileBrowserOpen(message);
  if (opensBrowser) {
    fbs.active = true;
    fbs.lastBrowsedPath = null;
  }

  await ensureMemoryInitialized();

  const existingMessages = await getOrLoadCachedMessages(runSessionId);

  const userMsgId = isSafeIntentMessageId(clientMessageId) ? clientMessageId : randomUUID();
  const userSentAt = Date.now();
  const skipUserAppend = options.skipUserMessageAppend ?? false;
  if (!skipUserAppend) {
    const display = buildUserMessageDisplayFields(
      message,
      explicitReferencePaths,
    );
    const userPersisted = await appendMessages(
      [{
        role: 'user',
        content: display.content,
        id: userMsgId,
        sentAt: userSentAt,
        ...(display.shellCommand ? { shellCommand: display.shellCommand } : {}),
        ...(display.openCommand ? { openCommand: display.openCommand } : {}),
        ...(display.skills ? { skills: display.skills } : {}),
        ...(display.referencePaths ? { referencePaths: display.referencePaths } : {}),
        ...(uiImageUrls.length > 0 ? { images: uiImageUrls } : {}),
      }],
      runSessionId,
    );
    if (userPersisted) {
      const autoTitle = await applyFirstPromptSessionTitle(runSessionId, display.content || message);
      broadcastSessionUpdated(
        'user_message',
        autoTitle ? { sessionId: runSessionId, title: autoTitle } : { sessionId: runSessionId },
        ws,
      );
      broadcastToSession(runSessionId, {
        type: 'user_message_appended',
        sessionId: runSessionId,
        message: {
          role: 'user',
          id: userMsgId,
          content: display.content,
          sentAt: userSentAt,
          ...(display.shellCommand ? { shellCommand: display.shellCommand } : {}),
          ...(display.openCommand ? { openCommand: display.openCommand } : {}),
          ...(display.skills ? { skills: display.skills } : {}),
          ...(display.referencePaths ? { referencePaths: display.referencePaths } : {}),
          ...(uiImageUrls.length > 0 ? { images: uiImageUrls } : {}),
        },
      });
    }
  }

  const resolvedForDirect =
    typeof userMessageContent === 'string' ? userMessageContent : resolvedMessage;

  const shellCollabActiveForTurn = await resolveShellCollabActive(runSessionId, SESSIONS_DIR);
  if (!shellCollabActiveForTurn) {
    const direct = await tryDirectFileBrowserTurn({
      toolExecutor,
      resolvedText: resolvedForDirect,
      opensBrowser,
      lastBrowsedPath: fbs.lastBrowsedPath,
      platform: process.platform,
      hasImages: inlineImages.length > 0 || imageUrls.length > 0 || imageAbsolutePaths.length > 0,
      active: fbs.active,
    });

    if (direct.handled && direct.variant === 'deterministic') {
      fbs.lastBrowsedPath = direct.newLastBrowsedPath;
      console.log(`[chat-ws] file-browser-direct ${direct.toolName} ok=${direct.success}`);
      await finalizeDirectBrowserTurn(ws, {
        userStructuredContent: harnessUserMessage,
        assistantContent: direct.assistantMarkdown,
        toolTraceBatch: [
          {
            toolName: direct.toolName,
            detail: direct.toolDetail,
            status: direct.success ? 'success' : 'error',
          },
        ],
        syntheticTool: {
          toolName: direct.toolName,
          toolDetail: direct.toolDetail,
          success: direct.success,
        },
        sessionId: runSessionId,
      });
      return 'model_done';
    }

    if (direct.handled && direct.variant === 'harness_augment') {
      fbs.lastBrowsedPath = direct.newLastBrowsedPath;
      harnessUserMessage = direct.augmentedUserText;
      console.log('[chat-ws] file-browser-direct harness_augment (browse_directory output injected)');
    }
  }

  if (
    fbs.lastBrowsedPath
    && typeof harnessUserMessage === 'string'
    && looksLikeFileAnalysisIntent(message)
  ) {
    // 中文说明：提示模型把用户给出的相对文件名解析到最近浏览目录。
    harnessUserMessage += `\n\nServer context: the most recently listed directory is \`${fbs.lastBrowsedPath}\`. If the user gives only a file name, resolve it against that directory before calling parse_document, parse_pptx_deep, or open_file.`;
  }

  const abortController = new AbortController();
  sessionAbortControllers.set(runSessionId, abortController);

  const skipPermissionChecks = await readSkipPermissionChecksFromMainConfig(MAIN_CONFIG_PATH);
  const enableSubAgents = await readEnableSubAgentsFromMainConfig(MAIN_CONFIG_PATH);
  const verificationExemptDirs = await readVerificationExemptDirsFromMainConfig(MAIN_CONFIG_PATH);
  const modelMeta = pinnedModel ?? await resolveDefaultChatModelMeta(MAIN_CONFIG_PATH);
  const usedModel = typeof modelMeta?.modelName === 'string' ? modelMeta.modelName.trim() : '';

  const workspaceMessage = stripReferencePathLinesForWorkspaceLock(message, explicitReferencePaths);
  const sessionToolCtx = await resolveSessionHarnessToolContext({
    sessionDir: SESSIONS_DIR,
    sessionId: runSessionId,
    userMessage: workspaceMessage,
    defaultWorkDir: getDefaultWorkDir(),
    defaultToolExecutor: toolExecutor,
    defaultToolRegistry: toolRegistry,
    fileParser: orchestrator.getFileParser(),
    llmAdapter,
    mcpManager,
  });
  toolDefs = sessionToolCtx.toolDefs;
  const runtimeToolsDisabled = shouldDisableRuntimeTools();
  const unattended = isSessionUnattended(runSessionId);
  toolDefs = await applyUseWindowsToolOffering(toolDefs, MAIN_CONFIG_PATH, { unattended });
  const activeUserAgent = runtimeToolsDisabled ? null : await resolveActiveAgentForTurn(runSessionId);
  if (activeUserAgent) {
    toolDefs = filterToolsByNames(toolDefs, activeUserAgent.tools);
  }
  const agentTaskEnabled = enableSubAgents
    && !runtimeToolsDisabled
    && sessionToolCtx.enableAgentTask
    && (!activeUserAgent || activeUserAgent.tools.includes('task'));
  const promptToolNames = runtimeToolsDisabled
    ? []
    : [
        ...toolDefs.map((tool) => tool.name),
        ...(agentTaskEnabled ? [TASK_TOOL_NAME, CHECK_AGENT_TOOL_NAME, 'agent_team'] : []),
      ];
  const effectiveWorkspace = sessionToolCtx.effectiveWorkspaceRoot;
  const runToolExecutor = sessionToolCtx.toolExecutor;
  trackIntentCheckpointCapture(runSessionId, (async () => {
    try {
      const priorTracked = await getPriorTrackedPaths(runSessionId);
      const uiMessages = await readUiSessionMessages(SESSIONS_DIR, runSessionId);
      const structuredBase = existingMessages ? [...existingMessages] : [];
      structuredBase.push({
        role: 'user',
        content: Array.isArray(userMessageContent) ? userMessageContent : harnessUserMessage,
      });
      const userUi = uiMessages.find((m) => m.id === userMsgId);
      await captureIntentCheckpoint({
        protectExternalEdits: true,
        sessionDir: SESSIONS_DIR,
        sessionId: runSessionId,
        messageId: userMsgId,
        userMessageTime: userUi?.sentAt ?? Date.now(),
        workspaceRoot: effectiveWorkspace,
        workspaceState: sessionToolCtx.workspace.state,
        structuredMessages: structuredBase,
        uiMessages,
        priorTrackedPaths: priorTracked,
      });
      broadcastToSession(runSessionId, {
        type: 'checkpoint_captured',
        sessionId: runSessionId,
        messageId: userMsgId,
      });
      broadcastHarnessState(runSessionId);
    } catch (err) {
      console.error('[chat-ws] intent checkpoint capture failed:', err);
      broadcastToSession(runSessionId, {
        type: 'checkpoint_capture_failed',
        sessionId: runSessionId,
        messageId: userMsgId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })());
  const assembled = await loadAssembledPrompt(effectiveWorkspace);
  const harnessDynamic = harnessOverlayToContextFields(assembled);

  const offeringResult = activeUserAgent
    ? { tools: toolDefs, activated: new Set<string>(), reasons: [] as string[] }
    : selectToolsForOffering(toolDefs, {
        userMessage: harnessMessageText,
        uploadedFilePaths: filePaths,
        explicitReferencePaths,
        sessionRecentToolCalls: getSessionDeferredToolCalls(runSessionId),
        lastBrowsedPath: getFileBrowserState(runSessionId).lastBrowsedPath ?? undefined,
        shellCollabActive: sessionToolCtx.shellCollabActive,
        hasInlineVisionImages: imageUrls.length > 0 || inlineImages.length > 0,
      });
  toolDefs = offeringResult.tools;
  if (lazyToolOfferingLogEnabled() && offeringResult.reasons.length > 0) {
    console.log(`[lazy-tools] session=${runSessionId.slice(0, 8)} reasons=${offeringResult.reasons.join(',')}`);
  }

  const toolAlignedAssembled = alignPromptWithAvailableTools(
    assembled,
    promptToolNames,
  );
  const modeAssembled = applyRuntimeModePrompt(toolAlignedAssembled, {
    toolsDisabled: runtimeToolsDisabled,
    shellCollabActive: sessionToolCtx.shellCollabActive,
  });
  const effectiveAssembled = applyAgentPrompt(modeAssembled, activeUserAgent);
  if (activeUserAgent && harnessDynamic.userContext) {
    harnessDynamic.userContext = annotateContextForActiveAgent(harnessDynamic.userContext);
  }
  if (activeUserAgent && typeof harnessUserMessage === 'string') {
    harnessUserMessage = fenceSkillsUnderAgent(harnessUserMessage, activeUserAgent.name);
  }
  const mcpRuntimeContext = sessionToolCtx.mcpRuntimeContext;
  const docToolsContext = sessionToolCtx.shellCollabActive || runtimeToolsDisabled
    ? {}
    : buildAvailableDocToolsContext(
        [...offeringResult.activated].filter((n) => DEFERRED_TOOLS.has(n)),
      );
  const mergedSystemContext = { ...docToolsContext, ...mcpRuntimeContext };
  const runNoteId = getRunningTurn(runSessionId)?.runId;
  if (runNoteId != null) {
    setActiveAlsoRun(runSessionId, runNoteId);
  }
  if (sessionToolCtx.workspace.detection.changed) {
    broadcastToSession(runSessionId, {
      type: 'workspace_updated',
      sessionId: runSessionId,
      workspaceRoot: effectiveWorkspace,
      defaultWorkDir: DEFAULT_WORK_DIR,
    });
  }

  const harnessConfig: HarnessConfig = {
    skillContext: sessionToolCtx.skillContext,
    context: {
      systemPrompt: effectiveAssembled.systemPrompt,
      tools: runtimeToolsDisabled ? [] : toolDefs,
      memoryPrompt: sessionToolCtx.shellCollabActive && !runtimeToolsDisabled
        ? undefined
        : await loadMemoryPrompt(
            { memoryDir: MEMORY_DIR },
            { readOnly: runtimeToolsDisabled, workspaceRoot: effectiveWorkspace,
              canRemember: toolDefs.some(t => t.name === 'remember_project') },
          ) ?? undefined,
      ...harnessDynamic,
      ...(Object.keys(mergedSystemContext).length > 0 ? { systemContext: mergedSystemContext } : {}),
    },
    loop: {
      maxRounds: getHarnessMaxRoundsFromEnv(),
      timeout: getHarnessTimeoutMsFromEnv(),
      tokenBudget: getHarnessTokenBudget(),
      maxContextTokens: modelMeta?.maxContextTokens,
      compactionCap: modelMeta?.compactionCap,
      maxOutputTokens: modelMeta?.maxOutputTokens,
      signal: abortController.signal,
    },
    permissions: [
      { pattern: 'fs_operation', permission: 'confirm', reason: 'File system operations require confirmation' },
      ...(unattended ? [windowsDesktopUnattendedDenyRule()] : []),
    ],
    skipPermissionChecks: !unattended && skipPermissionChecks,
    compactionThreshold: 40,
    compactionKeepRecent: 10,
    compactionEnableLLMSummary: true,
    memoryDir: MEMORY_DIR,
    fileMemoryManager: sessionToolCtx.shellCollabActive
      ? undefined
      : getGlobalFileMemoryManager() ?? undefined,
    sessionDir: SESSIONS_DIR,
    sessionId: runSessionId,
    workspaceRoot: effectiveWorkspace,
    verificationExemptDirs,
    shellCollabActive: runtimeToolsDisabled ? false : sessionToolCtx.shellCollabActive,
    onShellMandatoryConfirm: createShellMandatoryConfirmHandler(runSessionId),
    onConfirm: createToolConfirmHandler(runSessionId),
    skipCompletionGate: input.skipCompletionGate === true,
  };

  // 若上一轮仍有后台子 Agent 在跑，复用同一个 spawner，让它们跨轮存活。
  const priorSpawner = sessionAgentSpawners.get(runSessionId);
  const agentSpawner = agentTaskEnabled
    ? createWebAgentSpawner({
        sessionId: runSessionId,
        messageId: userMsgId,
        llmAdapter,
        reasoningEffort,
        harnessFactory: (config, executor) => new Harness(config, executor),
      }, priorSpawner)
    : undefined;
  if (agentSpawner) {
    harnessConfig.agentSpawner = agentSpawner;
    sessionAgentSpawners.set(runSessionId, agentSpawner);
  }

  const harness = new Harness(harnessConfig, runToolExecutor);

  harness.getStopHookManager().register(async (messages, lastContent) =>
    evaluateIncompleteTaskStopHook(messages, lastContent),
  );

  const toolTraceBatch: ToolTraceBatchEntry[] = [];

  ensureRunningTurn(runSessionId);

  beginIntentCheckpointTurn(runSessionId, userMsgId, effectiveWorkspace);

  const pulseTimer = setInterval(() => {
    broadcastToSession(runSessionId, { type: 'pulse', ts: Date.now() });
  }, 10_000);

  let stopReason: StopReason | undefined;
  try {
    const result = await harness.run(
      harnessUserMessage,
      (msgs, opts) => llmAdapter.chat(msgs, {
        usageSource: 'chat',
        ...opts,
        signal: opts.signal ?? abortController.signal,
        sessionId: runSessionId,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      }),
      (event) => {
        foldStepIntoRunningTurn(runSessionId, event);

        if (event.agentId) {
          broadcastAgentStep(runSessionId, event);
        } else {
          broadcastToSession(runSessionId, { type: 'step', step: event });

          if (event.type === 'stream_retry_discard') {
            broadcastToSession(runSessionId, { type: 'stream_retry_discard' });
          }
          if (event.type === 'stream_delta' && event.delta) {
            broadcastToSession(runSessionId, { type: 'stream', delta: event.delta });
          }
          if (event.type === 'reasoning_stream_delta' && event.delta) {
            broadcastToSession(runSessionId, { type: 'reasoning_stream', delta: event.delta });
          }

          if (event.type === 'tool_output' && event.content) {
            broadcastToSession(runSessionId, {
              type: 'tool_output',
              toolCallId: event.toolCallId || '',
              toolName: event.toolName,
              content: event.content,
            });
          }
        }

        if (event.type === 'tool_call' && event.toolName) {
          const detail = toolArgsDetailPreview(event.toolName, event.toolArgs);
          const callStatus = resolveToolCallInitialStatus(event.toolName, event.toolArgs);
          toolTraceBatch.push({
            toolName: event.toolName,
            detail: detail || '',
            status: callStatus,
            toolCallId: typeof event.toolCallId === 'string' ? event.toolCallId : '',
            iteration: typeof event.iteration === 'number' && event.iteration > 0
              ? Math.floor(event.iteration)
              : undefined,
            diffSource: capToolTraceDiffSource(extractDiffSource(
              String(event.toolName),
              undefined,
              event.toolArgs as Record<string, unknown> | undefined,
            )),
            ...(event.agentId ? { agentId: event.agentId, parentToolCallId: event.parentToolCallId } : {}),
          });
          const argsPreview = event.toolArgs ? JSON.stringify(event.toolArgs) : '';
          const truncated = argsPreview.length > 100 ? argsPreview.substring(0, 100) + '…' : argsPreview;
          console.log(`[step] [call] ${event.toolName}(${truncated})`);
        } else if (event.type === 'tool_result' && event.toolName) {
          const resultStatus = toolResultStatusPreview(
            event.toolName,
            event.toolSuccess,
            event.toolOutcome,
            event.toolOutput,
          );
          for (let i = toolTraceBatch.length - 1; i >= 0; i--) {
            const row = toolTraceBatch[i];
            const idMatch = typeof event.toolCallId === 'string'
              && event.toolCallId
              && row.toolCallId === event.toolCallId;
            if (idMatch
              || (!event.toolCallId
                && row.toolName === event.toolName
                && (row.status === 'pending' || row.status === 'background'))) {
              toolTraceBatch[i].status = resultStatus;
              const fromOutput = extractDiffSource(
                String(event.toolName),
                typeof event.toolOutput === 'string' ? event.toolOutput : undefined,
                event.toolArgs as Record<string, unknown> | undefined,
              );
              if (fromOutput) {
                const capped = capToolTraceDiffSource(fromOutput);
                toolTraceBatch[i].diffSource = capped;
                recordPersistedToolTraceDiff(runSessionId, toolTraceBatch[i].toolCallId, capped);
              }
              break;
            }
          }
          const icon = resultStatus === 'error' ? '[err]' : resultStatus === 'background' ? '[bg]' : '[ok]';
          const preview = event.toolOutput ? event.toolOutput.substring(0, 150) : (event.toolError || '');
          console.log(`[step] ${icon} ${event.toolName} → ${preview.substring(0, 150)}`);

          if (event.toolSuccess && isLazyOfferedTool(String(event.toolName))) {
            recordSessionDeferredToolCall(runSessionId, String(event.toolName));
          }
        }
      },
      existingMessages,
      (msgs, callback, opts) => llmAdapter.stream(msgs, callback, {
        usageSource: 'chat',
        ...opts,
        signal: opts.signal ?? abortController.signal,
        sessionId: runSessionId,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      }),
      Array.isArray(userMessageContent) ? userMessageContent : undefined,
    );

    if (sessionAbortControllers.get(runSessionId) === abortController) {
      sessionAbortControllers.delete(runSessionId);
    }

    let turnAgentMsgId: string | undefined;
    const visibleContent = joinStopNotice(
      result.content,
      describeTaskStopNotice({
        stopReason: result.loopState.stopReason,
        completionStatus: result.completionStatus,
        completionReason: result.completionReason,
      }),
    );
    if (!isSessionTombstoned(runSessionId)) {
      setCachedMessages(runSessionId, result.messages);
      await flushStructuredSessionToDisk(SESSIONS_DIR, runSessionId, result.messages);
      saveStructuredMessages(result.messages, runSessionId);

      const agentMsgId = randomUUID();
      const sessionEntries: any[] = [];

      for (const trace of toolTraceBatch) {
        if (trace.toolName !== 'write_file' || trace.diffSource || !trace.toolCallId || !trace.detail) {
          continue;
        }
        const synthesized = await resolveToolDiffForSession({
          sessionsDir: SESSIONS_DIR,
          sessionId: runSessionId,
          defaultWorkDir: getDefaultWorkDir(),
          toolCallId: trace.toolCallId,
          relPath: trace.detail,
          toolName: 'write_file',
        });
        if (!synthesized) continue;
        const capped = capToolTraceDiffSource(synthesized);
        trace.diffSource = capped;
        recordPersistedToolTraceDiff(runSessionId, trace.toolCallId, capped);
      }

      for (const trace of toolTraceBatch) {
        sessionEntries.push(toSessionToolTrace(trace, agentMsgId));
      }

      const turnTokenUsage = {
        inputTokens: result.loopState.totalInputTokens,
        outputTokens: result.loopState.totalOutputTokens,
      };
      const agentViews = agentSpawner?.listViews() ?? [];
      const agentBubble = {
        role: 'agent' as const,
        id: agentMsgId,
        turnTokenUsage,
        ...(usedModel ? { usedModel } : {}),
        ...(agentViews.length > 0
          ? {
              agentTokenUsage: {
                tokens: agentViews.reduce((sum, v) => sum + v.tokens, 0),
                agents: agentViews.length,
              },
            }
          : {}),
      };

      if (visibleContent) {
        sessionEntries.push({ ...agentBubble, content: visibleContent });
        turnAgentMsgId = agentMsgId;
      } else if (toolTraceBatch.length > 0) {
        sessionEntries.push({
          ...agentBubble,
          content: '（本轮仅有工具调用，无文字回复）',
        });
        turnAgentMsgId = agentMsgId;
      }

      if (sessionEntries.length > 0) {
        const persisted = await appendMessages(sessionEntries, runSessionId);
        if (persisted) {
          broadcastSessionUpdated(
            'turn_complete',
            { sessionId: runSessionId },
            isWsSubscribedTo(ws, runSessionId) ? ws : undefined,
          );
        }
      }
    }

    broadcastToSession(runSessionId, { type: 'stream_end' });

    const extractionNotices = harness.flushExtractionNotices();
    if (extractionNotices.length > 0) {
      broadcastToSession(runSessionId, { type: 'memory_notice', notices: extractionNotices });
    }

    if (visibleContent) {
      broadcastToSession(runSessionId, { type: 'response', content: visibleContent });
    }
    if (result.loopState.stopReason === 'user_abort') {
      broadcastToSession(runSessionId, { type: 'info', message: '任务已被用户中断' });
    } else if (result.loopState.totalToolCalls > 0) {
      broadcastToSession(runSessionId, { type: 'info', message: `共调用 ${result.loopState.totalToolCalls} 次工具` });
    }
    broadcastToSession(runSessionId, {
      type: 'tokenUsage',
      ...runWithContextWindow(modelMeta?.maxContextTokens, modelMeta?.compactionCap, () =>
        buildTotalTokenUsageWithContext(result.messages, harnessConfig.context.tools ?? [], {
          lastInputTokens: result.loopState.lastInputTokens,
          lastOutputTokens: result.loopState.lastOutputTokens,
        })),
      totalInputTokens: result.loopState.totalInputTokens,
      totalOutputTokens: result.loopState.totalOutputTokens,
      ...(turnAgentMsgId ? { messageId: turnAgentMsgId } : {}),
      ...(usedModel ? { usedModel } : {}),
    });
    stopReason = result.loopState.stopReason;
    input.onStopped?.({
      stopReason: result.loopState.stopReason,
      completionStatus: result.completionStatus,
      completionReason: result.completionReason,
    });
    input.onFinalContent?.(result.content);
  } finally {
    clearInterval(pulseTimer);
    if (agentSpawner) {
      agentSpawner.stopAll();
      // 仍然后台子 Agent 在跑（或结果未注入）时保留 spawner，让它们跨轮存活；否则摘掉。
      if (!agentSpawner.hasBackgroundWork()
        && sessionAgentSpawners.get(runSessionId) === agentSpawner) {
        sessionAgentSpawners.delete(runSessionId);
      }
    }
    if (!isSessionTombstoned(runSessionId)) {
      try {
        await waitForIntentCheckpointCapture(runSessionId);
        await finalizeIntentCheckpointTurn(SESSIONS_DIR, runSessionId, userMsgId);
      } catch (turnSnapErr) {
        console.error('[chat-ws] intent checkpoint turn snapshot finalize failed:', turnSnapErr);
      }
    }
    if (sessionAbortControllers.get(runSessionId) === abortController) {
      sessionAbortControllers.delete(runSessionId);
    }
    if (abortController.signal.aborted) {
      try { stopForegroundShellWorkForSession(runSessionId, 'turn abort'); } catch { /* ignore */ }
    }
    if (runNoteId != null) clearPendingNoteForRun(runSessionId, runNoteId);
    clearRunningTurn(runSessionId);
  }
  return stopReason;
}
