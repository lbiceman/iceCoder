import { getLocale } from '../i18n.ts';

/** The two actions keep their order in chat, summary and the tabbed workspace. */
export function createWorkspaceSwitch(mode: 'closed' | 'summary' | 'detail', close?: () => void) {
  const en = getLocale() === 'en';
  const group = document.createElement('div');
  group.className = 'workspace-switch';
  group.dataset.mode = mode;
  group.setAttribute('role', 'group');
  group.ariaLabel = en ? 'Right panel' : '右侧面板';
  const summary = document.createElement('button');
  const detail = document.createElement('button');
  summary.className = mode === 'summary' ? 'summary-toggle etl-minimize' : 'summary-toggle';
  detail.className = mode === 'detail' ? 'workspace-collapse' : 'workspace-expand';
  summary.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m3 7 9-4 9 4-9 4zM3 12l9 4 9-4M3 17l9 4 9-4"/></svg>';
  detail.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="4" width="19" height="16" rx="3"/><path d="M15 4v16"/></svg>';
  summary.setAttribute('title', mode === 'summary' ? (en ? 'Hide summary' : '收起摘要') : (en ? 'Show summary' : '展开摘要'));
  detail.setAttribute('title', mode === 'detail' ? (en ? 'Hide workspace and keep tabs' : '收起工作区，保留标签页')
    : (en ? 'Show side workspace' : '展开右侧工作区'));
  summary.setAttribute('aria-controls', 'exec-transparency-panel');
  detail.setAttribute('aria-controls', 'workspace-dock');
  for (const btn of [summary, detail]) {
    btn.type = 'button';
    btn.ariaLabel = btn.title;
    btn.setAttribute('aria-expanded', String(btn === summary ? mode === 'summary' : mode === 'detail'));
  }
  summary.onclick = () => {
    if (mode === 'summary') close?.();
    else window.ChatExecutionPlan?.requestExpandFromPet?.();
  };
  if (mode === 'detail') detail.onclick = () => close?.();
  else detail.dataset.workspaceTool = 'toggle';
  group.append(summary, detail);
  return { group, summary, detail };
}
