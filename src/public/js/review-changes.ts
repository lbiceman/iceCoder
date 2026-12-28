import { formatGitStat, wt } from './locales/workbench.ts';
import { installDiffNavigation } from './views/diff-navigation.ts';
import { appendDiff } from './views/review-diff.ts';
import type { TabHost } from './workspace-types.ts';
import { el, button, useReviewPrompt } from './review-ui.ts';
import { action } from './views/preview-controls.ts';
import { reviewDraft } from './review-drafts.ts';
import { attachReference } from './workspace-references.ts';

type Change = { path: string; staged: boolean; status: string };
export type Status = {
  files: Change[]; branch: string; workspaceId?:string; fileListId?: string; revision: string; head: string;
  comparison?: { from?: string; to?: string; base: string; target: string; targetHead: string; stat: string; commits: string[] };
};
type Patch = { diagnostics: boolean; header: string; hunks: string[]; writable: boolean; partial: boolean; version: string };

interface ChangeControls {
  id: string;
  host: TabHost;
  area: HTMLElement;
  feedback: HTMLElement;
  request: <T>(endpoint: string) => Promise<T>;
  mutate: (body: object, confirm?: string, onSuccess?: () => void) => Promise<void>;
  showTrees: () => void;
  showHistory: (file?: string) => void;
  nextRequest: () => number;
  isCurrent: (ticket: number) => boolean;
}

