import { intlLocale } from './i18n.ts';
import { wt } from './locales/workbench.ts';
import { current, el } from './review-ui.ts';
import { action } from './views/preview-controls.ts';
import type { TabHost, TabView } from './workspace-types.ts';

type Insights = {
  tokens: Record<string, number>; messages: number; saved: number;
  lastCompact?: { before: number; after: number };
  request?: {
    window: number; input: number; output: number; removed: number; toolCost: number;
    memoryTokens: number; memoryOmitted: boolean; memories: Insights['memories'];
  };
  memories: { filename: string; method: string; freshness: string; confidence?: number }[];
};

// Opening the usage meter must not replace an in-progress Git review or its draft.
export function mountContext(host: TabHost): TabView {
  const panel = el('section', 'ice-review workspace-review workspace-context');
  const header = el('header', 'ir-top');
  const area = el('div', 'ir-content');
  const reload = action('reload', wt('review.refresh'), refresh);
  header.append(el('strong', '', wt('review.context')), reload);
  panel.append(header, area);
  host.page.append(panel);
  let pending: AbortController | undefined;

  async function refresh() {
    pending?.abort();
    const request = pending = new AbortController();
    const currentView = () => !request.signal.aborted && host.isOpen() && host.session === current();
    area.ariaBusy = 'true';
    reload.disabled = true;
    try {
      const url = '/api/sessions/' + encodeURIComponent(host.session) + '/context-insights';
      const result = await fetch(url, {
        headers: { 'Accept-Language': intlLocale() }, cache: 'no-store', signal: request.signal,
      });
      const data = await result.json();
      if (!result.ok) throw new Error(data.error || result.statusText);
      if (currentView()) showContext(data);
    } catch (error) {
      if (currentView()) area.replaceChildren(el('p', 'ir-empty', (error as Error).message));
    } finally {
      if (currentView()) {
        area.ariaBusy = 'false';
        reload.disabled = false;
        pending = undefined;
      }
    }
  }

  function showContext(data: Insights) {
    const content = el('section', 'ir-context');
    const labels = {
      conversation: wt('review.conversation'), tools: wt('review.tools'),
      memory: wt('review.memory'), summary: wt('review.summary'),
      runtime: wt('review.runtime'),
    };
    const total = Object.values(data.tokens).reduce((sum, n) => sum + n, 0);
    const sent = data.request;
    if (sent) {
      const number = (n: number) => n.toLocaleString(intlLocale());
      const usage = el('progress');
      usage.max = sent.window;
      usage.value = sent.input;
      usage.setAttribute('aria-label', wt('review.inputUsage'));
      const percent = sent.window > 0 ? Math.round(100 * sent.input / sent.window) : 0;
      const row = el('div', 'ir-meter');
      row.append(el('span', '', wt('review.estimatedInput')), usage, el('strong', '', percent + '%'));
      content.append(el('h2', '', wt('review.lastRequest')), row,
        el('p', '', number(sent.input) + ' / ' + number(sent.window) + ' tokens · ' +
          wt('review.outputReserve') + number(sent.output)),
        el('p', '', wt('review.toolSchemas') + number(sent.toolCost) + ' · ' +
          wt('review.memoryUsage') + number(sent.memoryTokens) + ' tokens'));
      if (sent.removed) content.append(el('p', '', wt('review.omitted') + sent.removed));
      if (sent.memoryOmitted) content.append(el('p', '', wt('review.skippedMemory')));
    }
    content.append(el(sent ? 'h3' : 'h2', '', total.toLocaleString(intlLocale()) + ' tokens'),
      el('p', '', wt('review.estimate')));
    for (const [key, label] of Object.entries(labels)) {
      const row = el('div', 'ir-meter');
      const bar = el('progress');
      bar.max = total || 1;
      bar.value = data.tokens[key] ?? 0;
      bar.setAttribute('aria-label', label);
      row.append(el('span', '', label), bar, el('strong', '', bar.value.toLocaleString(intlLocale())));
      content.append(row);
    }
    if (data.lastCompact) content.append(el('p', '', wt('review.lastCompact') +
      data.lastCompact.before.toLocaleString(intlLocale()) + ' → ' + data.lastCompact.after.toLocaleString(intlLocale()) + ' tokens'));
    if (data.saved) content.append(el('p', '', wt('review.savings') + data.saved.toLocaleString(intlLocale()) + ' tokens'));
    const memories = sent?.memories ?? data.memories;
    content.append(el('h3', '', sent ? wt('review.recentSources')
      : wt('review.sources')));
    if (!memories.length) content.append(el('p', '', wt('review.noMemories')));
    for (const m of memories) {
      const row = el('div', 'ir-memory');
      row.append(el('strong', '', m.filename), el('span', '', [m.method, m.freshness,
        typeof m.confidence === 'number' ? wt('review.confidence') + Math.round(m.confidence * 100) + '%' : ''].filter(Boolean).join(' · ')));
      content.append(row);
    }
    area.replaceChildren(content);
  }

  return { activate() { if (!pending) void refresh(); }, refresh, dispose() { pending?.abort(); } };
}
