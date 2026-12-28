import { mkdtemp, mkdir, writeFile, rm, rename } from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { scanInputs, type ScanMetrics } from '../../src/harness/verified-inputs.js';
import os from 'node:os';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { bindContinuity, inspectContinuity } from '../../src/harness/checkpoint-continuity.js';
import type { ProjectCheckpointV3 } from '../../src/types/runtime-checkpoint.js';

let root: string;
it('never reuses a partial fingerprint after reaching a configured budget', async () => {
  await writeFile(path.join(root,'large.ts'),Buffer.alloc(1024 * 1024 + 1));
  try {
    vi.stubEnv('ICE_VERIFICATION_MAX_MIB','1');
    expect(await scanInputs(root)).toMatchObject({digest:null,reason:'byte limit'});
    vi.stubEnv('ICE_VERIFICATION_MAX_MIB','2');
    expect((await scanInputs(root)).digest).toBeTruthy();
    vi.stubEnv('ICE_VERIFICATION_MAX_ENTRIES','1');
    expect(await scanInputs(root)).toMatchObject({digest:null,reason:'entry limit'});
  } finally { vi.unstubAllEnvs(); }
});
it('reads large files in chunks and tracks in-place dependency metadata edits', async () => {
  const dir = path.join(root, 'node_modules');
  await mkdir(dir);
  const lock = path.join(dir, '.package-lock.json');
  const file = path.join(root, 'generated.ts');
  const bytes = Buffer.alloc(1024 * 1024, 65);
  await writeFile(lock, '1');
  await writeFile(file, bytes);
  const initial = await scanInputs(root);
  expect(initial.digest).toBeTruthy();
  await writeFile(lock,'2');
  const modified = await scanInputs(root);
  expect(modified.digest).not.toBe(initial.digest);
  bytes[800000] = 66;
  await writeFile(file, bytes);
  expect((await scanInputs(root)).digest).not.toBe(modified.digest);
  await writeFile(file, Buffer.alloc(bytes.length,65));
  expect((await scanInputs(root)).digest).toBe(modified.digest);
});
function git(...args:string[]) {
  execFileSync('git', args, {cwd:root, windowsHide:true});
}

it('keeps a stable digest across scans but includes the index even with identical working files', async () => {
  git('init','-q');
  const before = await scanInputs(root);
  expect(before.digest).toBeTruthy();
  expect(await scanInputs(root)).toEqual(before);
  git('add','src/main.js');
  const staged = await scanInputs(root);
  expect(staged.digest).toBeTruthy();
  expect(staged.digest).not.toBe(before.digest);
  expect(await scanInputs(root)).toEqual(staged);
});

it('invalidates verification when only the Git branch name changes at the same commit', async () => {
  git('init','-q','-b','before');
  git('add','src/main.js');
  git('-c','user.email=fixture@example.invalid','-c','user.name=fixture','commit','--no-gpg-sign','-qm','fixture');
  const before = await scanInputs(root);
  git('switch','-q','-c','after');
  const after = await scanInputs(root);
  expect(before.digest).toBeTruthy();
  expect(after.digest).toBeTruthy();
  expect(after.digest).not.toBe(before.digest);
  git('switch','-q','before');
  expect((await scanInputs(root)).digest).toBe(before.digest);
});

it('includes ignored configuration and regenerated outputs even when Git sees neither', async () => {
  git('init','-q');
  await writeFile(path.join(root,'.gitignore'),'.env\ndist/\n');
  await mkdir(path.join(root,'dist'));
  const local = path.join(root,'.env');
  const built = path.join(root,'dist/app.js');
  await writeFile(local,'PORT=8080');
  await writeFile(built,'1');
  const a = await scanInputs(root);
  await writeFile(local,'PORT=9090');
  const b = await scanInputs(root);
  await writeFile(built,'22');
  const c = await scanInputs(root);
  expect([a,b,c].every(input => input.digest)).toBe(true);
  expect(new Set([a.digest,b.digest,c.digest]).size).toBe(3);
});
const checkpoint = () => ({
  workspace: {}, extensions: {}, execution: {taskState: {filesChanged: ['src/main.js'], filesRead: []}},
  completion: {verificationState: {lastResult: {status:'passed', evidenceRef:'cmd1'}}},
  snapshotMeta: {captureReason:'paused'}, conversation: {messages: []}
}) as unknown as ProjectCheckpointV3;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'ice-verified-inputs-'));
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src/main.js'), 'require("./env.json")');
  await writeFile(path.join(root, 'src/env.json'), '{"value":1}');
});
afterEach(() => rm(root, {recursive:true,force:true}));

