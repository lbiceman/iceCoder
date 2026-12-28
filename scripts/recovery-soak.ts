/** Offline fault injection. Real child exits, disk checkpoints and loopback WebSockets. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ProjectCheckpointStore } from '../src/harness/project-checkpoint-store.js';
import { inspectContinuity } from '../src/harness/checkpoint-continuity.js';
import { Harness } from '../src/harness/harness.js';
import { ToolExecutor } from '../src/tools/tool-executor.js';
import { ToolRegistry } from '../src/tools/tool-registry.js';

const minutes = Number(process.argv.find(a => a.startsWith('--minutes='))?.slice(10) ?? 0);
assert(process.argv.slice(2).length <= 1 && process.argv.slice(2).every(arg=>/^--minutes=\d+(\.\d+)?$/.test(arg)),
  'Expected one optional --minutes=<duration>');
assert(Number.isFinite(minutes) && minutes >= 0 && minutes <= 1440, 'Use --minutes=0..1440, default one pass');
const start = performance.now();
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('ICE_')));
let exits = 0, reconnects = 0, passes = 0;
async function check(dir: string, args: string[], expected: number, marker?: string) {
  const child = spawn(process.execPath, ['--import','tsx',...args], {
    env: {...env, ICE_DATA_DIR:dir, ICE_DEFAULT_WORK_DIR:dir, ICE_CONFIG_PATH:path.join(dir,'config.json')},
    windowsHide:true, timeout:60_000, stdio:['ignore','pipe','pipe'],
  });
  let tail = '';
  for (const stream of [child.stdout,child.stderr]) stream.on('data', data => { tail = (tail + data).slice(-4096); });
  const result = await new Promise<number | null>((resolve,reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  assert.equal(result, expected, args[0] + ' exited ' + result + '\n' + tail);
  if (marker) assert(tail.includes(marker), tail);
}

// Attempt to conclude without any fresh observation. A lost write receipt must
// still block completion after a full restore, even with no tools available.
async function resume(dir: string, root: string, phase: string) {
  const harness = new Harness({
    context:{systemPrompt:'Offline resume test',tools:[]}, memoryDisabled:true,
    loop:{maxRounds:2}, sessionId:'restart',sessionDir:dir,workspaceRoot:root,
    workspaceLock:{lockedRoot:root,referenceReads:[]},
  },new ToolExecutor(new ToolRegistry()));
  let prompt = '';
  const result = await harness.run('继续',async messages=>{
    prompt ||= JSON.stringify(messages);
    return {content:'Completed',finishReason:'stop',
      usage:{provider:'local',inputTokens:16,outputTokens:10,totalTokens:26}};
  });
  if (phase === 'durable') {
    assert.match(prompt,/unique-receipt-751/);
    assert.match(prompt,/Changed or unverifiable/);
  } else {
    assert.match(prompt,/Effects unknown/);
    assert.match(prompt,phase === 'before' ? /Missing at resume/ : /Inspect these workspace paths/);
  }
  assert.equal(result.completionStatus,'paused');
  const content = await readFile(path.join(root,'result.txt'),'utf8').catch(e=>{
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  assert.equal(content,phase === 'before' ? null : phase === 'after' ? 'effect\n' : 'external mutation');
}

do {
  for (const [phase,code] of [['before',70],['after',71],['durable',72]] as const) {
    const dir = await mkdtemp(path.join(tmpdir(),'ice-soak-'));
    try {
      const root = path.join(dir,'workspace');
      await mkdir(root);
      await writeFile(path.join(dir,'fixture.flag'), 'fixture');
      await check(dir, ['test/harness/continuity-worker.ts',dir,phase], code);
      const store = new ProjectCheckpointStore({sessionDir:dir,sessionId:'restart'});
      const saved = await store.load();
      assert(saved && saved.workspace.root === root);
      const state = await inspectContinuity(saved,[]);
      const file = path.join(root,'result.txt');
      assert.equal(await readFile(file,'utf8').catch(e => { if(e.code === 'ENOENT') return ''; throw e; }),
        phase === 'before' ? '' : 'effect\n');
      if (phase === 'durable') {
        assert.match(state.note,/unique-receipt-751/);
        await writeFile(file,'external mutation');
        assert((await inspectContinuity(saved,[])).invalidate);
      } else {
        assert(state.interrupted.includes('write_file'));
        assert.deepEqual(state.unchecked,phase === 'before' ? [] : ['result.txt']);
      }
      await resume(dir,root,phase);
      exits++;
    } finally { await rm(dir,{recursive:true,force:true,maxRetries:5}); }
  }
  const dir = await mkdtemp(path.join(tmpdir(),'ice-soak-ws-'));
  try {
    const fixture = 'test/fixtures/chat-delivery-live.mjs';
    await check(dir,[fixture,'retry'],0,'reconnected and delivered once');
    await check(dir,[fixture,'crash'],73);
    await check(dir,[fixture,'recover'],0,'receipt recovered without replay');
    reconnects += 2;
  } finally { await rm(dir,{recursive:true,force:true,maxRetries:5}); }
  console.log(JSON.stringify({passes:++passes,interruptedWrites:exits,receiptRecoveries:reconnects,
    elapsedSeconds:Math.round((performance.now()-start)/1000)}));
} while (performance.now()-start < minutes * 60000);
