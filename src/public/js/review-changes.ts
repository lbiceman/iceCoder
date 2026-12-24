import type { TabHost } from './workspace-types.ts';
import { tr, el, button, useReviewPrompt } from './review-ui.ts';
import { action } from './views/preview-controls.ts';
import { reviewDraft } from './review-drafts.ts';
import { attachReference } from './workspace-references.ts';

type Change = { path: string; staged: boolean; status: string };
export type Status = {
  files: Change[]; branch: string; workspaceId?:string; revision: string; head: string;
  comparison?: { base: string; target: string; targetHead: string; stat: string; commits: string[] };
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
  nextRequest: () => number;
  isCurrent: (ticket: number) => boolean;
}

export function createChangesPanel(controls: ChangeControls) {
  const {id, host, area, feedback, request, mutate, showTrees, nextRequest, isCurrent} = controls;
  let selected: Change | undefined;
  let filterTerm = '';

  function diagnostics(node: HTMLElement, file: Change, bar: HTMLElement) {
    const results = el('div', 'ir-diagnostics');
    const run = button(tr('诊断', 'Diagnose'), async () => {
      run.disabled = true;
      results.replaceChildren(el('p', '', tr('正在检查工作区文件…', 'Checking the working copy…')));
      bar.after(results);
      try {
        const result = await request<{ rows: string[]; total: number; project: string }>('/review?view=diagnostics&path=' + encodeURIComponent(file.path));
        if (!node.contains(bar)) return;
        const top = el('div', 'ir-memory');
        top.append(el('strong', '', tr('工作区当前文件', 'Current working file') + ' · ' + result.project +
          ' · ' + result.total + tr(' 条诊断', ' diagnostics')));
        if (result.total) {
          top.append(button(tr('生成修复请求', 'Draft a fix'), () => {
            host.toChat();
            useReviewPrompt(tr('请核实以下工作区诊断，修复确认的问题并重新检查。\n', 'Verify these working-copy diagnostics, fix confirmed issues and check again.\n') +
              result.rows.join('\n') + '\n');
          }));
        }
        top.append(button(tr('收起', 'Hide'), () => results.remove()));
        results.replaceChildren(top);
        for (const row of result.rows) results.append(el('pre', '', row));
        if (result.total > result.rows.length) results.append(el('small', '', tr('仅显示前 15 条', 'Showing first 15')));
      } catch (err) { results.textContent = (err as Error).message; }
      finally { run.disabled = false; }
    });
    run.title = tr('运行语言服务，检查磁盘上的当前文件', 'Language service for the current working copy');
    bar.append(run);
  }

  function showPatch(node: HTMLElement, file: Change, patch: Patch, range: string) {
    const bar = el('header', 'ir-toolbar');
    const heading = el('div', 'ir-file-heading');
    const title = el('strong', 'ir-path', file.path);
    title.title = file.path;
    heading.append(title);
    bar.append(heading);
    if (file.status !== 'D') bar.append(button(tr('查看文件', 'View file'), () => host.openFile(file.path)));
    if (patch.hunks.length) {
      let added = 0, removed = 0;
      for (const hunk of patch.hunks) {
        added += (hunk.match(/^\+/gm) || []).length;
        removed += (hunk.match(/^-/gm) || []).length;
      }
      heading.append(el('small', 'ir-total-add', '+' + added), el('small', 'ir-total-del', '−' + removed));
    }
    const actions = (target: HTMLElement, hunk?: number) => {
      const whole = hunk === undefined;
      const options = { version: patch.version, path: file.path, hunk };
      const label = file.staged ? tr('取消暂存', 'Unstage') : tr('暂存', 'Stage');
      target.append(button(label + (whole ? tr('文件', ' file') : tr('此块', ' hunk')), () =>
        mutate({ ...options, action: file.staged ? 'unstage' : 'stage' })));
      if (patch.partial && !file.staged) {
        target.append(button(whole ? tr('撤销文件', 'Discard file') : tr('撤销此块', 'Discard hunk'), () =>
          mutate({ ...options, action: 'discard' }, file.path + '\n\n' + tr('撤销选中的未暂存修改？其中可能包含你的手动改动，撤销后无法自动找回。', 'Discard these unstaged edits? This can permanently remove your own changes.')), 'ir-danger'));
      }
    };
    if (file.status !== 'D' && patch.diagnostics) diagnostics(node, file, bar);
    if (patch.writable) actions(bar);
    const code = el('div', 'ir-code');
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
      toggle.title = toggle.ariaLabel = tr('显示或收起 Git 差异头', 'Toggle Git diff header');
      toggle.setAttribute('aria-expanded', 'false');
      heading.append(toggle);
    }
    code.append(meta);
    if (!patch.header.trim() && !patch.hunks.length) {
      code.append(el('p', 'ir-empty', tr(
        'Git 仍标记此文件有改动，但没有可显示的差异。可能是换行符转换或文件状态已变化。',
        'Git reports a change but returned no diff. Line ending conversion or a recent file change may explain this.',
      )));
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
      for (const line of lines) {
        if (++count > 4000) break;
        if (line.startsWith('\\')) {
          frag.append(el('pre', 'ir-meta', line));
          continue;
        }
        const add = line.startsWith('+'), del = line.startsWith('-');
        const row = el('div', 'ir-line' + (add ? ' ir-add' : del ? ' ir-del' : ''));
        const lineNumber = del ? old : next;
        const feedbackBtn = button('↗', () => {
          const revision = range ? ' [' + range + ']' : file.staged ? tr('（已暂存）',' (staged)') : '';
          const original = del ? tr('（原文件）', ' (original)') : '';
          attachReference(host,file.path + ':' + lineNumber + revision + original,line.slice(1));
        }, 'ir-comment');
        feedbackBtn.title = tr('将这一行引用到输入框', 'Quote line in composer');
        feedbackBtn.ariaLabel = feedbackBtn.title + ' ' + lineNumber;
        const before = el('span', '', add ? '' : String(old++));
        const after = el('span', '', del ? '' : String(next++));
        if (!del && !range && !file.staged && file.status !== 'D' && Number.isInteger(lineNumber)) {
          const jump = button(String(lineNumber), () => host.openFile(file.path, lineNumber), 'ir-open-line');
          jump.ariaLabel = jump.title = tr('在文件中查看第 ' + lineNumber + ' 行', 'View line ' + lineNumber + ' in file');
          after.replaceChildren(jump);
        }
        row.append(feedbackBtn, before, after, el('code', '', line));
        frag.append(row);
      }
      if (count > 4000) break;
    }
    if (count > 4000) {
      frag.append(el('p', '', tr('仅展示前 4,000 行，请在编辑器中审查完整文件。', 'Showing 4,000 lines. Review the full file in your editor.')));
      for (const b of Array.from(bar.querySelectorAll(':scope > button')).concat(Array.from(frag.querySelectorAll<HTMLButtonElement>('.ir-hunk button')))) b.remove();
    }
    code.append(frag);
    node.replaceChildren(bar, code);
  }

  function showStatus(status: Status) {
    const layout = el('div', 'ir-layout');
    const panel = el('aside', 'ir-sidebar');
    const list = el('div', 'ir-list');
    const view = el('section', 'ir-view');
    const branch = el('div', 'ir-branch');
    const comparison = status.comparison;
    const range = comparison ? comparison.base + '..' + status.head : '';
    if (comparison) {
      const summary = el('div', 'ir-comparison');
      summary.append(button(tr('← 选择分支', '← Branches'), showTrees),
        el('strong', '', status.branch + ' → ' + comparison.target),
        el('small', '', comparison.base.slice(0, 8) + '..' + status.head.slice(0, 8)),
        el('small', '', comparison.stat));
      const draft = el('details');
      const body = el('textarea');
      const commits = comparison.commits.slice(0, 50).map(line => '- ' + line);
      if (comparison.commits.length > 50) commits.push(tr('…仅列出最近 50 条', '…latest 50 only'));
      body.ariaLabel = tr('PR 草稿', 'PR draft');
      body.rows = 6;
      body.value = [
        comparison.commits[0]?.replace(/^\S+ /, '') || status.branch,
        '', '## ' + tr('变更范围', 'Scope'), status.branch + ' → ' + comparison.target, comparison.stat, '',
        '## ' + tr('提交', 'Commits'), ...commits, '',
        '## ' + tr('验证', 'Checks'), '- [ ] ' + tr('补充实际执行的命令和结果', 'Add the actual commands and results'),
      ].join('\n');
      const copy = button(tr('复制草稿', 'Copy draft'), async () => {
        try {
          await navigator.clipboard.writeText(body.value);
          feedback.textContent = tr('已复制，未发布。', 'Copied locally.');
        } catch {
          body.select();
          feedback.textContent = tr('已选中草稿，请手动复制。', 'Select Copy to copy this draft.');
        }
      });
      draft.append(el('summary', '', tr('本地 PR 草稿', 'Local PR draft')), copy, body);
      if (comparison.commits.length) summary.append(draft);
      panel.append(summary);
    }
    if (!comparison) branch.append(el('strong', 'ir-path', '⑂  ' + status.branch));
    if (status.files.length) {
      branch.append(button(tr('请 Agent 审查', 'Ask for review'), () => {
        host.toChat();
        if (comparison) {
          useReviewPrompt(tr('请只读审查以下提交范围，忽略工作区未提交内容。检查行为回归、调用方和测试缺口，给出文件、行号、复现步骤和严重程度。不要修改、提交或推送。\n',
            'Review this committed range read-only. Ignore uncommitted edits. Report regressions, caller impact, test gaps, file, line, reproduction and severity. Do not edit or push.\n') + 'git diff ' + range + '\n' +
            'review_changes ' + JSON.stringify({ baseBranch: comparison.target, revision: status.revision }));
          return;
        }
        useReviewPrompt(tr(
          '请只读审查当前仓库的已暂存、未暂存和新增文件。请用 review_changes 确认最新 Git 状态，检查调用方、行为回归和测试遗漏。按严重程度列出有证据的问题、文件行号和复现步骤。说明未验证的部分，无明确问题也请直说。不要修改、提交或推送文件。',
          'Review staged, unstaged and untracked changes in this repository read-only. Use review_changes to check current Git state. Check callers, regressions and missing tests. Report evidenced issues by severity with file, line and reproduction steps. State any gaps or no findings. Do not edit, commit or push.'));
      }));
    }
    list.append(el('small', 'ir-scope', comparison ? tr('只读，仅已提交的改动', 'Read-only committed changes') : tr('整个仓库，含手动修改', 'Entire repo, including manual edits')));
    const filter = el('input','ir-filter');
    filter.type = 'search';
    filter.ariaLabel = filter.placeholder = tr('按目录或文件名筛选','Filter by path');
    filter.value = filterTerm;
    filter.hidden = !status.files.length;
    panel.append(branch, filter, list);
    layout.append(panel, view);
    area.replaceChildren(layout);

    async function choose(file: Change, row: HTMLButtonElement) {
      const ticket = nextRequest();
      selected = file;
      layout.classList.add('ir-detail');
      const visible = rows.filter(item => !item.hidden);
      const index = visible.indexOf(row);
      previous.disabled = index < 1;
      next.disabled = index < 0 || index + 1 === visible.length;
      position.textContent = (comparison ? tr('已提交', 'Committed') : file.staged ? tr('已暂存', 'Staged') : tr('未暂存', 'Unstaged'))
        + ' · ' + (index + 1) + ' / ' + visible.length;
      if (!pager.contains(document.activeElement) || document.activeElement.matches(':disabled')) back.focus({preventScroll:true});
      list.querySelector('.active')?.classList.remove('active');
      row.classList.add('active');
      feedback.textContent = '';
      view.replaceChildren(el('p', 'ir-empty', tr('正在读取差异…', 'Loading diff…')));
      try {
        const params = new URLSearchParams({ path: file.path, staged: String(Number(file.staged)) });
        if (comparison) {
          params.set('view', 'compare');
          params.set('branch', comparison.target);
          params.set('revision', status.revision);
        }
        const patch = await request<Patch>('/review?' + params);
        if (isCurrent(ticket)) showPatch(view, file, patch, range);
      } catch (e) {
        if (isCurrent(ticket)) view.replaceChildren(el('p', 'ir-empty', (e as Error).message));
      }
    }

    const back = button(tr('‹ 文件列表','‹ Files'), () => {
      layout.classList.remove('ir-detail');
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
    const previous = action('down', tr('上一个改动文件', 'Previous changed file'), () => step(-1));
    const next = action('down', tr('下一个改动文件', 'Next changed file'), () => step(1));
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
      const group = comparison ? tr('已提交', 'Committed') : staged ? tr('已暂存', 'Staged') : tr('未暂存', 'Unstaged');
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
      filterTerm = filter.value;
      const query = filterTerm.trim().toLowerCase();
      for (const {heading, files, title} of sections) {
        const shown = files.filter(row => {
          row.hidden = !row.title.toLowerCase().includes(query);
          return !row.hidden;
        });
        heading.hidden = !shown.length;
        heading.textContent = title + ' · ' + shown.length + (query ? ' / ' + files.length : '');
      }
      empty.hidden = rows.some(row => !row.hidden);
      empty.textContent = rows.length ? tr('没有匹配的文件', 'No matching files') : tr('没有改动', 'No changes');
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
      (rows[initial].hidden ? rows.find(row=>!row.hidden) : rows[initial])?.click();
    }
    if (!rows.length) view.append(el('div', 'ir-empty', comparison ? tr('此分支没有新增的代码差异。', 'No committed changes in this range.') : tr('工作区干净，没有待审查的改动。', 'No changes to review.')));

    const stagedCount = status.files.filter(f => f.staged).length;
    if (stagedCount) {
      const box = el('div', 'ir-commit');
      const store = reviewDraft('commit', id, status.workspaceId || window.ChatSessionStore?.getSessionWorkspace?.(id) || '', status.branch);
      const saved = store.read();
      if (saved && saved.revision !== status.revision) box.append(el('small','ir-change-note',
        tr('暂存区或提交已变化，请复核说明。','Staged files or commit changed. Review the draft.')));
      const message = el('textarea');
      message.ariaLabel = message.placeholder = tr('提交说明', 'Commit message');
      message.maxLength = 4000;
      const commit = button(tr('提交已暂存的改动', 'Commit staged changes') + ' · ' + stagedCount, () => mutate({
        action: 'commit', version: status.revision, message: message.value,
      }, tr('在本地提交全部已暂存文件，包括原先暂存的修改？', 'Commit all staged files, including previously staged edits?') +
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
