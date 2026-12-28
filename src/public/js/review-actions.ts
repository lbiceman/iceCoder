import { getLocale, t } from './i18n.ts';
import { current, button, el, showWorkspace } from './review-ui.ts';
import { previewAddress } from './models/preview-url.ts';
import { sourceLocation } from './models/source-location.ts';
import { openQuickSearch } from './workspace-search.ts';

export async function openProject() {
  const previous = current();
  const pick = window.iceDesktop?.pickProjectDirectory;
  if (pick) {
    const project = await pick(getLocale());
    if (project?.trim() && previous === current()) await createSession(project.trim(), previous);
    return;
  }
  if (document.querySelector('dialog.ir-open-project')) return;
  const dialog = el('dialog', 'ice-review ir-open-project');
  const title = t('project.openProject');
  dialog.setAttribute('aria-label', title);
  const form = el('form');
  const label = el('label', '', t('project.projectPath'));
  const input = el('input');
  input.value = window.ChatSessionStore?.getSessionWorkspace(previous) || '';
  input.required = true;
  input.autocomplete = 'off';
  input.spellcheck = false;
  label.append(input);
  const feedback = el('p');
  input.oninput = () => { feedback.textContent = ''; };
  feedback.setAttribute('role', 'alert');
  const cancel = button(t('common.cancel'), () => dialog.close());
  const submit = el('button', 'active', t('project.createSession'));
  submit.type = 'submit';
  form.append(label, feedback, cancel, submit);
  dialog.append(el('h2', '', title), form);
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    if (current() !== previous) return dialog.close();
    const project = input.value.trim();
    if (!/^(?:[a-z]:[\\/]|[\\/]{2}|\/)/i.test(project)) {
      feedback.textContent = t('project.absolutePath');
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
  if (!response.ok) throw new Error(data.code === 'invalid_project_directory' ? t('project.invalidDirectory') : data.error || t('common.requestFailed'));
  window.ChatSessionStore.fetchSessions(() => {
    if (current() === previous) window.ChatPage.openSession(data.session.id);
  });
}

document.addEventListener('click', event => {
  const target = event.target;
  if (!(target instanceof Element) || event.defaultPrevented) return;
  if (target.closest('[data-home-search]')) {
    openQuickSearch();
    return;
  }
  const reference = target.closest('#chat-messages .msg-content--md .msg-source-link');
  if (reference) {
    const location = sourceLocation(reference.textContent || '');
    if (location) void showWorkspace('file', location.file, location.line);
    return;
  }
  const file = target.closest<HTMLButtonElement>('#etl-snapshot-files button[data-workspace-file]');
  if (file?.dataset.workspaceFile && file.dataset.sessionId === current() && !file.disabled) {
    void showWorkspace('file', file.dataset.workspaceFile);
    return;
  }
  const trigger = target.closest<HTMLElement>('[data-workspace-tool]');
  const tool = trigger?.dataset.workspaceTool;
  if (tool === 'toggle' || tool === 'terminal' || tool === 'files' || tool === 'review' || tool === 'execution') {
    void showWorkspace(tool);
    return;
  }
  const link = !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey
    ? target.closest<HTMLAnchorElement>('#chat-messages a[href]') : null;
  const local = link && previewAddress(link.href);
  if (target.closest('[data-app-preview]') || local) {
    event.preventDefault();
    void showWorkspace('preview', local?.href);
    return;
  }
  const b = event.target instanceof Element && event.target.closest<HTMLButtonElement>('.ice-current-project, .ice-start-actions button');
  if (!b) return;
  if (b.dataset.reviewTab) {
    const tab = b.dataset.reviewTab === 'context' ? 'context' : 'git';
    void showWorkspace(tab);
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
