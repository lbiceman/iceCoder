import { mkdtemp, mkdir, writeFile, rm, rename, symlink } from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { scanInputs, scanTimeoutMs, type ScanMetrics } from '../../src/harness/verified-inputs.js';
import os from 'node:os';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { bindContinuity, inspectContinuity } from '../../src/harness/checkpoint-continuity.js';
import { TaskState } from '../../src/harness/task-state.js';
import type { ProjectCheckpointV3 } from '../../src/types/runtime-checkpoint.js';

let root: string;
it('excludes only active session spill logs when sessions live in the project', async () => {
  const checkpoint = path.join('session','run.checkpoint.json');
  const active = path.join(root,'session','tool-output','run');
  const other = path.join(root,'session','tool-output','other');
  const scan = async () => (await scanInputs(root, checkpoint)).digest;
  const initial = await scan();
  expect(initial).toBeTruthy();
  await mkdir(active,{recursive:true});
  await writeFile(path.join(active,'check-1.log'),'diagnostic');
  expect(await scan()).toBe(initial);
  await writeFile(path.join(active,'input.json'),'{}');
  const changed = await scan();
  expect(changed).toBeTruthy();
  expect(changed).not.toBe(initial);
  await mkdir(other,{recursive:true});
  await writeFile(path.join(other,'check-1.log'),'another log');
  expect(await scan()).not.toBe(changed);
});
it('bounds the automatic scan budget and honors smaller explicit deadlines on large trees', () => {
  try {
    vi.stubEnv('ICE_VERIFICATION_TIMEOUT_MS', undefined);
    expect(scanTimeoutMs(500)).toBe(6000);
    expect(scanTimeoutMs(60000)).toBeGreaterThan(6000);
    expect(scanTimeoutMs(200000)).toBe(12000);
    vi.stubEnv('ICE_VERIFICATION_TIMEOUT_MS', '750');
    expect(scanTimeoutMs(200000)).toBe(750);
    vi.stubEnv('ICE_VERIFICATION_TIMEOUT_MS', '60000');
    expect(scanTimeoutMs(200000)).toBe(30000);
  } finally { vi.unstubAllEnvs(); }
});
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
  const subdir = path.join(root,'src');
  const nested = await scanInputs(subdir);
  expect(nested.digest).toBeTruthy();
  git('switch','-q','-c','after');
  expect((await scanInputs(subdir)).digest).not.toBe(nested.digest);
  const after = await scanInputs(root);
  expect(before.digest).toBeTruthy();
  expect(after.digest).toBeTruthy();
  expect(after.digest).not.toBe(before.digest);
  git('switch','-q','before');
  expect((await scanInputs(root)).digest).toBe(before.digest);
  expect((await scanInputs(subdir)).digest).toBe(nested.digest);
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
it('tracks executable shims only when the target is covered by the same scan',async({skip})=>{
  const bin = path.join(root,'node_modules/.bin');
  const pkg = path.join(root,'node_modules/tool');
  await mkdir(bin,{recursive:true});
  await mkdir(pkg);
  const shim = path.join(bin,'compile');
  const script = path.join(pkg,'cli.js');
  await writeFile(script,'ok');
  try { await symlink('../tool/cli.js',shim,'file'); }
  catch (e) {
    if (process.platform === 'win32' && (e as NodeJS.ErrnoException).code === 'EPERM') return skip('File symlinks require Windows Developer Mode');
    throw e;
  }
  const old = await scanInputs(root);
  expect(old.digest).toBeTruthy();
  await writeFile(script,'changed');
  expect((await scanInputs(root)).digest).not.toEqual(old.digest);
  await rm(shim);
  await symlink('../../src/main.js',shim,'file');
  expect((await scanInputs(root)).digest).toBeNull();
});
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'ice-verified-inputs-'));
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src/main.js'), 'require("./env.json")');
  await writeFile(path.join(root, 'src/env.json'), '{"value":1}');
});
afterEach(() => rm(root, {recursive:true,force:true}));

