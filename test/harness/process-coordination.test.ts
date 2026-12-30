import { expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { beginWorkspaceOperation, WriteLeaseRegistry } from '../../src/core/workspace-coordinator.js';
import { ScheduledTaskStore } from '../../src/session/scheduled-task-store.js';

async function contend(root: string, ids: string[], script: string) {
  const children = ids.map(id => spawn(process.execPath, ['--import','tsx','--input-type=module','-e', `
    import { setTimeout as sleep } from 'node:timers/promises';
    import { once } from 'node:events';
    const start = once(process,'message');
    process.send('ready');
    await start;
    ${script}
    process.disconnect();
  `,id], {env:{...process.env,ICE_SESSIONS_DIR:root}, windowsHide:true, stdio:['ignore','ignore','inherit','ipc']}));
  const ends = children.map(child => once(child,'exit'));
  try {
    const ready = await Promise.all(children.map((child,i) => Promise.race([once(child,'message'),ends[i]])));
    expect(ready.map(([message])=>message)).toEqual(ids.map(()=>'ready'));
    children.forEach(child => child.send('start'));
    expect((await Promise.all(ends)).map(([code])=>code)).toEqual(ids.map(()=>0));
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.allSettled(ends);
  }
}

it('serializes index mutations from independent service processes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ice-index-'));
  try {
    await contend(root,['alpha','beta'],`
      import { mutateSessionIndex } from './src/web/session-index-store.ts';
      await mutateSessionIndex(async index => {
        await sleep(150);
        return [...index,{id:process.argv[1],title:'added',createdAt:1,updatedAt:1,messageCount:0}];
      });
    `);
    const index = JSON.parse(await readFile(path.join(root,'index.json'),'utf8'));
    expect(index.map((r:{id:string})=>r.id).sort()).toEqual(['alpha','beta','default']);
  } finally { await rm(root,{recursive:true,force:true}); }
},20000);

it('never lets two processes write together while competing claims are removed', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ice-contention-'));
  try {
    await contend(root,['a','b','c','d'],`
      import { WriteLeaseRegistry } from './src/core/workspace-coordinator.ts';
      import { writeFileSync, unlinkSync, appendFileSync } from 'node:fs';
      import { join } from 'node:path';
      const root = process.env.ICE_SESSIONS_DIR;
      const registry = new WriteLeaseRegistry(process.argv[1]);
      const guard = join(root,'busy');
      for (let round=0;round<12;round++) {
        const deadline = Date.now()+10000;
        while (!registry.acquire(root,'source.ts',{agentId:'worker',description:'edit'}).ok) {
          if (Date.now()>deadline) throw Error('writer starved');
          await sleep(2+Math.random()*9);
        }
        try {
          writeFileSync(guard,'held',{flag:'wx'});
          await sleep(2);
          appendFileSync(join(root,'audit'),process.argv[1]);
          unlinkSync(guard);
        } finally { registry.releaseAgent('worker'); }
      }
    `);
    expect(await readFile(path.join(root,'audit'),'utf8')).toHaveLength(48);
  } finally { await rm(root,{recursive:true,force:true}); }
},30000);

it('coordinates physical paths with another service and reclaims after an unclean exit', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ice-cross-'));
  const child = spawn(process.execPath, ['--import','tsx','--input-type=module','-e', `
    import { WriteLeaseRegistry } from './src/core/workspace-coordinator.ts';
    const registry = new WriteLeaseRegistry('other-service');
    if(!registry.acquire(process.argv[1], 'main.ts', {agentId:'child', description:'worker'}).ok) process.exit(2);
    process.send('ready');
    setInterval(() => {}, 1000);
  `,root], { windowsHide:true, stdio:['ignore','ignore','inherit','ipc'] });
  const end = once(child, 'exit');
  const registry = new WriteLeaseRegistry('local');
  const agent = {agentId:'child', description:'editor'};
  try {
    expect(await Promise.race([once(child,'message').then(a => a[0]),end])).toBe('ready');
    expect(registry.acquire(root,'main.ts',agent)).toMatchObject({ok:false,holder:{sessionId:'other-service'}});
    expect(registry.holderOf(root,'main.ts')?.agentId).toBe('child');
    expect(() => beginWorkspaceOperation(root,'restore')).toThrow('other-service');
    expect(registry.acquire(root,'other.ts',agent).ok).toBe(true);
    child.kill();
    await end;
    expect(registry.acquire(root,'main.ts',agent).ok).toBe(true);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await end;
    registry.releaseAgent('child');
    await rm(root,{recursive:true,force:true});
  }
}, 20000);

it('serializes stores and claims a scheduled occurrence once without consuming a stale edit', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ice-due-'));
  try {
    const stores = [0,1].map(() => new ScheduledTaskStore(path.join(root,'schedule.json')));
    const input = {name:'one',prompt:'run',skillFilenames:[],sessionId:'s',enabled:true,
      intervalValue:1,intervalUnit:'minute' as const};
    const [first,second] = await Promise.all(stores.map((store,i)=>store.create({...input,once:i===1})));
    expect((await stores[0].list())).toHaveLength(2);
    const next = first.nextRunAt! + 60000;
    const results = await Promise.all(stores.map(store => store.claimDue(first,next)));
    expect(results.sort()).toEqual([false,true]);
    expect((await stores[1].get(first.id))?.nextRunAt).toBe(next);
    const queued = await stores[0].updateRunState(first.id,{lastStatus:'queued',lastRunAt:Date.now()});
    await expect(stores[1].updateRunState(first.id,{lastStatus:'queued'})).rejects.toThrow(/尚未结束/);
    expect((await stores[1].updateRunState(first.id,{lastStatus:'error'},queued)).lastStatus).toBe('queued');
    await stores[0].updateRunState(first.id,{lastStatus:'success'});
    expect((await stores[1].updateRunState(first.id,{lastStatus:'error'},queued)).lastStatus).toBe('success');
    expect(await stores[0].claimDue((await stores[0].get(first.id))!,next+60000,true)).toBe(true);
    expect((await stores[1].get(first.id))?.lastMissedAt).toBe(next);
    await stores[1].update(second.id, {prompt:'edited'});
    expect(await stores[0].claimDue(second,null)).toBe(false);
    expect(await stores[1].claimDue((await stores[1].get(second.id))!,null)).toBe(true);
    expect((await stores[0].get(second.id))?.enabled).toBe(false);
  } finally { await rm(root,{recursive:true,force:true}); }
});
