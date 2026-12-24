import { getLocale } from '../i18n.ts';

interface SessionEntry { id:string; title:string; updatedAt:number; lastActivityAt?:number; messageCount?:number }
interface SessionSource {
  getSessions(): SessionEntry[];
  getSessionWorkspace(id:string): string;
  getActiveSessionId(): string;
  getRunPhase?(id:string): string;
}

interface Overview { branch:string; changed:number }
let cached: { key:string; until:number; value:Promise<Overview | null> } | undefined;

// Both mobile and desktop receive store updates. Share one short-lived read for the active workspace.
function summary(id:string, key:string) {
  if (cached?.key === key && cached.until > Date.now()) return cached.value;
  const value = fetch('/api/sessions/' + encodeURIComponent(id) + '/review?view=overview', {cache:'no-store'})
    .then(async response => {
      if (!response.ok) return null;
      const data = await response.json();
      return typeof data?.branch === 'string' && Number.isSafeInteger(data.changed) ? data as Overview : null;
    }).catch(() => null);
  cached = {key, until:Date.now()+15_000, value};
  return value;
}

export function invalidateProjectOverview() { cached = undefined; }

function projectName(value: string) {
  return value.split(/[\\/]/).filter(Boolean).pop() || value;
}

function sessionTime(when: number, en: boolean) {
  if (!when) return '';
  const date = new Date(when);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) {
    return date.toLocaleTimeString(en ? 'en-GB' : 'zh-CN', {hour:'2-digit', minute:'2-digit', hour12:false});
  }
  return date.toLocaleDateString(en ? 'en-US' : 'zh-CN', {
    month: 'short', day:'numeric', year: date.getFullYear() === today.getFullYear() ? undefined : 'numeric',
  });
}

const versions = new WeakMap<HTMLElement, string>();

export function updateProjectOverview(root:HTMLElement, store: SessionSource,
    compactPath:(value:string)=>string, open:(id:string)=>void) {
  const active = store.getActiveSessionId();
  const en = getLocale() === 'en';
  const workspace = store.getSessionWorkspace?.(active) || '';
  const heading = root.querySelector<HTMLElement>('.chat-welcome-title');
  if (heading) {
    heading.textContent = projectName(workspace) || (en ? 'Workspace' : '工作区');
    heading.title = workspace;
  }
  const current = root.querySelector<HTMLButtonElement>('.ice-current-project');
  if (current) {
    const key = JSON.stringify([active, workspace]);
    const branch = current.querySelector<HTMLElement>('.ice-branch');
    const changes = current.querySelector<HTMLElement>('.ice-changes');
    const review = en ? 'Review changes' : '审查改动';
    if (versions.get(current) !== key) {
      versions.set(current, key);
      current.hidden = !workspace;
      delete current.dataset.workspaceTool;
      branch.hidden = true;
      branch.querySelector('bdi').textContent = '';
      changes.textContent = review;
      current.title = review;
      current.ariaLabel = review;
    }
    if (active && workspace) void summary(active, key).then(data => {
      if (versions.get(current) !== key || active !== store.getActiveSessionId()) return;
      branch.hidden = !data;
      branch.querySelector('bdi').textContent = data?.branch || '';
      if (!data) {
        current.dataset.workspaceTool = 'files';
        changes.textContent = compactPath(workspace);
        current.title = workspace;
        current.ariaLabel = (en ? 'Browse files' : '浏览文件') + ' · ' + workspace;
        return;
      }
      delete current.dataset.workspaceTool;
      const count = data?.changed || 0;
      changes.textContent = !count ? (en ? 'Clean' : '工作区干净')
        : en ? count + (count === 1 ? ' change' : ' changes') : count + ' 个文件有改动';
      current.title = [review, data.branch].join(' · ');
      current.ariaLabel = current.title + ' · ' + changes.textContent;
    });
  }

  const recent = root.querySelector<HTMLElement>('.ice-recent');
  if (!recent || !store.getSessions) return;
  const labels: Record<string,string> = en
    ? {running:'Running', error:'Needs attention', done:'Completed'}
    : {running:'执行中', error:'待处理', done:'已完成'};
  const sessions = store.getSessions().filter(s => s.id !== active)
    .map(s => {
      const phase = store.getRunPhase?.(s.id) || '';
      const project = store.getSessionWorkspace?.(s.id) || '';
      const time = s.lastActivityAt ?? (s.messageCount ? s.updatedAt : 0);
      const priority = phase === 'running' || phase === 'error' ? 2 : project === workspace ? 1 : 0;
      return { id:s.id, title:s.title, time, project, phase, priority };
    })
    .filter(s => s.time || s.phase === 'running' || s.phase === 'error')
    .sort((a,b) => b.priority - a.priority || b.time - a.time).slice(0,3);
  const version = JSON.stringify([workspace, en, sessions]);
  if (versions.get(recent) === version) return;
  versions.set(recent,version);
  recent.hidden = !sessions.length;
  root.querySelector<HTMLElement>('.ice-history-head h2').hidden = !sessions.length;
  recent.replaceChildren();
  for (const session of sessions) {
    const item = document.createElement('button');
    item.type = 'button';
    item.dataset.phase = session.phase;
    const name = document.createElement('span');
    name.className = 'ice-session-name';
    name.textContent = session.title;
    item.append(name);
    if (session.project && session.project !== workspace) {
      const project = document.createElement('span');
      project.className = 'ice-session-project';
      project.textContent = projectName(session.project);
      item.append(project);
    }
    const status = document.createElement('span');
    status.className = 'ice-session-status';
    status.textContent = labels[session.phase] || sessionTime(session.time,en);
    item.title = [session.title, compactPath(session.project), session.time && new Date(session.time).toLocaleString()].filter(Boolean).join(' · ');
    item.append(status);
    item.addEventListener('click', () => open(session.id));
    recent.append(item);
  }
}