export function createChangesPanel(controls: ChangeControls) {
  const {id, host, area, feedback, request, mutate, showTrees, nextRequest, isCurrent} = controls;
  let selected: Change | undefined;
  let filterTerm = '';
  let manualLayout: boolean | undefined;
  let splitPreference = false;
  try { splitPreference = localStorage.getItem('ice:diff-layout') === 'split'; } catch { /* optional */ }

  function diagnostics(node: HTMLElement, file: Change, bar: HTMLElement) {
    const results = el('div', 'ir-diagnostics');
    const run = button(wt('change.diagnose'), async () => {
      run.disabled = true;
      results.replaceChildren(el('p', '', wt('change.checking')));
      bar.after(results);
      try {
        const result = await request<{ rows: string[]; total: number; project: string }>('/review?view=diagnostics&path=' + encodeURIComponent(file.path));
        if (!node.contains(bar)) return;
        const top = el('div', 'ir-memory');
        top.append(el('strong', '', wt('change.currentFile') + ' · ' + result.project +
          ' · ' + wt(result.total === 1 ? 'change.diagnostic' : 'change.diagnostics', { count: result.total })));
        if (result.total) {
          top.append(button(wt('change.draftFix'), () => {
            host.toChat();
            useReviewPrompt(wt('change.fixPrompt') +
              result.rows.join('\n') + '\n');
          }));
        }
        top.append(button(wt('change.hide'), () => results.remove()));
        results.replaceChildren(top);
        for (const row of result.rows) results.append(el('pre', '', row));
        if (result.total > result.rows.length) results.append(el('small', '', wt('change.firstDiagnostics')));
      } catch (err) { results.textContent = (err as Error).message; }
      finally { run.disabled = false; }
    });
    run.title = wt('change.diagnoseHint');
    bar.append(run);
  }

  function showPatch(node: HTMLElement, file: Change, patch: Patch, range: string,
    split = manualLayout ?? (splitPreference && node.clientWidth >= 700)) {
    const bar = el('header', 'ir-toolbar');
    const heading = el('div', 'ir-file-heading');
    const title = el('strong', 'ir-path', file.path);
    title.title = file.path;
    heading.append(title);
    bar.append(heading);
    const onDisk = !range || range.endsWith('..WORKTREE');
    if (onDisk && file.status !== 'D') bar.append(button(wt('change.viewFile'), () => host.openFile(file.path)));
    if (file.status !== '?' && (range || file.status !== 'A')) {
      bar.append(button(wt('change.fileHistory'), () => controls.showHistory(file.path)));
    }
    if (patch.hunks.length) {
      let added = 0, removed = 0;
      for (const hunk of patch.hunks) {
        added += (hunk.match(/^\+/gm) || []).length;
        removed += (hunk.match(/^-/gm) || []).length;
      }
      heading.append(el('small', 'ir-total-add', '+' + added), el('small', 'ir-total-del', '−' + removed));
    }
    if (patch.hunks.length) {
      const mode = button(split ? wt('change.unified') : wt('change.sideBySide'), () => {
        const top = code.scrollTop;
        manualLayout = split = !split;
        node.closest('.ir-layout')?.classList.toggle('ir-focus-patch', split);
        try { localStorage.setItem('ice:diff-layout', split ? 'split' : 'unified'); } catch { /* optional */ }
        showPatch(node, file, patch, range, split);
        const updated = node.querySelector<HTMLElement>('.ir-code')!;
        updated.scrollTop = top;
        node.querySelector<HTMLButtonElement>('.ir-view-mode')?.focus({ preventScroll: true });
      }, 'ir-view-mode');
      bar.append(mode);
    }
    const actions = (target: HTMLElement, hunk?: number) => {
      const whole = hunk === undefined;
      const options = { version: patch.version, path: file.path, hunk };
      const label = file.staged
        ? wt(whole ? 'change.unstageFile' : 'change.unstageHunk')
        : wt(whole ? 'change.stageFile' : 'change.stageHunk');
      target.append(button(label, () =>
        mutate({ ...options, action: file.staged ? 'unstage' : 'stage' })));
      if (patch.partial && !file.staged) {
        target.append(button(whole ? wt('change.discardFile') : wt('change.discardHunk'), () =>
          mutate({ ...options, action: 'discard' }, file.path + '\n\n' + wt('change.confirmDiscard')), 'ir-danger'));
      }
    };
    if (file.status !== 'D' && patch.diagnostics) diagnostics(node, file, bar);
    if (patch.writable) actions(bar);
    const code = el('div', split ? 'ir-code ir-split' : 'ir-code');
    if (split && patch.hunks.length) {
      const labels = el('div', 'ir-pair ir-sides');
      const [a, b] = range.split('..');
      const index = wt('change.index');
      labels.append(el('span', '', range ? a.slice(0, 10) : file.staged ? 'HEAD' : index),
        el('span', '', range && !onDisk ? b.slice(0, 10) : file.staged ? index : wt('change.working')));
      code.append(labels);
    }
    const meta = el('pre', 'ir-meta', patch.header.trimEnd());
    // Keep mode changes, renames and any other nonstandard metadata visible.
    const standardHeader = patch.header.trimEnd().split(/\r?\n/)
      .every(line => /^(?:diff --git |index |--- |\+\+\+ )/.test(line));
    if (patch.hunks.length && standardHeader) {
      meta.hidden = true;
      const toggle = button('Git', () => {
        meta.hidden = !meta.hidden;
        toggle.setAttribute('aria-expanded', String(!meta.hidden));
        if (!meta.hidden) code.scrollTop = 0;
      }, 'ir-toggle-meta');
      toggle.title = toggle.ariaLabel = wt('change.header');
      toggle.setAttribute('aria-expanded', 'false');
      heading.append(toggle);
    }
    code.append(meta);
    if (!patch.header.trim() && !patch.hunks.length) {
      code.append(el('p', 'ir-empty', wt('change.metadataOnly')));
    }
    const frag = document.createDocumentFragment();
    let count = 0;
    for (const [index, hunk] of patch.hunks.entries()) {
      const [header, ...lines] = hunk.replace(/\n$/, '').split('\n');
      const positions = header.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/);
      let old = Number(positions?.[1]), next = Number(positions?.[2]);
      const toolbar = el('div', 'ir-hunk');
      toolbar.append(el('span', '', header));
      if (patch.partial) actions(toolbar, index);
      frag.append(toolbar);
      appendDiff(frag, lines.slice(0, 4000 - count), old, next, split, {
        quote(line, original, text) {
          const revision = range ? ' [' + range + ']' : file.staged ? wt('change.stagedSuffix') : '';
          attachReference(host, file.path + ':' + line + revision + (original ? wt('change.originalSuffix') : ''), text);
        },
        jump: onDisk && !file.staged && file.status !== 'D' ? line => host.openFile(file.path, line) : undefined,
      });
      count += lines.length;
      if (count > 4000) break;
    }
    if (count > 4000) {
      frag.append(el('p', '', wt('change.limit')));
      for (const b of Array.from(bar.querySelectorAll(':scope > button:not(.ir-view-mode)')).concat(Array.from(frag.querySelectorAll<HTMLButtonElement>('.ir-hunk button')))) b.remove();
    }
    code.append(frag);
    installDiffNavigation(code, heading);
    // Preserve the common actions in the first row. Keep secondary actions reachable by keyboard.
    const secondary = Array.from(bar.querySelectorAll<HTMLButtonElement>(':scope > button'))
      .filter(item => item.classList.contains('ir-danger') || item.title === wt('change.diagnoseHint'));
    if (secondary.length) {
      const menu = el('details', 'ir-file-menu');
      const toggle = el('summary', '', '···');
      toggle.title = toggle.ariaLabel = wt('change.moreActions');
      const list = el('div');
      list.append(...secondary);
      list.onclick = () => { menu.open = false; };
      menu.append(toggle, list);
      menu.onkeydown = e => {
        if (menu.open && e.key === 'Escape') {
          e.stopPropagation();
          menu.open = false;
          toggle.focus();
        }
      };
      menu.addEventListener('focusout', e => { if (!menu.contains(e.relatedTarget as Node)) menu.open = false; });
      bar.append(menu);
    }
    node.replaceChildren(bar, code);
  }

  function showStatus(status: Status) {
    const layout = el('div', 'ir-layout');
    const panel = el('aside', 'ir-sidebar');
    const list = el('div', 'ir-list');
    const view = el('section', 'ir-view');
    const branch = el('div', 'ir-branch');
    const comparison = status.comparison;
    const working = comparison?.to === 'WORKTREE';
    const groupTitle = working ? wt('change.working') : wt('change.committed');
    const range = comparison ? comparison.base + '..' + status.head : '';
    if (comparison) {
      const summary = el('div', 'ir-comparison');
      const stat = formatGitStat(comparison.stat);
      summary.append(comparison.from ? button(wt('change.backCompare'), () => controls.showHistory())
        : button(wt('change.backBranches'), showTrees),
        el('strong', '', comparison.from ? comparison.target + ' → ' + (working ? groupTitle : status.branch) : status.branch + ' → ' + comparison.target),
        el('small', '', stat));
      if (!comparison.from) summary.append(el('small', '', comparison.base.slice(0, 8) + '..' + status.head.slice(0, 8)));
      const draft = el('details');
      const body = el('textarea');
      const commits = comparison.commits.slice(0, 50).map(line => '- ' + line);
      if (comparison.commits.length > 50) commits.push(wt('change.latest'));
      body.ariaLabel = wt('change.draft');
      body.rows = 6;
      body.value = [
        comparison.commits[0]?.replace(/^\S+ /, '') || status.branch,
        '', '## ' + wt('change.scope'), status.branch + ' → ' + comparison.target, stat, '',
        '## ' + wt('change.commits'), ...commits, '',
        '## ' + wt('change.checks'), '- [ ] ' + wt('change.verify'),
      ].join('\n');
      const copy = button(wt('change.copy'), async () => {
        try {
          await navigator.clipboard.writeText(body.value);
          feedback.textContent = wt('change.copiedLocal');
        } catch {
          body.select();
          feedback.textContent = wt('change.selectCopy');
        }
      });
      draft.append(el('summary', '', wt('change.localDraft')), copy, body);
      if (comparison.commits.length) summary.append(draft);
      panel.append(summary);
    }
    if (!comparison) {
      const name = el('strong', 'ir-path', '⑂  ' + status.branch);
      name.title = status.branch;
      branch.append(name);
    }
    if (status.files.length) {
      branch.append(button(wt('change.askReview'), () => {
        host.toChat();
        if (working && comparison) {
          useReviewPrompt(wt('change.reviewWorking') +
            'git diff ' + comparison.base + ' --');
          return;
        }
        if (comparison) {
          useReviewPrompt(wt('change.reviewRange') + 'git diff ' + range + '\n' +
            (comparison.from ? '' : 'review_changes ' + JSON.stringify({ baseBranch: comparison.target, revision: status.revision })));
          return;
        }
        useReviewPrompt(wt('change.reviewAll'));
      }));
    }
    list.append(el('small', 'ir-scope', working ? wt('change.workingScope') :
      comparison ? wt('change.committedScope') : wt('change.allScope')));
    if (!comparison && status.fileListId && status.files.length && !status.files.some(file => file.status === 'U')) {
      const bulk = el('div', 'ir-bulk');
      for (const staged of [false, true]) {
        const files = status.files.filter(file => file.staged === staged);
        if (!files.length) continue;
        const label = staged ? wt('change.unstageAll') : wt('change.stageAll');
        bulk.append(button(label, () => mutate({
          action: staged ? 'unstageAll' : 'stageAll', version: status.revision, fileListId: status.fileListId, confirm: true,
        }, label + ' · ' + files.length + '\n' + (staged ? wt('change.keepEdits')
          : wt('change.stageScope')) +
          '\n\n' + files.slice(0, 12).map(file => file.path).join('\n') + (files.length > 12 ? '\n…' : ''))));
      }
      list.append(bulk);
    }
    const filter = el('input','ir-filter');
    filter.type = 'search';
    filter.ariaLabel = filter.placeholder = wt('change.filter');
    filter.value = comparison ? '' : filterTerm;
    filter.hidden = !status.files.length;
    panel.append(branch, filter, list);
    layout.append(panel, view);
    area.replaceChildren(layout);

    let autoSelecting = false;
    async function choose(file: Change, row: HTMLButtonElement) {
      layout.classList.toggle('ir-focus-patch', !autoSelecting);
      const ticket = nextRequest();
      selected = file;
      layout.classList.add('ir-detail');
      const visible = rows.filter(item => !item.hidden);
      const index = visible.indexOf(row);
      previous.disabled = index < 1;
      next.disabled = index < 0 || index + 1 === visible.length;
      position.textContent = (comparison ? groupTitle : file.staged ? wt('change.staged') : wt('change.unstaged'))
        + ' · ' + (index + 1) + ' / ' + visible.length;
      if (!pager.contains(document.activeElement) || document.activeElement.matches(':disabled')) back.focus({preventScroll:true});
      list.querySelector('.active')?.classList.remove('active');
      row.classList.add('active');
      feedback.textContent = '';
      view.replaceChildren(el('p', 'ir-empty', wt('change.loadingDiff')));
      try {
        const params = new URLSearchParams({ path: file.path, staged: String(Number(file.staged)) });
        if (comparison) {
          if (comparison.from && comparison.to) {
            params.set('view', 'range');
            params.set('from', comparison.from);
            params.set('to', comparison.to);
          } else {
            params.set('view', 'compare');
            params.set('branch', comparison.target);
          }
          params.set('revision', status.revision);
        }
        const patch = await request<Patch>('/review?' + params);
        if (isCurrent(ticket)) showPatch(view, file, patch, range);
      } catch (e) {
        if (isCurrent(ticket)) view.replaceChildren(el('p', 'ir-empty', (e as Error).message));
      }
    }

    const back = button(wt('change.files'), () => {
      layout.classList.remove('ir-detail', 'ir-focus-patch');
      list.querySelector<HTMLButtonElement>('.active')?.focus();
    }, 'ir-back');
    function step(direction: number) {
      const visible = rows.filter(item => !item.hidden);
      const index = visible.findIndex(item => item.classList.contains('active'));
      if (index >= 0) visible[index + direction]?.click();
    }
    const pager = el('div', 'ir-pager');
    const position = el('small');
    position.setAttribute('role', 'status');
    const previous = action('down', wt('change.previous'), () => step(-1));
    const next = action('down', wt('change.next'), () => step(1));
    pager.append(back, position, previous, next);
    layout.prepend(pager);
    layout.onkeydown = event => {
      if (event.isComposing || event.key !== 'Escape' || !back.getClientRects().length) return;
      event.stopPropagation();
      back.click();
    };
    const sections: { heading: HTMLElement; files: HTMLButtonElement[]; title: string }[] = [];
    const rows: HTMLButtonElement[] = [];
    let initial = 0;
    for (const staged of [false, true]) {
      const files = status.files.filter(f => f.staged === staged);
      if (!files.length) continue;
      const group = comparison ? groupTitle : staged ? wt('change.staged') : wt('change.unstaged');
      const heading = el('h4');
      const section = { heading, files: [] as HTMLButtonElement[], title: group };
      sections.push(section);
      list.append(heading);
      for (const file of files) {
        const row = button('', () => choose(file, row), 'ir-file');
        row.title = file.path;
        row.append(el('span', 'ir-status', file.status), el('span', 'ir-path', file.path.split('/').pop()));
        const directory = file.path.slice(0, file.path.lastIndexOf('/') + 1);
        if (directory) row.append(el('small', 'ir-path', directory));
        list.append(row);
        if (file.path === selected?.path && selected.staged === staged) initial = rows.length;
        rows.push(row);
        section.files.push(row);
      }
    }
    const empty = el('p','ir-empty');
    list.append(empty);
    function applyFilter() {
      if (!comparison) filterTerm = filter.value;
      const query = filter.value.trim().toLowerCase();
      for (const {heading, files, title} of sections) {
        const shown = files.filter(row => {
          row.hidden = !row.title.toLowerCase().includes(query);
          return !row.hidden;
        });
        heading.hidden = !shown.length;
        heading.textContent = title + ' · ' + shown.length + (query ? ' / ' + files.length : '');
      }
      empty.hidden = rows.some(row => !row.hidden);
      empty.textContent = rows.length ? wt('change.noFiles') : wt('change.noChanges');
    }
    filter.oninput = applyFilter;
    filter.onkeydown = event => {
      if (event.isComposing) return;
      if (event.key === 'Escape' && filter.value) {
        event.preventDefault();
        event.stopPropagation();
        filter.value = '';
        applyFilter();
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        rows.find(row => !row.hidden)?.click();
      }
    };
    applyFilter();
    if (rows.length && area.clientWidth > 660) {
      autoSelecting = true;
      (rows[initial].hidden ? rows.find(row=>!row.hidden) : rows[initial])?.click();
      autoSelecting = false;
    }
    if (!rows.length) view.append(el('div', 'ir-empty', comparison ? wt('change.noDiff') : wt('change.clean')));

    const stagedCount = status.files.filter(f => f.staged).length;
    if (stagedCount) {
      const box = el('div', 'ir-commit');
      const store = reviewDraft('commit', id, status.workspaceId || window.ChatSessionStore?.getSessionWorkspace?.(id) || '', status.branch);
      const saved = store.read();
      if (saved && saved.revision !== status.revision) box.append(el('small','ir-change-note',
        wt('change.stageChanged')));
      const message = el('textarea');
      message.ariaLabel = message.placeholder = wt('change.commitMessage');
      message.maxLength = 4000;
      const commit = button(wt('change.commit') + ' · ' + stagedCount, () => mutate({
        action: 'commit', version: status.revision, message: message.value,
      }, wt('change.confirmCommit') +
        '\n' + status.branch + ' · ' + stagedCount + '\n\n' + message.value, () => store.clear()), 'ir-primary');
      message.value = saved?.body || '';
      commit.disabled = !message.value.trim();
      message.addEventListener('input', () => {
        if (message.value) store.write({ title:'', body:message.value, revision:status.revision });
        else store.clear();
        commit.disabled = !message.value.trim();
      });
      box.append(message, commit);
      panel.append(box);
    }
  }


  return showStatus;
}
