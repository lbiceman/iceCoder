import { tr, el, current, button } from './review-ui.ts';
import { createDeliveryPanel } from './review-delivery.ts';
import { invalidateProjectOverview } from './views/project-overview.ts';
import { createChangesPanel, type Status } from './review-changes.ts';
export { useReviewPrompt } from './review-ui.ts';

type TreeList = {
  trees: { directory: string; branch: string; head: string; current: boolean; locked: boolean }[];
  branches: { name: string; head: string }[];
  revision: string; head: string; carryToken: string; warning: string;
};
type Insights = {
  tokens: Record<string, number>; messages: number; saved: number;
  lastCompact?: { before: number; after: number };
  memories: { filename: string; method: string; freshness: string; confidence?: number }[];
};

import type { Delivery } from '../../types/github-delivery.ts';

export function openReview(tab: 'git' | 'context' | 'trees' | 'delivery' | 'preview' = 'git') {
  if (document.querySelector('dialog.ice-review[open]')) return;
  const id = current();
  const base = '/api/sessions/' + encodeURIComponent(id);
  const dialog = el('dialog', 'ice-review');
  const head = el('header', 'ir-top');
  const area = el('div', 'ir-content');
  const feedback = el('div', 'ir-feedback');
  feedback.setAttribute('role', 'status');
  const gitTab = button(tr('代码审查', 'Review'), () => load('git'));
  const treesTab = button(tr('工作树', 'Worktrees'), () => load('trees'));
  const prTab = button('PR / CI', () => load('delivery'));
  const previewTab=button(tr('应用预览','Preview'),()=>load('preview'));
  const contextTab = button(tr('上下文与记忆', 'Context & memory'), () => load('context'));
  const close = button('×', () => dialog.close(), 'ir-close');
  close.ariaLabel = tr('关闭', 'Close');
  const nav=el('nav','ir-tabs');
  nav.append(gitTab,treesTab,prTab,previewTab,contextTab);
  head.append(nav, button(tr('刷新', 'Refresh'), () => load(tab), 'ir-refresh'), close);
  dialog.append(head, area, feedback);
  dialog.setAttribute('aria-label', tr('项目工作台', 'Project workbench'));
  document.body.append(dialog);
  let generation = 0;
  let pending = false;
  const showStatus = createChangesPanel({
    id, dialog, area, feedback, request, mutate,
    showTrees: () => load('trees'),
    nextRequest: () => ++generation,
    isCurrent: ticket => ticket === generation && dialog.open && id === current(),
  });
  const delivery = createDeliveryPanel({
    id, dialog, area, feedback, pending: () => pending,
    read: signal => request<Delivery>('/review?view=delivery', undefined, signal),
    mutate,
  });
  let previewUrl='';
  let compactPreview=false;
  const checkSession = () => { if (id !== current()) dialog.close(); };
  window.ChatSessionStore?.onChange(checkSession);
  dialog.addEventListener('close', () => {
    delivery.stop();
    generation++;
    window.ChatSessionStore?.offChange(checkSession);
    dialog.remove();
  });
  dialog.showModal();

  async function request<T>(endpoint: string, body?: object, signal?:AbortSignal): Promise<T> {
    if (id !== current()) throw new Error(tr('会话已切换', 'Session changed'));
    const res = await fetch(base + endpoint, body ? {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Ice-Review': '1' },
      body: JSON.stringify(body),
    } : { cache: 'no-store', signal });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || res.statusText);
    return data;
  }

  async function mutate(body: object, confirm?: string, onSuccess?: () => void) {
    if (pending || (confirm && !window.confirm(confirm))) return;
    pending = true;
    area.inert = true;
    feedback.textContent = tr('正在执行 Git 操作…', 'Running Git…');
    try {
      const result = await request<{ session?: { id: string }; committed?: boolean }>('/review', body);
      invalidateProjectOverview();
      onSuccess?.();
      if (!dialog.open || current() !== id) return;
      if (result.session) {
        dialog.close();
        window.ChatSessionStore.fetchSessions(() => {
          if (current() === id) window.ChatPage.openSession(result.session!.id);
        });
        return;
      }
      pending = false;
      await load(tab === 'delivery' ? 'delivery' : 'git');
    } catch (e) {
      feedback.textContent = (e as Error).message;
    } finally {
      pending = false;
      area.inert = false;
    }
  }

  function showContext(data: Insights) {
    const content = el('section', 'ir-context');
    const labels = {
      conversation: tr('对话', 'Conversation'), tools: tr('工具调用与结果', 'Tools'),
      memory: tr('记忆', 'Memory'), summary: tr('摘要与恢复', 'Summary'),
      runtime: tr('系统与运行状态', 'Runtime'),
    };
    const total = Object.values(data.tokens).reduce((sum, n) => sum + n, 0);
    content.append(el('h2', '', total.toLocaleString() + ' tokens'),
      el('p', '', tr('已保存的会话估算值，不含下一轮动态注入和工具定义。', 'Estimate for saved messages. Excludes live injections and tool definitions.')));
    for (const [key, label] of Object.entries(labels)) {
      const row = el('div', 'ir-meter');
      const bar = el('progress');
      bar.max = total || 1;
      bar.value = data.tokens[key];
      row.append(el('span', '', label), bar, el('strong', '', bar.value.toLocaleString()));
      content.append(row);
    }
    if (data.lastCompact) content.append(el('p', '', tr('最近压缩的核心消息 ', 'Last compaction, core messages ') +
      data.lastCompact.before.toLocaleString() + ' → ' + data.lastCompact.after.toLocaleString() + ' tokens'));
    if (data.saved) content.append(el('p', '', tr('工具输出已节省约 ', 'Tool output savings ≈ ') + data.saved.toLocaleString() + ' tokens'));
    content.append(el('h3', '', tr('当前上下文中的记忆来源', 'Memory sources in context')));
    if (!data.memories.length) content.append(el('p', '', tr('暂无召回记录', 'No recalled memories')));
    for (const m of data.memories) {
      const row = el('div', 'ir-memory');
      row.append(el('strong', '', m.filename), el('span', '', [m.method, m.freshness,
        typeof m.confidence === 'number' ? tr('置信度 ', 'Confidence ') + Math.round(m.confidence * 100) + '%' : ''].filter(Boolean).join(' · ')));
      content.append(row);
    }
    area.replaceChildren(content);
  }

  function showWorktrees(data: TreeList) {
    const content = el('section', 'ir-context ir-trees');
    if (data.head) {
      content.append(el('h3', '', tr('新建独立工作树', 'New worktree')));
      const label = el('label', '', tr('选择起点', 'Start from'));
      const picker = el('select');
      picker.append(new Option('HEAD · ' + data.head.slice(0, 8), ''));
      for (const [i, b] of data.branches.entries()) {
        picker.append(new Option(b.name + ' · ' + b.head.slice(0, 8), String(i)));
      }
      label.append(picker);
      content.append(label);
      const base = () => picker.value ? data.branches[Number(picker.value)] : undefined;
      const compare = button(tr('与此分支比较', 'Compare with branch'), async () => {
        const target = base();
        if (!target) return;
        const ticket = ++generation;
        compare.disabled = true;
        feedback.textContent = tr('正在比较提交…', 'Comparing commits…');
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
      copyLabel.append(carry, document.createTextNode(tr('复制已跟踪的改动，保留暂存状态', 'Copy tracked changes, keeping staged edits staged')));
      const refresh = () => {
        compare.disabled = !base() || base()?.head === data.head;
        carry.disabled = !data.carryToken || (base()?.head ?? data.head) !== data.head;
        if (carry.disabled) carry.checked = false;
      };
      picker.onchange = refresh;
      refresh();
      if (data.carryToken) content.append(copyLabel);
      content.append(el('p', '', data.warning || tr('原目录保持不变。仅从当前提交创建时可复制改动，不含未跟踪文件。', 'Original checkout stays intact. Copying requires the current commit and excludes untracked files.')));
      content.append(button(tr('新建工作树', 'Create worktree'), () => {
        const selected = base();
        const choice = selected?.name || 'HEAD';
        void mutate({ action: 'worktree', version: data.revision, baseBranch: selected?.name,
          baseHead: selected?.head, carryToken: carry.checked ? data.carryToken : undefined },
        choice + ' · ' + (carry.checked ? tr('创建新分支和会话，并复制已跟踪改动？', 'Create a branch and session and copy tracked edits?')
          : tr('从该提交创建独立分支、工作目录和新会话？', 'Create a new branch, worktree and session from this commit?')));
      }, 'ir-primary'), compare);
    }
    content.append(el('h3', '', tr('本地工作树', 'Local worktrees') + ' · ' + data.trees.length));
    for (const t of data.trees) {
      const row = el('div', 'ir-memory');
      const info = el('div');
      info.append(el('strong', '', (t.branch || 'HEAD') + ' · ' + t.head.slice(0, 8) + (t.locked ? ' 🔒' : '')),
        el('span', '', t.directory));
      row.append(info, t.current ? el('small', '', tr('当前', 'Current')) :
        button(tr('在新会话打开', 'Open in new chat'), () => mutate({
          action: 'openWorktree', version: data.revision, path: t.directory, baseHead: t.head, baseBranch: t.branch,
        })));
      content.append(row);
    }
    area.replaceChildren(content);
  }

  function showPreview() {
    const panel=el('div','ir-preview');
    const tools=el('form','ir-toolbar');
    const address=el('input');
    address.placeholder='http://localhost:5173';
    address.ariaLabel=tr('本机应用地址','Local app URL');
    address.type='url';
    address.value=previewUrl;
    address.required=true;
    const frame=el('iframe');
    frame.title=tr('本地应用预览','Local application preview');
    frame.referrerPolicy='no-referrer';
    frame.setAttribute('sandbox','allow-scripts allow-forms');
    const help=el('p','ir-empty',tr('输入此设备上的本地开发服务地址。仅支持 localhost、127.0.0.1 或 [::1]。','Enter a running local app on this device. Use localhost, 127.0.0.1 or [::1].'));
    const launch=el('button','',tr('加载','Load'));
    launch.type='submit';
    const resize=button('',()=>{compactPreview=!compactPreview;sync();});
    const sync=()=>{
      resize.textContent=compactPreview?tr('全宽','Full width'):tr('窄屏 390px','Narrow 390px');
      frame.classList.toggle('compact',compactPreview);
    };
    const navigate=()=>{
      try {
        const url=new URL(address.value);
        if(!['http:','https:'].includes(url.protocol)||!['localhost','127.0.0.1','[::1]'].includes(url.hostname)
          ||url.username || url.password || url.origin===location.origin) throw new Error();
        previewUrl=url.href;
        frame.src=previewUrl;
        frame.hidden=false;
        help.hidden=true;
        feedback.textContent='';
      } catch {
        feedback.textContent=tr('请填写另一个端口上的本机 HTTP 或 HTTPS 地址。','Use a local HTTP or HTTPS app on a different port.');
      }
    };
    tools.onsubmit=event=>{event.preventDefault();navigate();};
    sync();
    frame.hidden=true;
    tools.append(address,launch,resize);
    panel.append(tools,help,frame);
    area.replaceChildren(panel);
    if(previewUrl)navigate();
  }

  async function load(next: typeof tab) {
    if (pending) return;
    if (next !== 'delivery') delivery.stop();
    const preserve = next === 'delivery' && !!area.querySelector('.ir-delivery');
    const ticket = ++generation;
    tab = next;
    gitTab.classList.toggle('active', tab === 'git');
    treesTab.classList.toggle('active', tab === 'trees');
    contextTab.classList.toggle('active', tab === 'context');
    prTab.classList.toggle('active', tab === 'delivery');
    previewTab.classList.toggle('active',tab==='preview');
    nav.querySelector('button.active')?.scrollIntoView({block:'nearest',inline:'nearest'});
    feedback.textContent = '';
    if (!preserve) area.replaceChildren(el('p', 'ir-empty', tr('正在加载…', 'Loading…')));
    try {
      if (tab === 'preview') {
        showPreview();
      } else if (tab === 'git') {
        const status = await request<Status>('/review');
        if (ticket === generation) showStatus(status);
      } else if (tab === 'delivery') {
        await delivery.refresh();
      } else if (tab === 'trees') {
        const trees = await request<TreeList>('/review?view=worktrees');
        if (ticket === generation) showWorktrees(trees);
      } else {
        const data = await request<Insights>('/context-insights');
        if (ticket === generation) showContext(data);
      }
    } catch (e) {
      if (ticket === generation) area.replaceChildren(el('p', 'ir-empty', (e as Error).message));
    }
  }
  void load(tab);
}
