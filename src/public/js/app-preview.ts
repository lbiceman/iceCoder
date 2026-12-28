import { el, tr } from './review-ui.ts';
import { previewLabel, previewAddress, suggestedApps } from './models/preview-url.ts';
import { action, emptyPreview, mark } from './views/preview-controls.ts';
import { singleTabActions } from './views/workspace-tabs.ts';
import type { TabHost, TabView } from './workspace-types.ts';

export function mountPreview(host: TabHost, initial?: URL): TabView {
  const { page } = host;
  let current: URL | undefined;
  let compactMode = false;
  let frame: HTMLIFrameElement | undefined;
  const stage = el('div', 'preview-page');
  const bar = el('form', 'preview-bar');
  const address = el('input');
  address.type = 'text';
  address.autocomplete = 'off';
  address.autocapitalize = 'off';
  address.spellcheck = false;
  address.placeholder = tr('端口或地址，如 5173', 'Port or URL, e.g. 5173');
  address.ariaLabel = tr('本机应用地址', 'Local app URL');
  const field = el('div', 'preview-address');
  const go = action('go', tr('打开地址', 'Go'), () => {});
  go.type = 'submit';
  field.append(address, go);
  const reload = action('reload', tr('重新加载', 'Reload'), () => navigate(current));
  const compact = action('phone', tr('窄屏预览 390px', 'Narrow preview 390px'), () => {
    compactMode = !compactMode;
    sync();
  });
  const external = el('a', 'preview-icon');
  external.target = '_blank';
  external.rel = 'noopener noreferrer';
  mark(external, 'external', tr('在新窗口打开', 'Open in new window'));
  const discuss = action('chat', tr('将预览地址插入对话', 'Insert preview URL into chat'), () => {
    const input = document.querySelector<HTMLTextAreaElement>('#chat-input');
    if (!input || !current) return;
    const { origin, pathname } = current;
    // 不把查询参数和片段里的临时凭据带回对话。
    const space = /\S$/.test(input.value.slice(0, input.selectionStart)) ? ' ' : '';
    input.setRangeText(space + origin + pathname + ' ', input.selectionStart, input.selectionEnd, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    host.toChat();
    input.focus();
  });
  bar.append(reload, field, compact, external, discuss, singleTabActions('preview',host));
  const error = el('div', 'preview-error');
  error.setAttribute('role', 'alert');
  page.append(bar, error, stage);

  function sync() {
    reload.disabled = compact.disabled = !current;
    discuss.disabled = !current || !document.getElementById('chat-input');
    external.hidden = !current;
    if (current) external.href = current.href;
    stage.classList.toggle('is-compact', compactMode);
    compact.setAttribute('aria-pressed', String(compactMode));
    compact.title = compactMode ? tr('恢复全宽', 'Use full width') : compact.ariaLabel;
  }
  function focusAddress() {
    address.focus();
    address.select();
  }
  function clearError() {
    error.hidden = true;
    address.removeAttribute('aria-invalid');
  }
  function navigate(url: URL) {
    if (!url) return;
    current = url;
    clearError();
    address.value = url.href;
    host.label(previewLabel(url), url.href);
    const next = el('iframe');
    next.referrerPolicy = 'no-referrer';
    // Chromium 的无凭据分区允许开发应用加载同源 ES 模块和临时存储。
    // 不支持分区的浏览器沿用不透明来源，不继承宿主权限。
    if ('credentialless' in next) {
      next.setAttribute('credentialless', '');
      next.setAttribute('sandbox', 'allow-scripts allow-forms allow-same-origin');
    } else {
      next.setAttribute('sandbox', 'allow-scripts allow-forms');
    }
    next.title = tr('本地应用预览', 'Local app preview') + ' · ' + url.host;
    next.onload = () => {
      if (frame === next) stage.removeAttribute('aria-busy');
    };
    stage.setAttribute('aria-busy', 'true');
    next.src = url.href;
    frame = next;
    stage.replaceChildren(next);
    sync();
  }
  address.oninput = clearError;
  address.onkeydown = event => {
    if (event.key !== 'Escape' || event.isComposing || (error.hidden && address.value === (current?.href || ''))) return;
    event.stopPropagation();
    address.value = current?.href || '';
    clearError();
  };
  bar.onsubmit = event => {
    event.preventDefault();
    const url = previewAddress(address.value);
    if (url) return navigate(url);
    error.textContent = tr('请输入其他端口的本机地址，如 localhost:5173 或 3000。', 'Use another local port, e.g. localhost:5173 or 3000.');
    error.hidden = false;
    address.setAttribute('aria-invalid', 'true');
    focusAddress();
  };
  clearError();
  sync();
  if (initial) navigate(initial);
  return {
    get url() { return current?.href || address.value; },
    position: () => ({compact: compactMode}),
    restore(saved) { compactMode = !!saved.compact; sync(); },
    navigate,
    activate() {
      if (current) return;
      stage.replaceChildren(emptyPreview(suggestedApps(document.getElementById('chat-messages')), navigate, focusAddress));
      focusAddress();
    },
  };
}
