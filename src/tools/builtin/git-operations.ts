import { GitWorkspaceError } from './git-review-errors.js';
import { realpath } from 'node:fs/promises';
import { beginWorkspaceOperation } from '../../core/workspace-coordinator.js';
import { reviewStatus, trackedChanges } from './git-review.js';
import { changed, git, digest } from './git-review-runner.js';
import { gitRefs } from './git-history.js';

const actions = ['stageAll', 'unstageAll', 'createBranch', 'switchBranch', 'trackBranch', 'fastForward', 'fetch',
  'pull', 'push', 'stashSave', 'stashApply'] as const;
export function isRepositoryAction(action: unknown) {
  return typeof action === 'string' && actions.some(value => value === action);
}
interface Operation {
  action: typeof actions[number];
  version: string;
  fileListId?: string;
  confirm?: boolean;
  branch?: string;
  head?: string;
  stash?: string;
  message?: string;
}

export async function repositoryInfo(root: string) {
  const status = await reviewStatus(root);
  const [refs, remotes, upstream, saved] = await Promise.all([
    gitRefs(root), git(root, ['remote']),
    git(root, ['for-each-ref', '--format=%(refname:short)%00%(upstream:remotename)%00%(upstream:remoteref)', 'refs/heads/' + status.branch]),
    git(root, ['stash', 'list', '-n', '50', '--no-show-signature', '--format=%H%x00%gs']),
  ]);
  const tracking = upstream.split('\n').map(line => line.split('\0')).find(row => row[0] === status.branch);
  const names = remotes.trim().split('\n').filter(name => name && !name.startsWith('-'));
  const localNames = new Set(refs.filter(ref => ref.kind === 'local').map(ref => ref.name));
  const prefixes = names.map(name => name + '/').sort((a, b) => b.length - a.length);
  const trackable = refs.flatMap(ref => {
    if (ref.kind !== 'remote') return [];
    const prefix = prefixes.find(value => ref.name.startsWith(value));
    if (!prefix) return [];
    const local = ref.name.slice(prefix.length);
    return !local || /^-|^HEAD$|^@/.test(local) || localNames.has(local) ? [] : [{ name: ref.name, local, head: ref.head }];
  });
  const remote = tracking && names.includes(tracking[1]) ? tracking[1] : names.includes('origin') ? 'origin' : names.length === 1 ? names[0] : '';
  const destination = remote && remote === tracking?.[1] && tracking[2]?.startsWith('refs/heads/')
    ? tracking[2].slice(11) : status.branch;
  const target = refs.find(r => r.kind === 'remote' && r.name === remote + '/' + destination);
  const attached = !!status.head && refs.some(r => r.kind === 'local' && r.name === status.branch && r.head === status.head);
  const [endpoint, pushEndpoint, counts] = await Promise.all([
    remote ? git(root, ['remote', 'get-url', remote]) : '',
    remote ? git(root, ['remote', 'get-url', '--push', '--all', remote]) : '',
    target && status.head ? git(root, ['rev-list', '--left-right', '--count', status.head + '...' + target.head]) : '',
  ]);
  const [ahead, behind] = counts.trim().split(/\s+/).map(Number);
  const stashes = saved.split('\n').filter(Boolean).map(row => {
    const [hash, title] = row.split('\0');
    return { hash, title: title?.slice(0, 240) };
  });
  const conflict = status.files.some(f => f.status === 'U');
  const dirty = status.files.some(f => f.status !== '?');
  const tracked = !conflict && dirty && status.head ? await trackedChanges(root).catch(() => undefined) : undefined;
  const version = digest(JSON.stringify([status.revision, status.fileListId, refs, trackable, remote, destination,
    endpoint, pushEndpoint, stashes, tracked?.token]));
  return { version, refs, trackable, branch: status.branch, head: status.head, attached, remote, destination,
    ahead: counts ? ahead : null, behind: counts ? behind : null, clean: !dirty, conflict, stashes,
    canStash: !!tracked, canPush: !!remote && pushEndpoint.trim().split('\n').length === 1 };
}

