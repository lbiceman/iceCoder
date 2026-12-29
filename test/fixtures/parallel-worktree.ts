import { access, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { mergeAgentWorktree, type AgentWorktree } from '../../src/harness/agents/agent-worktree.js';

const tree: AgentWorktree = JSON.parse(process.argv[2]);
const dir = path.dirname(tree.parent);
await access(path.join(dir, 'parallel.fixture'));
await writeFile(path.join(tree.root, tree.paths[0]), tree.paths[0]);
const marker = path.join(dir, 'applying');
await mergeAgentWorktree(tree, async () => {
  // Overlapping parent merges from independent runtimes must fail the test.
  await writeFile(marker, '', {flag:'wx'});
  try { await delay(250); } finally { await unlink(marker); }
});
