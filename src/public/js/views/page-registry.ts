import { t } from '../i18n.ts';

interface PageController {
  render: (root: HTMLElement, sessionId?: string) => void;
  onActivate?: () => void;
  onDeactivate?: () => void;
  destroy?: () => void;
}
interface Page {
  shell: 'desktop' | 'mobile';
  root: HTMLElement | null;
  mounted: boolean;
  resolve: () => PageController | undefined;
  keepAlive: boolean;
}

/** Resolve controllers at mount time. The shell can start before optional pages register. */
export function createPageRegistry(host: Window) {
  const desktop = (resolve: Page['resolve'], keepAlive = false):Page =>
    ({ shell:'desktop', root:null, mounted:false, resolve, keepAlive });
  const mobile = (resolve: Page['resolve'], keepAlive = false):Page =>
    ({ shell:'mobile', root:null, mounted:false, resolve, keepAlive });
  const pages: Record<string,Page> = {
    chat: desktop(() => host.ChatPage, true),
    settings: desktop(() => host.SettingsPage || host.ConfigPage, true),
    memory: desktop(() => host.MemoryPage),
    agents: desktop(() => host.AgentsPage),
    skills: desktop(() => host.SkillsPage),
    rules: desktop(() => host.RulesPage),
    tasks: desktop(() => host.TasksPage),
    todos: desktop(() => host.TodosPage),
    stats: desktop(() => host.StatsPage),
    work: mobile(() => host.MobileWorkPage, true),
    workChat: mobile(() => host.MobileChatPage, true),
    mMemory: mobile(() => host.MobileMemoryPage),
    mAgents: mobile(() => host.MobileAgentsPage),
    mSkills: mobile(() => host.MobileSkillsPage),
    mRules: mobile(() => host.MobileRulesPage),
    mTasks: mobile(() => host.MobileTasksPage),
    mTodos: mobile(() => host.MobileTodosPage),
    mConfig: mobile(() => host.MobileConfigPage, true),
  };

  const knowledge = () => import('../pages/knowledge.ts');
  const tasks = () => import('../pages/tasks.ts');
  const load: Record<string, () => Promise<unknown>> = {
    memory:knowledge, agents:knowledge, skills:knowledge, rules:knowledge,
    mMemory:knowledge, mAgents:knowledge, mSkills:knowledge, mRules:knowledge,
    tasks, todos:tasks, mTasks:tasks, mTodos:tasks,
    stats: () => import('../stats-page.ts'),
  };
  let generation = 0;

  function leave(previous:string, next:string) {
    if (previous !== next) generation++;
    const entry = pages[previous];
    if (!entry?.mounted || previous === next) return;
    const controller = entry.resolve();
    if (!entry.keepAlive) {
      controller?.destroy?.();
      entry.mounted = false;
    } else if (previous === 'mConfig') host.ConfigPage?.onDeactivate?.();
    else if (previous === 'settings') controller?.onDeactivate?.();
  }

  function mount(page:string, root:HTMLElement, sessionId?:string) {
    const entry = pages[page];
    const controller = entry.resolve();
    if (!controller) {
      if (!load[page]) return;
      // The hidden chat view may mount while the initial route is still loading.
      const ticket = ++generation;
      root.textContent = t('common.loadingPage');
      void load[page]().then(() => {
        if (ticket !== generation) return;
        if (!entry.resolve()) throw Error('Page failed to register');
        root.replaceChildren();
        mount(page,root,sessionId);
      }).catch(() => {
        if (ticket !== generation) return;
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.textContent = t('common.loadFailed') + ' · ' + t('common.retry');
        retry.onclick = () => mount(page,root,sessionId);
        root.replaceChildren(retry);
      });
      return;
    }
    if (!entry.mounted || !entry.keepAlive || (page === 'workChat' && sessionId)) {
      if (page === 'workChat') controller.render(root, sessionId);
      else controller.render(root);
      entry.mounted = true;
    } else if (page === 'mConfig') {
      controller.render(root);
      host.ConfigPage?.onActivate?.();
    } else controller.onActivate?.();
  }
  return {pages, leave, mount};
}
