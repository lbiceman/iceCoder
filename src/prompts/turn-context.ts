/** 在工具筛选完成后，为 Web、CLI 对话和单次运行组装同一份模型上下文。 */
import type { AgentProfile } from '../agents/agent-profile.js';
import type { ContextAssemblyConfig } from '../harness/types.js';
import type { ToolDefinition } from '../llm/types.js';
import { loadMemoryPrompt } from '../memory/file-memory/memory-prompt.js';
import { buildAvailableDocToolsContext, DEFERRED_TOOLS } from '../tools/tool-offering-selector.js';
import { annotateContextForActiveAgent, applyAgentPrompt } from './agent-prompt.js';
import { alignPromptWithAvailableTools, harnessOverlayToContextFields } from './prompt-assembler.js';
import { applyRuntimeModePrompt } from './runtime-mode-prompt.js';
import { createActionsSection, createSystemSection, createToolUsageSection } from './sections.js';
import type { AssembledPrompt } from './types.js';

interface TurnContextOptions {
  modelLimits?: import('./sections.js').PromptLimits;
  assembled: AssembledPrompt;
  tools: ToolDefinition[];
  workspaceRoot: string;
  memoryDir: string;
  toolsDisabled: boolean;
  subAgents: boolean;
  shellCollabActive?: boolean;
  agent?: AgentProfile | null;
  mcpRuntimeContext?: Record<string, string>;
}

/** 旧版自定义 system 可以替换默认身份，仍需保留公共边界。显式选择的角色优先。 */
function withSharedRules(base: AssembledPrompt, replaceIdentity: boolean, disabled: boolean): AssembledPrompt {
  if (!base.systemPromptSections.some(s => s.id === 'custom')) return base;
  const sections = base.systemPromptSections
    .filter(s => !replaceIdentity || s.id !== 'custom')
    .concat(createSystemSection(), ...(disabled ? [] : [createActionsSection(), createToolUsageSection()]))
    .sort((a, b) => a.priority - b.priority);
  return { ...base, systemPromptSections: sections, systemPrompt: sections.map(s => s.content).join('\n\n') };
}

export async function buildTurnContext(options: TurnContextOptions): Promise<ContextAssemblyConfig> {
  const { assembled, toolsDisabled, workspaceRoot, memoryDir } = options;
  const evaluation = assembled.systemPromptSections.some(s => s.id === 'evaluation_mode');
  const disabled = toolsDisabled || evaluation;
  const shell = !!options.shellCollabActive && !disabled;
  const agent = shell || evaluation ? null : options.agent ?? null;
  const memoryPolicy = options.shellCollabActive || evaluation || agent?.memory === 'off' ? 'off'
    : disabled ? 'read'
    : agent ? agent.memory ?? (agent.tools.includes('remember_project') ? 'auto' : 'read') : 'auto';
  const tools = disabled ? [] : memoryPolicy === 'auto'
    ? options.tools : options.tools.filter(t => t.name !== 'remember_project');
  const names = tools.map(t => t.name);
  if (names.length && options.subAgents && !shell) names.push('task', 'check_agent', 'agent_team');

  const base = withSharedRules(assembled, !!agent, disabled);
  const aligned = alignPromptWithAvailableTools(base, names, options.modelLimits);
  const mode = applyRuntimeModePrompt(aligned, { toolsDisabled: disabled, shellCollabActive: shell });
  const prompt = applyAgentPrompt(mode, agent);
  const dynamic = harnessOverlayToContextFields(prompt);
  if (agent && dynamic.userContext) dynamic.userContext = annotateContextForActiveAgent(dynamic.userContext);
  const systemContext = shell || disabled ? {} : {
    ...buildAvailableDocToolsContext(names.filter(name => DEFERRED_TOOLS.has(name))),
    ...options.mcpRuntimeContext,
  };
  return {
    systemPrompt: prompt.systemPrompt,
    refreshPromptOnResume: true,
    tools,
    ...dynamic,
    memoryPolicy,
    memoryPrompt: memoryPolicy === 'off' ? undefined : await loadMemoryPrompt({ memoryDir }, {
      workspaceRoot, deferFacts: true, readOnly: memoryPolicy === 'read', canRemember: names.includes('remember_project'),
    }) ?? undefined,
    ...(Object.keys(systemContext).length ? { systemContext } : {}),
  };
}
