import { el, tr } from './review-ui.ts';
import { previewLabel, previewAddress, suggestedApps, addressDestination } from './models/preview-url.ts';
import { mountWebPreview } from './views/web-preview.ts';
import { action, emptyPreview, mark } from './views/preview-controls.ts';
import { singleTabActions } from './views/workspace-tabs.ts';
import type { TabHost, TabView } from './workspace-types.ts';

export function mountPreview(host: TabHost, initial?: URL): TabView {
  const { page } = host;
  let current: URL | undefined;
  let compactMode = false;
  let web: ReturnType<typeof mountWebPreview> | undefined;
  const stage = el('div', 'preview-page');
  const bar = el('form', 'preview-bar');
  const address = el('input');
  address.type = 'text';
  address.autocomplete = 'off';
  address.autocapitalize = 'off';
  address.spellcheck = false;
  address.placeholder = tr('网址、端口或搜索内容', 'URL, port or search');
  address.ariaLabel = tr('输入网址、端口或使用必应搜索', 'Enter address, port or search with Bing');
  const field = el('div', 'preview-address');
  const go = action('go', tr('打开地址', 'Go'), () => {});
  go.type = 'submit';
  field.append(address, go);
  const back = action('previous', tr('上一页', 'Back'), () => {});
  const forward = action('next', tr('下一页', 'Forward'), () => {});
  back.hidden = forward.hidden = true;
  const reload = action('reload', tr('重新加载', 'Reload'), () => web ? web.reload() : navigate(current));
  const toggle = action('terminal', tr('控制台', 'Console'), () => {});
  toggle.hidden = true;
  const compact = action('phone', tr('窄屏预览 390px', 'Narrow preview 390px'), () => {
    compactMode = !compactMode;
    sync();
  });
  const external = el('a', 'preview-icon');
  external.target = '_blank';
  external.rel = 'noopener noreferrer';
  external.dataset.openExternal = '';
  mark(external, 'external', tr('在浏览器中打开', 'Open in browser'));
  external.onclick = event => {
    if (!current || !window.iceDesktop?.webPreview) return;
    event.preventDefault();
    window.iceDesktop.webPreview.send(0, 'external', current.href);
  };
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
  bar.append(back, forward, reload, field, toggle, compact, external, discuss, singleTabActions('preview',host));
  const error = el('div', 'preview-error');
  error.setAttribute('role', 'alert');
  const hint = el('div', 'preview-hint', tr('若网站不允许嵌入，请点右上方 ↗ 在浏览器中打开。',
    'If the site blocks embedding, use ↗ above to open it in your browser.'));
  hint.hidden = true;
  page.append(bar, error, stage, hint);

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
  function updateAddress(url: URL) {
    current = url;
    address.value = url.href;
    host.label(previewLabel(url), url.origin + url.pathname);
    sync();
  }
  function navigate(url: URL) {
    if (!url) return;
    clearError();
    const local = !!previewAddress(url.href);
    const desktop = !!window.iceDesktop?.webPreview;
    hint.hidden = desktop || local;
    updateAddress(url);
    if (web) return web.navigate(url);
    if (desktop) {
      back.hidden = forward.hidden = false;
      back.disabled = forward.disabled = true;
      web = mountWebPreview(url, {
        session: host.session, stage, back, forward, reload, toggle,
        onAddress(next) {
          if (next.href !== current.href) updateAddress(next);
        },
        onFailure(failed) {
          if (!failed) return clearError();
          error.textContent = tr('网页加载失败，请重试或在浏览器中打开。', 'Page failed to load. Retry or open in your browser.');
          error.hidden = false;
        },
      });
      return;
    }
    stage.setAttribute('aria-busy', 'true');

    const next = el('iframe');
    next.referrerPolicy = 'no-referrer';
    const isolated = 'credentialless' in next;
    if (isolated) next.setAttribute('credentialless', '');
    // Only local development apps need same-origin module access. Remote
    // frames cannot open popups, navigate the host or inherit its origin.
    next.setAttribute('sandbox', local && isolated
      ? 'allow-scripts allow-forms allow-same-origin' : 'allow-scripts allow-forms');
    next.title = (local ? tr('本地应用预览', 'Local app preview') : tr('网页预览', 'Web preview')) + ' · ' + url.host;
    next.onload = () => {
      if (next.parentElement === stage) stage.removeAttribute('aria-busy');
    };
    next.src = url.href;
    stage.replaceChildren(next);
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
    const url = addressDestination(address.value);
    if (url) return navigate(url);
    error.textContent = tr('请输入网页地址或其他本机端口，如 example.com 或 5173。', 'Enter a web address or another local port, e.g. example.com or 5173.');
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
    dispose() { web?.dispose(); },
    deactivate() { web?.hide(); },
    activate() {
      if (current) return web?.place();
      stage.replaceChildren(emptyPreview(suggestedApps(document.getElementById('chat-messages')), navigate, focusAddress));
      focusAddress();
    },
  };
}
