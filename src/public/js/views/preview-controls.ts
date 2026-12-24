import { button, el, tr } from '../review-ui.ts';

const paths = {
  back: 'M19 12H5m6-6-6 6 6 6',
  search: 'M17 17l5 5M19 10.5A8.5 8.5 0 1 1 2 10.5a8.5 8.5 0 0 1 17 0',
  execution: 'M3 12h4l3-8 4 16 3-8h4',
  files: 'M3 6h7l2 2h9v12H3zM3 10h18',
  review: 'M8 3h8v5H8zM6 5H4v16h16V5h-2M8 15l3 3 5-6',
  terminal: 'M4 6l6 6-6 6M13 18h7',
  file: 'M6 3h8l5 5v13H6zM14 3v6h5M9 13h6M9 17h6',
  add: 'M5 12h14M12 5v14',
  down: 'M6 9l6 6 6-6',
  close: 'M6 6l12 12M18 6L6 18',
  hide: 'M5.5 4h13a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3h-13a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3zM15 4v16M7 9l3 3-3 3',
  reload: 'M20 10a8 8 0 1 0-1 7M20 4v6h-6',
  phone: 'M8 2h8a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zM11 19h2',
  external: 'M14 4h6v6M20 4L10 14M10 5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-5',
  chat: 'M4 4h16v13H9l-5 4zM8 9h8m-8 4h5',
  go: 'M5 12h14m-6-6 6 6-6 6',
  browser: 'M3 5h18v14H3zM3 9h18M6 7h.1M9 7h.1',
};

export function mark(node: HTMLElement, icon: keyof typeof paths, label: string) {
  node.title = label;
  node.setAttribute('aria-label', label);
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', paths[icon]);
  svg.append(path);
  node.append(svg);
  return node;
}

export function action(icon: keyof typeof paths, label: string, run: () => void) {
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
