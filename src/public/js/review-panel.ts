import { intlLocale } from './i18n.ts';
import { wt } from './locales/workbench.ts';
import { el, current, button, showWorkspace } from './review-ui.ts';
import { createDeliveryPanel } from './review-delivery.ts';
import { action } from './views/preview-controls.ts';
import { invalidateProjectOverview } from './views/project-overview.ts';
import { createChangesPanel, type Status } from './review-changes.ts';
import { showBranches, showHistory } from './review-repository.ts';
export { useReviewPrompt } from './review-ui.ts';

type TreeList = {
  trees: { directory: string; branch: string; head: string; current: boolean; locked: boolean }[];
  branches: { name: string; head: string }[];
  revision: string; head: string; carryToken: string; warning: string;
};
import type { ReviewSection, TabHost, TabView } from './workspace-types.ts';
import type { Delivery } from '../../types/github-delivery.ts';

export function openReview(tab: ReviewSection | 'context' | 'preview' = 'git') {
  return showWorkspace(tab);
}

export function mountReview(host: TabHost): TabView {
  const id = host.session;
  const base = '/api/sessions/' + encodeURIComponent(id);
  let tab: ReviewSection;
  const panel = el('section', 'ice-review workspace-review');
  const head = el('header', 'ir-top');
  const area = el('div', 'ir-content');
  const feedback = el('div', 'ir-feedback');
  feedback.setAttribute('role', 'status');
  const gitTab = button(wt('review.review'), () => load('git'));
  const treesTab = button(wt('review.worktrees'), () => load('trees'));
  const historyTab = button(wt('review.compareTab'), () => load('history'));
  historyTab.title = wt('review.historyHint');
  const branchesTab = button(wt('review.branches'), () => load('branches'));
  branchesTab.title = wt('review.branchesHint');
  let historySelection = {};
  const prTab = button('PR / CI', () => load('delivery'));
  const nav = el('nav', 'ir-tabs');
  nav.append(gitTab, historyTab, branchesTab, treesTab, prTab);
  const refresh = action('reload', wt('review.refresh'), () => {
    historySelection = {};
    return load(tab);
  });
  refresh.classList.add('ir-refresh');
  head.append(nav, refresh);
  panel.append(head, area, feedback);
  host.page.append(panel);
  let generation = 0;
  let pending = false;
  const showStatus = createChangesPanel({
    id, host, area, feedback, request, mutate,
    showTrees: () => load('trees'),
    showHistory: file => {
      if (file) historySelection = { file };
      return load('history');
    },
    nextRequest: () => ++generation,
    isCurrent: ticket => ticket === generation && host.isOpen() && id === current(),
  });
  const delivery = createDeliveryPanel({
    id, host, area, feedback, pending: () => pending,
    read: signal => request<Delivery>('/review?view=delivery', undefined, signal),
    mutate,
  });


  async function request<T>(endpoint: string, body?: object, signal?:AbortSignal): Promise<T> {
    if (id !== current()) throw new Error(wt('review.sessionChanged'));
    const headers = { 'Accept-Language': intlLocale() };
    const res = await fetch(base + endpoint, body ? {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'X-Ice-Review': '1' },
      body: JSON.stringify(body),
    } : { headers, cache: 'no-store', signal });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || res.statusText);
    return data;
  }

  async function mutate(body: object, confirm?: string, onSuccess?: () => void) {
    if (pending) return;
    pending = true;
    if (confirm) {
      const approved = window.Modal?.confirm
        ? await window.Modal.confirm({ title: wt('review.confirmGit'), message: confirm })
        : window.confirm(confirm);
      if (!approved || !host.isOpen() || current() !== id) { pending = false; return; }
    }
    area.inert = true;
    feedback.textContent = wt('review.runningGit');
    try {
      const result = await request<{ session?: { id: string }; committed?: boolean }>('/review', body);
      invalidateProjectOverview();
      historySelection = {};
      onSuccess?.();
      if (!host.isOpen() || current() !== id) return;
      host.filesChanged();
      if (result.session) {
        host.close();
        window.ChatSessionStore.fetchSessions(() => {
          if (current() === id) window.ChatPage.openSession(result.session!.id);
        });
        return;
      }
      pending = false;
      await load(tab === 'delivery' || tab === 'branches' ? tab : 'git');
      if (tab === 'branches' && !feedback.textContent) {
        window.UI?.notify?.(wt('review.finishedGit'), 'success');
      }
    } catch (e) {
      feedback.textContent = (e as Error).message;
    } finally {
      pending = false;
      area.inert = false;
    }
  }

  function showWorktrees(data: TreeList) {
    const content = el('section', 'ir-context ir-trees');
    if (data.head) {
      content.append(el('h3', '', wt('review.createTreeTitle')));
      const label = el('label', '', wt('review.startFrom'));
      const picker = el('select');
      picker.append(new Option('HEAD · ' + data.head.slice(0, 8), ''));
      for (const [i, b] of data.branches.entries()) {
        picker.append(new Option(b.name + ' · ' + b.head.slice(0, 8), String(i)));
      }
      label.append(picker);
      content.append(label);
      const base = () => picker.value ? data.branches[Number(picker.value)] : undefined;
      const compare = button(wt('review.compareBranch'), async () => {
        const target = base();
        if (!target) return;
        const ticket = ++generation;
        compare.disabled = true;
        feedback.textContent = wt('review.comparingCommits');
        try {
          const status = await request<Status>('/review?view=compare&branch=' + encodeURIComponent(target.name));
          if (generation !== ticket) return;
          feedback.textContent = '';
          showStatus(status);
        } catch (err) {
          if (generation === ticket) feedback.textContent = (err as Error).message;
        } finally { refresh(); }
      });
      const carry = el('input');
      carry.type = 'checkbox';
      const copyLabel = el('label');
      copyLabel.append(carry, document.createTextNode(wt('review.carry')));
      const refresh = () => {
        compare.disabled = !base() || base()?.head === data.head;
        carry.disabled = !data.carryToken || (base()?.head ?? data.head) !== data.head;
        if (carry.disabled) carry.checked = false;
      };
      picker.onchange = refresh;
      refresh();
      if (data.carryToken) content.append(copyLabel);
      content.append(el('p', '', data.warning || wt('review.carryHint')));
      content.append(button(wt('review.createTree'), () => {
        const selected = base();
        const choice = selected?.name || 'HEAD';
        void mutate({ action: 'worktree', version: data.revision, baseBranch: selected?.name,
          baseHead: selected?.head, carryToken: carry.checked ? data.carryToken : undefined },
        choice + ' · ' + (carry.checked ? wt('review.confirmCarry')
          : wt('review.confirmTree')));
      }, 'ir-primary'), compare);
    }
    content.append(el('h3', '', wt('review.localTrees') + ' · ' + data.trees.length));
    for (const t of data.trees) {
      const row = el('div', 'ir-memory');
      const info = el('div');
      info.append(el('strong', '', (t.branch || 'HEAD') + ' · ' + t.head.slice(0, 8) + (t.locked ? ' 🔒' : '')),
        el('span', '', t.directory));
      row.append(info, t.current ? el('small', '', wt('review.current')) :
        button(wt('review.openChat'), () => mutate({
          action: 'openWorktree', version: data.revision, path: t.directory, baseHead: t.head, baseBranch: t.branch,
        })));
      content.append(row);
    }
    area.replaceChildren(content);
  }

  async function load(next: ReviewSection) {
    if (pending) return;
    if (next !== 'delivery') delivery.stop();
    const preserve = next === 'delivery' && !!area.querySelector('.ir-delivery');
    const ticket = ++generation;
    tab = next;
    gitTab.classList.toggle('active', tab === 'git');
    historyTab.classList.toggle('active', tab === 'history');
    branchesTab.classList.toggle('active', tab === 'branches');
    treesTab.classList.toggle('active', tab === 'trees');
    prTab.classList.toggle('active', tab === 'delivery');
    for (const entry of nav.querySelectorAll('button')) entry.ariaPressed = String(entry.classList.contains('active'));
    nav.querySelector('button.active')?.scrollIntoView({block:'nearest',inline:'nearest'});
    feedback.textContent = '';
    if (!preserve) area.replaceChildren(el('p', 'ir-empty', wt('review.loading')));
    try {
      if (tab === 'git') {
        const status = await request<Status>('/review');
        if (ticket === generation) showStatus(status);
      } else if (tab === 'history' || tab === 'branches') {
        const controls = { area, feedback, read: request, mutate, showStatus,
          current: () => ticket === generation && host.isOpen() && current() === id };
        if (tab === 'history') await showHistory(controls, historySelection);
        else await showBranches(controls);
      } else if (tab === 'delivery') {
        await delivery.refresh();
      } else if (tab === 'trees') {
        const trees = await request<TreeList>('/review?view=worktrees');
        if (ticket === generation) showWorktrees(trees);
      }
    } catch (e) {
      if (ticket === generation) area.replaceChildren(el('p', 'ir-empty', (e as Error).message));
    }
  }
  return {
    position: () => ({ section: tab }),
    refresh() {
      historySelection = {};
      if (tab && tab !== 'delivery') void load(tab);
    },
    activate(target) {
      const next = target === 'trees' || target === 'delivery' || target === 'git' || target === 'branches' || target === 'history'
        ? target : tab || 'git';
      if (next !== tab) void load(next);
    },
    dispose() {
      generation++;
      delivery.stop();
    },
  };
}
