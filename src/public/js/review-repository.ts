import { wt } from './locales/workbench.ts';
import { intlLocale } from './i18n.ts';
import { button, el } from './review-ui.ts';
import type { Status } from './review-changes.ts';

type Ref = { head: string; name: string; kind: string };
type Commit = { hash: string; parent: string; author: string; date: string; title: string };
type History = { head: string; refs: Ref[]; entries: Commit[]; more: boolean };
type Repository = {
  branch: string; head: string; refs: Ref[]; version: string; attached: boolean;
  clean: boolean; conflict: boolean; remote: string; destination: string;
  ahead: number | null; behind: number | null; canPush: boolean; canStash: boolean;
  trackable: { name: string; local: string; head: string }[];
  stashes: { hash: string; title: string }[];
};
type Controls = {
  area: HTMLElement;
  feedback: HTMLElement;
  read: <T>(url: string) => Promise<T>;
  mutate: (body: object, confirm: string) => Promise<void>;
  current: () => boolean;
  showStatus: (status: Status) => void;
};

function field(name: string, input: HTMLElement) {
  const label = el('label', '', name);
  input.ariaLabel = name;
  label.append(input);
  return label;
}

function refOptions(select: HTMLSelectElement, refs: Ref[]) {
  for (const [kind, label] of [['local', wt('repo.localRefs')], ['remote', wt('repo.remoteRefs')], ['tag', wt('repo.tags')]]) {
    const group = el('optgroup');
    group.label = label;
    for (const ref of refs.filter(r => r.kind === kind)) {
      group.append(new Option(ref.name + ' · ' + ref.head.slice(0, 8), ref.head));
    }
    if (group.children.length) select.append(group);
  }
}

