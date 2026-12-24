import { getLocale } from '../i18n.ts';

interface SessionEntry { id:string; title:string; updatedAt:number; messageCount?:number }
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

export function updateProjectOverview(root:HTMLElement, store: SessionSource,
    compactPath:(value:string)=>string, open:(id:string)=>void) {
  const active = store.getActiveSessionId();
  const en = getLocale() === 'en';
  const workspace = store.getSessionWorkspace?.(active) || '';
  const current = root.querySelector<HTMLButtonElement>('.ice-current-project');
  if (current) {
    current.hidden = !workspace;
    current.title = workspace;
    const name = document.createElement('strong');
    name.textContent = workspace.split(/[\\/]/).filter(Boolean).pop() || workspace;
    current.replaceChildren(name);
    const info = document.createElement('span');
    current.append(info);
    if (active && workspace) void summary(active, JSON.stringify([active, workspace])).then(data => {
      if (!data || active !== store.getActiveSessionId() || !current.contains(info)) return;
      const count = en ? data.changed + (data.changed === 1 ? ' change' : ' changes') : data.changed + ' 个文件有改动';
      info.textContent = data.branch + ' · ' + (data.changed ? count : en ? 'Clean' : '工作区干净');
    });
  }
  const recent = root.querySelector<HTMLElement>('.ice-recent');
  if (!recent || !store.getSessions) return;
  const labels: Record<string,string> = en
    ? {running:'Running', error:'Needs attention', done:'Completed'}
    : {running:'执行中', error:'待处理', done:'已完成'};
  const sessions = store.getSessions().filter(s => s.id !== active && s.messageCount)
    .map(s => ({...s, phase:store.getRunPhase?.(s.id) || ''}))
    .sort((a,b) => Number(b.phase === 'running' || b.phase === 'error')
      - Number(a.phase === 'running' || a.phase === 'error') || b.updatedAt - a.updatedAt).slice(0,4);
  recent.hidden = !sessions.length;
  const label = document.createElement('h2');
  label.className = 'chat-welcome-section-title';
  label.textContent = en ? 'Continue working' : '继续上次的工作';
  recent.replaceChildren(label);
  for (const session of sessions) {
    const item = document.createElement('button');
    item.type = 'button';
    const name = document.createElement('span');
    name.textContent = session.title;
    const project = document.createElement('span');
    project.textContent = [labels[session.phase], compactPath(store.getSessionWorkspace(session.id))].filter(Boolean).join(' · ');
    item.title = session.title + ' · ' + project.textContent;
    item.append(name, project);
    item.addEventListener('click', () => open(session.id));
    recent.append(item);
  }
}
