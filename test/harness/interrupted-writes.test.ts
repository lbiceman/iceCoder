import { expect, it } from 'vitest';
import path from 'node:path';
import { pendingWriteTargets, stillUninspected } from '../../src/harness/interrupted-writes.js';
import { normalizeOperationOutcome } from '../../src/harness/operation-outcome.js';

it('only retains workspace paths and requires fresh observations of each interrupted target', () => {
  const root = path.resolve('workspace');
  const paths = ['a.ts','src/b.ts','../outside','invalid\ntext','./a.ts'];
  const targets = pendingWriteTargets(root,paths.map(file=>({
    name:'write_file',id:'write',arguments:{path:file,content:'do not save'},
  })));
  expect(targets).toEqual(['a.ts','src/b.ts']);
  expect(pendingWriteTargets(root,[{id:'write',name:'edit_file',arguments:{filePath:'src/b.ts'}}])).toEqual(['src/b.ts']);
  const calls = ['other.ts',path.resolve(root,'a.ts'),'src/b.ts'].map((file,i)=>({
    id:String(i),name:'read_file',arguments:i === 1 ? {filePath:file} : {path:file},
  }));
  const results = calls.map(call=>normalizeOperationOutcome(call,{success:true,output:'read'}));
  expect(stillUninspected(root,targets,calls,[results[0]])).toEqual(targets);
  expect(stillUninspected(root,targets,calls,[results[1],{...results[2],legacySynthetic:true}])).toEqual(['src/b.ts']);
  expect(stillUninspected(root,targets,calls,results)).toEqual([]);
});
