import {it,expect} from 'vitest';
import {OperationOutcomeLedger,normalizeOperationOutcome} from '../../src/harness/operation-outcome.js';
import {classifyRunCommandResult} from '../../src/harness/run-command-result.js';
import {evaluateCompletionHardState} from '../../src/harness/completion-state.js';

const failed=(name:string,args:Record<string,unknown>)=>normalizeOperationOutcome(
  {id:'a',name,arguments:args},{success:false,output:'error',effect:'external_change'});
const pass=(name:string,args:Record<string,unknown>)=>normalizeOperationOutcome(
  {id:'a',name,arguments:args},{success:true,output:'done',effect:'external_change'});

it('preserves pending writes across successful file reads and unrelated commands',()=>{
  const ledger=new OperationOutcomeLedger();
  ledger.record({...failed('write_file',{path:'output'}),status:'pending'});
  ledger.record(normalizeOperationOutcome({id:'b',name:'read_file',arguments:{path:'output'}},{success:true,output:'y'}));
  expect(ledger.hasPending()).toBe(true);
  ledger.record(pass('run_command',{command:'output'}));
  expect(ledger.hasPending()).toBe(true);
  ledger.record(pass('write_file',{path:'output'}));
  expect(ledger.hasPending()).toBe(false);
});

it('separates external actions on the same target, case-sensitive keys and long parameters',()=>{
  for(const [a,b] of [
    [failed('mcp_a_apply',{target:'X'}),pass('mcp_b_apply',{target:'X'})],
    [failed('mcp_a_apply',{url:'https://example.test/Hi'}),pass('mcp_a_apply',{url:'https://example.test/hi'})],
    [failed('mcp_a_apply',{item:'x'.repeat(512)+'1'}),pass('mcp_a_apply',{item:'x'.repeat(512)+'2'})],
  ]){
    const ledger=new OperationOutcomeLedger();
    ledger.record(a);ledger.record(b);
    expect(evaluateCompletionHardState(ledger)?.status).toBe('failed');
    ledger.record({...a,status:'completed',disposition:'executed'});
    expect(evaluateCompletionHardState(ledger)).toBeNull();
  }
});
it('does not import a success from a failed poll or a different id',()=>{
  const args={action:'check',task_id:'current'};
  const output=(taskId:string)=>JSON.stringify({taskId,status:'completed',command:'verify',exitCode:0});
  expect(classifyRunCommandResult(args,output('other'),true)?.kind).not.toBe('background_completed');
  expect(classifyRunCommandResult(args,output('current'),false)?.kind).not.toBe('background_completed');
  const ledger=new OperationOutcomeLedger();
  ledger.record(normalizeOperationOutcome({name:'run_command',id:'start',arguments:{command:'verify'}},
    {success:true,output:'{"taskId":"other","status":"running"}'}));
  ledger.record(normalizeOperationOutcome({name:'run_command',id:'poll',arguments:args},{success:true,output:output('other')}));
  expect(ledger.hasPending()).toBe(true);
});
