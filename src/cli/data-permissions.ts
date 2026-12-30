import { promises as fs } from 'node:fs';
import path from 'node:path';
import { checkWrite } from './ensure-dir-writable.js';
import { accessDenied, grantDataModify, prepareDataFile, repairTarget } from '../runtime/windows-data-access.js';
import type { DataPaths } from './paths.js';

export const DEFAULT_SKILL_FILES = ['创建技能.md', '创建Agent.md'] as const;

/** The manual action must not pick up overrides pointing outside the selected directory. */
export function managedDataFiles(root: string, paths?: DataPaths) {
  const sessions = paths?.sessionsDir ?? path.join(root, 'sessions');
  const skills = paths?.skillsDir ?? path.join(root, 'skills');
  return [
    paths?.configPath ?? path.join(root, 'config.json'),
    paths?.mcpConfigPath ?? path.join(root, 'mcp.json'),
    paths?.systemPromptPath ?? path.join(root, 'system-prompt.md'),
    ...['user-rules.json', 'scheduled-tasks.json', 'todos.json'].map(name => path.join(root, name)),
    ...['index.json', 'last-active.json'].map(name => path.join(sessions, name)),
    path.join(root, 'runtime', 'token-usage.jsonl'),
    path.join(root, 'memory', 'telemetry.jsonl'),
    path.join(paths?.agentsDir ?? path.join(root, 'agents'), 'plan.json'),
    ...DEFAULT_SKILL_FILES.map(name => path.join(skills, name)),
  ];
}

const subdirs = ['sessions', 'runtime', 'skills', 'agents', 'memory', 'memory-files',
  'user-memory', 'todo-files', 'imagesCache', 'mcpCache', 'output'];

export class InvalidRepairPath extends Error {}

/** For a typed, unsaved path, require an existing iceCoder data folder. Never
 * grant permissions to a random project's config.json, even on localhost. */
async function hasDataMarkers(dir: string) {
  const names = new Set(await fs.readdir(dir));
  return (names.has('config.json') && (names.has('mcp.json') || names.has('system-prompt.md')))
    || (names.has('sessions') && names.has('memory-files') && names.has('mcpCache'));
}

export async function repairDataPermissions(input: string, configured: (string | null)[]) {
  if (process.platform !== 'win32' || !/^[a-z]:[\\/]/i.test(input) || /[\0*?]/.test(input)
    || input.slice(2).includes(':') || input.split(/[\\/]/).includes('..')) throw new InvalidRepairPath();
  const dir = path.resolve(input);
  if (!await repairTarget(dir, true)) throw new InvalidRepairPath();
  if (!configured.some(root => root && !path.relative(root, dir)) && !await hasDataMarkers(dir)) {
    throw new InvalidRepairPath();
  }

  const report = { dataDir: dir, checked: 0, repaired: 0, failed: [] as { name: string; code: string }[] };
  function failed(target: string, error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    report.failed.push({ name: path.relative(dir, target) || '.', code: code === 'EBUSY' ? 'busy' : 'denied' });
  }
  // Fixed list, no recursive ACL changes, project files or link traversal.
  const blocked = new Set<string>();
  for (const target of [dir, ...subdirs.map(name => path.join(dir, name))]) {
    try {
      if (!await repairTarget(target, true)) throw new InvalidRepairPath();
      try {
        await checkWrite(target);
      } catch (error) {
        if (!accessDenied(error) || !await grantDataModify(target, true)) throw error;
        await checkWrite(target);
        report.repaired++;
      }
      report.checked++;
    } catch (error) {
      blocked.add(target);
      if (target !== dir && (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      failed(target, error);
      if (target === dir) return report;
    }
  }
  for (const file of managedDataFiles(dir)) {
    if (blocked.has(path.dirname(file))) continue;
    try {
      const result = await prepareDataFile(file);
      if (result === 'missing') continue;
      if (result === 'skipped') throw new InvalidRepairPath();
      if (result === 'repaired') report.repaired++;
      report.checked++;
    } catch (error) { failed(file, error); }
  }
  return report;
}
