import { getLocale } from './i18n.ts';
export const tr = (zh: string, en: string) => getLocale() === 'en' ? en : zh;
export const current = () => window.ChatSessionStore?.getActiveSessionId() || 'default';

export async function showWorkspace(target: import('./workspace-types.ts').WorkspaceTarget, value?: string, line?: number) {
  const id = current();
  try {
    const { openWorkspace } = await import('./workspace-dock.ts');
    if (current() === id) openWorkspace(target, value, line);
  } catch {
    window.alert(tr('工作区加载失败，请刷新后重试。', 'Workspace failed to load. Please refresh.'));
  }
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  node.textContent = text;
  return node;
}

export function button(label: string, run: () => void, cls = '') {
  const b = el('button', cls, label);
  b.type = 'button';
  b.addEventListener('click', run);
  return b;
}

export function useReviewPrompt(text: string) {
  const input = document.querySelector<HTMLTextAreaElement>('#chat-input');
  if (!input) return;
  if (document.documentElement.dataset.shell === 'mobile') window.ChatExecutionPlan?.minimize?.();
  input.value = (input.value ? input.value + '\n' : '') + text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}
