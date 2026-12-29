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
import { createFileTools } from '../src/tools/builtin/file-tools.js';

const minutes = Number(process.argv.find(a => a.startsWith('--minutes='))?.slice(10) ?? 0);
const restarts = Number(process.argv.find(a => a.startsWith('--restarts='))?.slice(11) ?? 1);
const flags = process.argv.slice(2);
const compact = flags.includes('--compact');
assert(flags.every(arg=>/^--(?:minutes=\d+(?:\.\d+)?|restarts=\d+|compact)$/.test(arg))
  && new Set(flags.map(a=>a.split('=')[0])).size === flags.length,'Use --minutes=<duration>, --restarts=<count> and --compact');
assert(Number.isSafeInteger(restarts) && restarts >= 0 && restarts <= 100, 'Use --restarts=0..100');
assert(Number.isFinite(minutes) && minutes >= 0 && minutes <= 1440, 'Use --minutes=0..1440, default one pass');
const start = performance.now();
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('ICE_')));
let exits = 0, reconnects = 0, passes = 0, resumed = 0;
let interruptedReads = 0, confirmed = 0;
let peakHistoryBytes = 0;
const recoveryMs:number[] = [];
function recoveryStats() {
  const times = [...recoveryMs].sort((a,b)=>a-b);
  const percentile = (p:number) => Math.round(times[Math.ceil(times.length*p)-1]);
  return {count:times.length,p50:percentile(0.5),p95:percentile(0.95)};
}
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
  const started = performance.now();
  const harness = new Harness({
    context:{systemPrompt:'Offline resume test',tools:[]}, memoryDisabled:true,
    loop:{maxRounds:2}, sessionId:'restart',sessionDir:dir,workspaceRoot:root,
    workspaceLock:{lockedRoot:root,referenceReads:[]},
  },new ToolExecutor(new ToolRegistry()));
  let prompt = '';
  const result = await harness.run('继续',async messages=>{
    if (!prompt) recoveryMs.push(performance.now()-started);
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
  resumed++;
}

// Complete only after a real read, then load from disk once more to catch
// stale uncertainty markers and duplicate edits across process boundaries.
async function confirm(dir:string, root:string, expected:string) {
  const registry = new ToolRegistry();
  registry.register(createFileTools(root,'restart').find(t=>t.definition.name==='read_file')!);
  const harness = new Harness({
    context:{systemPrompt:'Inspect the recovered output.',tools:registry.getDefinitions()},memoryDisabled:true,
    loop:{maxRounds:4},sessionId:'restart',sessionDir:dir,workspaceRoot:root,skipPermissionChecks:true,
    workspaceLock:{lockedRoot:root,referenceReads:[]},
  },new ToolExecutor(registry));
  let calls = 0;
  const result = await harness.run('继续',async messages=>{
    const usage={provider:'local',inputTokens:16,outputTokens:10,totalTokens:26};
    if (calls++ === 0) return {content:'',finishReason:'tool_calls',usage,
      toolCalls:[{id:'verify',name:'read_file',arguments:{path:'result.txt'}}]};
    assert(messages.some(m=>m.role==='tool' && m.toolCallId==='verify' && String(m.content).includes(expected.trim())));
    return {content:'Confirmed',finishReason:'stop',usage};
  });
  assert.equal(result.completionStatus,'completed');
  assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),expected);
  const saved = await new ProjectCheckpointStore({sessionDir:dir,sessionId:'restart'}).load();
  assert(saved);
  const state = await inspectContinuity(saved,[]);
  assert.deepEqual([...state.interrupted,...state.unchecked,...state.missing],[]);
  confirmed++;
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
      // A failed attempt to resume must not acknowledge the unknown effect.
      // Start with a new runtime and independently reload the saved state.
      if (phase !== 'durable') {
        await resume(dir,root,phase);
        const again = await new ProjectCheckpointStore({sessionDir:dir,sessionId:'restart'}).load();
        assert(again && (await inspectContinuity(again,[])).interrupted.includes('write_file'));
      }
      // A repair performed outside the original process must survive further
      // crashes during inspection. Each retry reloads the same on-disk session.
      if (phase === 'before') await writeFile(file,'external repair',{flag:'wx'});
      let firstSize = 0;
      for (let n=0; n<restarts; n++) {
        await check(dir,['test/harness/continuity-worker.ts',dir,'during-read',...(compact ? ['compact'] : [])],
          74,compact ? 'checkpoint resume fork:' : undefined);
        const current = await new ProjectCheckpointStore({sessionDir:dir,sessionId:'restart'}).load();
        assert(current);
        if (compact) {
          const bytes = (await readFile(path.join(dir,'client-history.json'))).length;
          firstSize ||= bytes;
          peakHistoryBytes = Math.max(peakHistoryBytes, bytes);
          assert(bytes <= firstSize * 2 + 4096, 'Repeated recovery grew the same history without new evidence');
        }
        assert.deepEqual((await inspectContinuity(current,[])).unchecked,['result.txt']);
        interruptedReads++;
      }
      await confirm(dir,root,phase === 'before' ? 'external repair' : phase === 'after' ? 'effect\n' : 'external mutation');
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
  console.log(JSON.stringify({passes:++passes,interruptedWrites:exits,interruptedReads,compactions:compact ? interruptedReads : 0,receiptRecoveries:reconnects,resumed,confirmed,
    peakHistoryBytes,restoreToFirstRequestMs:recoveryStats(),elapsedSeconds:Math.round((performance.now()-start)/1000)}));
} while (performance.now()-start < minutes * 60000);
