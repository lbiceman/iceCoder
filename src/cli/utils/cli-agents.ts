import { randomUUID } from 'node:crypto';
import { readEnableSubAgentsFromMainConfig } from '../../config/main-config.js';
import { Harness } from '../../harness/harness.js';
import { AgentSpawner } from '../../harness/agents/agent-spawner.js';
import type { BootstrapResult } from '../bootstrap.js';

/** CLI subprocesses must finish before the command can dispose its tool system. */
export async function createCliAgents(ctx: BootstrapResult, enabled: boolean) {
  if (!enabled || !await readEnableSubAgentsFromMainConfig(ctx.paths.configPath)) return undefined;
  return new AgentSpawner({
    parentSessionId: 'default',
    messageId: randomUUID(),
    sessionsDir: ctx.paths.sessionsDir,
    allowBackground: false,
    createLlm: ({ agentId, agentType, signal }) => ({
      chat: (msgs, opts) => ctx.llmAdapter.chat(msgs, {
        ...opts, signal, agentId, agentType, sessionId: 'default', usageSource: 'sub_agent',
      }),
    }),
    harnessFactory: (config, executor) => new Harness(config, executor),
  });
}
