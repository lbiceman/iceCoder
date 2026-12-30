import { GitWorkspaceError } from './git-review-errors.js';
import { changed, digest, git, requireRoot } from './git-review-runner.js';
import { compareTrees } from './git-review.js';

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const pageSize = 80;

async function commit(root: string, value: string) {
  if (!oid.test(value) || await git(root, ['cat-file', '-t', value]).then(s => s.trim()).catch(() => '') !== 'commit') {
    throw new GitWorkspaceError('invalid_commit');
  }
  return value;
}

export async function gitRefs(root: string) {
  const format = '%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)%00%(symref)';
  const refs = await git(root, ['for-each-ref', '--sort=-committerdate', '--format=' + format,
    'refs/heads/', 'refs/remotes/', 'refs/tags/']);
  return refs.trimEnd().split('\n').flatMap(line => {
    const [name, hash, type, target, targetType, symbolic] = line.split('\0');
    const head = type === 'commit' ? hash : targetType === 'commit' ? target : '';
    if (!head || symbolic) return [];
    const kind = name.startsWith('refs/heads/') ? 'local' : name.startsWith('refs/remotes/') ? 'remote' : 'tag';
    return [{ name: name.replace(/^refs\/(heads|tags|remotes)\//, ''), kind, head }];
  });
}

/** A history page is pinned to its starting commit, including while HEAD moves. */
export async function gitHistory(root: string, start?: string, offset = 0, file?: string) {
  await requireRoot(root);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) throw changed();
  if (file !== undefined && (!file || file.length > 4096 || /^(?:[A-Za-z]:|[\\/])|\0/.test(file)
      || file.split(/[\\/]/).some(part => !part || part === '..' || part === '.'))) {
    throw new GitWorkspaceError('invalid_request');
  }
  const head = start ? await commit(root, start) : (await git(root, ['rev-parse', '--verify', 'HEAD']).catch(() => '')).trim();
  const refs = offset ? [] : await gitRefs(root);
  if (!head) return { head, refs, entries: [], more: false };
  const format = ['--no-show-signature', '-z', '--format=%H%x00%P%x00%aN%x00%aI%x00%s'];
  let raw: string;
  if (file) {
    // --follow and --skip can count different revisions around a rename.
    // Page only the compact list of matching IDs, then hydrate in that order.
    const hashes = await git(root, ['log', '--follow', '--no-show-signature', '--format=%H',
      '-n', String(offset + pageSize + 1), head, '--', file]);
    const page = hashes.trim().split(/\s+/).filter(id => oid.test(id)).slice(offset,offset + pageSize + 1);
    raw = page.length ? await git(root, ['log','--no-walk=unsorted',...format,...page,'--']) : '';
  } else {
    raw = await git(root, ['log', '--skip=' + offset, '-n', String(pageSize + 1), ...format, head, '--']);
  }
  const fields = raw.split('\0');
  const entries = [];
  for (let i = 0; i + 4 < fields.length; i += 5) {
    entries.push({ hash: fields[i], parent: fields[i + 1].split(' ')[0], author: fields[i + 2].slice(0, 120),
      date: fields[i + 3], title: fields[i + 4].slice(0, 400) });
  }
  return { head, refs, entries: entries.slice(0, pageSize), more: entries.length > pageSize };
}

/** Two endpoints, with no implicit merge-base. Use the repository's own empty tree for the first commit. */
export async function compareCommits(root: string, from: string, to: string, file?: string, version?: string) {
  await requireRoot(root);
  const head = to === 'WORKTREE' ? to : await commit(root, to);
  const base = from === 'empty' ? (await git(root, ['hash-object', '-t', 'tree', '--stdin'], '')).trim() : await commit(root, from);
  const snapshot = async () => digest(await git(root, ['diff', '--binary', '--no-color', '--no-ext-diff',
    '--no-textconv', '--no-renames', base, '--']));
  const working = head === 'WORKTREE' ? await snapshot() : '';
  const revision = digest(JSON.stringify([root, 'exact', base, head, working]));
  const result = await compareTrees(root, base, head, { head: base, name: base.slice(0, 10) }, revision, file, version, true);
  if (working && working !== await snapshot()) throw changed();
  if (!('comparison' in result)) return result;
  return { ...result, comparison: { ...result.comparison, from, to } };
}