export async function showHistory(c: Controls, memory: { from?: string; to?: string; start?: string; file?: string }) {
  const url = (start?: string, offset = 0) => {
    const params = new URLSearchParams({view:'history'});
    if (start) params.set('start',start);
    if (offset) params.set('offset',String(offset));
    if (memory.file) params.set('path',memory.file);
    return '/review?' + params;
  };
  const data = await c.read<History>(url(memory.start));
  if (!c.current()) return;
  const body = el('section', 'ir-repo-panel ir-history');
  const from = el('select'), to = el('select');
  const controls = el('div', 'ir-range');
  for (const select of [from, to]) {
    if (data.head) select.append(new Option((memory.start ? wt('repo.selectedRef') : 'HEAD') + ' · ' + data.head.slice(0, 8), data.head));
    if (select === to) select.append(new Option(wt('repo.workingWithStaged'), 'WORKTREE'));
    refOptions(select, data.refs);
  }
  function pick(select: HTMLSelectElement, hash: string, title?: string) {
    if (!hash) return;
    if (!Array.from(select.options).some(option => option.value === hash)) {
      const subject = title || data.entries.find(item => item.hash === hash)?.title;
      const label = subject ? hash.slice(0, 8) + ' · ' + subject.slice(0, 80) : hash.slice(0, 12);
      select.add(new Option(hash === 'empty' ? wt('repo.emptyTree') : label, hash));
    }
    select.value = hash;
    update();
  }
  let busy = false;
  async function compare(a: string, b: string) {
    if (busy || !a || !b) return;
    busy = true;
    controls.inert = true;
    body.inert = true;
    c.feedback.textContent = wt('repo.comparing');
    try {
      const status = await c.read<Status>('/review?view=range&' + new URLSearchParams({ from: a, to: b }));
      if (c.current()) {
        c.feedback.textContent = '';
        c.showStatus(status);
      }
    } catch (err) { if (c.current()) c.feedback.textContent = (err as Error).message; }
    finally { busy = false; body.inert = controls.inert = false; }
  }
  const compareButton = button(wt('repo.compare'), () => compare(from.value, to.value), 'ir-primary');
  function update() {
    compareButton.disabled = !from.value || !to.value || from.value === to.value;
    memory.from = from.value;
    memory.to = to.value;
  }
  const initialTo = memory.to || data.head;
  const initialFrom = memory.from || data.entries[0]?.parent || 'empty';
  pick(from, initialFrom);
  pick(to, initialTo);
  from.onchange = to.onchange = update;
  update();
  const swap = button('⇅', () => {
    const a = from.value, b = to.value;
    pick(from, b);
    pick(to, a);
  });
  swap.title = swap.ariaLabel = wt('repo.swap');
  const syncSwap = () => { swap.disabled = from.value === 'empty' || !to.value || to.value === 'WORKTREE'; };
  from.addEventListener('change', syncSwap);
  to.addEventListener('change', syncSwap);
  syncSwap();
  controls.append(field(wt('repo.base'), from), field(wt('repo.target'), to), swap, compareButton);
  body.append(controls, el('h3', '', wt('repo.history')));
  const historyRef = el('select');
  historyRef.append(new Option('HEAD', ''));
  refOptions(historyRef, data.refs);
  historyRef.value = memory.start || '';
  const reload = async (file?: string) => {
    const previous = {...memory};
    memory.file = file;
    memory.start = historyRef.value;
    memory.from = memory.to = '';
    body.inert = true;
    try { await showHistory(c, memory); }
    catch (err) {
      Object.assign(memory, {file:undefined, start:undefined, from:undefined, to:undefined}, previous);
      historyRef.value = previous.start || '';
      if (c.current()) c.feedback.textContent = (err as Error).message;
    }
    finally { body.inert = false; }
  };
  historyRef.onchange = () => reload(memory.file);
  if (memory.file) {
    const scope = el('div','ir-toolbar');
    const path = el('strong','ir-path',memory.file);
    path.title = memory.file;
    scope.append(path,button(wt('repo.allFiles'), () => reload()));
    body.append(scope);
  }
  body.append(field(wt('repo.ref'), historyRef));
  const list = el('div', 'ir-log');
  const filter = el('input');
  filter.type = 'search';
  filter.ariaLabel = filter.placeholder = wt('repo.searchHistory');
  const empty = el('p', 'ir-empty');
  function search() {
    const q = filter.value.trim().toLowerCase();
    let count = 0;
    for (const row of Array.from(list.children) as HTMLElement[]) {
      row.hidden = !row.dataset.key!.includes(q);
      if (!row.hidden) count++;
    }
    empty.hidden = count > 0;
    empty.textContent = list.childElementCount ? wt('repo.noResults') : wt('repo.noCommits');
  }
  filter.oninput = search;
  const dates = new Intl.DateTimeFormat(intlLocale(), { dateStyle: 'medium', timeZone: 'UTC' });
  let offset = 0;
  function add(page: History) {
    for (const item of page.entries) {
      const row = el('article');
      row.dataset.key = [item.hash, item.title, item.author].join(' ').toLowerCase();
      const view = button(item.title || item.hash.slice(0, 8), () => compare(item.parent || 'empty', item.hash), 'ir-subject');
      view.title = wt('repo.singleCommit');
      const meta = el('div', 'ir-log-meta');
      const copy = button(item.hash.slice(0, 8), async () => {
        try { await navigator.clipboard.writeText(item.hash); copy.textContent = wt('repo.copied'); }
        catch { c.feedback.textContent = item.hash; }
      });
      copy.title = wt('repo.copyHash') + ' · ' + item.hash;
      const day = item.date.slice(0, 10);
      const date = Date.parse(day);
      meta.append(copy, el('small', 'ir-path', item.author + ' · ' + (Number.isFinite(date) ? dates.format(date) : day)),
        button(wt('repo.setBase'), () => { pick(from, item.hash, item.title); syncSwap(); }),
        button(wt('repo.setTarget'), () => { pick(to, item.hash, item.title); syncSwap(); }));
      row.append(view, meta);
      list.append(row);
    }
    offset += page.entries.length;
    more.hidden = !page.more;
    search();
  }
  const more = button(wt('repo.earlier'), async () => {
    more.disabled = true;
    try {
      const page = await c.read<History>(url(data.head, offset));
      if (c.current() && body.isConnected) add(page);
    } catch (err) { if (c.current()) c.feedback.textContent = (err as Error).message; }
    finally { more.disabled = false; }
  });
  add(data);
  body.append(filter, list, empty, more);
  c.area.replaceChildren(body);
}

