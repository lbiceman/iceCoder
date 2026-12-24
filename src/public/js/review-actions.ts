import { tr, current, button, el } from './review-ui.ts';

async function openProject() {
  const previous = current();
  const pick = window.iceDesktop?.pickProjectDirectory;
  if (pick) {
    const project = await pick();
    if (project?.trim() && previous === current()) await createSession(project.trim(), previous);
    return;
  }
  if (document.querySelector('dialog.ir-open-project')) return;
  const dialog = el('dialog', 'ice-review ir-open-project');
  const title = tr('打开项目', 'Open project');
  dialog.setAttribute('aria-label', title);
  const form = el('form');
  const label = el('label', '', tr('项目文件夹的绝对路径', 'Absolute project directory'));
  const input = el('input');
  input.value = window.ChatSessionStore?.getSessionWorkspace(previous) || '';
  input.required = true;
  input.autocomplete = 'off';
  input.spellcheck = false;
  label.append(input);
  const feedback = el('p');
  input.oninput = () => { feedback.textContent = ''; };
  feedback.setAttribute('role', 'alert');
  const cancel = button(tr('取消', 'Cancel'), () => dialog.close());
  const submit = el('button', 'active', tr('打开并新建会话', 'Open in new session'));
  submit.type = 'submit';
  form.append(label, feedback, cancel, submit);
  dialog.append(el('h2', '', title), form);
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    if (current() !== previous) return dialog.close();
    const project = input.value.trim();
    if (!/^(?:[a-z]:[\\/]|[\\/]{2}|\/)/i.test(project)) {
      feedback.textContent = tr('请填写完整的绝对路径。', 'Enter the full absolute path.');
      input.focus();
      return;
    }
    feedback.textContent = '';
    submit.disabled = cancel.disabled = input.disabled = true;
    try {
      await createSession(project, previous);
      dialog.close();
    } catch (error) {
      submit.disabled = cancel.disabled = input.disabled = false;
      feedback.textContent = (error as Error).message;
      input.focus();
    }
  };
  dialog.oncancel = event => { if (submit.disabled) event.preventDefault(); };
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
  input.select();
}

async function createSession(project: string, previous: string) {
  const response = await fetch('/api/sessions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: project.trim(), title: project.split(/[\\/]/).filter(Boolean).pop() }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  window.ChatSessionStore.fetchSessions(() => {
    if (current() === previous) window.ChatPage.openSession(data.session.id);
  });
}

document.addEventListener('click', event => {
  const b = event.target instanceof Element && event.target.closest<HTMLButtonElement>('.ice-current-project, .ice-start-actions button, .etl-header .etl-review-open');
  if (!b) return;
  if (b.dataset.reviewTab) {
    const session = current();
    const tab = b.dataset.reviewTab === 'context' ? 'context' : 'git';
    void import('./review-panel.ts').then(({ openReview }) => {
      if (current() === session && b.isConnected) openReview(tab);
    }).catch(() => window.alert(tr('工作台加载失败，请刷新后重试。','Workbench failed to load. Please refresh.')));
  }
  if (b.hasAttribute('data-start-plan')) {
    const input = document.querySelector<HTMLTextAreaElement>('#chat-input');
    if (input) {
      input.value = '/plan ' + input.value.replace(/^\/plan\s*/, '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
    }
  }
  if (b.hasAttribute('data-start-project')) void openProject().catch(e => window.alert(e.message));
});
