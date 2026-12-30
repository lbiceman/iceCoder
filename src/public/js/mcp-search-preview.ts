import { t } from './i18n.ts';

/** Preview matches without registering tools, sending a chat message or changing unsaved JSON. */
export function bindMcpSearch(detail: HTMLElement, server: string) {
  const table = detail.querySelector<HTMLElement>('.mcp-tools-table-wrap');
  if (!table) return;
  const form = document.createElement('form');
  form.className = 'mcp-search';
  form.setAttribute('role', 'search');
  const input = document.createElement('input');
  input.type = 'search';
  input.maxLength = 4096;
  input.autocomplete = 'off';
  input.placeholder = t('mcp.searchLabel');
  input.setAttribute('aria-label', input.placeholder);
  const submit = document.createElement('button');
  submit.className = 'skills-btn skills-btn-primary';
  submit.type = 'submit';
  submit.textContent = t('mcp.searchPreview');
  submit.disabled = true;
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  status.textContent = t('mcp.searchHint');
  const results = document.createElement('ol');
  results.hidden = true;
  results.setAttribute('aria-label', t('mcp.searchPreview'));
  form.append(input, submit, status, results);
  table.before(form);

  let current: AbortController | undefined;
  input.addEventListener('input', () => {
    current?.abort();
    current = undefined;
    submit.disabled = !input.value.trim();
    results.replaceChildren();
    results.hidden = true;
    status.textContent = t('mcp.searchHint');
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const query = input.value.trim();
    if (!query || current) return;
    const controller = new AbortController();
    current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 10000);
    submit.disabled = true;
    status.textContent = t('common.loading');
    results.hidden = true;
    try {
      const response = await fetch('/api/mcp/servers/' + encodeURIComponent(server) + '/search', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({query}), signal: controller.signal,
      });
      const data = await response.json();
      if (current !== controller || !form.isConnected) return;
      if (!response.ok || !data.success || !Array.isArray(data.matches)) throw Error('Invalid response');
      results.replaceChildren();
      for (const name of data.matches) {
        const row = document.createElement('li');
        const code = document.createElement('code');
        code.textContent = name;
        row.append(code);
        results.append(row);
      }
      results.hidden = !results.childElementCount;
      status.textContent = t(results.hidden ? 'mcp.searchNoHits' : 'mcp.searchHint');
    } catch {
      if (current === controller) status.textContent = t('mcp.searchError');
    } finally {
      window.clearTimeout(timeout);
      if (current === controller) {
        current = undefined;
        submit.disabled = false;
      }
    }
  });
}
