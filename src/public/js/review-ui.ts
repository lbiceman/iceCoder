import { getLocale } from './i18n.ts';
export const tr = (zh: string, en: string) => getLocale() === 'en' ? en : zh;
export const current = () => window.ChatSessionStore?.getActiveSessionId() || 'default';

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
