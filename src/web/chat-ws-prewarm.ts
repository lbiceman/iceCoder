/**
 * Web 聊天运行时预热：WS 连接后异步加载，避免首条用户消息承担冷启动。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { AssembledPrompt } from '../prompts/types.js';
import { chatPromptPath, loadAssembledChatPrompt } from '../prompts/load-chat-prompt.js';
import { projectInstructionsFingerprint } from '../prompts/project-instructions.js';
import { userRulesFingerprint } from '../prompts/user-rules-store.js';
import { getDefaultWorkDir } from '../cli/paths.js';

let assembledPromptPromise: Promise<AssembledPrompt> | null = null;
let assembledPromptFingerprint: string | null = null;

async function fileFingerprint(filePath: string): Promise<string> {
  try {
    const stat = await fs.stat(filePath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'missing';
  }
}

/**
 * 只跟踪动态 overlay 与显式自定义 system 的输入。
 * 普通会话中指纹不变，静态 system 保持字节稳定，避免损害 provider 前缀缓存。
 */
async function resolvePromptInputFingerprint(workspaceRoot: string): Promise<string> {
  const customPath = chatPromptPath();
  const [instructions, custom, userRules] = await Promise.all([
    projectInstructionsFingerprint(workspaceRoot),
    fileFingerprint(customPath),
    userRulesFingerprint(),
  ]);
  return [
    new Date().toISOString().slice(0, 10),
    process.env.ICE_EVAL_MODE ?? '',
    process.env.ICE_DISABLE_TOOLS ?? '',
    process.env.ICE_SYSTEM_PROMPT_PATH ? 'explicit' : 'default',
    path.resolve(workspaceRoot),
    instructions,
    customPath,
    custom,
    userRules,
  ].join('|');
}

/** 输入未变化时复用；工作区 / AGENTS.md / 用户规则 / date / custom 变化时重载动态 overlay。 */
export async function getOrLoadAssembledChatPrompt(
  logPrefix = '[chat-ws]',
  workspaceRoot: string = getDefaultWorkDir(),
): Promise<AssembledPrompt> {
  const fingerprint = await resolvePromptInputFingerprint(workspaceRoot);
  if (assembledPromptPromise && assembledPromptFingerprint === fingerprint) {
    return assembledPromptPromise;
  }

  assembledPromptFingerprint = fingerprint;
  const pending = loadAssembledChatPrompt({ logPrefix, workspaceRoot });
  assembledPromptPromise = pending;
  try {
    return await pending;
  } catch (err) {
    if (assembledPromptPromise === pending) {
      assembledPromptPromise = null;
      assembledPromptFingerprint = null;
    }
    throw err;
  }
}

/** 测试专用：重置 prompt 缓存。 */
export function resetAssembledChatPromptCache(): void {
  assembledPromptPromise = null;
  assembledPromptFingerprint = null;
}

export interface ChatRuntimePrewarmHooks {
  ensureMemoryInitialized: () => Promise<void>;
  loadAssembledPrompt: () => Promise<AssembledPrompt>;
}

/**  fire-and-forget：记忆 / 提示词并行预热。 */
export function prewarmChatRuntime(hooks: ChatRuntimePrewarmHooks): void {
  void hooks.ensureMemoryInitialized().catch(() => {});
  void hooks.loadAssembledPrompt().catch(() => {});
}