export async function changeRepository(root: string, req: Operation, sessionId?: string) {
  if (!isRepositoryAction(req.action) || req.confirm !== true) throw new GitWorkspaceError('confirm_required');
  const cwd = await realpath(root);
  const release = beginWorkspaceOperation(cwd, 'Git 操作', sessionId);
  try {
    if (req.action === 'stageAll' || req.action === 'unstageAll') {
      const status = await reviewStatus(root);
      if (req.version !== status.revision || req.fileListId !== status.fileListId) throw changed();
      if (status.files.some(f => f.status === 'U')) throw new GitWorkspaceError('unresolved');
      const unstage = req.action === 'unstageAll';
      const paths = status.files.filter(f => f.staged === unstage).map(f => f.path);
      if (!paths.length || paths.some(p => p.includes('\uFFFD') || p.endsWith('/'))) throw changed();
      // Only the visible snapshot's paths, including literal dashes, spaces and newlines.
      const flags = ['--pathspec-from-file=-', '--pathspec-file-nul'];
      await git(root, [...(unstage ? ['reset', '-q'] : ['add', '-A']), ...flags], paths.join('\0') + '\0');
      return { ok: true };
    }

    const info = await repositoryInfo(root);
    if (info.version !== req.version) throw changed();
    const { branch, head, remote, destination } = info;
    const clean = () => {
      if (!info.clean) throw new GitWorkspaceError('dirty');
    };
    const requireRemote = () => {
      if (!remote) throw new GitWorkspaceError('no_remote');
    };
    switch (req.action) {
      case 'createBranch': {
        const name = req.branch;
        if (!head || info.conflict || typeof name !== 'string' || name.length > 200 || /^-|^HEAD$|^@|[\0\r\n]/.test(name)) {
          throw new GitWorkspaceError('invalid_branch');
        }
        await git(root, ['check-ref-format', 'refs/heads/' + name]);
        await git(root, ['switch', '-c', name, head]);
        break;
      }
      case 'trackBranch': {
        clean();
        const ref = info.trackable.find(r => r.name === req.branch && r.head === req.head);
        if (!ref) throw changed();
        await git(root, ['checkout', '--no-overwrite-ignore', '--no-guess', '-b', ref.local, '--track', 'refs/remotes/' + ref.name]);
        break;
      }
      case 'switchBranch':
      case 'fastForward': {
        clean();
        const ref = info.refs.find(r => r.kind === 'local' && r.name === req.branch && r.head === req.head);
        if (!ref || ref.name.startsWith('-') || ref.name === branch) throw changed();
        if (req.action === 'switchBranch') {
          await git(root, ['checkout', '--no-overwrite-ignore', '--no-guess', ref.name]);
        } else {
          if (!info.attached) throw changed();
          await git(root, ['merge', '--ff-only', '--no-overwrite-ignore', ref.head]);
        }
        break;
      }
      case 'fetch':
        requireRemote();
        await git(root, ['fetch', '--no-recurse-submodules', remote]);
        break;
      case 'pull': {
        requireRemote();
        clean();
        if (!info.attached) throw changed();
        await git(root, ['fetch', '--no-recurse-submodules', remote, 'refs/heads/' + destination + ':refs/remotes/' + remote + '/' + destination]);
        const latest = await reviewStatus(root);
        if (latest.branch !== branch || latest.head !== head || latest.files.some(f => f.status !== '?')) throw changed();
        const tip = (await git(root, ['rev-parse', '--verify', 'refs/remotes/' + remote + '/' + destination])).trim();
        await git(root, ['merge', '--ff-only', '--no-overwrite-ignore', tip]);
        break;
      }
      case 'push':
        requireRemote();
        if (!info.attached || !info.canPush) throw changed();
        await git(root, ['push', '--porcelain', '--no-follow-tags', '--set-upstream', remote,
          'refs/heads/' + branch + ':refs/heads/' + destination]);
        break;
      case 'stashSave':
        if (!info.canStash) throw changed();
        await git(root, ['stash', 'push', '-m', typeof req.message === 'string' && req.message.trim()
          ? req.message.trim().slice(0, 240) : 'iceCoder · ' + branch]);
        break;
      case 'stashApply': {
        clean();
        const stash = info.stashes.find(item => item.hash === req.stash);
        if (!stash) throw changed();
        await git(root, ['stash', 'apply', '--index', stash.hash]);
        break;
      }
      default: throw changed();
    }
    return { ok: true };
  } finally { release(); }
}
