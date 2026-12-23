import { mkdtemp, mkdir, writeFile, rm, rename } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { beforeEach, afterEach, it, expect } from 'vitest';
import { bindContinuity, inspectContinuity } from '../../src/harness/checkpoint-continuity.js';
import type { ProjectCheckpointV3 } from '../../src/types/runtime-checkpoint.js';

let root: string;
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