it('requires fresh reads of modified outputs across autosaves, not unrelated inputs', async () => {
  const saved = checkpoint();
  saved.execution.taskState.filesRead = ['src/env.json'];
  await bindContinuity(saved,root,[]);
  await writeFile(path.join(root,'src/env.json'),'{"value":2}');
  await writeFile(path.join(root,'src/main.js'),'user-edited');
  const state = await inspectContinuity(saved,[]);
  expect(state.interrupted).toEqual([]);
  expect(state.unchecked).toEqual(['src/main.js']);
  const later = checkpoint();
  await bindContinuity(later,root,[],saved,undefined,state.unchecked);
  expect((await inspectContinuity(later,[])).unchecked).toEqual(['src/main.js']);
  await bindContinuity(later,root,[],saved,undefined,[]);
  expect((await inspectContinuity(later,[])).unchecked).toEqual([]);
});

it.each(['indirect','rename','new-lock','deleted'])('invalidates evidence after %s changes', async action => {
  const c = checkpoint();
  await bindContinuity(c,root,[]);
  expect((await inspectContinuity(c,[])).invalidate).toBe(false);
  const file = path.join(root,'src/env.json');
  if (action === 'indirect') await writeFile(file,'{"value":2}');
  if (action === 'rename') await rename(file,file+'.bak');
  if (action === 'new-lock') await writeFile(path.join(root,'package-lock.json'),'{}');
  if (action === 'deleted') await rm(file);
  expect((await inspectContinuity(c,[])).invalidate).toBe(true);
});
it('does not re-certify a changed dependency on another save of the same receipt', async () => {
  const c = checkpoint();
  await bindContinuity(c,root,[]);
  await writeFile(path.join(root,'src/env.json'), '{}');
  const later = checkpoint();
  await bindContinuity(later, root, [], c);
  expect((await inspectContinuity(later,[])).invalidate).toBe(true);
  await writeFile(path.join(root,'src/env.json'), '{"value":1}');
  expect((await inspectContinuity(later,[])).invalidate).toBe(false);
});
it('invalidates old verification without a coverage record',async()=>{
  expect((await inspectContinuity(checkpoint(),[])).invalidate).toBe(true);
});

it('budgets actual reads and detects changes inside ignored packaged output, including bundled dependencies', async () => {
  git('init','-q');
  const bundle = path.join(root, 'desktop/release/win-unpacked/resources/node_modules/pkg');
  await mkdir(bundle, {recursive:true});
  await writeFile(path.join(root,'.gitignore'), 'desktop/release/\n.env\n');
  const file = path.join(bundle, 'index.js');
  await writeFile(file, Buffer.alloc(2 * 1024 * 1024));
  const local = path.join(root,'.env');
  await writeFile(local, 'a');
  vi.stubEnv('ICE_VERIFICATION_MAX_MIB','1');
  try {
    const stats: ScanMetrics[] = [];
    const scan = () => scanInputs(root, undefined, report => stats.push(report));
    const cold = await scan();
    expect(cold.digest).toBeTruthy();
    expect(stats[0].metadataOnly).toBe(1);
    expect(await scan()).toEqual(cold);
    expect(stats[1].bytesRead).toBe(0);
    await writeFile(local,'b');
    const changed = await scan();
    expect(changed.digest).not.toBe(cold.digest);
    expect(stats[2].bytesRead).toBe(1);
    await writeFile(file,'changed');
    expect((await scan()).digest).not.toBe(changed.digest);
    git('add','-f','desktop/release');
    await writeFile(file,Buffer.alloc(2 * 1024 * 1024));
    expect((await scan()).reason).toBe('byte limit');
  } finally { vi.unstubAllEnvs(); }
});
