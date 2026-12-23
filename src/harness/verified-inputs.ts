import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ProjectCheckpointV3 } from '../types/runtime-checkpoint.js';

export interface InputStamp { receipt: string; digest: string | null; checkpoint?:string }

/** A progress record can bypass a command on resume even before the entire plan passes. */
export function receiptOf(project: ProjectCheckpointV3): string | undefined {
  const state = project.completion.verificationState;
  if (state?.lastResult?.status !== 'passed' && !state?.commandProgress?.some(p => p.status === 'passed')
      && state?.verifiedMutationVersion == null) return;
  return createHash('sha256').update(JSON.stringify([state.lastResult, state.commandProgress,
    state.verifiedMutationVersion, state.verifiedPlanFingerprint])).digest('hex');
}

// A command can consume files never opened by a tool. Snapshot the source tree, including
// untracked files, when a receipt first appears. Keep bounded work on the save path.
// Third-party installs are represented by the lockfiles and the install directory metadata.
export async function inputDigest(root: string, checkpoint?:string): Promise<string | null> {
  const hash = createHash('sha256').update('workspace-inputs-v1');
  let entries = 4096;
  let remaining = 24 * 1024 * 1024;
  const deadline = performance.now() + 1500;
  const files: string[] = [];
  const dirs = [''];
  const stateFiles = new Set<string>();
  if(typeof checkpoint==='string' && checkpoint.endsWith('.checkpoint.json')) {
    const prefix = checkpoint.slice(0,-'.checkpoint.json'.length);
    for(const suffix of ['','.previous','.lock','.replace','.replace.json','.legacy.backup.json']) stateFiles.add(checkpoint+suffix);
    for(const suffix of ['.checkpoint-index.json','.telemetry.jsonl','.structured.json']) stateFiles.add(prefix+suffix);
  }
  try {
    const base = await fs.realpath(root);
    for (const dir of dirs) {
      for await (const item of await fs.opendir(path.join(base, dir))) {
        if (--entries < 0 || performance.now() > deadline) return null;
        if (item.name === '.git') continue;
        const file = path.join(dir, item.name);
        // Session data may live under the checkout. Never include this receipt in its own digest.
        if (stateFiles.has(file)) continue;
        if (item.isDirectory() && item.name !== 'node_modules') dirs.push(file);
        else if (item.isFile() || item.isDirectory()) files.push(file);
        else return null;
      }
    }
    files.sort();
    for (let i = 0; i < files.length; i += 12) {
      if (performance.now() > deadline) return null;
      const rows = await Promise.all(files.slice(i,i+12).map(async file => {
        const target = path.join(base,file);
        if (path.relative(target,await fs.realpath(target))) return null;
        const stat = await fs.lstat(target,{bigint:true});
        if (stat.isDirectory() && path.basename(file) === 'node_modules') {
          return [file, String(stat.ino), String(stat.mtimeNs), String(stat.ctimeNs)];
        }
        if (!stat.isFile()) return null;
        if (stat.size > 512n * 1024n) {
          return [file,String(stat.ino),String(stat.size),String(stat.mtimeNs),String(stat.ctimeNs)];
        }
        remaining -= Number(stat.size);
        if (remaining < 0) return null;
        const handle = await fs.open(target,'r');
        try {
          const buffer = Buffer.alloc(Number(stat.size)+1);
          const {bytesRead} = await handle.read(buffer,0,buffer.length,0);
          if (bytesRead !== Number(stat.size)) return null;
          return [file,String(stat.mode),createHash('sha256').update(buffer.subarray(0,bytesRead)).digest('hex')];
        } finally { await handle.close(); }
      }));
      if (rows.includes(null)) return null;
      hash.update(JSON.stringify(rows));
    }
    return hash.digest('hex');
  } catch { return null; }
}