export async function showBranches(c: Controls) {
  const info = await c.read<Repository>('/review?view=repository');
  if (!c.current()) return;
  const body = el('section', 'ir-repo-panel ir-branches');
  const run = (action: string, text: string, params = {}) => c.mutate({
    ...params, action, confirm: true, version: info.version,
  }, text);
  const title = el('div', 'ir-branch-title');
  title.append(el('strong', '', '⑂  ' + info.branch), el('code', '', info.head.slice(0, 8)));
  body.append(title);
  const origin = info.remote + '/' + info.destination;
  if (info.remote) {
    const counts = info.ahead !== null ? '   ↑ ' + info.ahead + '   ↓ ' + info.behind : '';
    const tools = el('div', 'ir-repo-actions');
    const fetch = button(wt('repo.fetch'), () => run('fetch', wt('repo.confirmFetch') + ' · ' + info.remote));
    const pull = button(wt('repo.pull'), () => run('pull', origin + ' → ' + info.branch + '\n' +
      wt('repo.confirmPull')));
    const push = button(wt('repo.push'), () => run('push', info.branch + ' · ' + info.head.slice(0, 8) + ' → ' + origin +
      '\n' + wt('repo.confirmPush')), 'ir-primary');
    pull.disabled = !info.clean || !info.attached;
    push.disabled = !info.attached || !info.canPush;
    tools.append(fetch, pull, push);
    body.append(el('small', '', origin + counts), tools);
  } else body.append(el('small', '', wt('repo.noRemote')));
  if (!info.head) body.append(el('small', '', wt('repo.initialCommit')));
  if (!info.clean) body.append(el('small', '', wt('repo.dirty')));
  const name = el('input');
  name.ariaLabel = name.placeholder = wt('repo.branchName');
  const create = button(wt('repo.createSwitch'), () => run('createBranch',
    wt('repo.confirmCreate', { branch: name.value.trim() }), { branch: name.value.trim() }));
  create.disabled = true;
  name.oninput = () => { create.disabled = !info.head || info.conflict || !name.value.trim(); };
  const newRow = el('div', 'ir-repo-actions');
  newRow.append(name, create);
  body.append(el('h3', '', wt('repo.localBranches')), newRow);
  const choices = info.refs.filter(ref => ref.kind === 'local' && ref.name !== info.branch);
  if (choices.length) {
    const select = el('select');
    for (const ref of choices) select.append(new Option(ref.name + ' · ' + ref.head.slice(0, 8)));
    const params = () => ({ branch: choices[select.selectedIndex].name, head: choices[select.selectedIndex].head });
    const change = button(wt('repo.switch'), () => run('switchBranch',
      wt('repo.confirmSwitch', { branch: params().branch }), params()));
    const merge = button(wt('repo.ff'), () => run('fastForward',
      params().branch + ' → ' + info.branch + '\n' + wt('repo.confirmFf'), params()));
    change.disabled = !info.clean;
    merge.disabled = !info.clean || !info.attached;
    const actions = el('div', 'ir-repo-actions');
    actions.append(change, merge);
    body.append(field(wt('repo.targetBranch'), select), actions);
  }
  if (info.trackable.length) {
    const select = el('select');
    for (const ref of info.trackable) select.append(new Option(ref.name + ' · ' + ref.head.slice(0, 8)));
    const track = button(wt('repo.track'), () => {
      const ref = info.trackable[select.selectedIndex];
      return run('trackBranch', ref.name + ' → ' + ref.local + '\n' +
        wt('repo.confirmTrack'),
        { branch: ref.name, head: ref.head });
    });
    track.disabled = !info.clean;
    const row = el('div', 'ir-repo-actions');
    row.append(field(wt('repo.remoteBranch'), select), track);
    body.append(row);
  }
  body.append(el('h3', '', wt('repo.stashes')));
  if (info.canStash) {
    const message = el('input');
    message.ariaLabel = message.placeholder = wt('repo.stashMessage');
    const save = button(wt('repo.saveStash'), () => run('stashSave',
      wt('repo.confirmStash'), { message: message.value }));
    const row = el('div', 'ir-repo-actions');
    row.append(message, save);
    body.append(row);
  } else if (!info.clean) body.append(el('small', '', wt('repo.cannotStash')));
  if (!info.stashes.length) body.append(el('small', '', wt('repo.noStashes')));
  for (const item of info.stashes) {
    const row = el('div', 'ir-repo-actions');
    const apply = button(wt('repo.applyStash'), () => run('stashApply',
      item.title + '\n' + wt('repo.confirmApply'), { stash: item.hash }));
    apply.disabled = !info.clean;
    row.append(el('span', '', item.title), apply);
    body.append(row);
  }
  c.area.replaceChildren(body);
}
