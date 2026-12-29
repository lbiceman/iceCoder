import { getLocale, t } from '../i18n.ts';
import { mark } from '../views/workspace-icons.ts';

type FileChange = { path: string; op: string };
type Checkpoint = { messageId: string; preview: string; createdAt: string; userMessageTime: number | null };
type Timeline = { files: FileChange[]; entries: Checkpoint[]; cursorMessageId: string };
type Agent = { id: string; name: string; state: string; label: string };
type Actions = {
  session: () => string;
  open: (target: 'git' | 'file' | 'context' | 'execution' | 'files' | 'terminal' | 'preview', value?: string) => void;
  showList: (kind: 'tools' | 'files') => void;
};

function node<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = '') {
  const item = document.createElement(tag);
  item.className = cls;
  item.textContent = text;
  return item;
}

function action(text: string, run: () => void, cls = 'summary-link') {
  const item = node('button', cls, text);
  item.type = 'button';
  item.onclick = run;
  return item;
}

/** Keep long histories behind the disclosure, with the newest rows first. */
function section(title: string, limit: number, en: boolean) {
  const root = node('section', 'summary-section');
  const header = node('div', 'summary-heading');
  const list = node('div', 'summary-rows');
  const count = node('span', 'summary-count');
  const toggle = action(title, () => {
    list.hidden = !list.hidden;
    toggle.ariaExpanded = String(!list.hidden);
  }, 'summary-section-toggle');
  toggle.ariaExpanded = 'true';
  toggle.append(count);
  header.append(toggle);
  root.append(header, list);
  let visible = limit;
  function render(total: number, row: (index: number) => HTMLElement) {
    const active = document.activeElement;
    const focusKey = active instanceof HTMLElement && list.contains(active) ? active.dataset.key : undefined;
    count.textContent = String(total);
    toggle.disabled = !total;
    toggle.ariaExpanded = String(!!total && !list.hidden);
    if (!total) visible = limit;
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < Math.min(total, visible); i++) fragment.append(row(i));
    if (total > limit) {
      const more = total > visible;
      const label = more ? (en ? 'Show more' : '查看更多') + ' · ' + (total - visible) : (en ? 'Show less' : '收起');
      const expand = action(label, () => {
        const from = visible;
        visible = more ? visible + 20 : limit;
        render(total, row);
        const target = more ? list.children[from]?.querySelector<HTMLElement>('button') ?? list.children[from] : toggle;
        if (target instanceof HTMLElement) target.focus();
      }, 'summary-more');
      fragment.append(expand);
    }
    list.replaceChildren(fragment);
    if (focusKey) {
      const next = Array.from(list.querySelectorAll<HTMLElement>('[data-key]')).find(el => el.dataset.key === focusKey);
      (next ?? toggle).focus({preventScroll:true});
    }
  }
  return { root, header, render };
}

