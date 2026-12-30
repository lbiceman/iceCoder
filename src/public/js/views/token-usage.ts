import { t, intlLocale } from '../i18n.ts';

interface TurnUsage { inputTokens?: number; outputTokens?: number }
interface AgentUsage { tokens?: number; agents?: number }

function formatTokenCount(n: number) {
  const num = typeof n === 'number' && isFinite(n) ? Math.max(0, Math.round(n)) : 0;
  try {
    return num.toLocaleString(intlLocale());
  } catch (_e) {
    return String(num);
  }
}

function normalizeTurnTokenUsage(usage: TurnUsage) {
  if (!usage || typeof usage !== 'object') return null;
  const input = typeof usage.inputTokens === 'number' ? usage.inputTokens : 0;
  const output = typeof usage.outputTokens === 'number' ? usage.outputTokens : 0;
  if (input <= 0 && output <= 0) return null;
  return { inputTokens: input, outputTokens: output };
}

function normalizeUsedModel(usedModel: unknown) {
  return typeof usedModel === 'string' ? usedModel.trim() : '';
}

function normalizeAgentTokenUsage(agentUsage: AgentUsage) {
  if (!agentUsage || typeof agentUsage !== 'object') return null;
  const tokens = Number(agentUsage.tokens);
  const agents = Number(agentUsage.agents);
  if (!isFinite(tokens) || !isFinite(agents) || agents <= 0) return null;
  return { tokens: Math.max(0, tokens), agents: Math.floor(agents) };
}

export function createTokenUsageBar(usage?: TurnUsage, usedModel?: string, agentUsage?: AgentUsage) {
  const normalized = normalizeTurnTokenUsage(usage);
  const model = normalizeUsedModel(usedModel);
  const subAgents = normalizeAgentTokenUsage(agentUsage);
  if (!normalized && !model) return null;
  const total = normalized ? (normalized.inputTokens + normalized.outputTokens) : 0;
  const bar = document.createElement('div');
  bar.className = 'msg-token-usage';
  bar.setAttribute('aria-label', model ? t('chat.tokenUsageModel', { model }) : t('chat.tokenUsage', undefined));

  function addItem(label: string, value: string, extraClass?: string) {
    const item = document.createElement('span');
    item.className = extraClass ? `msg-token-usage__item ${extraClass}` : 'msg-token-usage__item';
    const lbl = document.createElement('span');
    lbl.className = 'msg-token-usage__label';
    lbl.textContent = label;
    const val = document.createElement('span');
    val.className = 'msg-token-usage__value';
    val.textContent = value;
    item.appendChild(lbl);
    item.appendChild(val);
    bar.appendChild(item);
    return item;
  }

  if (normalized) {
    addItem(t('chat.input', undefined), formatTokenCount(normalized.inputTokens));
    addItem(t('chat.output', undefined), formatTokenCount(normalized.outputTokens));
    if (subAgents) {
      addItem(t('chat.mainAgent', undefined), formatTokenCount(total));
      addItem(t('chat.subAgentCount', { n: subAgents.agents }), formatTokenCount(subAgents.tokens), 'msg-token-usage__item--sub-agent');
    } else {
      addItem(t('chat.total', undefined), formatTokenCount(total));
    }
  }
  if (model) {
    const modelItem = addItem(t('chat.model', undefined), model, 'msg-token-usage__item--model');
    modelItem.title = model;
  }
  return bar;
}

export function mountTokenUsageBar(messageEl: Element, usage?: TurnUsage, usedModel?: string, agentUsage?: AgentUsage) {
  if (!messageEl) return;
  const existing = messageEl.querySelector('.msg-token-usage');
  const bar = createTokenUsageBar(usage, usedModel, agentUsage);
  if (!bar) {
    existing?.remove();
    return;
  }
  if (existing) {
    existing.replaceWith(bar);
    return;
  }
  const content = messageEl.querySelector('.msg-content');
  if (content) {
    if (content.nextSibling) {
      messageEl.insertBefore(bar, content.nextSibling);
    } else {
      messageEl.appendChild(bar);
    }
    return;
  }
  messageEl.appendChild(bar);
}
