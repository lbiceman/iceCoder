import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ToolResultMeta } from '../../../src/llm/types.js';
import { evaluateCompletionHardState } from '../../../src/harness/completion-state.js';
import { readVersion } from '../../../src/harness/file-read-freshness.js';
import { changedAfterInspection, stillUninspected } from '../../../src/harness/interrupted-writes.js';
import { normalizeOperationOutcome, OperationOutcomeLedger } from '../../../src/harness/operation-outcome.js';

it('reconciles only the reported background worker and cannot erase failure by checking twice', () => {
  const ledger = new OperationOutcomeLedger();
  for (const id of ['one','two']) {
    ledger.record(normalizeOperationOutcome({id,name:'task',arguments:{}},{
      success:true,status:'completed',output:'started',receipt:{operationId:id,summary:'launched'},
    }));
  }
  ledger.settleWorker('one',true);
  ledger.settleWorker('two',false);
  ledger.settleWorker('one',false);
  expect(evaluateCompletionHardState(ledger)?.outcome?.receipt?.operationId).toBe('one');
  expect(ledger.getByToolCallId('two')?.status).toBe('completed');
});

it('requires the right worker receipt across repeated call IDs, failures and explicit handoffs', () => {
  const ledger = new OperationOutcomeLedger();
  function finish(operationId: string, status: 'completed'|'failed', resumedFrom?: string) {
    ledger.record(normalizeOperationOutcome({id:'reused', name:'task', arguments:{}}, {
      success:true, status, output:'Worker report', receipt:{operationId, resumedFrom},
    }));
  }
  finish('original','failed');
  finish('sibling','completed');
  expect(evaluateCompletionHardState(ledger)?.reason).toBe('agent_failed');
  finish('next','failed','original');
  ledger.restore(ledger.snapshot());
  expect(evaluateCompletionHardState(ledger)?.outcome?.receipt?.operationId).toBe('next');
  finish('last','completed','next');
  expect(evaluateCompletionHardState(ledger)).toBeNull();
});

it('rejects omitted, mismatched and partial read receipts and invalidates changed or deleted outputs', async () => {
  const root = await mkdtemp(join(tmpdir(),'ice-inspect-'));
  const path = 'out.csv';
  const output = join(root,path);
  const versions = new Map<string,string>();
  const read = {id:'read',name:'read_file',arguments:{path}};
  const ok = normalizeOperationOutcome(read,{success:true,output:'first\nsecond'});
  try {
    await writeFile(output,'first\nsecond');
    const meta: ToolResultMeta = {
      toolName:'read_file',strategy:'full',path,success:true,readVersion:await readVersion(output),
      lines:{start:1,end:2,total:2},originalChars:12,injectedChars:12,originalTokens:3,injectedTokens:3,
    };
    const inspect = (overrides: Partial<ToolResultMeta>, args = {}) =>
      stillUninspected(root,[path],[{...read,arguments:{path,...args}}],[ok],
        {visible:new Map([['read',{...meta,...overrides}]]),versions});
    expect(inspect({strategy:'omitted'})).toEqual([path]);
    expect(inspect({path:'other.csv'})).toEqual([path]);
    expect(inspect({lines:{start:1,end:1,total:2}},{limit:1})).toEqual([path]);
    expect(versions.size).toBe(0);
    expect(inspect({})).toEqual([]);
    expect(await changedAfterInspection(root,versions)).toEqual([]);
    await writeFile(output,'newer contents');
    expect(await changedAfterInspection(root,versions)).toEqual([path]);
    meta.readVersion = await readVersion(output);
    expect(inspect({})).toEqual([]);
    expect(await changedAfterInspection(root,versions)).toEqual([]);
    await rm(output);
    expect(await changedAfterInspection(root,versions)).toEqual([path]);
  } finally { await rm(root,{recursive:true,force:true}); }
});
