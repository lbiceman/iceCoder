import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { it, expect, vi } from 'vitest';
import { projectMemory } from '../../../src/harness/request-memory.js';
import { scanRecallSources, recallRelevantMemories, dedupeConflictingMemories } from '../../../src/memory/file-memory/memory-recall.js';
import { workspaceMemoryPrefix } from '../../../src/memory/file-memory/memory-workspace-filter.js';
import { resetScannerCache } from '../../../src/memory/file-memory/memory-scanner-cache.js';

it('retrieves old scoped rules beyond newer workspaces and resolves changes before ranking',async()=>{
  const dir = await mkdtemp(path.join(os.tmpdir(),'ice-recall-scale-'));
  const root = path.join(dir,'app');
  const user = path.join(dir,'personal');
  const library = path.join(dir,'notes');
  const prefix = workspaceMemoryPrefix(root);
  const other = workspaceMemoryPrefix(user);
  vi.stubEnv('ICE_USER_MEMORY_DIR',user);
  try {
    await Promise.all([mkdir(library),mkdir(user)]);
    const save = async (file:string, meta:string, description:string, days=0)=>{
      await writeFile(file, ['---','confidence: 1','evidenceStrength: explicit',meta,
        'description: '+description, '---',description].join('\n'));
      const time=new Date(Date.now()-days*86400000);
      await utimes(file,time,time);
    };
    await save(path.join(library,prefix+'rule.md'),'level: hard_rule','Keep the coastal build reproducible',400);
    await save(path.join(user,'choice.md'),'level: preference\ntags: pref:units','Use nanometres',40);
    for(let i=0;i<510;i+=15) await Promise.all(Array.from({length:15},(_,n)=>
      save(path.join(library,other+(i+n)+'.md'),'type: project','Unrelated build '+(i+n))));
    const rows=await scanRecallSources(library,root);
    expect(rows.map(r=>r.filename)).toEqual([prefix+'rule.md','choice.md']);
    const projected=await projectMemory('continue',[],rows,32000);
    expect(projected.prompt).toContain('coastal');
    await save(path.join(user,'update.md'),'level: preference\ntags: pref:units','Use millimetres');
    const tick = new Date(Date.now()+1000);
    await utimes(user,tick,tick);
    const result=await recallRelevantMemories('nanometres',library,null,new Set(),4,new Set(),false,
      {workspaceRoot:root,deferAccounting:true});
    expect(result.memories.map(m=>m.filename)).not.toContain('choice.md');
    const active=dedupeConflictingMemories(await scanRecallSources(library,root));
    expect(active.map(r=>r.filename)).toContain('update.md');
    const sharedTool=active.map(row=>({...row,level:'hard_rule' as const,tags:['tool:compiler']}));
    expect(dedupeConflictingMemories(sharedTool)).toHaveLength(2);
    expect(dedupeConflictingMemories(sharedTool.map(row=>({...row,tags:['tool:compiler','rule:format']}))))
      .toEqual([expect.objectContaining({filename:'update.md'})]);
  } finally {
    resetScannerCache();
    vi.unstubAllEnvs();
    await rm(dir,{recursive:true,force:true});
  }
},30000);
