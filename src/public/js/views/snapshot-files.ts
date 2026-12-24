import { t } from '../i18n.ts';

interface ChangedFile { path: string; op: string }
interface FileActions {
  activeSession: () => string;
  notify: (message: string, type: string) => void;
  warn: (where: string, error: unknown) => void;
}

function snapshotFileName(n: string) {
  const idx = n.lastIndexOf('/');
  return idx >= 0 ? n.slice(idx + 1) : n;
}

function snapshotFileOpLabel(op: string) {
  if (op === '新建') return t('etl.fileOp.add', undefined);
  if (op === '删除') return t('etl.fileOp.delete', undefined);
  if (op === '移动') return t('etl.fileOp.move', undefined);
  return t('etl.fileOp.edit', undefined);
}

function snapshotFileBadgeClass(op: string) {
  if (op === '新建') return 'etl-snapshot-file-badge--add';
  if (op === '删除') return 'etl-snapshot-file-badge--del';
  if (op === '移动') return 'etl-snapshot-file-badge--move';
  return 'etl-snapshot-file-badge--edit';
}

export function createSnapshotFilesView({ activeSession, notify, warn }: FileActions) {
  const opening = new Set<string>();

  async function openFile(sessionId: string, path: string, button: HTMLButtonElement) {
    const key = JSON.stringify([sessionId, path]);
    if (!path || sessionId !== activeSession() || opening.has(key)) return;
    opening.add(key);
    button.disabled = true;
    try {
      const response = await fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/open-file', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      });
      const data = await response.json();
      if (!response.ok && sessionId === activeSession()) {
        notify(data?.error || t('etl.locateFileFailed', undefined), 'error');
      }
    } catch (error) {
      if (sessionId === activeSession()) {
        warn('openSnapshotChangedFile', error);
        notify(t('etl.locateFileFailed', undefined), 'error');
      }
    } finally {
      opening.delete(key);
      button.disabled = false;
    }
  }

  function buildSnapshotFileItem(file: ChangedFile, sessionId: string) {
    const li = document.createElement('li');
    li.className = 'etl-snapshot-file';
    li.setAttribute('role', 'listitem');

    const badge = document.createElement('span');
    badge.className = `etl-snapshot-file-badge ${snapshotFileBadgeClass(file.op)}`;
    badge.textContent = snapshotFileOpLabel(file.op);

    const nameEl = document.createElement('button');
    nameEl.type = 'button';
    nameEl.className = 'etl-snapshot-file-name';
    nameEl.textContent = snapshotFileName(file.path) || file.path;
    nameEl.title = file.path;
    nameEl.setAttribute('aria-label', t('etl.viewFile', { path: file.path }));
    nameEl.dataset.workspaceFile = file.path;
    nameEl.dataset.sessionId = sessionId;
    nameEl.disabled = file.op === '删除';

    const reveal = document.createElement('button');
    reveal.type = 'button';
    reveal.className = 'etl-snapshot-file-reveal';
    reveal.textContent = t('etl.reveal', undefined);
    reveal.title = t('etl.locateFileTitle', undefined);
    reveal.setAttribute('aria-label', t('etl.locateFile', { path: file.path }));
    reveal.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      void openFile(sessionId, file.path, reveal);
    });

    li.appendChild(badge);
    li.appendChild(nameEl);
    li.appendChild(reveal);
    return li;
  }

  return function render(root: Element, changed: readonly ChangedFile[]) {
    const sessionId = activeSession();
    const titleEl = root.querySelector('.etl-files-sheet-title');
    const countEl = root.querySelector('#etl-snapshot-files-count');
    const emptyEl = root.querySelector('.etl-snapshot-files-empty');
    const list = root.querySelector('#etl-snapshot-files-list');
    if (!list) return;
    const files = changed.slice(0, 200);
    if (titleEl) titleEl.textContent = files.length ? t('etl.changedFilesCount', { n: files.length }) : t('etl.changedFiles', undefined);
    if (countEl) countEl.textContent = files.length ? t('etl.filesCount', { n: files.length }) : t('etl.noFiles', undefined);
    if (emptyEl) emptyEl.textContent = t('etl.noChanges', undefined);
    list.innerHTML = '';
    if (!files.length) {
      if (emptyEl) emptyEl.classList.remove('hidden');
      list.classList.add('hidden');
      return;
    }
    if (emptyEl) emptyEl.classList.add('hidden');
    list.classList.remove('hidden');
    for (let i = 0; i < files.length; i++) {
      list.appendChild(buildSnapshotFileItem(files[i], sessionId));
    }
  };
}
