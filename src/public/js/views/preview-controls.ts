import { button, el, tr } from '../review-ui.ts';

import { mark } from './workspace-icons.ts';
export { mark };

export function action(icon: Parameters<typeof mark>[1], label: string, run: () => void) {
  const btn = button('', run, 'preview-icon');
  mark(btn, icon, label);
  return btn;
}

export function emptyPreview(urls: URL[], open: (url: URL) => void, focus: () => void) {
  const empty = el('section', 'preview-empty');
  const title = el('h3');
  mark(title, 'browser', tr('应用预览', 'App preview'));
  title.append(tr('应用预览', 'App preview'));
  empty.append(title, el('p', '', tr(
    '输入本机开发服务的端口或地址，也可以直接点击对话里的本地链接。',
    'Enter a local port or URL, or click a local link in the chat.')));
  if (urls.length) {
    empty.append(el('small', '', tr('本次对话中的地址', 'From this conversation')));
    for (const url of urls) empty.append(button(url.host, () => open(url), 'preview-suggestion'));
  } else {
    empty.append(button(tr('输入地址', 'Enter URL'), focus, 'preview-suggestion'));
  }
  return empty;
}