it('keeps every pending target across pages and reloads without expanding the model prompt',async()=>{
  const pending = Array.from({length:75},(_,i) => 'part-' + i + '.txt');
  const first = checkpoint();
  await bindContinuity(first,root,['write_file'],null,undefined,pending);
  const {missing,note} = await inspectContinuity(first,[]);
  expect(missing).toEqual(pending);
  expect(note).toContain('(+55)');
  expect(note).not.toContain('part-74.txt');
  const next = checkpoint();
  await bindContinuity(next,root,['write_file'],first,undefined,missing.slice(20));
  const restored = await inspectContinuity(next,[]);
  expect(restored.missing).toEqual(pending.slice(20));
  expect(restored.note).toContain('part-20.txt');
  expect(restored.note).not.toContain('part-0.txt');
});

it('retains a recently edited file even if it was first visited before hundreds of other paths',async()=>{
  const task = new TaskState('edit');
  const files = ['src/main.js', ...Array.from({length:300},(_,i)=>'part-'+i+'.js'), 'src/main.js'];
  for (const [i,file] of files.entries()) {
    task.recordToolResult({id:String(i),name:'write_file',arguments:{path:file}},{success:true,output:'ok'});
  }
  const saved = checkpoint();
  saved.execution.taskState = task.snapshot();
  await bindContinuity(saved,root,[]);
  await writeFile(path.join(root,'src/main.js'),'external change');
  expect((await inspectContinuity(saved,[])).unchecked).toContain('src/main.js');
});

it('keeps recent outputs and pending writes when a long task exceeds the snapshot budget', async () => {
  const saved = checkpoint();
  const task = saved.execution.taskState;
  task.filesRead = Array.from({length: 300}, (_, i) => 'read-' + i);
  task.filesChanged = [...Array.from({length: 100}, (_, i) => 'out-' + i), 'src/main.js'];
  task.verificationPaths = ['src/env.json'];
  await bindContinuity(saved,root,[],null,undefined,['unfinished.txt']);
  await writeFile(path.join(root,'src/main.js'), 'require("./alt.json")');
  await writeFile(path.join(root,'src/env.json'), '{"value":2}');
  const state = await inspectContinuity(saved,[]);
  expect(state.note).toContain('partial');
  expect(state.unchecked.sort()).toEqual(['src/env.json','src/main.js']);
  expect(state.missing).toEqual(['unfinished.txt']);
  expect(task.filesChanged.at(-1)).toBe('src/main.js');
});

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

it.each(['patch', 'add', 'delete', 'rename'])('detects a deep dependency %s without lock or entry changes',async change=>{
  const pkg = path.join(root,'node_modules/@scope/app/node_modules/plugin');
  const lib = path.join(pkg,'assets/i18n');
  await mkdir(lib,{recursive:true});
  await writeFile(path.join(pkg,'package.json'),'{"main":"main.cjs"}');
  await writeFile(path.join(pkg,'main.cjs'),"module.exports = require('./assets/i18n/' + process.env.LOCALE)");
  const target = path.join(lib,'labels.json');
  await writeFile(target,'{"mode":1}');
  const saved = checkpoint();
  await bindContinuity(saved,root,[]);
  expect((await inspectContinuity(saved,[])).invalidate).toBe(false);
  if (change === 'patch') await writeFile(target,'{"mode":2}');
  if (change === 'add') await writeFile(target+'.extra','test');
  if (change === 'delete') await rm(target);
  if (change === 'rename') await rename(target,target+'.moved');
  expect((await inspectContinuity(saved,[])).invalidate).toBe(true);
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
it('restores missing results only under the originating call when provider IDs repeat',async()=>{
  const saved=checkpoint();
  saved.snapshotMeta.captureReason='running';
  const pair=(name:string,content:string)=>[
    {role:'assistant' as const,content:'',toolCalls:[{id:'slot',name,arguments:{}}]},
    {role:'tool' as const,toolCallId:'slot',content},
  ];
  const existing=pair('read_file','already seen');
  saved.conversation.messages=[...existing,...pair('run_command','build complete'),...pair('read_file','second read')];
  const {note}=await inspectContinuity(saved,existing);
  expect(note).not.toContain('already seen');
  expect(note).toContain('"tool":"run_command","tail":"build complete"');
  expect(note).toContain('"tool":"read_file","tail":"second read"');
  expect((await inspectContinuity(saved,saved.conversation.messages)).note).not.toContain('missing from this chat');
});
