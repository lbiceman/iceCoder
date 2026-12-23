import {mkdtemp,rm,writeFile,utimes} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {it,expect} from 'vitest';
import {scanMemoryFiles} from '../../../src/memory/file-memory/memory-scanner.js';
import {dedupeConflictingMemories,memoryRetirements} from '../../../src/memory/file-memory/memory-recall.js';

it('keeps corrections across weeks, ignores stale counters and does not suppress independent decisions',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'ice-memory-lifecycle-'));
  const now=Date.now();
  const write=async(name:string,meta:string,age:number)=>{
    const file=path.join(dir,name+'.md');
    await writeFile(file,'---\ntype: project\nconfidence: 0.6\n'+meta+'\n---\nbody');
    const time=new Date(now-86_400_000*age);
    await utimes(file,time,time);
  };
  try {
    await write('old','evidenceStrength: explicit',32);
    await write('new','evidenceStrength: explicit\nsupersedes: [old.md]',12);
    await write('inferred','evidenceStrength: inferred\nsupersedes: new.md',1);
    await write('expired','expiresAt: 2020-01-01T00:00:00Z\nevidenceStrength: explicit',1);
    await write('noise','level: observation\nevidenceStrength: inferred\nlastRecalledAt: '+new Date(now).toISOString(),200);
    await write('retain','level: hard_rule\nevidenceStrength: explicit',400);
    await write('lint','tags: tool:npm, topic:lint',10);
    await write('test','tags: tool:npm, topic:test',11);
    const headers=await scanMemoryFiles(dir,20);
    const winners=dedupeConflictingMemories(headers).map(m=>m.filename).sort();
    expect(winners).toEqual(['inferred.md','lint.md','new.md','retain.md','test.md']);
    expect(memoryRetirements(headers).get(path.join(dir,'old.md'))).toContain('new.md');
  } finally {await rm(dir,{recursive:true,force:true});}
});