export function createWorkspaceSummary(switches: HTMLElement, actions: Actions) {
  const en = getLocale() === 'en';
  const root = node('div', 'workspace-summary');
  const header = node('header', 'summary-header');
  const shortcuts = node('div','summary-shortcuts');
  for (const [tool, title] of [
    ['files', en ? 'Browse files' : '浏览文件'],
    ['terminal', en ? 'Open terminal' : '打开终端'],
    ['preview', en ? 'Open preview' : '打开预览'],
  ] as const) {
    const button = action('', () => actions.open(tool), 'preview-icon');
    shortcuts.append(mark(button,tool === 'preview' ? 'browser' : tool,title));
  }
  header.append(node('strong', '', en ? 'Session summary' : '会话摘要'), shortcuts, switches);
  const body = node('div', 'summary-body');
  const files = section(en ? 'Changes' : '更改', 6, en);
  const agents = section(en ? 'Subagents' : '子智能体', 4, en);
  const checkpoints = section(en ? 'Checkpoints' : '检查点', 8, en);
  const review = action(en ? 'Review repo' : '仓库审查', () => actions.open('git'));
  review.setAttribute('title', en ? 'Review all changes in the repository' : '查看仓库的全部变更');
  files.header.append(review);
  body.append(files.root, agents.root, checkpoints.root);

  const footer = node('footer', 'summary-stats');
  const context = action('', () => actions.open('context'), 'summary-context etl-foot-token');
  const usage = node('b', '', '—');
  const meter = node('span', 'summary-meter');
  const fill = node('span', '');
  meter.append(fill);
  context.append(node('span', '', en ? 'Context & memory' : '上下文与记忆'), usage, meter);
  const tools = action(en ? 'Tool calls' : '工具调用', () => actions.showList('tools'), 'summary-metric etl-foot-tool');
  tools.id = 'etl-foot-tool';
  tools.setAttribute('title', t('etl.toolsTip'));
  const calls = node('b', '', '—');
  tools.append(calls);
  const changes = action(en ? 'Files changed' : '修改文件', () => actions.showList('files'), 'summary-metric etl-foot-files');
  changes.id = 'etl-foot-files';
  changes.setAttribute('title', t('etl.filesTip'));
  for (const button of [tools, changes]) button.setAttribute('aria-controls', 'etl-snapshot-files');
  const total = node('b', '', '0');
  changes.append(total);
  footer.append(context, tools, changes);
  root.append(header, body, footer);

  let agentSignature = '';
  function updateAgents() {
    const rows: Agent[] = window.ChatAgentCards?.summary?.() ?? [];
    const session = actions.session();
    const signature = JSON.stringify([session,rows]);
    if (signature === agentSignature) return;
    agentSignature = signature;
    agents.root.hidden = !rows.length;
    agents.render(rows.length, index => {
      const agent = rows[index];
      const row = action('', () => {
        if (session === actions.session()) window.ChatAgentDrawer?.openCard(agent.id);
      }, 'summary-row summary-agent');
      row.dataset.key = agent.id;
      row.dataset.state = agent.state;
      row.setAttribute('title', agent.name);
      row.append(node('span', 'summary-dot'), node('span', 'summary-name', agent.name), node('small', '', agent.label));
      return row;
    });
  }
  window.addEventListener('ice:agents-changed', updateAgents);
  updateAgents();
  let lastSession = '';
  function onShow() {
    const session = actions.session();
    if (session === lastSession) return;
    lastSession = session;
    body.scrollTop = 0;
    window.ChatAgentCards?.refreshSummary?.();
  }
  let previous: Timeline | undefined;
  let timelineSession = '';
  function updateTimeline(data: Timeline) {
    const session = actions.session();
    if (session === timelineSession && data === previous) return;
    timelineSession = session;
    previous = data;
    total.textContent = String(data.files.length);
    changes.disabled = !data.files.length;
    const names = new Set<string>();
    const duplicates = new Set<string>();
    for (const {path} of data.files) {
      const name = path.split(/[\\/]/).pop()!;
      if (names.has(name)) duplicates.add(name);
      names.add(name);
    }
    files.render(data.files.length, index => {
      const file = data.files[index];
      const deleted = file.op === '删除';
      const row = action('', () => {
        if (actions.session() === session) actions.open(deleted ? 'git' : 'file', deleted ? undefined : file.path);
      }, 'summary-row summary-file');
      const status = deleted ? 'D' : file.op === '新建' ? 'A' : file.op === '移动' ? 'R' : 'M';
      row.dataset.status = status;
      row.dataset.key = file.path;
      const op = en ? {A:'Added',D:'Deleted',R:'Moved',M:'Modified'}[status] : file.op;
      row.setAttribute('aria-label', op + ' · ' + file.path);
      row.setAttribute('title', file.path);
      const parts = file.path.split(/[\\/]/);
      const name = parts.pop()!;
      const directory = parts.join('/') || (duplicates.has(name) ? './' : '');
      row.append(node('span', 'summary-name', name), node('small', 'summary-directory', directory),
        node('b', 'summary-status', status));
      return row;
    });
    checkpoints.render(data.entries.length, index => {
      const item = data.entries[data.entries.length - 1 - index];
      const row = node('div', 'summary-checkpoint');
      row.classList.toggle('is-current', data.cursorMessageId === item.messageId);
      const open = action('', () => {
        if (actions.session() === session) actions.open('execution', item.messageId);
      }, 'summary-row');
      const label = item.preview.trim() || (en ? 'Checkpoint ' : '检查点 ') + (data.entries.length - index);
      open.dataset.key = item.messageId;
      if (data.cursorMessageId === item.messageId) open.setAttribute('aria-current','step');
      open.setAttribute('title', label);
      const date = new Date(item.userMessageTime || item.createdAt);
      const time = node('time', '');
      if (Number.isFinite(date.valueOf())) {
        time.dateTime = date.toISOString();
        time.textContent = date.toLocaleTimeString(en ? 'en-GB' : 'zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
        time.setAttribute('title', date.toLocaleString());
      }
      open.append(node('span', 'summary-dot'), node('span', 'summary-name', label), time);
      row.append(open);
      return row;
    });
  }
  function updateTools(toolCount: string) {
    if (calls.textContent !== toolCount) calls.textContent = toolCount;
  }
  function updateStats(short: string, full: string, ratio: number) {
    if (usage.textContent === short && context.dataset.full === full && context.dataset.ratio === String(ratio)) return;
    context.dataset.full = full;
    context.dataset.ratio = String(ratio);
    context.dataset.pressure = ratio >= .9 ? 'high' : ratio >= .75 ? 'medium' : 'normal';
    usage.textContent = short;
    context.setAttribute('title', full === '—' ? '' : t('etl.contextDetail', { detail: full }));
    meter.hidden = !Number.isFinite(ratio);
    if (!meter.hidden) fill.style.width = Math.max(0, Math.min(100, ratio * 100)) + '%';
  }
  function setActiveList(kind: string) {
    changes.ariaExpanded = String(kind === 'files');
    tools.ariaExpanded = String(kind === 'tools');
  }
  return { root, onShow, updateStats, updateTools, updateTimeline, setActiveList,
    dispose: () => window.removeEventListener('ice:agents-changed', updateAgents) };
}
