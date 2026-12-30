import { el, tr } from './review-ui.ts';
import type { TabHost, TabView } from './workspace-types.ts';

export function mountExecution(host: TabHost): TabView {
  const slot = el('div', 'workspace-execution');
  const note = el('p', 'workspace-execution-note', tr(
    '执行面板未启用。请检查设置中的执行透明层开关和当前服务的支持情况。',
    'The execution panel is off. Check transparency settings and server support.'));
  slot.dataset.unavailable = 'true';
  slot.append(note);
  host.page.append(slot);
  let attached = false;
  function release() {
    if (attached) window.ChatExecutionPlan?.setWorkspaceSlot?.(null);
    attached = false;
  }
  return {
    activate() {
      window.ChatExecutionPlan?.setWorkspaceSlot?.(slot);
      attached = true;
    },
    deactivate: release,
    dispose: release,
  };
}
