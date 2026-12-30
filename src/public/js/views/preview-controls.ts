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
    '输入网址、本机端口或关键词搜索（必应）。点击对话里的链接也会在这里打开。',
    'Enter an address, a local port or a Bing search. Chat links open here too.')));
  if (urls.length) {
    empty.append(el('small', '', tr('本次对话中的地址', 'From this conversation')));
    for (const url of urls) empty.append(button(url.host, () => open(url), 'preview-suggestion'));
  } else {
    empty.append(button(tr('输入地址', 'Enter URL'), focus, 'preview-suggestion'));
  }
  return empty;
}
