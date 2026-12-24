import { it, expect } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beginWorkspaceOperation, WriteLeaseRegistry } from '../../src/core/workspace-coordinator.js';
import { runWithParentLeases } from '../../src/harness/agents/parent-write.js';
import { changeReview } from '../../src/tools/builtin/git-review.js';

it('aliases of a file share a lease across sessions, even when the agent IDs match', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ice-shared-'));
  const a = new WriteLeaseRegistry('alpha'), b = new WriteLeaseRegistry('beta');
  const agent = {agentId:'parent', description:'editor'};
  try {
    const real = path.join(root,'real');
    await fs.mkdir(real);
    await fs.symlink(real, path.join(root,'alias'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(a.acquire(real,'nested/new.txt',agent).ok).toBe(true);
    expect(b.acquire(root,'alias/nested/new.txt',agent)).toMatchObject({ok:false,holder:{sessionId:'alpha'}});
    b.releaseAgent('parent');
    expect(() => beginWorkspaceOperation(real, 'restore')).toThrow('alpha');
    await expect(changeReview(real, {action:'commit', version:'x', message:'test'})).rejects.toThrow('alpha');
    expect(b.acquire(root,'sibling/nested/new.txt',agent).ok).toBe(true);
    expect(b.leasesHeldByOthers('parent',path.join(root,'sibling'))).toEqual([]);
    a.releaseAgent('parent');
    const release = beginWorkspaceOperation(real,'restore');
    try {
      expect(b.acquire(real,'other.txt',agent).ok).toBe(false);
      expect(b.trackCommand(real,'parent')).toContain('restore');
      expect(() => beginWorkspaceOperation(root,'git')).toThrow();
    } finally { release(); }
    expect(b.acquire(real,'nested/new.txt',agent).ok).toBe(true);
  } finally {
    a.releaseAgent('parent');
    b.releaseAgent('parent');
    await fs.rm(root,{recursive:true,force:true,maxRetries:4});
  }
});

it('holds the workspace while a parent command runs and releases it on failure', async () => {
  const registry = new WriteLeaseRegistry('build');
  await expect(runWithParentLeases(registry, process.cwd(), {id:'cmd',name:'run_command',arguments:{command:'build'}}, async () => {
    expect(() => beginWorkspaceOperation(process.cwd(), 'git')).toThrow('build');
    throw Error('cancelled');
  })).rejects.toThrow('cancelled');
  beginWorkspaceOperation(process.cwd(),'git')();
});
