import { expect, it } from 'vitest';
import { agentHandoff, type AgentMetaRecord } from '../../../src/harness/agents/agent-store.js';

it('keeps the decision, tail and conflict list in a parseable handoff when earlier fields are long',()=>{
  const prior = {
    agentId:'prior',status:'failed',prompt:'Inspect',
    report:'Needs review\n'+'a'.repeat(12000)+'\nUnresolved',
    filesChanged:Array.from({length:32},(_,i)=>({path:'x'.repeat(500)+i,additions:1,deletions:0})),
    worktreeConflicts:['src/a.ts'],undelivered:[{from:'parent',text:'Wait for confirmation'}],
  } as AgentMetaRecord;
  const text=agentHandoff(prior,'Inspect');
  const result=JSON.parse(text);
  expect(result.previousGoal).toBeUndefined();
  expect(result.report).toMatch(/^Needs review.*Unresolved$/s);
  expect(result.conflicts).toEqual(['src/a.ts']);
  expect(result.unread).toEqual(prior.undelivered);
  expect(result.omitted.files).toBe(16);
  expect(text.length).toBeLessThan(6000);
});
