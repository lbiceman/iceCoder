import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createAgentWorktree, removeAgentWorktree } from '../../src/harness/agents/agent-worktree.js';
import { resolveGitExecutable } from '../../src/tools/builtin/git-tool.js';
import { reviewStatus } from '../../src/tools/builtin/git-review.js';
import { compareCommits, gitHistory } from '../../src/tools/builtin/git-history.js';
import { changeRepository, repositoryInfo } from '../../src/tools/builtin/git-operations.js';

describe('Git repository sidebar', () => {
  let root: string, dir: string;
  const git = (...args: string[]) => execFileSync(resolveGitExecutable(), args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
  const save = (content: string) => writeFile(path.join(root, '示例 file.txt'), content);
  const run = async (action: Parameters<typeof changeRepository>[1]['action'], args = {}) =>
    changeRepository(root, { action, confirm: true, version: (await repositoryInfo(root)).version, ...args });
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'ice-git-actions-'));
    root = dir;
    git('init', '-q', '-b', 'main', 'repo');
    root = path.join(dir, 'repo');
    git('config', 'user.name', 'Tester');
    git('config', 'user.email', 'tester@example.invalid');
    git('config', 'commit.gpgSign', 'false');
    git('config', 'core.autocrlf', 'false');
    await save('first\n');
    git('add', '.');
    git('commit', '-qm', '初始提交');
  });
  afterEach(async () => rm(dir, { recursive: true, force: true, maxRetries: 5 }));

  it('follows a literal file path across renames and excludes unrelated commits', async () => {
    const file = '-[new] 中文.txt';
    git('mv','--','示例 file.txt',file);
    git('commit','-qm','rename');
    await save('another file');
    git('add','.');
    git('commit','-qm','unrelated');
    const log = await gitHistory(root,undefined,0,file);
    expect(log.entries.map(item=>item.title)).toEqual(['rename','初始提交']);
    expect((await gitHistory(root,log.head,1,file)).entries[0].title).toBe('初始提交');
    for (const invalid of ['../outside', '/absolute', 'C:/outside','a/../b','']) {
      await expect(gitHistory(root,undefined,0,invalid)).rejects.toThrow();
    }
  });

  it('compares exact commits in either direction, including a root commit and annotated tag', async () => {
    git('tag', '-a', 'v1', '-m', 'first');
    await save('second\n');
    git('commit', '-qam', 'second');
    await save('excluded\n');
    const log = await gitHistory(root);
    const [to, from] = log.entries;
    expect(to.parent).toBe(from.hash);
    expect(log.refs).toContainEqual({ name: 'v1', kind: 'tag', head: from.hash });
    const first = await compareCommits(root, 'empty', from.hash);
    expect(first.files?.[0].status).toBe('A');
    const delta = await compareCommits(root, from.hash, to.hash);
    const patch = await compareCommits(root, from.hash, to.hash, '示例 file.txt', delta.revision);
    expect(patch.hunks?.join('')).toContain('+second');
    expect(patch.hunks?.join('')).not.toContain('excluded');
    git('add', '.');
    await save('excluded\nunstaged\n');
    const working = await compareCommits(root, from.hash, 'WORKTREE');
    const view = () => compareCommits(root, from.hash, 'WORKTREE', '示例 file.txt', working.revision);
    const live = await view();
    expect(live.hunks?.join('')).toContain('+excluded\n+unstaged');
    expect(live.writable).toBe(false);
    await save('newer\n');
    await expect(view()).rejects.toThrow(/刷新/);
    await expect(compareCommits(root, to.hash, from.hash, '示例 file.txt', delta.revision)).rejects.toThrow();
    await expect(compareCommits(root, 'HEAD~1', '--help')).rejects.toThrow();
    await expect(compareCommits(root, from.hash, to.hash, '../outside', delta.revision)).rejects.toThrow();
    expect((await gitHistory(root, log.head, 1)).entries[0].hash).toBe(from.hash);
  }, 30000);

  it('only stages the confirmed paths and preserves edits when unstaging', async () => {
    await save('changed');
    const all = async (action: 'stageAll' | 'unstageAll') => {
      const { revision, fileListId } = await reviewStatus(root);
      return { action, version: revision, fileListId, confirm: true };
    };
    const stale = await all('stageAll');
    await writeFile(path.join(root, '-new.txt'), 'new');
    await expect(changeRepository(root, stale)).rejects.toThrow();
    await changeRepository(root, await all('stageAll'));
    expect((await reviewStatus(root)).files.every(f => f.staged)).toBe(true);
    await changeRepository(root, await all('unstageAll'));
    expect((await reviewStatus(root)).files.some(f => f.staged)).toBe(false);
    expect(await readFile(path.join(root, '示例 file.txt'), 'utf8')).toBe('changed');
  }, 30000);

  it('creates and switches branches, fast-forwards and retains stashes on apply', async () => {
    await expect(run('createBranch', { branch: '--help' })).rejects.toThrow();
    await expect(run('createBranch', { branch: 'topic', confirm: false })).rejects.toThrow();
    await run('createBranch', { branch: 'topic' });
    const main = git('rev-parse', 'main');
    await save('saved');
    await expect(run('switchBranch', { branch: 'main', head: main })).rejects.toThrow();
    await run('stashSave', { message: 'test' });
    const info = await repositoryInfo(root);
    const stash = info.stashes[0].hash;
    await run('stashApply', { stash });
    expect(git('stash', 'list')).toContain('test');
    git('commit', '-qam', 'topic');
    const head = git('rev-parse', 'HEAD');
    await run('switchBranch', { branch: 'main', head: main });
    await run('fastForward', { branch: 'topic', head });
    expect(git('rev-parse', 'HEAD')).toBe(head);
  }, 30000);

  it('checks out a fetched remote branch once and rejects stale or conflicting branch names', async () => {
    const remote = path.join(dir, 'origin.git');
    git('init', '-q', '--bare', '-b', 'main', remote);
    git('remote', 'add', 'origin', remote);
    git('push', '-q', 'origin', 'HEAD:refs/heads/feature/list');
    const info = await repositoryInfo(root);
    const branch = 'origin/feature/list';
    expect(info.trackable).toEqual([{ name: branch, local: 'feature/list', head: info.head }]);
    await expect(run('trackBranch', { branch, head: 'invalid' })).rejects.toThrow();
    await run('trackBranch', { branch, head: info.head });
    expect(git('rev-parse', '--abbrev-ref', '@{upstream}')).toBe(branch);
    await expect(run('trackBranch', { branch, head: info.head })).rejects.toThrow();
  }, 30000);

  it('delivers parallel worktrees from independent processes to the confirmed remote only', async () => {
    const remote = path.join(dir,'local.git');
    const other = path.join(dir,'other.git');
    for (const dest of [remote,other]) git('init','-q','--bare','-b','main',dest);
    git('remote','add','origin',remote);
    await writeFile(path.join(dir,'parallel.fixture'),'');
    const files = ['notes.md','数据.txt','module.ts'];
    const trees = await Promise.all(files.map(file => createAgentWorktree(root,[file])));
    try {
      const results = await Promise.allSettled(trees.map(tree => promisify(execFile)(process.execPath,
        ['--import','tsx','test/fixtures/parallel-worktree.ts',JSON.stringify(tree)],
        {windowsHide:true, timeout:30000})));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
      expect(git('diff','--cached')).toBe('');
      git('add','--',...files);
      git('commit','-qm','parallel results');
      const version = (await repositoryInfo(root)).version;
      git('remote','set-url','--push','origin',other);
      await expect(run('push',{version})).rejects.toThrow();
      expect(git('--git-dir='+other,'branch','--list')).toBe('');
      git('remote','set-url','--push','origin',remote);
      await run('push');
      for (const file of files) expect(git('--git-dir='+remote,'show','main:'+file)).toBe(file);
    } finally {
      await Promise.all(trees.map(removeAgentWorktree));
    }
  },60000);
  it('pushes only to a temporary bare remote and pulls fast-forward only', async () => {
    const remote = path.join(dir, 'origin.git');
    git('init', '-q', '--bare', '-b', 'main', remote);
    git('remote', 'add', 'origin', remote);
    await run('push');
    const upstream = path.join(dir, 'second');
    git('clone', '-q', remote, upstream);
    git('-C', upstream, '-c', 'user.name=B', '-c', 'user.email=b@example.invalid', '-c', 'commit.gpgSign=false',
      'commit', '--allow-empty', '-qm', 'upstream');
    git('-C', upstream, 'push', '-q');
    await run('fetch');
    expect((await repositoryInfo(root)).behind).toBe(1);
    await run('pull');
    expect(git('log', '-1', '--format=%s')).toBe('upstream');
    git('commit', '--allow-empty', '-qm', 'local');
    git('-C', upstream, '-c', 'user.name=B', '-c', 'user.email=b@example.invalid', '-c', 'commit.gpgSign=false',
      'commit', '--allow-empty', '-qm', 'diverged');
    git('-C', upstream, 'push', '-q');
    await expect(run('pull')).rejects.toThrow();
    await expect(run('push')).rejects.toThrow();
    expect(git('log', '-1', '--format=%s')).toBe('local');
  }, 45000);
});
