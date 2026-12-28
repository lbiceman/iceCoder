interface RestorePlan {
  restore: string[];
  remove: string[];
  preserve: string[];
  readOnly?: string[];
}

function isPaths(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(path => typeof path === 'string');
}

/** A read-only file must be individually selected. Never infer approval from an old dialog. */
export async function loadRestorePreview(session: string, message: string, en: boolean) {
  const response = await fetch('/api/sessions/' + encodeURIComponent(session) + '/chapters/' +
    encodeURIComponent(message) + '/restore-preview', { cache: 'no-store' });
  if (!response.ok) throw new Error('Restore preview unavailable');
  const plan: RestorePlan = await response.json();
  if (![plan.preserve, plan.restore, plan.remove, plan.readOnly ?? []].every(isPaths)) {
    throw new Error('Invalid restore preview');
  }

  const readOnly = new Set(plan.readOnly);
  const selected = new Set<string>();
  const content = document.createElement('div');
  content.className = 'restore-preview';
  for (const [paths, title] of [
    [plan.preserve, en ? 'Keep external or unverified changes' : '保留外部改动及无法核验的文件'],
    [plan.remove, en ? 'Remove' : '删除'],
    [plan.restore, en ? 'Restore' : '恢复'],
  ] as const) {
    if (!paths.length) continue;
    const group = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = title + ' (' + paths.length + ')';
    group.append(summary);
    group.open = paths.length <= 6 || paths.some(path => readOnly.has(path));
    for (const path of paths) {
      const row = document.createElement('label');
      if (readOnly.has(path)) {
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.addEventListener('change', () => check.checked ? selected.add(path) : selected.delete(path));
        row.append(check, en ? 'Read-only · ' : '只读 · ');
      }
      row.append(path);
      group.append(row);
    }
    content.append(group);
  }
  if (readOnly.size) {
    const note = document.createElement('p');
    note.textContent = en ? 'Unchecked read-only files are kept. Restored files stay read-only.'
      : '默认保留只读文件。勾选后才执行相应操作，恢复后仍为只读。';
    content.prepend(note);
  }
  return { content, selected };
}
